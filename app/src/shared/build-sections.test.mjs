import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { mkdtempSync, rmSync } from 'node:fs'
import { join, dirname } from 'node:path'
import { tmpdir } from 'node:os'
import { fileURLToPath, pathToFileURL } from 'node:url'
const here = dirname(fileURLToPath(import.meta.url)), out = mkdtempSync(join(tmpdir(), 'build-sections-'))
await build({ entryPoints: [join(here, 'build-sections.ts')], bundle: true, platform: 'node', format: 'esm', outfile: join(out, 'm.mjs'), logLevel: 'error' })
const { buildSections, isBuildRequest, programForProgress } = await import(pathToFileURL(join(out, 'm.mjs')).href)
process.on('exit', () => rmSync(out, { recursive: true, force: true }))
const node = (id, kind, studyIds = [], fields = [{ id: 'v', label: 'v', value: 'x', origin: 'reported', state: 'confirmed', evidenceIds: [] }]) => ({ id, kind, title: id, studyIds, fields, evidenceIds: [] })
const state = s => Object.fromEntries(s.map(x => [x.id, x.state]))

test('before anything is saved, reading is the current section', () => {
  const s = buildSections(null, { status: 'running', phase: 'reading' })
  assert.deepEqual(state(s), { reading: 'current', question: 'todo', hypotheses: 'todo', findings: 'todo', checking: 'todo' })
})
test('sections fill in as the program is saved; a recorded gap counts as extracted', () => {
  const program = { studies: [{ id: 's1', title: 'Study 1', type: 'empirical' }], steps: [], nodes: [
    node('bg', 'background'), node('h', 'hypothesis'),
    node('p', 'participants', ['s1']), node('d', 'design', ['s1'], [{ id: 'n', label: 'n', value: null, origin: 'unknown', state: 'missing', evidenceIds: [] }]),
  ] }
  const s = buildSections(program, { status: 'running', phase: 'writing' })
  assert.deepEqual(state(s), { reading: 'done', question: 'done', hypotheses: 'done', findings: 'current', 'study:s1': 'todo', checking: 'todo' })
  assert.deepEqual(s.find(x => x.id === 'study:s1').detail, { done: 2, total: 6 })
})
test('checking is current only in its phase, and everything is done when the build completes', () => {
  const program = { studies: [], steps: [], nodes: [node('bg', 'background'), node('h', 'hypothesis'), node('f', 'finding')] }
  assert.equal(buildSections(program, { status: 'running', phase: 'writing' }).find(x => x.id === 'checking').state, 'todo')
  assert.equal(buildSections(program, { status: 'running', phase: 'checking' }).find(x => x.id === 'checking').state, 'current')
  assert.ok(buildSections(program, { status: 'complete', phase: 'checking' }).every(x => x.state === 'done'))
})
test('the build request is recognised in both languages; other text is not', () => {
  assert.ok(isBuildRequest('Build the study from paper.pdf now with the build skill. ...'))
  assert.ok(isBuildRequest('现在用 build 技能从 paper.pdf 构建研究。...'))
  assert.ok(!isBuildRequest('Please build the study'))
  assert.equal(programForProgress([]), null)
})
test('a partial or malformed checkpoint never throws', () => {
  for (const program of [{ studies: [{ id: 's1' }], nodes: [{ kind: 'design' }, null, 3, { kind: 'background', fields: 'x', studyIds: 'y' }], steps: [null] }, { studies: 'x' }, []]) {
    assert.doesNotThrow(() => buildSections(programForProgress(program), { status: 'running', phase: 'writing' }))
  }
})
