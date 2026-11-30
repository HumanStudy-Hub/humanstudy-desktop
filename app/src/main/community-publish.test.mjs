// Publish to community against a stubbed fetch (no network, never a real Hub):
//   node --test src/main/community-publish.test.mjs
// Also runs the real exporter (pack/skills/export/community.py): its community ZIP passes the Hub contract this
// module mirrors, AI-trial pages stay on this computer, and a notebook with a credential is refused.
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync, existsSync, readdirSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { spawnSync } from 'node:child_process'
import { zipSync, strToU8 } from 'fflate'

const here = dirname(fileURLToPath(import.meta.url))
const out = mkdtempSync(join(tmpdir(), 'publish-test-'))
await build({ entryPoints: [join(here, 'community-publish.ts'), join(here, '../shared/community-publish.ts')], bundle: true, platform: 'node', format: 'esm', target: 'node20', outdir: out, logLevel: 'error' })
const lib = await import(pathToFileURL(join(out, 'main', 'community-publish.js')).href)
const shared = await import(pathToFileURL(join(out, 'shared', 'community-publish.js')).href)

const sha = (b) => createHash('sha256').update(b).digest('hex')
const USER = '11111111-2222-3333-4444-555555555555'
const AUTH = { supabaseUrl: 'https://sb.test', supabaseKey: 'pk', accessToken: 'access-token-x', userId: USER }
const PAPER = { title: 'Lamp study', authors: ['A. Example'], firstAuthor: 'A. Example', year: 2026, doi: null }
const PR = 'https://github.com/HumanStudy-Hub/HumanStudy-Bench/pull/9'

function contribution(files, meta = {}) {
  const payload = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === 'string' ? strToU8(v) : v]))
  const m = { schemaVersion: 2, appVersion: 'unknown', baseRevision: null, paperId: null, paper: PAPER, includesPdf: false,
    files: Object.entries(payload).sort().map(([path, data]) => ({ path, bytes: data.length, sha256: sha(data) })), ...meta }
  return zipSync({ 'CONTRIBUTION.json': strToU8(JSON.stringify(m)), ...payload })
}
const overview = (report = '# Report') => contribution({ 'program.json': JSON.stringify({ schemaVersion: 2, title: 'Lamp study' }), 'artifacts/report.md': report })

/** A valid paired draft in the Hub's shape (lib/community-paired.ts), with `edit` applied to its documents. */
function paired(edit = (d) => d) {
  const survey = 'Would you choose the brighter lamp?'
  const d = edit({
    protocol: { schema_version: '1', id: 'lamp', arms: [{ id: 'main' }], distribution: { format: 'hsenv-projection/1', strict: true, placeholder: '░', held: {} },
      meta: { sources: { survey: { file: 'sources/open/survey.txt', distribution: { tier: 'hosted', sha256: sha(survey), licence: 'CC0-1.0', attribution: 'A. Example' } } } } },
    study: { schema_version: '1', id: 'lamp', title: 'Lamp study', authors: ['A. Example'], year: 2026, version: '1.0.0', quality: 'draft', protocol: { path: 'protocol.json', schema_version: '1', sha256: 'a'.repeat(64) } },
    program: { schemaVersion: 2, source: { title: 'Lamp study', authors: 'A. Example', year: 2026 }, evidence: [], extensions: { scholarly: { profile: 'scholarly-v1', protocol: { id: 'lamp', path: 'protocol.json' } } } },
    sources: true,
  })
  const protocolBytes = JSON.stringify(d.protocol)
  d.program.extensions.scholarly.protocol.sha256 ??= sha(protocolBytes)
  const files = { 'program.json': JSON.stringify(d.program), 'protocol.json': protocolBytes, 'study.json': JSON.stringify(d.study), 'sources/open/survey.txt': survey }
  if (d.sources) files['sources/SOURCE.json'] = JSON.stringify({ schemaVersion: 1, files: [{ path: 'sources/open/survey.txt', bytes: survey.length, sha256: sha(survey), license: 'CC0-1.0' }] })
  return contribution(files, { kind: 'protocol' })
}

