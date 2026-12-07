// Safe reading of local locale files for audit_file.
//
// A file is read only when ALL of these hold:
//   - it lies under an allowed root: the working directory and the directories listed in FAS_MCP_ROOTS (separated
//     like PATH: ";" on Windows, ":" elsewhere), none of which may be a filesystem root, the home directory, a
//     directory that contains the home directory, or a directory inside home whose path below home has a dot
//     directory or a settings folder anywhere in it (home/.config/x, home/AppData/Roaming/x, home/code/.cache/x,
//     home/Library/x);
//   - no part of its path below the root starts with "." (no dotfiles such as .env, no .git or .ssh directories), no
//     folder below the root is a settings or dependency folder (AppData, node_modules ...), the file name does not look
//     like credentials or MCP client settings, and the path given has no "." or ".." segments;
//   - the file has exactly one name (a hard link to a file elsewhere is refused: realpath cannot see it);
//   - after every symlink and junction is resolved, the real file is still under an allowed root and still has no
//     dot segment below it (a link that points outside is refused);
//   - it is a regular file of at most 20 MB with a locale-file extension;
//   - the path is a plain local path: no UNC or device paths (\\server\share, \\?\, \\.\), no alternate data streams
//     (file.json:stream), no Windows device names (CON, NUL, COM1 ...), no control characters.
import { constants, promises as fsp } from 'node:fs'
import { homedir } from 'node:os'
import path from 'node:path'

type PlatformPath = typeof path.win32

/** Largest file read (the API's and the parsers' limit). */
export const MAX_FILE_BYTES = 20 * 1024 * 1024

/** Extensions of the locale formats the parsers read. */
export const ALLOWED_EXTENSIONS: ReadonlySet<string> = new Set([
  '.json',
  '.arb',
  '.po',
  '.pot',
  '.xlf',
  '.xliff',
  '.xlif',
  '.sdlxliff',
  '.mxliff',
  '.mqxliff',
  '.xml',
  '.strings',
  '.xcstrings',
  '.csv',
  '.tsv',
])

const MAX_PATH_INPUT = 1024
const WINDOWS_DEVICE = /^(?:con|prn|aux|nul|com[0-9¹²³]|lpt[0-9¹²³]|conin\$|conout\$|clock\$)(?:\..*)?$/i
// Control characters, and the bidi / zero-width characters that make a path display differently from what it is.
const UNSAFE_CHARS = /[\u0000-\u001f\u007f-\u009f\u200b-\u200f\u202a-\u202e\u2066-\u2069\ufeff]/

export class FileAccessError extends Error {
  override readonly name = 'FileAccessError'
}

export interface Platform {
  /** 'win32' or anything else (POSIX). */
  os: NodeJS.Platform
  cwd: string
  home: string
  /** FAS_MCP_ROOTS. */
  rootsEnv: string | undefined
}

export interface Roots {
  /** Real (symlink-free) absolute paths of the allowed roots. */
  roots: string[]
  /** Where relative paths are resolved from: the working directory when it is a root, else the first root. */
  base: string | undefined
  /** Entries of FAS_MCP_ROOTS (and the working directory) that were not used, with the reason. */
  skipped: { entry: string; reason: string }[]
}

function pathApi(os: NodeJS.Platform): PlatformPath {
  return os === 'win32' ? path.win32 : path.posix
}

function same(os: NodeJS.Platform, a: string, b: string): boolean {
  return os === 'win32' ? a.toLowerCase() === b.toLowerCase() : a === b
}

/** `child` relative to `root` when it is inside it (or is it), else undefined. */
export function within(os: NodeJS.Platform, root: string, child: string): string | undefined {
  const p = pathApi(os)
  const rel = p.relative(root, child)
  if (rel === '') return ''
  if (rel === '..' || rel.startsWith(`..${p.sep}`) || p.isAbsolute(rel)) return undefined
  // path.win32.relative is case-insensitive already; check the drive too (relative() across drives is absolute).
  if (os === 'win32' && !same(os, p.parse(root).root, p.parse(child).root)) return undefined
  return rel
}

