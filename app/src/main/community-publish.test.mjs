// Publish to community against a stubbed fetch (no network, never the production Hub):
//   node --test src/main/community-publish.test.mjs
// Also runs the real exporter (pack/skills/export/community.py) for the study overview and checks that its ZIP passes
// the Hub contract this module mirrors (CONTRIBUTION.json lists exactly the files, paper named, paths accepted).
import { test } from 'node:test'
import assert from 'node:assert/strict'
import { build } from 'esbuild'
import { createHash } from 'node:crypto'
import { mkdtempSync, mkdirSync, writeFileSync, readFileSync } from 'node:fs'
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

function contribution(files, meta = {}) {
  const payload = Object.fromEntries(Object.entries(files).map(([k, v]) => [k, typeof v === 'string' ? strToU8(v) : v]))
  const m = { schemaVersion: 2, appVersion: 'unknown', baseRevision: null, paperId: null, paper: PAPER, includesPdf: false,
    files: Object.entries(payload).sort().map(([path, data]) => ({ path, bytes: data.length, sha256: sha(data) })), ...meta }
  return zipSync({ 'CONTRIBUTION.json': strToU8(JSON.stringify(m)), ...payload })
}
const overview = () => contribution({ 'program.json': JSON.stringify({ schemaVersion: 2, title: 'Lamp study' }), 'artifacts/report.md': '# Report' })

/** A fetch that answers the three Hub/Blob steps; `over` replaces one step's response. */
function hub(over = {}) {
  const calls = []
  const fetch = async (url, init = {}) => {
    const u = String(url), body = typeof init.body === 'string' ? JSON.parse(init.body) : init.body
    calls.push({ url: u, method: init.method ?? 'GET', headers: init.headers ?? {}, body })
    if (u.endsWith('/api/community/upload-url')) return over.token ?? Response.json({ type: 'blob.generate-client-token', clientToken: 'vercel_blob_client_store123_abc' })
    if (u.startsWith('https://blob.test/')) return over.put ?? Response.json({ url: 'https://store123.private.blob.vercel-storage.com/x', pathname: `community/${USER}/contribution-AbC.zip` })
    if (u.endsWith('/api/community/publish')) return over.publish ?? Response.json({ id: 'c1', prUrl: 'https://github.com/HumanStudy-Hub/HumanStudy-Bench/pull/9', status: 'pr_open' })
    if (u === 'https://sb.test/auth/v1/user') return over.user ?? Response.json({ id: USER, user_metadata: { hub_name: 'Ada Example', hub_affiliation: 'Lab' } })
    throw new TypeError('unexpected ' + u)
  }
  return { calls, deps: { server: 'https://hub.test/', fetch, auth: async () => over.auth === undefined ? AUTH : over.auth, blobApi: 'https://blob.test/api/blob' } }
}
const input = (zip = overview()) => ({ zip, contributor: { name: ' Ada Example ', affiliation: 'Lab' }, publicReviewed: true })

test('success: client-token handshake, private Blob PUT, then publish with the exporter\'s own paper metadata', async () => {
  const { calls, deps } = hub()
  const r = await lib.publishContribution(deps, input())
  assert.deepEqual(r, { ok: true, prUrl: 'https://github.com/HumanStudy-Hub/HumanStudy-Bench/pull/9', id: 'c1' })
  assert.deepEqual(calls.map((c) => c.method + ' ' + c.url.split('?')[0]), ['POST https://hub.test/api/community/upload-url', 'PUT https://blob.test/api/blob/', 'POST https://hub.test/api/community/publish'])
  const [token, put, publish] = calls
  assert.equal(token.headers.authorization, 'Bearer access-token-x')
  assert.deepEqual(token.body, { type: 'blob.generate-client-token', payload: { pathname: `community/${USER}/contribution.zip`, clientPayload: null, multipart: false } })
  assert.equal(new URL(put.url).searchParams.get('pathname'), `community/${USER}/contribution.zip`)
  assert.equal(put.headers.authorization, 'Bearer vercel_blob_client_store123_abc')
  assert.equal(put.headers['x-vercel-blob-store-id'], 'store123')
  assert.equal(put.headers['x-vercel-blob-access'], 'private')
  assert.equal(put.headers['x-api-version'], '12')
  assert.equal(publish.headers.authorization, 'Bearer access-token-x')
  assert.deepEqual(publish.body, {
    blobPathname: `community/${USER}/contribution-AbC.zip`, publicReviewed: true, contributor: { name: 'Ada Example', affiliation: 'Lab' },
    paperMeta: { title: 'Lamp study', firstAuthor: 'A. Example', year: 2026, authors: ['A. Example'] }, slug: 'research-contribution', includesPdf: false,
  })
  // the access token never goes to Blob storage
  assert.ok(!JSON.stringify(put.headers).includes('access-token-x'))
})

test('a Hub error message is returned verbatim', async () => {
  const message = 'You can publish 5 times an hour. Try again later.'
  const { deps } = hub({ publish: Response.json({ error: 'rate_limited', message }, { status: 429 }) })
  assert.deepEqual(await lib.publishContribution(deps, input()), { ok: false, code: 'hub', message })
})

test('not signed in: nothing is uploaded', async () => {
  const { calls, deps } = hub({ auth: null })
  assert.deepEqual(await lib.publishContribution(deps, input()), { ok: false, code: 'not-signed-in' })
  assert.equal(calls.length, 0)
  const expired = hub({ token: Response.json({ error: 'not_signed_in', message: 'Your sign-in has expired. Sign in again and retry.' }, { status: 401 }) })
  assert.deepEqual(await lib.publishContribution(expired.deps, input()), { ok: false, code: 'not-signed-in', message: 'Your sign-in has expired. Sign in again and retry.' })
})