/** A fetch that answers the Hub and Blob steps; `over` replaces one step's response (a function may throw). */
function hub(over = {}) {
  const calls = []
  const answer = (v) => (typeof v === 'function' ? v() : v)
  const fetch = async (url, init = {}) => {
    const u = String(url), body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body
    calls.push({ url: u, method: init.method ?? 'GET', headers: init.headers ?? {}, body })
    if (u.endsWith('/api/community/upload-url')) return answer(over.token) ?? Response.json({ type: 'blob.generate-client-token', clientToken: 'vercel_blob_client_store123_abc' })
    if (u.startsWith('https://blob.test/')) return answer(over.put) ?? Response.json({ pathname: `community/${USER}/contribution-AbC.zip` })
    if (u.endsWith('/api/community/publish')) return answer(over.publish) ?? Response.json({ id: 'c1', prUrl: PR, status: 'pr_open' })
    if (u.endsWith('/api/community/mine')) return answer(over.mine) ?? Response.json({ contributions: [] })
    if (u === 'https://sb.test/auth/v1/user') return answer(over.user) ?? Response.json({ id: USER, user_metadata: { hub_name: 'Ada Example', hub_affiliation: 'Lab' } })
    throw new TypeError('unexpected ' + u)
  }
  return { calls, deps: { server: 'https://hub.test/', fetch, auth: async () => (over.auth === undefined ? AUTH : over.auth), blobApi: 'https://blob.test/api/blob', now: () => Date.parse('2026-11-29T10:00:00Z') } }
}
const input = (zip = overview()) => ({ zip, sha256: sha(zip), contributor: { name: ' Ada Example ', affiliation: 'Lab' }, publicReviewed: true })
/** Sessions whose exporter writes whatever `state.zip()` returns now. */
function sessions(over = {}, state = { zip: () => overview(), keptLocal: [] }) {
  const h = hub(over), tracked = []
  const s = lib.publishSessions({ ...h.deps, root: mkdtempSync(join(tmpdir(), 'publish-root-')),
    build: async (_dir, _opts, target) => { writeFileSync(target, state.zip()); return { keptLocal: state.keptLocal } },
    track: (type, metadata) => tracked.push([type, metadata]) })
  return { ...h, s, tracked, state }
}
const confirm = { publicReviewed: true, contributor: { name: 'Ada Example', affiliation: 'Lab' } }

test('success: the prepared ZIP is uploaded through the client-token handshake and published with the exporter\'s paper', async () => {
  const { calls, s, tracked } = sessions({}, { zip: () => overview(), keptLocal: ['artifacts/simulations/r/results.html'] })
  const p = await s.prepare('/study', { layer: 'overview', results: ['artifacts/simulations/r'] })
  assert.equal(p.ok, true)
  assert.deepEqual(p.files, ['CONTRIBUTION.json', 'artifacts/report.md', 'program.json'])
  assert.deepEqual(p.keptLocal, ['artifacts/simulations/r/results.html'])
  const r = await s.submit(p.token, confirm)
  assert.deepEqual(r, { ok: true, prUrl: PR, id: 'c1' })
  assert.deepEqual(calls.map((c) => c.method + ' ' + c.url.split('?')[0]), ['POST https://hub.test/api/community/upload-url', 'PUT https://blob.test/api/blob/', 'POST https://hub.test/api/community/publish'])
  const [token, put, publish] = calls
  assert.deepEqual(token.body, { type: 'blob.generate-client-token', payload: { pathname: `community/${USER}/contribution.zip`, clientPayload: null, multipart: false } })
  assert.equal(put.headers['x-vercel-blob-store-id'], 'store123')
  assert.equal(put.headers['x-vercel-blob-access'], 'private')
  assert.ok(!JSON.stringify(put.headers).includes('access-token-x'), 'the account token never goes to Blob storage')
  const { slug, ...rest } = publish.body
  assert.match(slug, /^research-contribution-[a-f0-9]{16}$/, 'a slug unique to this confirmation')
  assert.deepEqual(rest, {
    blobPathname: `community/${USER}/contribution-AbC.zip`, publicReviewed: true, contributor: { name: 'Ada Example', affiliation: 'Lab' },
    paperMeta: { title: 'Lamp study', firstAuthor: 'A. Example', year: 2026, authors: ['A. Example'] }, includesPdf: false,
  })
  assert.deepEqual(tracked.map(([t]) => t), ['project.publish_started', 'project.published'])
  assert.ok(!JSON.stringify(tracked).includes('Ada'), 'usage events carry no names')
  // a cleared affiliation is not sent
  const again = sessions()
  const q = await again.s.prepare('/study', { layer: 'overview', results: [] })
  await again.s.submit(q.token, { publicReviewed: true, contributor: { name: 'Ada', affiliation: '  ' } })
  assert.deepEqual(again.calls.at(-1).body.contributor, { name: 'Ada' })
})

