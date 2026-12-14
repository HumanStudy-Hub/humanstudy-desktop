// Imports never come from the app's private stores (another account's research data, keys, settings).
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { mkdtempSync, mkdirSync, writeFileSync, symlinkSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = mkdtempSync(join(tmpdir(), 'import-guard-'))
try {
  await build({ entryPoints: [join(dirname(fileURLToPath(import.meta.url)), 'import-guard.ts')], bundle: true, platform: 'node', format: 'esm', outfile: join(root, 'g.mjs'), logLevel: 'error' })
  const { insidePrivateStore } = await import(pathToFileURL(join(root, 'g.mjs')))
  const userData = join(root, 'HumanStudy Hub')
  mkdirSync(join(userData, 'research-v1'), { recursive: true })
  writeFileSync(join(userData, 'telemetry-recent.json'), '[]')
  writeFileSync(join(userData, 'research-v1', 'x.json'), '{}')
  const outside = join(root, 'paper.pdf'); writeFileSync(outside, '%PDF')
  symlinkSync(join(userData, 'telemetry-recent.json'), join(root, 'innocent.pdf'))
  const stores = [userData]
  assert.equal(insidePrivateStore(join(userData, 'telemetry-recent.json'), stores), true)
  assert.equal(insidePrivateStore(join(userData, 'research-v1', 'x.json'), stores), true)
  assert.equal(insidePrivateStore(join(root, 'innocent.pdf'), stores), true, 'a link into app data is refused')
  assert.equal(insidePrivateStore(outside, stores), false)
  assert.equal(insidePrivateStore(join(root, 'HumanStudy Hub2-x.pdf'), stores), false, 'a sibling name is not inside')
  assert.equal(insidePrivateStore(join(userData.toUpperCase(), 'TELEMETRY-RECENT.JSON'), stores, 'darwin'), true, 'case-insensitive on macOS')
  assert.equal(insidePrivateStore(outside, ['', undefined].filter(Boolean)), false)
  console.log('import guard ok')
} finally { rmSync(root, { recursive: true, force: true }) }
