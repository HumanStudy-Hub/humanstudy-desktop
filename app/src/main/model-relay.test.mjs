import test from 'node:test'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtemp, readFile, rm, mkdir } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'
import { build } from 'esbuild'
const temp = await mkdtemp(join(tmpdir(), 'model-relay-'))
await build({ entryPoints: [join(dirname(fileURLToPath(import.meta.url)), 'model-relay.ts')], bundle: true, platform: 'node', format: 'esm', outfile: join(temp, 'relay.mjs') })
const { startModelRelay, relayDescriptor } = await import(pathToFileURL(join(temp, 'relay.mjs')))
test('run capability, model allow-list, reservation cap, safe forwarding, and revocation', async () => {
  const seen = []
  const stub = createServer(async (req, res) => {
    const chunks = []; for await (const p of req) chunks.push(p)
    seen.push({ headers: req.headers, body: JSON.parse(Buffer.concat(chunks)) })
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ choices: [{ message: { content: 'stub answer' } }], usage: { total_tokens: 3 }, secret_diagnostic: 'never forward' }))
  })
  await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve))
  const project = join(temp, 'project'); await mkdir(project)
  const storage = join(temp, 'app-owned')
  const relay = await startModelRelay({ project, storage, model: 'allowed', upstream: `http://127.0.0.1:${stub.address().port}`, key: 'fake-upstream-only', tokenCap: 1000 })
  const call = (body, token = relay.token) => fetch(relay.baseURL + '/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${token}` }, body: JSON.stringify(body) })
  const body = { model: 'allowed', messages: [{ role: 'user', content: 'hello' }], max_tokens: 20 }
  try {
    assert.equal((await call(body, 'wrong')).status, 401)
    assert.equal((await call({ ...body, model: 'forbidden' })).status, 400)
    assert.equal((await call({ ...body, messages: [{ role: 'user', content: [{ type: 'image_url', image_url: { url: 'https://invalid.test' } }] }] })).status, 400)
    const response = await call({ ...body, provider: { order: ['evil'] }, n: 50 })
    assert.equal(response.status, 200)
    assert.equal((await response.json()).choices[0].message.content, 'stub answer')
    assert.equal(seen[0].headers.authorization, 'Bearer fake-upstream-only')
    assert.equal(seen[0].body.provider, undefined); assert.equal(seen[0].body.n, undefined)
    assert.equal((await call({ ...body, max_tokens: 4096 })).status, 402)
    assert.equal(seen.length, 1)
    const log = await readFile(relayDescriptor(storage, project) + '.usage.jsonl', 'utf8')
    assert.ok(!log.includes('hello')); assert.ok(!log.includes('fake-upstream-only'))
    assert.ok(log.includes('total_tokens')); assert.ok(log.includes('reserved'))
  } finally { await relay.close(); await new Promise(resolve => stub.close(resolve)) }
  await assert.rejects(readFile(relayDescriptor(storage, project)))
  await assert.rejects(call(body))
})
test('output limit: absent reserves and forwards 512, alias becomes max_tokens, truncation is logged', async () => {
  const { DEFAULT_OUTPUT_TOKENS } = await import(pathToFileURL(join(temp, 'relay.mjs')))
  assert.equal(DEFAULT_OUTPUT_TOKENS, 512)
  const seen = []
  const stub = createServer(async (req, res) => {
    const chunks = []; for await (const p of req) chunks.push(p)
    seen.push(JSON.parse(Buffer.concat(chunks)))
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ choices: [{ message: { content: 'cut' }, finish_reason: seen.length === 3 ? 'length' : 'stop' }], usage: { total_tokens: 3 } }))
  })
  await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve))
  const project = join(temp, 'output-project'); await mkdir(project)
  const storage = join(temp, 'output-app')
  const relay = await startModelRelay({ project, storage, model: 'allowed', upstream: `http://127.0.0.1:${stub.address().port}`, key: 'fake-upstream-only', tokenCap: 3000 })
  const call = (body) => fetch(relay.baseURL + '/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${relay.token}` }, body: JSON.stringify(body) })
  const base = { model: 'allowed', messages: [{ role: 'user', content: 'hello' }] }
  try {
    assert.equal((await call(base)).status, 200)
    assert.equal((await call({ ...base, max_completion_tokens: 300 })).status, 200)
    const truncated = await call({ ...base, max_tokens: 100 })
    assert.equal((await truncated.json()).choices[0].finish_reason, 'length')
    assert.deepEqual(seen.map(b => b.max_tokens), [512, 300, 100], 'reservation equals the forwarded limit')
    assert.ok(seen.every(b => !('max_completion_tokens' in b)))
    const log = (await readFile(relayDescriptor(storage, project) + '.usage.jsonl', 'utf8')).trim().split('\n').map(l => JSON.parse(l))
    const reserved = log.filter(e => e.event === 'reserved').map(e => e.reserved)
    const bytes = Buffer.byteLength(JSON.stringify(base))
    assert.equal(reserved[0], Math.ceil(bytes / 3) + 256 + 512, 'text bytes / 3 + 256 per message + the output limit')
    const completed = log.filter(e => e.event === 'completed')
    assert.deepEqual(completed.map(e => e.truncated), [false, false, true])
    assert.equal(completed[2].finish_reason, 'length')
    // With a 3,000-token cap the old 4,096 default could not run a single call; 512 leaves room,
    // and the cap still binds: reservations so far plus another full-size request exceed it.
    assert.equal((await call({ ...base, max_tokens: 4096 })).status, 402)
  } finally { await relay.close(); await new Promise(resolve => stub.close(resolve)) }
})
test('run lifetime is configurable and validated', async () => {
  const project = join(temp, 'expiry-project'); await mkdir(project)
  for (const expiryMinutes of [0, -1, 1.5, 24 * 60 + 1])
    await assert.rejects(startModelRelay({ project, storage: join(temp, 'expiry-app'), model: 'm', upstream: 'http://127.0.0.1:9', key: 'k', expiryMinutes }), /Invalid run limits/)
  const relay = await startModelRelay({ project, storage: join(temp, 'expiry-app'), model: 'm', upstream: 'http://127.0.0.1:9', key: 'k', tokenCap: 7_500_000, expiryMinutes: 60 })
  assert.equal(relay.tokenCap, 7_500_000)
  const descriptor = JSON.parse(await readFile(relayDescriptor(join(temp, 'expiry-app'), project), 'utf8'))
  assert.ok(Math.abs(descriptor.expiresAt - (Date.now() + 60 * 60_000)) < 10_000, 'the launcher reads the remaining lifetime here')
  await relay.close()
})
test.after(() => rm(temp, { recursive: true, force: true }))