test('Hub messages are shown verbatim; Blob and gateway bodies are not', async () => {
  const message = 'You can publish 5 times an hour. Try again later.'
  assert.deepEqual(await lib.publishContribution(hub({ publish: Response.json({ error: 'rate_limited', message }, { status: 429 }) }).deps, input()), { ok: false, code: 'hub', message })
  const blob = await lib.publishContribution(hub({ put: Response.json({ error: { code: 'forbidden', message: 'Access denied for store abc' } }, { status: 403 }) }).deps, input())
  assert.deepEqual(blob, { ok: false, code: 'upload', detail: 'storage 403' })
  const odd = await lib.publishContribution(hub({ publish: Response.json({ message: 'raw upstream text' }, { status: 400 }) }).deps, input())
  assert.deepEqual(odd, { ok: false, code: 'hub', detail: 'hub 400' })
})

test('not signed in, or the upload refused: nothing is published', async () => {
  const signedOut = hub({ auth: null })
  assert.deepEqual(await lib.publishContribution(signedOut.deps, input()), { ok: false, code: 'not-signed-in' })
  assert.equal(signedOut.calls.length, 0)
  const refused = hub({ token: Response.json({ error: 'upload_refused', message: 'Upload the zip under community/x/.' }, { status: 400 }) })
  assert.deepEqual(await lib.publishContribution(refused.deps, input()), { ok: false, code: 'upload', message: 'Upload the zip under community/x/.' })
  assert.equal(refused.calls.length, 1)
})

test('publicReviewed must be exactly true', async () => {
  for (const v of ['true', 1, {}, undefined]) assert.equal((await lib.publishContribution(hub().deps, { ...input(), publicReviewed: v })).code, 'not-reviewed')
  const { s, calls } = sessions()
  const p = await s.prepare('/study', { layer: 'overview', results: [] })
  assert.equal((await s.submit(p.token, { ...confirm, publicReviewed: 'true' })).code, 'not-reviewed')
  assert.equal(calls.length, 0)
})

test('confirmation binds to the exact bytes: a changed project or ZIP asks again', async () => {
  const state = { zip: () => overview('# Report v1'), keptLocal: [] }
  const { s, calls } = sessions({}, state)
  const p = await s.prepare('/study', { layer: 'overview', results: [] })
  state.zip = () => overview('# Report v2, edited after review')
  assert.equal((await s.submit(p.token, confirm)).code, 'changed')
  assert.equal((await s.submit(p.token, confirm)).code, 'unknown-token', 'the old confirmation is gone')
  assert.equal(calls.length, 0)
  const zip = overview()
  assert.equal((await lib.publishContribution(hub().deps, { ...input(zip), sha256: sha(overview('other')) })).code, 'changed')
})

test('a lost publish answer counts as a success only for this confirmation\'s own submission', async () => {
  // /api/community/mine rows: `slugOf()` reads the slug this confirmation sent.
  const row = (slug, createdAt = '2026-11-29T10:00:30Z', id = 'c7') => ({ id, slug, prUrl: PR, createdAt })
  let rows = () => []
  const h = sessions({ publish: () => { throw new TypeError('socket hang up') }, mine: () => Response.json({ contributions: rows() }) })
  const slugOf = () => h.calls.find((c) => c.url.endsWith('/publish')).body.slug
  rows = () => [row(slugOf())]
  const p = await h.s.prepare('/study', { layer: 'overview', results: [] })
  assert.deepEqual(await h.s.submit(p.token, confirm), { ok: true, prUrl: PR, id: 'c7', recovered: true })

  // Another publish a moment earlier (a different slug), or the same slug before this request: never a success.
  let mine = []
  const lost = sessions({ publish: new Response('gateway timeout', { status: 504 }), mine: () => Response.json({ contributions: mine }) })
  const q = await lost.s.prepare('/study', { layer: 'overview', results: [] })
  mine = [row('research-contribution-0123456789abcdef', '2026-11-29T10:00:20Z', 'other')]
  assert.equal((await lost.s.submit(q.token, confirm)).code, 'maybe-submitted')
  const sent = lost.calls.find((c) => c.url.endsWith('/publish')).body.slug
  mine = [row(sent, '2026-11-29T09:00:00Z', 'stale')]
  assert.equal((await lost.s.lookup(q.token)).code, 'maybe-submitted')
  const before = lost.calls.length
  assert.equal((await lost.s.submit(q.token, confirm)).code, 'maybe-submitted', 'no blind retry; the confirmation stays')
  assert.equal(lost.calls.length, before)
  mine = [row(sent)]
  assert.deepEqual(await lost.s.lookup(q.token), { ok: true, prUrl: PR, id: 'c7', recovered: true })
  // Without a confirmation slug (a direct call), a lost answer is never reported as a success.
  const direct = hub({ publish: () => { throw new TypeError('reset') }, mine: Response.json({ contributions: [row('research-contribution')] }) })
  assert.equal((await lib.publishContribution(direct.deps, input())).code, 'maybe-submitted')
})