function isFilesystemRoot(os: NodeJS.Platform, dir: string): boolean {
  const p = pathApi(os)
  return same(os, p.parse(dir).root, dir) || same(os, p.parse(dir).root, `${dir}${p.sep}`)
}

async function realDirectory(dir: string): Promise<string> {
  const real = await fsp.realpath(dir)
  const st = await fsp.stat(real)
  if (!st.isDirectory()) throw new Error('not a directory')
  return real
}

/** Works out the allowed roots. Nothing is created; missing or odd entries are skipped and reported. */
export async function loadRoots(platform: Platform): Promise<Roots> {
  const p = pathApi(platform.os)
  const roots: string[] = []
  const skipped: Roots['skipped'] = []
  const add = (real: string) => {
    if (!roots.some((r) => same(platform.os, r, real))) roots.push(real)
  }
  let home: string | undefined
  try {
    home = await fsp.realpath(platform.home)
  } catch {
    home = platform.home
  }

  // The home directory and every folder that contains it hold the user's settings and credentials (AppData, Library,
  // .config ...), which the dotfile rule alone does not cover: none of them is ever a root.
  const holdsHome = (dir: string): boolean => home !== undefined && home !== '' && within(platform.os, dir, home) !== undefined
  // A folder inside home is refused too when any part of its path below home is a dot directory or a settings folder
  // (home/.config/app, home/AppData/Roaming/App, home/code/.cache/x, home/Library/...): a client that starts servers
  // from its own install or settings folder must not open that folder (and the settings files in it) to audit_file.
  const insideHomeSettings = (dir: string): boolean => {
    if (home === undefined || home === '') return false
    const rel = within(platform.os, home, dir)
    if (rel === undefined || rel === '') return false
    return isSettingsPath(rel.split(p.sep))
  }
  const refuse = (dir: string): string | undefined => {
    if (isFilesystemRoot(platform.os, dir)) return 'filesystem root'
    if (holdsHome(dir)) return 'home'
    if (insideHomeSettings(dir)) return 'settings'
    return undefined
  }

  let cwdRoot: string | undefined
  try {
    const cwd = await realDirectory(platform.cwd)
    const why = refuse(cwd)
    if (why === 'filesystem root') skipped.push({ entry: 'working directory', reason: 'it is a filesystem root' })
    else if (why === 'home') skipped.push({ entry: 'working directory', reason: 'it is the home directory or contains it' })
    else if (why === 'settings') skipped.push({ entry: 'working directory', reason: SETTINGS_REASON })
    else {
      add(cwd)
      cwdRoot = cwd
    }
  } catch {
    skipped.push({ entry: 'working directory', reason: 'it cannot be read' })
  }

  for (const raw of (platform.rootsEnv ?? '').split(platform.os === 'win32' ? ';' : ':')) {
    const entry = raw.trim()
    if (entry === '') continue
    if (UNSAFE_CHARS.test(entry) || !p.isAbsolute(entry) || isUncOrDevice(entry)) {
      skipped.push({ entry, reason: 'not an absolute local path' })
      continue
    }
    try {
      const real = await realDirectory(entry)
      const why = refuse(real)
      if (why === 'filesystem root') {
        skipped.push({ entry, reason: 'a filesystem root is too broad' })
        continue
      }
      if (why === 'home') {
        skipped.push({ entry, reason: 'the home directory (or a folder that contains it) is too broad' })
        continue
      }
      if (why === 'settings') {
        skipped.push({ entry, reason: SETTINGS_REASON })
        continue
      }
      add(real)
    } catch {
      skipped.push({ entry, reason: 'not an existing directory' })
    }
  }
  return { roots, base: cwdRoot ?? roots[0], skipped }
}

function isUncOrDevice(input: string): boolean {
  return /^[\\/]{2}/.test(input)
}

