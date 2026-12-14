// The researcher's own API key: the kernel config names only that provider and a loopback proxy token, never the
// key; the proxy swaps the token for the key in the provider's own header.
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { test } from 'node:test'
import { fileURLToPath, pathToFileURL } from 'node:url'

const FAKE_KEY = 'sk-test-own-key-never-in-config'

async function load(t) {
  const root = await mkdtemp(join(tmpdir(), 'own-keys-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const outfile = join(root, 'bundle.mjs')
  await build({
    stdin: {
      contents: "export { OpencodeKernel } from './opencode.ts'; export * from './own-keys.ts'",
      resolveDir: fileURLToPath(new URL('.', import.meta.url)), loader: 'ts',
    },
    bundle: true, platform: 'node', format: 'esm', target: 'node20', outfile, logLevel: 'error',
  })
  return import(pathToFileURL(outfile).href)
}

function withEnv(t, vars) {
  const before = Object.fromEntries(Object.keys(vars).map(k => [k, process.env[k]]))
  for (const [k, v] of Object.entries(vars)) if (v === undefined) delete process.env[k]; else process.env[k] = v
  t.after(() => { for (const [k, v] of Object.entries(before)) if (v === undefined) delete process.env[k]; else process.env[k] = v })
}

test('an own key chosen in Settings drives the assistant through the proxy, never through the config', async t => {
  const m = await load(t)
  withEnv(t, { HUMANSTUDY_PROVIDER: 'humanstudy', HUMANSTUDY_MODEL: 'anthropic/claude-haiku-5.5', HUMANSTUDY_OWN_PROVIDER: 'anthropic', HUMANSTUDY_OWN_MODEL: 'claude-sonnet-5', HUMANSTUDY_DEV_KEYS: undefined })
  m.setOwnKeyResolver(id => id === 'anthropic' ? FAKE_KEY : undefined)
  const k = new m.OpencodeKernel({ binary: '/bin/true' })
  const cfg = JSON.parse(k.configContent({ baseURL: 'http://127.0.0.1:9/', token: 'proxy-token' }))
  assert.equal(cfg.model, 'anthropic/claude-sonnet-5')
  assert.deepEqual(cfg.enabled_providers, ['anthropic'])
  assert.deepEqual(cfg.provider, { anthropic: { options: { baseURL: 'http://127.0.0.1:9/', apiKey: 'proxy-token' } } })
  assert.ok(!JSON.stringify(cfg).includes(FAKE_KEY))
  await k.dispose()

  // No model chosen: the provider's own default (no model forced).
  delete process.env.HUMANSTUDY_OWN_MODEL
  const k2 = new m.OpencodeKernel({ binary: '/bin/true' })
  const cfg2 = JSON.parse(k2.configContent())
  assert.equal(cfg2.model, undefined)
  assert.deepEqual(cfg2.enabled_providers, ['anthropic'])
  await k2.dispose()

  // The choice was cleared (Settings, or its key removed): back to hosted access.
  delete process.env.HUMANSTUDY_OWN_PROVIDER
  const k3 = new m.OpencodeKernel({ binary: '/bin/true' })
  const cfg3 = JSON.parse(k3.configContent())
  assert.equal(cfg3.model, 'humanstudy/anthropic/claude-haiku-5.5')
  assert.deepEqual(cfg3.enabled_providers, ['humanstudy'])
  await k3.dispose()
})

test('the proxy requires its token, adds the key in the provider header and drops the placeholder', async t => {
  const m = await load(t)
  let key = FAKE_KEY
  m.setOwnKeyResolver(() => key)
  const seen = []
  const fakeFetch = async (url, init) => {
    seen.push({ url, headers: init.headers, body: init.body ? Buffer.from(init.body).toString() : '' })
    return new Response('{"ok":true}', { status: 200, headers: { 'content-type': 'application/json' } })
  }
  for (const [provider, path, upstream, header, value] of [
    ['anthropic', '/messages', 'https://api.anthropic.com/v1/messages', 'x-api-key', FAKE_KEY],
    ['openai', '/chat/completions', 'https://api.openai.com/v1/chat/completions', 'authorization', `Bearer ${FAKE_KEY}`],
    ['google', '/models/gemini-3.5-flash:streamGenerateContent?alt=sse', 'https://generativelanguage.googleapis.com/v1beta/models/gemini-3.5-flash:streamGenerateContent?alt=sse', 'x-goog-api-key', FAKE_KEY],
    ['openrouter', '/chat/completions', 'https://openrouter.ai/api/v1/chat/completions', 'authorization', `Bearer ${FAKE_KEY}`],
  ]) {
    const proxy = await m.startOwnKeyProxy(provider, fakeFetch)
    t.after(() => proxy.close())
    const denied = await fetch(proxy.baseURL + path, { method: 'POST', headers: { 'x-api-key': 'wrong' }, body: '{}' })
    assert.equal(denied.status, 401)
    const auth = provider === 'anthropic' ? { 'x-api-key': proxy.token } : provider === 'google' ? { 'x-goog-api-key': proxy.token } : { authorization: `Bearer ${proxy.token}` }
    const ok = await fetch(proxy.baseURL + path, { method: 'POST', headers: { ...auth, 'content-type': 'application/json' }, body: '{"q":1}' })
    assert.equal(ok.status, 200)
    assert.deepEqual(await ok.json(), { ok: true })
    const last = seen.at(-1)
    assert.equal(last.url, upstream)
    assert.equal(last.headers[header], value)
    assert.equal(last.body, '{"q":1}')
    for (const [name, v] of Object.entries(last.headers)) assert.ok(!String(v).includes(proxy.token), `token leaked in ${name}`)
    // Only model calls and the model list: other account resources are refused without contacting the provider.
    const n = seen.length
    for (const [method, other] of [['GET', '/files'], ['POST', '/batches'], ['DELETE', '/models']]) {
      const r = await fetch(proxy.baseURL + other, { method, headers: auth })
      assert.ok([403, 405].includes(r.status), `${provider} ${method} ${other} -> ${r.status}`)
    }
    assert.equal(seen.length, n)
  }
  // A removed key stops the next call with a plain message, without contacting the provider.
  key = undefined
  const proxy = await m.startOwnKeyProxy('anthropic', fakeFetch)
  t.after(() => proxy.close())
  const n = seen.length
  const missing = await fetch(proxy.baseURL + '/messages', { method: 'POST', headers: { 'x-api-key': proxy.token }, body: '{}' })
  assert.equal(missing.status, 401)
  assert.match((await missing.json()).error.message, /Settings > Models/)
  assert.equal(seen.length, n)
})

test('provider errors reach the assistant without the key', async t => {
  const m = await load(t)
  m.setOwnKeyResolver(() => FAKE_KEY)
  const proxy = await m.startOwnKeyProxy('openai', async () => new Response(JSON.stringify({ error: { message: `Incorrect API key provided: ${FAKE_KEY}. Also AIzaSyA1234567890abcdefghijklmnop` } }), { status: 401, headers: { 'content-type': 'application/json', 'x-echo': FAKE_KEY } }))
  t.after(() => proxy.close())
  const r = await fetch(proxy.baseURL + '/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${proxy.token}` }, body: '{}' })
  assert.equal(r.status, 401)
  const text = await r.text()
  assert.ok(!text.includes(FAKE_KEY) && !text.includes('AIzaSy'), text)
  assert.match(text, /redacted/)
  assert.ok(!(r.headers.get('x-echo') ?? '').includes(FAKE_KEY))
})
