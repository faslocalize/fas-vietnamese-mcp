import { readFileSync } from 'node:fs'
import { describe, expect, it } from 'vitest'
import { SERVER_VERSION } from '../../core/src/index.js'

const read = (rel: string) => JSON.parse(readFileSync(new URL(rel, import.meta.url), 'utf8'))
const pkg = read('../package.json')
const server = read('../../server.json')
const corePkg = read('../../core/package.json')

describe('versions and names line up', () => {
  it('server.json, the npm package and serverInfo share one version', () => {
    expect(pkg.version).toBe(SERVER_VERSION)
    expect(server.version).toBe(SERVER_VERSION)
    const npm = server.packages.find((p: { registryType: string }) => p.registryType === 'npm')
    expect(npm.identifier).toBe(pkg.name)
    expect(npm.version).toBe(pkg.version)
    expect(npm.transport).toEqual({ type: 'stdio' })
    expect(npm.environmentVariables.find((e: { name: string }) => e.name === 'FAS_API_KEY')).toMatchObject({ isSecret: true })
  })

  it('the npm package declares the registry name and the bin', () => {
    expect(pkg.mcpName).toBe(server.name)
    expect(server.name).toBe('com.faslocalize/vietnamese-api')
    expect(pkg.bin).toEqual({ 'faslocalize-mcp': 'dist/index.js' })
    expect(pkg.engines.node).toBe('>=20')
    expect(pkg.license).toBe('MIT')
    expect(pkg.repository.url).toContain('github.com/faslocalize/fas-vietnamese-mcp')
  })

  it('pins the same SDK and zod as the shared tool set', () => {
    expect(pkg.dependencies).toEqual(corePkg.dependencies)
    for (const v of Object.values(pkg.dependencies)) expect(v).toMatch(/^\d+\.\d+\.\d+$/)
  })

  it('the remote entry sends the key as a secret Authorization header', () => {
    const remote = server.remotes[0]
    expect(remote).toMatchObject({ type: 'streamable-http', url: 'https://mcp.faslocalize.com/mcp' })
    expect(remote.headers[0]).toMatchObject({ name: 'Authorization', isSecret: true, value: 'Bearer {fas_api_key}' })
  })
})
