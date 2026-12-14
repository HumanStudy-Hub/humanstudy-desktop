// Account smoke test against a stubbed fetch (no network, no real credentials):
//   node src/main/account.test.mjs
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { mkdtempSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const out = mkdtempSync(join(tmpdir(), 'account-test-'))
await build({
  entryPoints: [join(here, 'account-core.ts'), join(here, 'kernel', 'opencode.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outdir: out,
  logLevel: 'error',
})
const { createAccount } = await import(pathToFileURL(join(out, 'account-core.js')).href)
const oc = await import(pathToFileURL(join(out, 'kernel', 'opencode.js')).href)

const SERVER = 'https://hub.test'
const SB = 'https://sb.test'
let clock = 1_000_000_000_000
const calls = []
let refreshOk = true
let holdRefresh
let holdLogout
let invited = false
let keyOffline = false
let holdKey
const json = (status, body) => new Response(JSON.stringify(body), { status, headers: { 'content-type': 'application/json' } })
const stubFetch = async (url, init = {}) => {
  const u = String(url)
  const h = init.headers ?? {}
  const body = init.body ? JSON.parse(init.body) : undefined
  calls.push({ url: u, method: init.method ?? 'GET', headers: h, body })
  if (u === `${SERVER}/api/desktop/config`)
    return json(200, { supabaseUrl: SB + '/', supabaseKey: 'anon-key', defaultModel: 'anthropic/claude-haiku-5.5', models: ['anthropic/claude-haiku-5.5', 'deepseek/deepseek-chat'] })
  if (u.startsWith(SB)) assert.equal(h.apikey, 'anon-key')
  if (u === `${SB}/auth/v1/token?grant_type=password`) {
    if (body.password !== 'pw') return json(400, { error: 'invalid_grant', error_description: 'Invalid login credentials' })
    return json(200, { access_token: 'AT1', refresh_token: 'RT1', expires_in: 3600, user: { email: body.email } })
  }
  if (u === `${SB}/auth/v1/token?grant_type=refresh_token`) {
    assert.ok(['RT1', 'RT2'].includes(body.refresh_token))
    if (holdRefresh) return holdRefresh()
    if (!refreshOk) return json(400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token' })
    return json(200, { access_token: 'AT2', refresh_token: 'RT2', expires_in: 3600, user: { email: 'a@b.org' } })
  }
  if (u.startsWith(`${SB}/auth/v1/signup?redirect_to=`)) {
    assert.equal(decodeURIComponent(u.split('redirect_to=')[1]), `${SERVER}/auth/confirm`)
    assert.deepEqual(body.data, { invitation_code: 'humanstudy' }, 'the invitation code travels as signup metadata')
    return json(200, { id: 'u1', email: body.email }) // confirmation required: no session
  }
  if (u === `${SB}/auth/v1/logout?scope=local`) return holdLogout ? holdLogout() : new Response(null, { status: 204 })
  if (u === `${SERVER}/api/desktop/key`) {
    if (keyOffline) throw new TypeError('fetch failed')
    if (holdKey) return holdKey()
    if (!['Bearer AT1', 'Bearer AT2'].includes(h.authorization)) return json(401, { error: 'not_signed_in' })
    if (body.code === undefined && !invited) return json(403, { error: 'code_required' })
    if (body.code !== undefined && body.code !== 'GOOD') return json(403, { error: 'invalid_code' })
    invited = true
    return json(200, { key: 'hsk_secret', expiresAt: new Date(clock + 30 * 86_400_000).toISOString(), email: 'a@b.org' })
  }
  throw new Error('unexpected fetch ' + u)
}

let store = {}
let ownKey = false
const enc = (s) => 'enc:' + Buffer.from(s).toString('base64').split('').reverse().join('')
const dec = (c) => Buffer.from(c.slice(4).split('').reverse().join(''), 'base64').toString()
const acct = createAccount({
  server: SERVER + '/',
  fetch: stubFetch,
  readStore: () => structuredClone(store),
  writeStore: (s) => (store = structuredClone(s)),
  encrypt: enc,
  decrypt: dec,
  hasOwnKey: () => ownKey,
  now: () => clock,
})

assert.deepEqual(acct.status(), { signedIn: false, email: undefined, unlocked: false, keyExpiresAt: undefined, server: SERVER, modelAccess: 'none' })

await assert.rejects(acct.signIn('a@b.org', 'bad'), /Invalid login credentials/)
await assert.rejects(acct.signUp('a@b.org', 'pw', ' '), /invitation code/)
assert.deepEqual(await acct.signUp('a@b.org', 'pw', ' humanstudy '), { needsConfirmation: true })

// Silent unlock after sign-in (the IPC layer runs it in the background): a not-yet-invited account
// gets 403 code_required, which leaves the state unchanged and does not throw; it is tried once,
// not on every later status refresh.
const keyCalls = () => calls.filter((c) => c.url === `${SERVER}/api/desktop/key`)
let st = await acct.signIn('a@b.org', 'pw')
assert.equal(st.signedIn, true)
assert.equal(st.email, 'a@b.org')
assert.equal(st.modelAccess, 'none')
assert.equal(keyCalls().length, 0, 'sign-in itself does not wait for the key')
assert.equal(await acct.autoUnlock(), false)
assert.equal(acct.status().signedIn, true)
assert.equal(keyCalls().length, 1)
assert.deepEqual(keyCalls()[0].body, {}, 'silent unlock sends no code')
assert.equal(store.desktopKey, undefined)
assert.equal(await acct.autoUnlock(), false)
assert.equal(keyCalls().length, 1, 'no repeated silent attempts')
const disk = JSON.stringify(store)
assert.ok(!disk.includes('AT1') && !disk.includes('RT1'), 'tokens must be stored encrypted')

// Access token expired -> unlock refreshes first, then uses the new token.
clock += 2 * 3600_000
await assert.rejects(acct.unlock('NOPE'), /not valid/)
assert.ok(calls.some((c) => c.url.endsWith('grant_type=refresh_token')))
st = await acct.unlock('GOOD')
assert.equal(st.unlocked, true)
assert.equal(st.modelAccess, 'hosted')
assert.ok(!JSON.stringify(store).includes('hsk_secret'), 'desktop key must be stored encrypted')

// Model choice: settings model when the server offers it, else the server default.
assert.equal(acct.hostedAccess('deepseek/deepseek-chat').model, 'deepseek/deepseek-chat')
assert.equal(acct.hostedAccess('openai/gpt-x').model, 'anthropic/claude-haiku-5.5')
assert.equal(acct.hostedAccess('x').server, SERVER)

// Own key takes precedence.
ownKey = true
assert.equal(acct.status().modelAccess, 'own-key')
assert.equal(acct.hostedAccess('x'), null)
ownKey = false

// Key expiry drops hosted access.
clock += 31 * 86_400_000
assert.equal(acct.status().unlocked, false)
assert.equal(acct.status().modelAccess, 'none')

// A rejected refresh signs out.
refreshOk = false
await assert.rejects(acct.unlock('GOOD'), /Sign in first/)
assert.equal(acct.status().signedIn, false)

// The account is invited now: signing in again (key expired, no code) gets a key silently.
refreshOk = true
let before = keyCalls().length
await acct.signIn('a@b.org', 'pw')
assert.equal(await acct.autoUnlock(), true)
st = acct.status()
assert.equal(st.unlocked, true)
assert.equal(st.modelAccess, 'hosted')
assert.deepEqual(keyCalls().at(-1).body, {})
assert.equal(keyCalls().length, before + 1)
assert.ok(!JSON.stringify(store).includes('hsk_secret'), 'desktop key must be stored encrypted')
// A valid key means no further requests.
assert.equal(await acct.autoUnlock(), false)
assert.equal(keyCalls().length, before + 1)

// Sign out clears session and key.
st = await acct.signOut()
assert.equal(st.signedIn, false)
assert.ok(calls.some((c) => c.url.endsWith('/auth/v1/logout?scope=local') && c.headers.authorization === 'Bearer AT1'))
assert.equal(store.session, undefined)
assert.equal(store.desktopKey, undefined)

// Sign out, then sign in: silent unlock runs again.
before = keyCalls().length
await acct.signIn('a@b.org', 'pw')
assert.equal(await acct.autoUnlock(), true)
assert.equal(acct.status().unlocked, true)
assert.equal(keyCalls().length, before + 1)

// A network failure during silent unlock never blocks sign-in.
await acct.signOut()
keyOffline = true
await acct.signIn('a@b.org', 'pw')
assert.equal(await acct.autoUnlock(), false)
assert.equal(acct.status().signedIn, true)
assert.equal(acct.status().unlocked, false)
keyOffline = false
await acct.signOut()

// Account A's slow answer arriving after sign-out and sign-in as B stores no key for B.
await acct.signIn('a@b.org', 'pw')
let releaseKey
let keyRequested
const keyStarted = new Promise((resolve) => { keyRequested = resolve })
holdKey = () => new Promise((resolve) => { releaseKey = resolve; keyRequested() })
const slow = acct.autoUnlock()
await keyStarted
holdKey = undefined
await acct.signOut()
await acct.signIn('b@c.org', 'pw')
releaseKey(json(200, { key: 'hsk_for_a', expiresAt: new Date(clock + 30 * 86_400_000).toISOString() }))
assert.equal(await slow, false)
assert.equal(store.desktopKey, undefined)
assert.equal(acct.status().unlocked, false)
assert.equal(acct.status().email, 'b@c.org')
// ... and a late 401 for A does not sign B out of an explicit unlock either.
const lateStarted = new Promise((resolve) => { keyRequested = resolve })
holdKey = () => new Promise((resolve) => { releaseKey = resolve; keyRequested() })
const late = acct.unlock('GOOD')
await lateStarted
holdKey = undefined
await acct.signOut()
await acct.signIn('a@b.org', 'pw')
releaseKey(json(401, { error: 'not_signed_in' }))
await assert.rejects(late, /session has ended/)
assert.equal(acct.status().signedIn, true)
assert.equal(acct.status().email, 'a@b.org')
await acct.signOut()

// A silent attempt rejected with 401 does not sign the user out.
store.session = enc(JSON.stringify({ accessToken: 'ATX', refreshToken: 'RTX', expiresAt: clock + 3600_000, email: 'a@b.org' }))
assert.equal(await acct.autoUnlock(), false)
assert.equal(acct.status().signedIn, true)
await acct.signOut()

// Late refresh responses cannot overwrite a workspace seed or authorize the caller as another user.
const fixtureToken = (sub, revision) => 'fixture.' + Buffer.from(JSON.stringify({ sub, revision })).toString('base64url') + '.fixture'
for (const { reply, owner, refreshToken = 'fresh-workspace-refresh' } of [
  { reply: json(200, { access_token: 'AT2', refresh_token: 'RT2', expires_in: 3600 }), owner: 'workspace-owner' },
  { reply: json(400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token' }), owner: 'workspace-owner' },
  { reply: json(400, { error: 'invalid_grant', error_description: 'Invalid Refresh Token' }), owner: 'different-owner' },
  { reply: json(200, { access_token: 'AT2', refresh_token: 'RT2', expires_in: 3600 }), owner: 'workspace-owner', refreshToken: 'RT1' },
]) {
  store.session = enc(JSON.stringify({ accessToken: fixtureToken('workspace-owner'), refreshToken: 'RT1', expiresAt: clock - 1, email: 'a@b.org' }))
  let settle
  let requested
  const requestStarted = new Promise(resolve => { requested = resolve })
  holdRefresh = () => new Promise(resolve => { settle = resolve; requested() })
  const pending = acct.restAuth()
  await requestStarted
  const seeded = fixtureToken(owner, 2)
  store.session = enc(JSON.stringify({ accessToken: seeded, refreshToken, expiresAt: clock + 3600_000, email: 'a@b.org' }))
  settle(reply)
  assert.equal((await pending)?.accessToken, owner === 'workspace-owner' ? seeded : undefined)
  assert.equal((await acct.restAuth()).accessToken, seeded)
  holdRefresh = undefined
}

// A sign-out affects its original local session even if the network acknowledgement is late.
await acct.signIn('a@b.org', 'pw')
let logoutRequested
let releaseLogout
const logoutStarted = new Promise(resolve => { logoutRequested = resolve })
holdLogout = () => new Promise(resolve => { releaseLogout = resolve; logoutRequested() })
const signingOut = acct.signOut()
await logoutStarted
assert.equal(acct.status().signedIn, false)
const replacement = fixtureToken('workspace-owner', 3)
store.session = enc(JSON.stringify({ accessToken: replacement, refreshToken: 'new-login-refresh', expiresAt: clock + 3600_000, email: 'a@b.org' }))
store.desktopKey = enc(JSON.stringify({ key: 'replacement-key', expiresAt: new Date(clock + 3600_000).toISOString() }))
releaseLogout(new Response(null, { status: 204 }))
await signingOut
assert.equal((await acct.restAuth()).accessToken, replacement)
assert.equal(acct.hostedAccess('anthropic/claude-haiku-5.5').key, 'replacement-key')
holdLogout = undefined

// Kernel inline config adds recovery controls without redefining provider credentials.
const k = new oc.OpencodeKernel({ binary: '/bin/true', provider: 'humanstudy', model: 'anthropic/claude-haiku-5.5' })
let content = JSON.parse(k.configContent())
assert.equal(content.model, 'humanstudy/anthropic/claude-haiku-5.5')
assert.equal(content.small_model, content.model)
assert.deepEqual(Object.keys(content.provider.humanstudy.models).sort(), ['anthropic/claude-haiku-5.5','anthropic/claude-sonnet-5.5'])
for (const model of Object.values(content.provider.humanstudy.models)) assert.deepEqual(model.variants, { 'humanstudy-recovery': { reasoningEffort: 'low' } })
assert.equal(JSON.stringify(content).includes('apiKey'), false, 'recovery configuration contains no credential')
assert.equal(content.permission.edit, 'ask')
const bash = content.permission.bash
assert.equal(bash['*'], 'ask')
assert.equal(bash['ls *'], 'allow')
assert.equal(bash['pdftotext *'], 'allow')
assert.equal(bash['python *'], undefined)
assert.equal(bash['find *-delete*'], 'ask')
assert.equal(bash['*>*'], 'ask')
// last match wins, so the risky forms must come after the allows
const keys = Object.keys(bash)
assert.ok(keys.indexOf('find *-exec*') > keys.indexOf('find *'))
assert.ok(keys.indexOf('*>*') > keys.indexOf('echo *'))
await k.dispose()
assert.equal(oc.toolDetail('bash', 'List files', { command: 'ls -la', description: 'List files' }), 'ls -la')
assert.equal(oc.toolDetail('bash', '', {}), '')
assert.equal(oc.toolDetail('read', '', { filePath: '/a/b.md' }), '/a/b.md')
// A hosted model the fork does not know is declared; no key ever appears in the config.
const k2 = new oc.OpencodeKernel({ binary: '/bin/true', provider: 'humanstudy', model: 'anthropic/claude-haiku-6' })
content = JSON.parse(k2.configContent())
assert.deepEqual(Object.keys(content.provider.humanstudy.models), ['anthropic/claude-haiku-6','anthropic/claude-sonnet-5.5'])
// Researchers do not choose models: only the hosted provider, only models that can read page images.
assert.deepEqual(content.enabled_providers, ['humanstudy'])
assert.deepEqual(content.provider.humanstudy.whitelist, ['anthropic/claude-haiku-6','anthropic/claude-sonnet-5.5'])
// Image input is declared inline too: the relay path runs without the fork's baked model definitions.
for (const m of Object.values(content.provider.humanstudy.models)) assert.deepEqual(m.modalities, { input: ['text', 'image'], output: ['text'] })
await k2.dispose()
// A text-only model saved by an older version never becomes the assistant's model.
const k3 = new oc.OpencodeKernel({ binary: '/bin/true', provider: 'humanstudy', model: 'deepseek/deepseek-v4.1-flash' })
content = JSON.parse(k3.configContent())
assert.equal(content.model, 'humanstudy/anthropic/claude-haiku-5.5')
assert.ok(!content.provider.humanstudy.whitelist.some(id => id.startsWith('deepseek/')))
await k3.dispose()
// A configured model not known to see images is replaced for researchers; the developer path keeps it, undeclared.
const k5 = new oc.OpencodeKernel({ binary: '/bin/true', provider: 'humanstudy', model: 'mistralai/mistral-large' })
assert.equal(JSON.parse(k5.configContent()).model, 'humanstudy/anthropic/claude-haiku-5.5')
await k5.dispose()
process.env.HUMANSTUDY_DEV_KEYS = '1'
const k4 = new oc.OpencodeKernel({ binary: '/bin/true', provider: 'humanstudy', model: 'mistralai/mistral-large' })
delete process.env.HUMANSTUDY_DEV_KEYS
content = JSON.parse(k4.configContent())
assert.equal(content.provider.humanstudy.models['mistralai/mistral-large'].modalities, undefined)
assert.ok(!JSON.stringify(content).includes('apiKey'))
await k4.dispose()

// Native hosted route: the provider speaks Anthropic's format when the gateway serves the assistant's model natively.
process.env.HUMANSTUDY_HOSTED_NATIVE = JSON.stringify(['anthropic/claude-haiku-5.5', 'deepseek/deepseek-v4.1-flash'])
const kn = new oc.OpencodeKernel({ binary: '/bin/true', provider: 'humanstudy', model: 'anthropic/claude-haiku-5.5' })
content = JSON.parse(kn.configContent({ baseURL: 'http://127.0.0.1:1/v1', token: 'local' }))
assert.equal(content.provider.humanstudy.npm, '@ai-sdk/anthropic')
assert.deepEqual(content.provider.humanstudy.whitelist, ['anthropic/claude-haiku-5.5'], 'only models served natively; never text-only ones')
assert.deepEqual(content.provider.humanstudy.models['anthropic/claude-haiku-5.5'].modalities.input, ['text', 'image', 'pdf'])
assert.deepEqual(content.provider.humanstudy.models['anthropic/claude-haiku-5.5'].limit, { context: 200000, input: 100000, output: 32000 }, 'compacts before the long-context price')
await kn.dispose()
// A model the gateway does not serve natively stays on the compatible route.
const kc = new oc.OpencodeKernel({ binary: '/bin/true', provider: 'humanstudy', model: 'anthropic/claude-sonnet-5.5' })
content = JSON.parse(kc.configContent())
assert.equal(content.provider.humanstudy.npm, undefined)
await kc.dispose()
delete process.env.HUMANSTUDY_HOSTED_NATIVE

console.log(`account ok: ${calls.length} stubbed requests`)