test('upload refused by the Hub, or by Blob storage: nothing is published', async () => {
  const refused = hub({ token: Response.json({ error: 'upload_refused', message: 'Upload the zip under community/x/.' }, { status: 400 }) })
  assert.deepEqual(await lib.publishContribution(refused.deps, input()), { ok: false, code: 'upload', message: 'Upload the zip under community/x/.' })
  assert.equal(refused.calls.length, 1)
  const blob = hub({ put: Response.json({ error: { code: 'forbidden', message: 'Access denied' } }, { status: 403 }) })
  assert.deepEqual(await lib.publishContribution(blob.deps, input()), { ok: false, code: 'upload', message: 'Access denied' })
  assert.ok(!blob.calls.some((c) => c.url.endsWith('/publish')))
  const offline = hub()
  offline.deps.fetch = async () => { throw new TypeError('fetch failed') }
  assert.deepEqual(await lib.publishContribution(offline.deps, input()), { ok: false, code: 'offline' })
})

test('local refusals before any request: review, name, Hub path rules, experiment drafts, manifest', async () => {
  const { calls, deps } = hub()
  assert.equal((await lib.publishContribution(deps, { ...input(), publicReviewed: false })).code, 'not-reviewed')
  assert.equal((await lib.publishContribution(deps, { ...input(), contributor: { name: '  ' } })).code, 'no-name')
  const trial = contribution({ 'program.json': '{}', 'artifacts/simulations/run-1/results.html': '<p>x</p>', 'artifacts/simulations/run-1/report.md': '# r' })
  assert.deepEqual(await lib.publishContribution(deps, input(trial)), { ok: false, code: 'refused-files', files: ['artifacts/simulations/run-1/results.html'] })
  const pair = (study, held) => contribution({ 'program.json': '{}', 'protocol.json': JSON.stringify({ distribution: { held } }), 'study.json': JSON.stringify(study), 'sources/SOURCE.json': '{}' }, { kind: 'protocol' })
  assert.equal((await lib.publishContribution(deps, input(pair({ quality: 'draft' }, { h1: { source: 'x' } })))).code, 'experiment-held')
  assert.equal((await lib.publishContribution(deps, input(pair({ quality: 'high_fidelity' }, {})))).code, 'experiment-library')
  const forged = zipSync({ 'CONTRIBUTION.json': strToU8(JSON.stringify({ paper: PAPER, files: [] })), 'program.json': strToU8('{}') })
  assert.equal((await lib.publishContribution(deps, input(forged))).code, 'failed')
  const noPaper = contribution({ 'program.json': '{}' }, { paper: { title: 'T', firstAuthor: '', year: 2026 } })
  assert.equal((await lib.publishContribution(deps, input(noPaper))).code, 'no-paper')
  assert.equal(calls.length, 0)
})

test('profile prefill reads the Hub account name; signed out says so', async () => {
  const { deps } = hub()
  assert.deepEqual(await lib.publishProfile(deps), { signedIn: true, name: 'Ada Example', affiliation: 'Lab' })
  assert.deepEqual(await lib.publishProfile(hub({ auth: null }).deps), { signedIn: false, name: '', affiliation: '' })
  assert.deepEqual(await lib.publishProfile(hub({ user: new Response('', { status: 500 }) }).deps), { signedIn: true, name: '', affiliation: '' })
})

test('the shared path rules match the Hub: reports from AI trials only, private parts never, PDFs never', () => {
  assert.deepEqual(shared.communityRefusedFiles(['CONTRIBUTION.json', 'program.json', 'artifacts/report.md', 'artifacts/simulations/r/report.md', 'artifacts/simulations/r/summary.json', 'artifacts/private/x.md', 'artifacts/a.pdf', 'notes.md']),
    ['artifacts/simulations/r/summary.json', 'artifacts/private/x.md', 'artifacts/a.pdf', 'notes.md'])
  assert.deepEqual(shared.communityRefusedFiles(['CONTRIBUTION.json', 'program.json', 'protocol.json', 'study.json', 'sources/SOURCE.json', 'sources/open/s.txt', 'package/x/a.py']), ['package/x/a.py'])
})

const python = spawnSync('python3', ['--version']).status === 0
test('the real exporter\'s study-overview ZIP passes the Hub contract unchanged', { skip: !python && 'no python' }, () => {
  const script = join(here, '../../../pack/skills/export/community.py')
  const root = mkdtempSync(join(tmpdir(), 'publish-export-'))
  const write = (rel, text) => { mkdirSync(dirname(join(root, rel)), { recursive: true }); writeFileSync(join(root, rel), text) }
  write('program.json', JSON.stringify({ schemaVersion: 2, id: 'lamp', title: 'Lamp study', intent: 'reconstruct',
    source: { title: 'Lamp study', authors: 'A. Example', year: 2026 }, studies: [], nodes: [], steps: [], relations: [], evidence: [], issues: [] }))
  write('artifacts/report.md', '# Analysis\nThe AI participants preferred the brighter lamp.')
  const zipPath = join(mkdtempSync(join(tmpdir(), 'publish-out-')), 'share.zip')
  const r = spawnSync('python3', [script, '--layer', 'overview', '--results', 'artifacts/report.md', '--output', zipPath], { cwd: root, encoding: 'utf8' })
  assert.equal(r.status, 0, r.stderr)
  const read = lib.readContribution(new Uint8Array(readFileSync(zipPath)))
  assert.ok(!('ok' in read), JSON.stringify(read))
  assert.deepEqual(read.files.sort(), ['CONTRIBUTION.json', 'artifacts/report.md', 'program.json'])
  assert.deepEqual(read.meta.paper, { title: 'Lamp study', firstAuthor: 'A. Example', year: 2026, authors: ['A. Example'] })
})