test('preflight mirrors the Hub before any request', async () => {
  const code = (zip) => { const r = lib.readContribution(zip); return 'ok' in r ? r.code : 'pass' }
  // Notebooks and Office documents are never uploaded (their text cannot be fully scanned), split token or not.
  const nb = JSON.stringify({ cells: [{ cell_type: 'code', source: [], outputs: [{ text: ['sk-or-v1-abcd', 'efghijklmnopqrstuvwxyz'] }] }] })
  assert.equal(code(contribution({ 'program.json': '{}', 'artifacts/analysis.ipynb': nb })), 'refused-files')
  assert.equal(code(contribution({ 'program.json': '{}', 'artifacts/notes.docx': 'PK\u0003\u0004 ghp_abcdefghijklmnopqrstuvwx' })), 'refused-files')
  assert.equal(code(contribution({ 'program.json': '{}', 'artifacts/notes.md': 'token ghp_abcdefghijklmnopqrstuvwx' })), 'private-content')
  assert.equal(code(contribution({ 'program.json': '{}', 'artifacts/out.json': JSON.stringify({ log: 'saved to /Users/ada/study/out.csv' }) })), 'private-content')
  assert.equal(code(contribution({ 'program.json': '{}', 'artifacts/Report.md': 'a', 'artifacts/report.md': 'b' })), 'invalid')
  const dup = zipSync({ 'CONTRIBUTION.json': strToU8(JSON.stringify({ paper: PAPER, files: [{ path: 'program.json', bytes: 2, sha256: sha('{}') }, { path: 'program.json', bytes: 2, sha256: sha('{}') }] })), 'program.json': strToU8('{}'), 'artifacts/a.md': strToU8('{}') })
  assert.equal(code(dup), 'invalid')
  assert.equal(code(contribution({ 'program.json': '{}', 'artifacts/simulations/r/results.html': 'x' })), 'refused-files')
  assert.equal(code(contribution({ 'program.json': '{}' }, { paper: { title: 'T', firstAuthor: '', year: 2026 } })), 'no-paper')
  assert.equal(code(paired()), 'pass')
  assert.equal(code(paired((d) => ({ ...d, sources: false }))), 'invalid')
  const byline = lib.readContribution(paired((d) => { d.program.source.authors = 'B. Other'; return d }))
  assert.equal(byline.code, 'invalid')
  assert.match(byline.detail, /differs between the study overview and the study card/)
  assert.equal(code(paired((d) => { d.protocol.distribution.held = { h: { source: 'survey' } }; return d })), 'experiment-held')
  assert.equal(code(paired((d) => { d.study.quality = 'high_fidelity'; return d })), 'experiment-library')
  const { calls } = hub()
  assert.equal(calls.length, 0)
})

test('profile prefill reads the Hub account; the shared path rules match the Hub', async () => {
  assert.deepEqual(await lib.publishProfile(hub().deps), { signedIn: true, name: 'Ada Example', affiliation: 'Lab' })
  assert.deepEqual(await lib.publishProfile(hub({ auth: null }).deps), { signedIn: false, name: '', affiliation: '' })
  assert.deepEqual(shared.communityRefusedFiles(['CONTRIBUTION.json', 'program.json', 'artifacts/report.md', 'artifacts/simulations/r/report.md', 'artifacts/simulations/r/summary.json', 'artifacts/private/x.md', 'artifacts/a.pdf', 'notes.md']),
    ['artifacts/simulations/r/summary.json', 'artifacts/private/x.md', 'artifacts/a.pdf', 'notes.md'])
})

test('leftover prepared ZIPs are removed at startup', async () => {
  const root = mkdtempSync(join(tmpdir(), 'publish-left-'))
  mkdirSync(join(root, 'x')); writeFileSync(join(root, 'x', 'contribution.zip'), 'z')
  await lib.cleanupPublishRoot(root)
  assert.equal(existsSync(root), false)
})

