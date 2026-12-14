// The native hosted route: Anthropic Messages bodies through the local transport.
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { createServer } from 'node:http'
import { mkdtempSync, readFileSync, readdirSync, rmSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const root = mkdtempSync(join(tmpdir(), 'request-transport-native-'))
try {
  await build({ entryPoints: [join(dirname(fileURLToPath(import.meta.url)), 'request-transport.ts')], bundle: true, platform: 'node', format: 'esm', outfile: join(root, 'transport.mjs'), logLevel: 'error' })
  const { fitRequest, startRequestTransport, REQUEST_BYTES } = await import(pathToFileURL(join(root, 'transport.mjs')))
  const image = bytes => ({ type: 'image', source: { type: 'base64', media_type: 'image/png', data: bytes.toString('base64') } })
  const pdf = bytes => ({ type: 'document', source: { type: 'base64', media_type: 'application/pdf', data: bytes.toString('base64') } })
  const oldPdf = Buffer.from('%PDF-1.7\n' + 'p'.repeat(1_800_000))
  const latest = Buffer.alloc(900_000, 9)
  // opencode's read tool returns pictures inside the tool result.
  const raw = JSON.stringify({ model: 'anthropic/claude-haiku-5.5', max_tokens: 100, messages: [
    { role: 'user', content: [pdf(oldPdf), { type: 'text', text: 'Read it' }] },
    { role: 'assistant', content: [{ type: 'tool_use', id: 't1', name: 'read', input: { filePath: 'p.png' } }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 't1', content: [{ type: 'text', text: 'page' }, image(latest)] }] },
  ] })
  assert.ok(Buffer.byteLength(raw) > REQUEST_BYTES)
  const fit = fitRequest(raw, root)
  const out = JSON.parse(fit.body)
  assert.ok(Buffer.byteLength(fit.body) <= REQUEST_BYTES)
  assert.equal(out.messages[0].content[0].type, 'text', 'the old PDF became a note')
  assert.match(out.messages[0].content[0].text, /hs-pdf pages/)
  assert.deepEqual(out.messages[2].content[0].content[1], image(latest), 'the newest picture inside a tool result stays inline')
  assert.deepEqual(out.messages[1], JSON.parse(raw).messages[1], 'tool use is unchanged')
  const archive = join(root, '.humanstudy/tmp/request-archive')
  assert.ok(readdirSync(archive).some(f => f.endsWith('.pdf') && readFileSync(join(archive, f)).equals(oldPdf)), 'the whole PDF is kept locally')

  // An old picture inside a tool result is archived too.
  const nested = JSON.stringify({ messages: [
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'a', content: [image(Buffer.alloc(2_000_000, 1))] }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'b', content: [image(Buffer.alloc(1_500_000, 2))] }] },
  ] })
  const nestedOut = JSON.parse(fitRequest(nested, root).body)
  assert.equal(nestedOut.messages[0].content[0].content[0].type, 'text')
  assert.equal(nestedOut.messages[1].content[0].content[0].type, 'image')

  // A long native tool result (string or text blocks) is kept locally in full when the body is too large.
  const longText = '证据'.repeat(700_000) + 'END'
  const textNative = JSON.stringify({ messages: [
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'old', content: [{ type: 'text', text: longText }] }] },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'new', content: 'latest' }] }] })
  const textOut = JSON.parse(fitRequest(textNative, root).body)
  assert.match(textOut.messages[0].content[0].content[0].text, /Complete tool result retained/)
  assert.equal(textOut.messages[0].content[0].tool_use_id, 'old')
  assert.ok(readdirSync(archive).some(f => f.endsWith('.txt') && readFileSync(join(archive, f), 'utf8') === longText))

  // Many medium tool results (each under 64 KB) together over the limit are kept locally too, oldest first.
  const many = JSON.stringify({ messages: [
    { role: 'user', content: Array.from({ length: 63 }, (_, i) => ({ type: 'tool_result', tool_use_id: 'm' + i, content: [{ type: 'text', text: String(i).padEnd(60_000, 'x') }] })) },
    { role: 'user', content: [{ type: 'tool_result', tool_use_id: 'last', content: 'latest' }] }] })
  const manyFit = fitRequest(many, root)
  assert.ok(Buffer.byteLength(manyFit.body) <= REQUEST_BYTES)
  assert.equal(JSON.parse(manyFit.body).messages[1].content[0].content, 'latest', 'the latest tool result is never touched')

  // /v1/messages is forwarded to <upstream>/messages, with the key in x-api-key accepted locally.
  const seen = []
  const upstream = createServer((req, res) => { let n = 0; req.on('data', c => { n += c.length }); req.on('end', () => { seen.push({ url: req.url, auth: req.headers.authorization, bytes: n }); res.writeHead(200, { 'content-type': 'text/event-stream', 'x-humanstudy-request-id': '11111111-2222-4333-8444-555555555555' }); res.end('event: message_stop\ndata: {"type":"message_stop"}\n\n') }) })
  await new Promise(r => upstream.listen(0, '127.0.0.1', r))
  const linked = []
  const transport = await startRequestTransport({ project: root, upstream: `http://127.0.0.1:${upstream.address().port}/v1`, key: 'upstream-key', onRequest: (id, session) => linked.push([id, session]) })
  try {
    const post = (path, headers, body = '{"messages":[]}') => fetch(transport.baseURL + path, { method: 'POST', headers, body })
    const ok = await post('/messages', { 'x-api-key': transport.token, 'x-opencode-session-id': 'ses_child', 'x-opencode-parent-session-id': 'ses_parent' })
    assert.equal(ok.status, 200)
    assert.deepEqual(linked, [['11111111-2222-4333-8444-555555555555', 'ses_parent']], 'a call is linked to its conversation (a subagent to its parent)')
    assert.match(await ok.text(), /message_stop/)
    assert.deepEqual(seen.map(s => [s.url, s.auth]), [['/v1/messages', 'Bearer upstream-key']])
    assert.equal((await post('/messages', { 'x-api-key': 'wrong' })).status, 401)
    assert.equal((await post('/other', { 'x-api-key': transport.token })).status, 404)
    const big = await post('/messages', { 'x-api-key': transport.token }, raw)
    assert.equal(big.status, 200)
    assert.ok(seen.at(-1).bytes <= REQUEST_BYTES, 'a large native body is fitted before it leaves the computer')
  } finally { transport.close(); upstream.close() }
  console.log('native transport ok')
} finally { rmSync(root, { recursive: true, force: true }) }