/** Checks the text of a path before it touches the filesystem. */
function checkPathText(os: NodeJS.Platform, input: string): void {
  if (typeof input !== 'string' || input.trim() === '') throw new FileAccessError('The path is empty.')
  if (input.length > MAX_PATH_INPUT) throw new FileAccessError('The path is too long.')
  if (UNSAFE_CHARS.test(input)) throw new FileAccessError('The path contains control or invisible characters.')
  if (isUncOrDevice(input)) throw new FileAccessError('Network (UNC) and device paths are not allowed.')
  if (/^~/.test(input)) throw new FileAccessError('"~" is not expanded: give a path relative to the project, or an absolute path.')
  if (/^[a-z][a-z0-9+.-]*:\/\//i.test(input)) throw new FileAccessError('URLs are not allowed: give a local file path.')
  if (os === 'win32') {
    // A colon is only allowed right after a drive letter; any other colon names an alternate data stream.
    const rest = /^[A-Za-z]:[\\/]/.test(input) ? input.slice(2) : input
    if (rest.includes(':')) throw new FileAccessError('Alternate data streams ("file:stream") are not allowed.')
    if (/^[A-Za-z]:(?![\\/])/.test(input)) throw new FileAccessError('Drive-relative paths such as "C:file" are not allowed.')
  }
  const segments = input.split(os === 'win32' ? /[\\/]+/ : /\/+/)
  for (const segment of segments) {
    if (segment === '.' || segment === '..') throw new FileAccessError('"." and ".." are not allowed in the path.')
    if (os === 'win32' && WINDOWS_DEVICE.test(segment.replace(/[ .]+$/, ''))) throw new FileAccessError('Windows device names are not allowed.')
    if (os === 'win32' && /[ .]$/.test(segment) && segment !== '') throw new FileAccessError('Path parts ending in a dot or a space are not allowed.')
  }
}

/**
 * Folders that hold settings and credentials without a leading dot (Windows AppData, macOS Library/Keychains, cloud CLI
 * folders); nothing below them is read, wherever they appear below a root.
 */
const SECRET_DIRS = /^(?:appdata|application data|local settings|keychains|node_modules|bower_components|__pycache__)$/i
/**
 * File names that look like credentials or MCP client settings rather than locale files. Feature names that locale
 * namespaces often use (auth.json, settings.json, keys.json) are deliberately not on the list.
 */
const SECRET_FILES =
  /^(?:claude_desktop_config|mcp|mcp_settings|cline_mcp_settings|credentials?|service[-_]?account.*|client[-_]?secrets?.*|.*secrets?|.*[-_.]credentials?|.*[-_.]tokens?|tokens?)\.[a-z0-9]+$/i

const SETTINGS_REASON = 'it is inside a dot or settings folder of the home directory (such as .config or AppData)'
/** macOS keeps settings, caches and keychains in ~/Library: refused as the first folder below home only. */
const HOME_TOP_SETTINGS = /^library$/i

/** True when the parts of a path below home name a dot directory or a settings folder (see loadRoots). */
function isSettingsPath(segments: readonly string[]): boolean {
  return segments.some((s, i) => s.startsWith('.') || SECRET_DIRS.test(s) || (i === 0 && HOME_TOP_SETTINGS.test(s)))
}

/** The relative part below the root must have no dot segment, no settings folder and no credential-like file name. */
function checkBelowRoot(os: NodeJS.Platform, rel: string): void {
  const p = pathApi(os)
  const segments = rel.split(p.sep)
  for (const segment of segments) {
    if (segment.startsWith('.')) throw new FileAccessError('Dotfiles and files in dot directories (such as .env or .git) are not read.')
  }
  for (const segment of segments.slice(0, -1)) {
    if (SECRET_DIRS.test(segment)) throw new FileAccessError('Files in settings and dependency folders (such as AppData or node_modules) are not read.')
  }
  const name = segments.at(-1) ?? ''
  if (SECRET_FILES.test(name)) throw new FileAccessError('Files whose names look like settings or credentials are not read.')
}

function findRoot(os: NodeJS.Platform, roots: readonly string[], abs: string): { root: string; rel: string } | undefined {
  for (const root of roots) {
    const rel = within(os, root, abs)
    if (rel !== undefined && rel !== '') return { root, rel }
  }
  return undefined
}

export interface AllowedFile {
  /** Real absolute path (not shown to the API). */
  real: string
  /** The allowed root (real path) the file lies under. */
  root: string
  /** Path relative to its root with "/" separators: what the API may see as context. */
  display: string
  bytes: Uint8Array
}

export interface ReadOptions {
  os?: NodeJS.Platform
  maxBytes?: number
}

/** Resolves `input` under the allowed roots and reads it, or throws FileAccessError with a reason. */
export async function readAllowedFile(input: string, roots: Roots, options: ReadOptions = {}): Promise<AllowedFile> {
  const os = options.os ?? process.platform
  const maxBytes = Math.min(options.maxBytes ?? MAX_FILE_BYTES, MAX_FILE_BYTES)
  const p = pathApi(os)
  if (roots.roots.length === 0 || roots.base === undefined) {
    throw new FileAccessError(
      'No folder is open to this server. Start it from your project folder, or list folders in FAS_MCP_ROOTS.',
    )
  }
  checkPathText(os, input)
  const requested = p.isAbsolute(input) ? p.resolve(input) : p.resolve(roots.base, input)
  const lexical = findRoot(os, roots.roots, requested)
  if (!lexical) throw new FileAccessError('The file is outside the folders this server may read (the working directory and FAS_MCP_ROOTS).')
  checkBelowRoot(os, lexical.rel)
  if (!ALLOWED_EXTENSIONS.has(p.extname(requested).toLowerCase())) {
    throw new FileAccessError(`Only locale files are read (${[...ALLOWED_EXTENSIONS].join(' ')}).`)
  }

  let real: string
  try {
    real = await fsp.realpath(requested)
  } catch {
    throw new FileAccessError('The file does not exist or cannot be read.')
  }
  // Symlinks and junctions are followed, then the real location must pass the same checks.
  const resolved = findRoot(os, roots.roots, real)
  if (!resolved) throw new FileAccessError('The file links to a place outside the folders this server may read.')
  checkBelowRoot(os, resolved.rel)
  if (!ALLOWED_EXTENSIONS.has(p.extname(real).toLowerCase())) throw new FileAccessError('The file links to something that is not a locale file.')

  const handle = await fsp.open(real, constants.O_RDONLY).catch(() => {
    throw new FileAccessError('The file cannot be opened.')
  })
  try {
    const st = await handle.stat()
    if (!st.isFile()) throw new FileAccessError('Not a regular file.')
    // realpath() does not see hard links: a second name inside the project for a file that lives elsewhere. A locale
    // file practically never has more than one name, so any file with several is refused.
    if (st.nlink > 1) throw new FileAccessError('The file has more than one name (a hard link), so where it really lives cannot be checked.')
    if (st.size > maxBytes) throw new FileAccessError(`The file is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB.`)
    // Read at most maxBytes + 1 so a file that grows after the size check is still caught.
    const buffer = new Uint8Array(Math.min(st.size, maxBytes) + 1)
    let total = 0
    for (;;) {
      const { bytesRead } = await handle.read(buffer, total, buffer.length - total, total)
      if (bytesRead === 0) break
      total += bytesRead
      if (total >= buffer.length) break
    }
    if (total > maxBytes) throw new FileAccessError(`The file is larger than ${Math.floor(maxBytes / 1024 / 1024)} MB.`)
    return { real, root: resolved.root, display: resolved.rel.split(p.sep).join('/'), bytes: buffer.subarray(0, total) }
  } finally {
    await handle.close()
  }
}

/** The platform this process runs on. */
export function currentPlatform(): Platform {
  return { os: process.platform, cwd: process.cwd(), home: homedir(), rootsEnv: process.env['FAS_MCP_ROOTS'] }
}