const python = spawnSync('python3', ['--version']).status === 0
const script = join(here, '../../../pack/skills/export/community.py')
function project(extra = {}) {
  const root = mkdtempSync(join(tmpdir(), 'publish-export-'))
  const write = (rel, text) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text) }
  write('program.json', JSON.stringify({ schemaVersion: 2, id: 'lamp', title: 'Lamp study', intent: 'reconstruct',
    source: { title: 'Lamp study', authors: 'A. Example', year: 2026 }, studies: [], nodes: [], steps: [], relations: [], evidence: [], issues: [] }))
  write('artifacts/simulations/run-1/results.html', '<h1>AI trial</h1><p>62% brighter.</p>')
  write('artifacts/simulations/run-1/report.md', '# Trial report\nThe AI participants preferred the brighter lamp.')
  for (const [rel, text] of Object.entries(extra)) write(rel, text)
  return root
}
const exportZip = (root, args) => {
  const zipPath = join(mkdtempSync(join(tmpdir(), 'publish-out-')), 'share.zip')
  const r = spawnSync('python3', [script, '--layer', 'overview', ...args, '--output', zipPath], { cwd: root, encoding: 'utf8' })
  return { r, zipPath }
}

test('the real exporter: community mode keeps AI-trial pages local and its ZIP passes the Hub contract', { skip: !python && 'no python' }, () => {
  const { r, zipPath } = exportZip(project(), ['--results', 'artifacts/simulations/run-1', '--community'])
  assert.equal(r.status, 0, r.stderr)
  assert.deepEqual(JSON.parse(r.stdout.trim().split('\n').at(-1)).keptLocal, ['artifacts/simulations/run-1/results.html'])
  const read = lib.readContribution(new Uint8Array(readFileSync(zipPath)))
  assert.ok(!('ok' in read), JSON.stringify(read))
  assert.deepEqual(read.files.sort(), ['CONTRIBUTION.json', 'artifacts/simulations/run-1/report.md', 'program.json'])
  assert.deepEqual(read.meta.paper, { title: 'Lamp study', firstAuthor: 'A. Example', year: 2026, authors: ['A. Example'] })
  // Save (no --community) is unchanged: the trial page is in the file
  const save = exportZip(project(), ['--results', 'artifacts/simulations/run-1'])
  assert.equal(save.r.status, 0, save.r.stderr)
  assert.ok(JSON.parse(save.r.stdout.trim().split('\n').at(-1)).publicFiles.includes('artifacts/simulations/run-1/results.html'))
})

test('the real exporter: publish mode keeps notebooks and Office files local; Save is unchanged', { skip: !python && 'no python' }, () => {
  const nb = JSON.stringify({ cells: [{ cell_type: 'code', source: ['x = 1'], outputs: [{ text: ['ghp_abcdefghij', 'klmnopqrstuvwx'] }] }], nbformat: 4 })
  const files = { 'artifacts/analysis.ipynb': nb, 'artifacts/notes.docx': 'not really a docx', 'artifacts/figure.png': 'png' }
  const ids = ['--results', 'artifacts/analysis.ipynb', '--results', 'artifacts/notes.docx', '--results', 'artifacts/figure.png']
  const pub = exportZip(project(files), [...ids, '--community'])
  assert.equal(pub.r.status, 0, pub.r.stderr)
  const outp = JSON.parse(pub.r.stdout.trim().split('\n').at(-1))
  assert.deepEqual(outp.keptLocal, ['artifacts/analysis.ipynb', 'artifacts/notes.docx'])
  assert.deepEqual(outp.publicFiles, ['CONTRIBUTION.json', 'artifacts/figure.png', 'program.json'])
  assert.ok(!('ok' in lib.readContribution(new Uint8Array(readFileSync(pub.zipPath)))))
  // Save: as before this change, the notebook goes in, and there is no keptLocal
  const save = exportZip(project(files), ['--results', 'artifacts/analysis.ipynb'])
  assert.equal(save.r.status, 0, save.r.stderr)
  const outs = JSON.parse(save.r.stdout.trim().split('\n').at(-1))
  assert.deepEqual(outs.publicFiles, ['CONTRIBUTION.json', 'artifacts/analysis.ipynb', 'program.json'])
  assert.equal('keptLocal' in outs, false)
})

test('publish preflight also refuses Google API keys, AWS key ids and private keys', () => {
  const g = 'AIza' + 'Sy' + 'A'.repeat(33)
  for (const v of [`key: ${g}`, 'AKIA' + 'ABCDEFGHIJKLMNOP', '-----BEGIN RSA PRIVATE KEY-----\nabc', 'sk-ant-' + 'a'.repeat(20)])
    assert.equal(lib.publicTextProblem(v), 'a credential-like value', v.slice(0, 12))
  assert.equal(lib.publicTextProblem('An ordinary report about AIza-like strings.'), null)
})

