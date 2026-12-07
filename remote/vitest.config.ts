import { fileURLToPath } from 'node:url'
import { defineConfig } from 'vitest/config'

// Caches go to the repo root's node_modules, so only source sits in this folder (the leak scan reads all of it).
const rootCache = (name: string): string => fileURLToPath(new URL(`../../node_modules/${name}/mcp-remote`, import.meta.url))

// One forked worker, one file at a time: the laptop that runs this is short of memory.
export default defineConfig({
  cacheDir: rootCache('.vite'),
  test: {
    include: ['test/**/*.test.ts'],
    environment: 'node',
    pool: 'forks',
    maxWorkers: 1,
    fileParallelism: false,
    testTimeout: 20_000,
    restoreMocks: true,
    fsModuleCachePath: rootCache('.vitest-cache'),
  },
})
