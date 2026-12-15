// "Download my data" ownership (telemetry.ts is Electron-bound, so its wiring is checked in source): an account owns a
// project only through the explicit open (telemetry:projectId) or create flow, never through project:read, which also
// runs as a background refresh after an account switch.
import assert from 'node:assert/strict'
import { readFileSync } from 'node:fs'
import { test } from 'node:test'

const src = readFileSync(new URL('./telemetry.ts', import.meta.url), 'utf8')
const body = (start) => { const i = src.indexOf(start); assert.ok(i >= 0, start); return src.slice(i, src.indexOf('\n}', i) + 2) }

test('background refreshes never register ownership; explicit open and create do', () => {
  assert.doesNotMatch(body('export function noteProjectFiles('), /noteProjectOwner\(/, 'project:read path (refresh polling) registers nothing')
  assert.doesNotMatch(body('export function projectIdFor('), /noteProjectOwner\(|ownership\./, 'lookups register nothing')
  const open = src.slice(src.indexOf("ipcMain.handle('telemetry:projectId'"), src.indexOf("ipcMain.handle('telemetry:recent'"))
  assert.match(open, /noteProjectOwner\(rendererProjectDir\)/, 'the explicit open registers the signed-in account')
  assert.match(open, /inProjects\(rendererProjectDir\)/, 'only projects-folder projects')
  assert.match(body('export function noteProjectCreated('), /noteProjectOwner\(dir\)/)
  assert.match(body('function noteProjectOwner('), /ownership\.opened\(/, 'goes through createProjectOwnership (tested in telemetry.test.mjs)')
  assert.match(src, /signedIn: \(\) => signedInHash\(\)/, 'bound to the account signed in at that moment')
})