test('trusted launcher completes a real confined script through the relay and revokes it', { skip: process.platform !== 'darwin' }, async () => {
  const { spawn } = await import('node:child_process')
  const { writeFile, copyFile } = await import('node:fs/promises')
  const project = join(temp, 'integration-project')
  const storage = join(temp, 'integration-app')
  const run = join(project, 'artifacts/simulations/test')
  await mkdir(run, { recursive: true }); await mkdir(join(project, '.humanstudy'))
  const limits = []
  const stub = createServer(async (req, res) => {
    const chunks = []; for await (const p of req) chunks.push(p)
    limits.push(JSON.parse(Buffer.concat(chunks)).max_tokens)
    res.end(JSON.stringify({ choices: [{ message: { content: 'normal completion' } }] }))
  })
  await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve))
  let closed = false
  const relay = await startModelRelay({ project, storage, model: 'allowed', key: 'fake-upstream-sentinel', upstream: `http://127.0.0.1:${stub.address().port}`, onClose: () => { closed = true } })
  const script = join(run, 'run.py')
  const repo = join(dirname(fileURLToPath(import.meta.url)), '../../..')
  await copyFile(join(repo, 'pack/runtime/lib/humanstudy_llm.py'), join(run, 'humanstudy_llm.py'))
  await copyFile(join(repo, 'pack/skills/export/agent/study_core.py'), join(run, 'study_core.py'))
  const helpers = join(project, '.opencode/skills/simulate'); await mkdir(helpers, { recursive: true })
  await copyFile(join(repo, 'pack/skills/simulate/simkit.py'), join(helpers, 'simkit.py'))
  await writeFile(script, `import os,sys
from pathlib import Path
RUN=Path(__file__).resolve().parent
sys.path.insert(0,str(RUN.parents[2]/'.opencode/skills/simulate'))
from simkit import SimRun
from humanstudy_llm import llm,model_name
from study_core import http_llm
assert model_name()=='allowed'
assert os.environ['OPENROUTER_API_KEY']!='fake-upstream-sentinel'
run=SimRun(RUN,plan={'A':1},model=model_name(),seed=1)
sessions=run.participants(lambda condition,index,rng: {'reply':llm('hello')})
assert sessions[0]['reply']=='normal completion'
assert http_llm(model_name())('study core completion')=='normal completion'
run.finish()
print('normal confined run succeeded')
`)

  try {
    const child = spawn(process.env.HUMANSTUDY_TEST_PYTHON || 'python3', [join(dirname(fileURLToPath(import.meta.url)), '../../../pack/skills/simulate/run_confined.py'), '--final', script], { env: { ...process.env, HUMANSTUDY_RELAY_REQUIRED: '1', HUMANSTUDY_RELAY_DESCRIPTOR: relayDescriptor(storage, project), HUMANSTUDY_LLM_MAX_OUTPUT: '700' } })
    let out = '', err = ''; child.stdout.on('data', p => { out += p }); child.stderr.on('data', p => { err += p })
    const code = await new Promise(resolve => child.once('exit', resolve))
    assert.equal(code, 0, err); assert.match(out, /normal confined run succeeded/)
    assert.deepEqual(limits, [700, 700], 'the per-call output limit reaches the confined script')
    const usage = (await readFile(join(run, 'llm-usage.jsonl'), 'utf8')).trim().split('\n').map(l => JSON.parse(l))
    assert.equal(usage.length, 1, 'humanstudy_llm logs inside the run folder, the only place the sandbox lets it write')
    assert.equal(usage[0].max_tokens, 700); assert.equal(usage[0].truncated, false)
    assert.ok(closed)
    await assert.rejects(readFile(relayDescriptor(storage, project)))
  } finally { await relay.close(); await new Promise(resolve => stub.close(resolve)) }
})

