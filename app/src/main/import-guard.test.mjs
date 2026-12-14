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
  // Cloud app: browser uploads are staged in userData/uploads; that folder only is allowed.
  mkdirSync(join(userData, 'uploads', 'u1'), { recursive: true })
  writeFileSync(join(userData, 'uploads', 'u1', 'paper.pdf'), '%PDF')
  const allow = [join(userData, 'uploads')]
  assert.equal(insidePrivateStore(join(userData, 'uploads', 'u1', 'paper.pdf'), stores, process.platform, allow), false, 'a staged upload is allowed')
  assert.equal(insidePrivateStore(join(userData, 'telemetry-recent.json'), stores, process.platform, allow), true, 'the rest of app data is not')
  symlinkSync(join(userData, 'telemetry-recent.json'), join(userData, 'uploads', 'u1', 'sneaky.pdf'))
  assert.equal(insidePrivateStore(join(userData, 'uploads', 'u1', 'sneaky.pdf'), stores, process.platform, allow), true, 'a link out of uploads is followed and refused')
  assert.equal(insidePrivateStore(join(userData, 'uploads', 'u1', 'paper.pdf'), stores), true, 'desktop (no allow list): refused')
  console.log('import guard ok')
} finally { rmSync(root, { recursive: true, force: true }) }