test('the real exporter: a result kept entirely on this computer is not named in the manifest', { skip: !python && 'no python' }, () => {
  const files = { 'artifacts/participant-jane-doe.ipynb': JSON.stringify({ cells: [], nbformat: 4 }), 'artifacts/figure.png': 'png' }
  const pub = exportZip(project(files), ['--results', 'artifacts/participant-jane-doe.ipynb', '--results', 'artifacts/figure.png', '--community'])
  assert.equal(pub.r.status, 0, pub.r.stderr)
  const manifest = lib.readContribution(new Uint8Array(readFileSync(pub.zipPath)))
  assert.ok(!JSON.stringify(manifest).includes('jane-doe'), 'the kept-local name never reaches CONTRIBUTION.json')
})

test('the real exporter: a checked experiment with only open sources passes the full paired preflight', { skip: !python && 'no python' }, () => {
  const engine = join(here, '../../../pack/runtime/hsenv')
  const canonical = (raw) => spawnSync('python3', ['-c', 'import json,sys;sys.path.insert(0,sys.argv[1]);from hsenv.schema_check import canonical_sha256;print(canonical_sha256(json.loads(sys.argv[2])))', engine, raw], { encoding: 'utf8' }).stdout.trim()
  const OPEN = 'Would you choose the brighter lamp?'
  const protocol = { schema_version: '1', id: 'lamp', meta: { citation: 'Example (2026)', title: 'Lamp study', licence: { survey: 'CC0-1.0' }, sample: { n: 1 }, sources: { survey: { file: 'sources/open/survey.txt' } } },
    arms: [{ id: 'main', runnable: true, n_paper: 1, cite: { label: 'reported', source: 'survey', page: 1 } }],
    stages: { q: { content: [{ id: 'prompt', text: OPEN, cite: { label: 'verbatim', source: 'survey', page: 1 } }] } },
    flow: { stage: 'q' }, units: {}, exclusions: [], analysis: { targets: [], effects: [], unsupported: [] }, keyed: { answers: {} } }
  const raw = JSON.stringify(protocol)
  const root = project({
    'protocol.json': raw,
    'study.json': JSON.stringify({ schema_version: '1', id: 'lamp', title: 'Lamp study', authors: ['A. Example'], year: 2026, version: '1.0.0', quality: 'high_fidelity',
      licence: { paper: 'CC0-1.0', materials: 'CC0-1.0' }, protocol: { path: 'protocol.json', sha256: canonical(raw), schema_version: '1' } }),
    'program.json': JSON.stringify({ schemaVersion: 2, id: 'lamp', title: 'Lamp study', intent: 'reconstruct', source: { title: 'Lamp study', authors: 'A. Example', year: 2026, filename: 'sources/open/survey.txt' },
      studies: [{ id: 'main', title: 'Lamp preference', type: 'empirical' }], nodes: [], steps: [], relations: [],
      evidence: [{ id: 'e1', path: 'sources/open/survey.txt', locator: { page: 1 }, quote: OPEN, verification: 'verified' }], issues: [],
      extensions: { scholarly: { profile: 'scholarly-v1', protocol: { path: 'protocol.json', id: 'lamp', sha256: sha(raw) } } } }),
    'sources/open/survey.txt': OPEN,
    'sources/SOURCE.json': JSON.stringify({ files: [{ path: 'sources/open/survey.txt', sha256: sha(OPEN), license: 'CC0-1.0', attribution: 'A. Example', url: 'https://example.org/survey' }] }),
  })
  const zipPath = join(mkdtempSync(join(tmpdir(), 'publish-out-')), 'share.zip')
  const r = spawnSync('python3', [script, '--layer', 'experiment', '--community', '--results', 'artifacts/simulations/run-1', '--checks-passed', sha(raw), '--output', zipPath], { cwd: root, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const read = lib.readContribution(new Uint8Array(readFileSync(zipPath)))
  assert.ok(!('ok' in read), JSON.stringify(read))
  assert.deepEqual(read.files.sort(), ['CONTRIBUTION.json', 'artifacts/simulations/run-1/report.md', 'program.json', 'protocol.json', 'sources/SOURCE.json', 'sources/open/survey.txt', 'study.json'])
})