test('relay only on macOS with the system sandbox-exec; never decided from PATH', async () => {
  const { relaySupported, SANDBOX_EXEC } = await import(pathToFileURL(join(temp, 'relay.mjs')))
  assert.equal(SANDBOX_EXEC, '/usr/bin/sandbox-exec')
  const asked = []
  const has = (path) => { asked.push(path); return true }
  assert.equal(relaySupported('darwin', has), true)
  assert.deepEqual(asked, ['/usr/bin/sandbox-exec'])
  assert.equal(relaySupported('darwin', () => false), false, 'macOS without sandbox-exec takes the pre-relay path')
  for (const platform of ['linux', 'win32', 'freebsd']) assert.equal(relaySupported(platform, has), false, platform)
  const { existsSync } = await import('node:fs')
  assert.equal(relaySupported(), process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec'))
})

test('without the relay (Linux, Windows) the launcher runs the script exactly as before, with its key', async () => {
  const { spawn } = await import('node:child_process')
  const { writeFile } = await import('node:fs/promises')
  const run = join(temp, 'legacy-project/artifacts/simulations/test')
  await mkdir(run, { recursive: true })
  await writeFile(join(run, 'run.py'), `import os, sys
from pathlib import Path
assert Path.cwd().resolve() == Path(__file__).resolve().parent, 'runs in its run folder, as python run.py did'
assert os.environ['HUMANSTUDY_DESKTOP_KEY'] == 'fake-hosted-sentinel', 'pre-relay path: the key is in the environment'
assert 'HUMANSTUDY_RELAY_DESCRIPTOR' not in os.environ
print('legacy run ok', sys.argv[1:])
`)
  const env = { ...process.env, HUMANSTUDY_DESKTOP_KEY: 'fake-hosted-sentinel' }
  delete env.HUMANSTUDY_RELAY_REQUIRED; delete env.HUMANSTUDY_RELAY_DESCRIPTOR
  const child = spawn(process.env.HUMANSTUDY_TEST_PYTHON || 'python3', [join(dirname(fileURLToPath(import.meta.url)), '../../../pack/skills/simulate/run_confined.py'), '--final', join(run, 'run.py'), '--trial'], { env })
  let out = '', err = ''; child.stdout.on('data', p => { out += p }); child.stderr.on('data', p => { err += p })
  const code = await new Promise(resolve => child.once('exit', resolve))
  assert.equal(code, 0, err.replace(/fake-hosted-sentinel/g, '[key]'))
  assert.match(out, /legacy run ok \['--trial'\]/)
  assert.ok(!out.includes('fake-hosted-sentinel') && !err.includes('fake-hosted-sentinel'), 'the launcher never prints the key')
})
test('review 4 S5 / review 5 S1: only calls the provider did not process are refunded, never more than the cap', async () => {
  let status = 429
  const stub = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (status !== 200) { res.statusCode = status; return res.end('{"error": "x"}') }
    res.setHeader('content-type', 'application/json'); res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }] }))
  })
  await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve))
  const project = join(temp, 'refund-project'); await mkdir(project)
  const storage = join(temp, 'refund-app')
  // One call reserves bytes + 256 + 100 (about 450); the cap fits two such calls.
  const relay = await startModelRelay({ project, storage, model: 'allowed', upstream: `http://127.0.0.1:${stub.address().port}`, key: 'k', tokenCap: 1000 })
  const call = () => fetch(relay.baseURL + '/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${relay.token}` }, body: JSON.stringify({ model: 'allowed', messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 }) })
  try {
    // A rate limit (429) means not processed: refunded, until the refunds reach the cap (two calls' worth here).
    assert.equal((await call()).status, 429, 'a rate limit stays retryable for the run client')
    assert.equal((await call()).status, 429)
    status = 200
    assert.equal((await call()).status, 200, 'two refunds: the cap is intact')
    status = 429
    assert.equal((await call()).status, 429, 'a third rejection is not refunded: total refunds stay within the cap')
    status = 200
    assert.equal((await call()).status, 402, 'that rejection used the last room')
    const log = await readFile(relayDescriptor(storage, project) + '.usage.jsonl', 'utf8')
    assert.equal(log.split('\n').filter((l) => l.includes('"refunded"')).length, 2)
  } finally { await relay.close() }
  // A request refused for good keeps its status, so the run client does not resend it; no allowance is final too.
  const relayF = await startModelRelay({ project, storage: join(temp, 'refund-app-final'), model: 'allowed', upstream: `http://127.0.0.1:${stub.address().port}`, key: 'k', tokenCap: 100000 })
  const callF = () => fetch(relayF.baseURL + '/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${relayF.token}` }, body: JSON.stringify({ model: 'allowed', messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 }) })
  try {
    for (const st of [400, 401, 403]) { status = st; assert.equal((await callF()).status, st) }
    status = 500; assert.equal((await callF()).status, 502, 'a server error stays retryable')
  } finally { await relayF.close() }
  // A 502/504 may come after the model ran and billed: never refunded.
  const relay2 = await startModelRelay({ project, storage: join(temp, 'refund-app-2'), model: 'allowed', upstream: `http://127.0.0.1:${stub.address().port}`, key: 'k', tokenCap: 1000 })
  const call2 = () => fetch(relay2.baseURL + '/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${relay2.token}` }, body: JSON.stringify({ model: 'allowed', messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 }) })
  try {
    for (const st of [502, 504]) { status = st; assert.equal((await call2()).status, 502) }
    status = 200
    assert.equal((await call2()).status, 402, 'the two 5xx calls kept their reservation')
  } finally { await relay2.close(); await new Promise(resolve => stub.close(resolve)) }
  // A connection refused never reached the provider: refunded.
  const closedPort = await new Promise((resolve) => { const srv = createServer(); srv.listen(0, '127.0.0.1', () => { const p = srv.address().port; srv.close(() => resolve(p)) }) })
  const relay3 = await startModelRelay({ project, storage: join(temp, 'refund-app-3'), model: 'allowed', upstream: `http://127.0.0.1:${closedPort}`, key: 'k', tokenCap: 1000 })
  try {
    const c = () => fetch(relay3.baseURL + '/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${relay3.token}` }, body: JSON.stringify({ model: 'allowed', messages: [{ role: 'user', content: 'hi' }], max_tokens: 100 }) })
    assert.equal((await c()).status, 502); assert.equal((await c()).status, 502)
    const log = await readFile(relayDescriptor(join(temp, 'refund-app-3'), project) + '.usage.jsonl', 'utf8')
    assert.equal(log.split('\n').filter((l) => l.includes('"refunded"') && l.includes('ECONNREFUSED')).length, 2)
  } finally { await relay3.close() }
})

test('review 5 M3: a protocol run\'s relay writes no descriptor, so the agent never holds its token', async () => {
  const project = join(temp, 'publish-project'); await mkdir(project)
  const storage = join(temp, 'publish-app')
  const relay = await startModelRelay({ project, storage, model: 'm', upstream: 'http://127.0.0.1:9', key: 'k', publish: false })
  try { await assert.rejects(readFile(relayDescriptor(storage, project)), /ENOENT/) } finally { await relay.close() }
})

test('pictures: a run whose upstream takes them passes inline images within the caps, charged per picture', async () => {
  const R = await import(pathToFileURL(join(temp, 'relay.mjs')))
  const seen = []
  const stub = createServer(async (req, res) => {
    const chunks = []; for await (const p of req) chunks.push(p)
    seen.push(JSON.parse(Buffer.concat(chunks)))
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], usage: { total_tokens: 3 } }))
  })
  await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve))
  const project = join(temp, 'image-project'); await mkdir(project)
  const storage = join(temp, 'image-app')
  const start = (images, tokenCap = 200_000) => startModelRelay({ project, storage, model: 'allowed', upstream: `http://127.0.0.1:${stub.address().port}`, key: 'k', tokenCap, images, publish: false })
  const png = (n) => 'data:image/png;base64,' + 'A'.repeat(n)
  const message = (...parts) => ({ model: 'allowed', max_tokens: 10, messages: [{ role: 'system', content: 'be a person' }, { role: 'user', content: [{ type: 'text', text: 'page' }, ...parts] }] })
  const img = (url) => ({ type: 'image_url', image_url: { url } })
  let relay = await start(true)
  const call = (body) => fetch(relay.baseURL + '/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${relay.token}` }, body: JSON.stringify(body) })
  try {
    const big = png(800_000)
    const ok = await call(message(img(big), { type: 'image_url', image_url: { url: png(8), detail: 'high' }, extra: 1 }))
    assert.equal(ok.status, 200)
    assert.deepEqual(seen[0].messages[1].content, [{ type: 'text', text: 'page' }, img(big), img(png(8))], 'only text and url are forwarded')
    const log = (await readFile(relayDescriptor(storage, project) + '.usage.jsonl', 'utf8')).trim().split('\n').map(l => JSON.parse(l))
    const body = JSON.stringify(message(img(big), { type: 'image_url', image_url: { url: png(8), detail: 'high' }, extra: 1 }))
    assert.equal(log.find(e => e.event === 'reserved').reserved, Math.ceil((Buffer.byteLength(body) - big.length - png(8).length) / 3) + 2 * R.IMAGE_RESERVE_TOKENS + 2 * 256 + 10)
    // refused: an oversized picture, too many, a remote URL, a non-picture part, a picture outside a user message
    assert.equal((await call(message(img(png(R.MAX_IMAGE_BYTES))))).status, 400)
    assert.equal((await call(message(...Array.from({ length: R.MAX_IMAGES + 1 }, () => img(png(8)))))).status, 413)
    assert.equal((await call(message(img('https://example.test/a.png')))).status, 400)
    assert.equal((await call(message(img('data:text/html;base64,AAAA')))).status, 400)
    assert.equal((await call(message({ type: 'input_audio', input_audio: { data: 'AAAA' } }))).status, 400)
    assert.equal((await call({ ...message(), messages: [{ role: 'system', content: [{ type: 'text', text: 'x' }, img(png(8))] }, { role: 'user', content: 'p' }] })).status, 400)
    assert.equal((await call(message(...Array.from({ length: 5 }, () => img(png(900_000)))))).status, 413, 'the whole request stays under its cap')
    assert.equal(seen.length, 1)
  } finally { await relay.close() }
  relay = await start(undefined)
  try {
    assert.equal((await call(message(img(png(8))))).status, 400, 'text only unless the run passes images')
    assert.equal((await call({ model: 'allowed', max_tokens: 10, messages: [{ role: 'user', content: 'hello' }] })).status, 200)
  } finally { await relay.close(); await new Promise(resolve => stub.close(resolve)) }
})

