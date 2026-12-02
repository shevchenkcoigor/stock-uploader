// @vitest-environment node
import { mkdtempSync, readFileSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { build } from 'vite'
import { expect, it } from 'vitest'

const COMMITTED = join(import.meta.dirname, '../../src-tauri/resources/portal-inject.js')
const CONFIG = join(import.meta.dirname, '../../vite.portal.config.ts')

it('the committed portal-inject.js is what the sources build to', async () => {
  const out = mkdtempSync(join(tmpdir(), 'portal-inject-'))
  try {
    await build({ configFile: CONFIG, logLevel: 'silent', build: { outDir: out, emptyOutDir: true } })
    const fresh = readFileSync(join(out, 'portal-inject.js'))
    expect(fresh.equals(readFileSync(COMMITTED)), 'portal-inject.js is stale: run `npm run build:portal` and commit it').toBe(true)
  } finally {
    rmSync(out, { recursive: true, force: true })
  }
}, 30_000)