test('tokens, not bytes: a call reserves text bytes / 3 and is settled at the provider\'s usage; the cap still binds', async () => {
  const R = await import(pathToFileURL(join(temp, 'relay.mjs')))
  assert.equal(R.callReservation(3001, 2, 1, 768), 1001 + 512 + R.IMAGE_RESERVE_TOKENS + 768)
  // usage: both parts valid -> their sum (or a larger total); a valid total alone; never 0 while the total is above 0
  assert.equal(R.actualTokens({ prompt_tokens: 120, completion_tokens: 30, total_tokens: 150 }), 150)
  assert.equal(R.actualTokens({ prompt_tokens: 120, completion_tokens: 30, total_tokens: 190 }), 190, 'a larger total wins')
  assert.equal(R.actualTokens({ prompt_tokens: 120, completion_tokens: 30, total_tokens: 10 }), 150)
  assert.equal(R.actualTokens({ total_tokens: 3 }), 3)
  assert.equal(R.actualTokens({ prompt_tokens: 0, completion_tokens: 0, total_tokens: 40 }), 40, 'never 0 while the total is above 0')
  assert.equal(R.actualTokens({ prompt_tokens: 12.5, completion_tokens: 3, total_tokens: 20 }), 20, 'a fractional part is invalid: the total')
  for (const bad of [undefined, null, {}, { total_tokens: 0 }, { prompt_tokens: -1, completion_tokens: 5 }, { prompt_tokens: '9', completion_tokens: 1 },
    { prompt_tokens: Infinity, completion_tokens: 1 }, { prompt_tokens: 2 ** 60, completion_tokens: 1 }, { total_tokens: NaN }])
    assert.equal(R.actualTokens(bad), null, JSON.stringify(bad))
  // admission: used + 1.5 x in flight + this call <= 95% of the cap
  assert.equal(R.admits({ used: 0, outstanding: 0, charge: 950, cap: 1000 }), true)
  assert.equal(R.admits({ used: 0, outstanding: 0, charge: 951, cap: 1000 }), false)
  assert.equal(R.admits({ used: 100, outstanding: 400, charge: 251, cap: 1000 }), false, '100 + 600 + 251 > 950')
  let usage = { prompt_tokens: 100, completion_tokens: 20 }
  let hold = null   // while set, the stub answers only when it is resolved (calls stay in flight)
  const stub = createServer(async (req, res) => {
    for await (const _ of req) { /* drain */ }
    if (hold) await hold
    res.setHeader('content-type', 'application/json')
    res.end(JSON.stringify({ choices: [{ message: { content: 'ok' } }], ...(usage ? { usage } : {}) }))
  })
  await new Promise(resolve => stub.listen(0, '127.0.0.1', resolve))
  const project = join(temp, 'settle-project'); await mkdir(project)
  const start = (dir, tokenCap) => startModelRelay({ project, storage: join(temp, dir), model: 'allowed', upstream: `http://127.0.0.1:${stub.address().port}`, key: 'k', tokenCap, publish: false })
  const caller = (relay) => () => fetch(relay.baseURL + '/chat/completions', { method: 'POST', headers: { authorization: `Bearer ${relay.token}` },
    body: JSON.stringify({ model: 'allowed', max_tokens: 1000, messages: [{ role: 'user', content: 'hello' }] }) })
  const relay = await start('settle-app', 5000)
  const call = caller(relay)
  try {
    // Each call reserves about 1,272 (bytes/3 + 256 + 1,000) but settles at 120: far more than four calls fit in 5,000.
    for (let i = 0; i < 10; i++) assert.equal((await call()).status, 200, `call ${i}`)
    const log = (await readFile(relayDescriptor(join(temp, 'settle-app'), project) + '.usage.jsonl', 'utf8')).trim().split('\n').map(l => JSON.parse(l))
    assert.ok(log.filter(e => e.event === 'completed').every(e => e.settled === 120 && e.settledFrom === 'usage'))
    // A call already in flight that uses more than it reserved still counts its actual tokens (the only way past the
    // cap); after it, nothing more is admitted.
    usage = { prompt_tokens: 3000, completion_tokens: 900 }
    assert.equal((await call()).status, 200)
    assert.equal((await call()).status, 402, 'used 5,100 of 5,000: refused')
  } finally { await relay.close() }
  // Concurrency: calls in flight count at 1.5x, so a burst cannot overshoot the cap by its estimates.
  usage = { prompt_tokens: 100, completion_tokens: 20 }
  let release
  hold = new Promise((resolve) => { release = resolve })
  const burst = await start('settle-burst', 5000)
  try {
    const go = caller(burst)
    const first = go(), second = go()
    await new Promise((r) => setTimeout(r, 150))   // both admitted and waiting on the provider
    assert.equal((await go()).status, 402, '1.5 x 2 x about 1,290 + 1,290 > 4,750: the third waits for room')
    release(); hold = null
    assert.deepEqual([(await first).status, (await second).status], [200, 200])
    assert.equal((await go()).status, 200, 'settled at 120 each: room again')
  } finally { await burst.close() }
  // Without usage the reservation stands.
  usage = null
  const relay2 = await start('settle-app2', 2500)
  const call2 = caller(relay2)
  try {
    assert.equal((await call2()).status, 200)
    assert.equal((await call2()).status, 402, 'about 1,290 kept + 1,290 > 2,375 (95% of 2,500)')
  } finally { await relay2.close(); await new Promise(resolve => stub.close(resolve)) }
})
