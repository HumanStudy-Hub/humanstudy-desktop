// Threads test (mock kernel, temp project folder, no network):
//   node src/main/threads.test.mjs
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { existsSync, mkdtempSync, readFileSync, readdirSync, rmSync, writeFileSync, unlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const out = mkdtempSync(join(tmpdir(), 'threads-test-'))
await build({
  entryPoints: [join(here, 'threads-core.ts'), join(here, 'kernel', 'index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outdir: out,
  logLevel: 'error',
})
const T = await import(pathToFileURL(join(out, 'threads-core.js')).href)
const K = await import(pathToFileURL(join(out, 'kernel', 'index.js')).href)

// ---- a tool that reads a run's private answers keeps no output in the stored conversation --------------
{
  let n = 0
  const ids = () => `p${++n}`
  const at = () => '2026-01-01T00:00:00.000Z'
  for (const input of [{ filePath: '/Users/r/study/artifacts/simulations/2026-11-26-1000/.private/answers.jsonl' },
    { command: 'cat answers.jsonl', workdir: '/Users/r/study/artifacts/simulations/x/.private' },
    { command: 'cat .private/answers.jsonl', workdir: '/Users/r/study/artifacts/simulations/x' }]) {
    let ms = T.appendEvent([], { sessionId: 's', type: 'tool', tool: 'read', text: 'running', input }, at, ids)
    ms = T.appendEvent(ms, { sessionId: 's', type: 'tool', tool: 'read', text: 'completed', output: '{"answers": {"q": "held wording"}}' }, at, ids)
    const part = ms[0].parts[0]
    assert.equal(part.output, T.PRIVATE_RUN_FILE, JSON.stringify(input))
    assert.ok(!JSON.stringify(ms).includes('held wording'))
  }
  const ok = T.appendEvent([], { sessionId: 's', type: 'tool', tool: 'read', text: 'completed', input: { filePath: 'artifacts/simulations/x/steps.jsonl' }, output: 'steps' }, at, ids)
  assert.equal(ok[0].parts[0].output, 'steps')
}

// ---- appendEvent ---------------------------------------------------------------------
{
  let n = 0
  const ids = () => `x${++n}`
  const at = () => '2026-01-01T00:00:00.000Z'
  const ev = (type, o = {}) => ({ sessionId: 's', type, ...o })
  let ms = []
  ms = T.appendEvent(ms, ev('status', { text: 'busy' }), at, ids)
  assert.equal(ms.length, 0)
  const frozen = Object.freeze([])
  ms = T.appendEvent(frozen, ev('text', { text: 'Hel' }), at, ids)
  ms = T.appendEvent(ms, ev('text', { text: 'lo' }), at, ids)
  assert.deepEqual(ms[0].parts, [{ kind: 'text', text: 'Hello' }])
  ms = T.appendEvent(ms, ev('tool', { tool: 'bash', text: 'pending', detail: '{}' }), at, ids)
  ms = T.appendEvent(ms, ev('tool', { tool: 'bash', text: 'running', detail: 'ls' }), at, ids)
  ms = T.appendEvent(ms, ev('tool', { tool: 'bash', text: 'completed', detail: 'ls' }), at, ids)
  assert.equal(ms[0].parts.length, 2)
  assert.deepEqual(ms[0].parts[1], { kind: 'tool', tool: 'bash', detail: 'ls', state: 'completed' })
  // a finished tool is not overwritten by the next call of the same tool
  ms = T.appendEvent(ms, ev('tool', { tool: 'bash', text: 'running', detail: 'pwd' }), at, ids)
  assert.equal(ms[0].parts.length, 3)
  // a permission card between a tool's pending and running events does not split the tool row
  {
    let t = []
    t = T.appendEvent(t, ev('tool', { tool: 'bash', text: 'pending', detail: '{}' }), at, ids)
    t = T.appendEvent(t, ev('permission', { permission: { id: 'per_9', type: 'bash', title: 'ls -la', patterns: ['ls -la'] } }), at, ids)
    t = T.appendEvent(t, ev('tool', { tool: 'bash', text: 'running', detail: 'ls -la' }), at, ids)
    const tools = t[0].parts.filter((p) => p.kind === 'tool')
    assert.equal(tools.length, 1)
    assert.equal(tools[0].detail, 'ls -la')
  }
  // permission request, then its answer
  ms = T.appendEvent(ms, ev('permission', { permission: { id: 'per_1', type: 'bash', title: 'pwd', patterns: ['pwd'] } }), at, ids)
  const before = ms
  ms = T.appendEvent(ms, ev('permission', { permission: { id: 'per_1', type: 'bash', title: 'pwd' } }), at, ids)
  assert.equal(ms[0].parts.length, 4, 'a repeated request is not added twice')
  ms = T.appendEvent(ms, ev('permission', { permission: { id: 'per_1', type: '', resolved: 'once' } }), at, ids)
  assert.equal(ms[0].parts[3].resolved, 'once')
  assert.equal(before[0].parts[3].resolved, undefined, 'input not mutated')
  ms = T.appendEvent(ms, ev('permission', { permission: { id: 'per_zzz', type: '', resolved: 'once' } }), at, ids)
  assert.equal(ms[0].parts.length, 4)
  ms = T.appendEvent(ms, ev('error', { text: 'boom' }), at, ids)
  assert.deepEqual(ms[0].parts.at(-1), { kind: 'error', text: 'boom' })
  // a new assistant message after a user message; late permission answer reaches the earlier one
  ms = [...ms, { id: 'u', role: 'user', parts: [{ kind: 'text', text: 'hi' }], at: at() }]
  ms = T.appendEvent(ms, ev('text', { text: 'next' }), at, ids)
  assert.equal(ms.length, 3)
  assert.equal(ms[2].role, 'assistant')
  assert.equal(T.autoTitle('  What   is\nthe design? '), 'What is the design?')
  assert.equal(T.autoTitle('x'.repeat(100)).length, 60)
  assert.equal(T.autoTitle('   '), 'New thread')
  assert.deepEqual(T.addUsage({ input: 1, output: 2, cost: 0.5 }, { input: 3, output: 4 }), { input: 4, output: 6, cost: 0.5 })
  assert.match(T.contextPrompt(ms, 'and now?'), /User: hi[\s\S]*and now\?$/)
  console.log('appendEvent ok')
}

// Session recovery must retain the beginning and end of long conversations and tool outputs.
{
  const payload = 'begin ' + 'research detail '.repeat(5000) + ' end'
  const history = [{ id: 'u', role: 'user', at: 'now', parts: [{ kind: 'text', text: payload }] },
    { id: 'a', role: 'assistant', at: 'now', parts: [{ kind: 'tool', tool: 'read', detail: payload, input: { path: 'sources/data.csv' }, output: payload, state: 'completed' }] }]
  const prompt = T.contextPrompt(history, 'Continue')
  assert.ok(prompt.includes('User: ' + payload))
  assert.ok(prompt.includes(JSON.stringify({ tool: 'read', detail: payload, input: { path: 'sources/data.csv' }, output: payload, state: 'completed' })))
  assert.ok(!prompt.includes('[earlier messages omitted]'))
}

// ---- capture hook: each part once, when final; tool input/output are stored ---------------
{
  const dir = mkdtempSync(join(tmpdir(), 'workspace-context-'))
  const captured = []
  const manager = new T.ThreadManager({ kernelName: () => 'mock', start: async () => 'ctx-session', resume: async () => null }, () => undefined, { onCapture: c => captured.push(c) })
  const thread = await manager.create(dir)
  const focus = { project:'Paper project', programId:'p1', study:{id:'study2',title:'Study 2',type:'empirical'}, activeTab:'file', openTabs:['study','paper','artifacts/report.md'], file:{path:'artifacts/report.md',ext:'md',unsaved:true} }
  const sent = manager.beforeSend(thread.kernelSessionId, '这里需要改什么？', focus)
  assert.ok(sent.startsWith('这里需要改什么？'))
  assert.ok(sent.includes('"id":"study2"') && sent.includes('"unsaved":true'))
  focus.study.id = 'study3' // A later view switch must not rewrite a past turn's focus.
  const stored = await manager.get(dir, thread.id)
  assert.equal(stored.messages[0].parts[0].text, '这里需要改什么？', 'UI metadata must not clutter the chat bubble')
  assert.equal(stored.messages[0].workspace.study.id, 'study2')
  assert.equal(captured[0].workspace.study.id, 'study2')
  await manager.flush()
  const saved = JSON.parse(readFileSync(join(dir,'.humanstudy','threads',`${thread.id}.json`),'utf8'))
  assert.equal(saved.messages[0].workspace.file.path,'artifacts/report.md')
  assert.ok(T.contextPrompt(saved.messages, '继续').includes('"id":"study2"'), 'thread recovery must preserve historic UI focus')
}

{
  const caps = []
  const m = new T.ThreadManager({ kernelName: () => 'mock', start: async () => 'sess-1', resume: async () => null }, () => undefined, { saveDelayMs: 1, onCapture: (c) => caps.push(c) })
  const th = await m.create(mkdtempSync(join(tmpdir(), 'cap-')))
  const sid = th.kernelSessionId
  m.beforeSend(sid, 'hello')
  const ev = (e) => m.onEvent({ sessionId: sid, ...e })
  ev({ type: 'text', text: 'Looking' })
  ev({ type: 'text', text: ' now.' })
  assert.equal(caps.filter((c) => c.role === 'assistant').length, 0) // text not final yet
  ev({ type: 'tool', tool: 'bash', text: 'running', input: { command: 'ls' } })
  assert.equal(caps.filter((c) => c.role === 'assistant').length, 1) // the text is final once a tool follows
  ev({ type: 'tool', tool: 'bash', text: 'completed', detail: 'ls', output: 'a.txt' })
  ev({ type: 'permission', permission: { id: 'p1', type: 'bash', title: 'rm x' } })
  ev({ type: 'permission', permission: { id: 'p1', type: '', resolved: 'once' } })
  ev({ type: 'usage', usage: { input: 3, output: 4 } })
  ev({ type: 'done' })
  ev({ type: 'done' })
  const parts = caps.filter((c) => c.kind === 'part')
  assert.deepEqual(parts.map((c) => c.part.kind), ['text', 'text', 'tool', 'permission'])
  const tool = parts.find((c) => c.part.kind === 'tool')
  assert.deepEqual([tool.part.input, tool.part.output, tool.part.state], [{ command: 'ls' }, 'a.txt', 'completed'])
  assert.equal(parts[3].part.resolved, 'once')
  assert.ok(parts.every((c) => c.threadId === th.id && c.messageId))
  assert.equal(caps.filter((c) => c.kind === 'usage').length, 1)
  assert.equal(new Set(parts.map((c) => `${c.messageId}:${c.index}`)).size, parts.length) // never twice
  console.log('capture ok')
}

// ---- manager with the mock kernel ------------------------------------------------------
const project = mkdtempSync(join(tmpdir(), 'threads-proj-'))
let kernel = new K.MockKernel({ tickMs: 1 })
const changed = []
const host = () => ({
  kernelName: () => kernel.name,
  start: (dir) => kernel.startSession(dir),
  resume: (dir, sid) => kernel.resumeSession(dir, sid),
})
const mk = () => {
  const m = new T.ThreadManager(host(), (e) => changed.push(e), { saveDelayMs: 5 })
  kernel.onEvent((e) => m.onEvent(e))
  return m
}
let mgr = mk()

async function turn(m, sid, text) {
  const done = new Promise((resolve) => {
    const off = kernel.onEvent((e) => {
      if (e.sessionId === sid && e.type === 'done') (off(), resolve())
    })
  })
  const prompt = m.beforeSend(sid, text)
  await kernel.send(sid, prompt)
  await done
  await m.flush() // Await persistence rather than assuming disk writes finish within 20 ms.
  return prompt
}

const t = await mgr.create(project)
assert.equal(t.messages.length, 0)
assert.equal(t.kernel, 'mock')
assert.deepEqual(await mgr.list(project), [], 'empty threads are not listed')
assert.ok(!existsSync(join(project, '.humanstudy', 'threads')))

await turn(mgr, t.kernelSessionId, 'Summarise the study design in detail please')
let got = await mgr.get(project, t.id)
assert.equal(got.title, 'Summarise the study design in detail please')
assert.equal(got.messages.length, 2)
assert.equal(got.messages[0].role, 'user')
assert.equal(got.messages[1].role, 'assistant')
assert.match(got.messages[1].parts[0].text, /You asked/)
assert.ok(got.messages[1].parts.some((p) => p.kind === 'tool' && p.tool === 'read' && p.state === 'completed'))
assert.ok(got.usage.input > 0 && got.usage.output > 0)
// Native IDs, undo snapshots, archives and per-thread model choices survive restarts.
{
  const dir=mkdtempSync(join(tmpdir(),'native-threads-'))
  const restored=[]
  const host={kernelName:()=> 'opencode',start:async()=> 'native-session',resume:async(_dir,sid)=>sid,restore:async(sid,selection)=>restored.push({sid,selection})}
  const native=new T.ThreadManager(host,()=>{})
  const thread=await native.create(dir)
  const sid=thread.kernelSessionId,long='完整研究原文 '.repeat(12000)+'FINAL'
  native.beforeSend(sid,long)
  native.onEvent({sessionId:sid,type:'identity',detail:'msg_native_1'})
  native.onEvent({sessionId:sid,type:'text',text:long})
  const selection={agent:'plan',model:{providerID:'fixture',modelID:'research'},variant:'low'}
  native.rememberSelection(sid,selection)
  await native.flush()
  assert.equal((await native.get(dir,thread.id)).messages[0].nativeId,'msg_native_1')
  const undone=await native.fromNative(dir,sid,[],'Native title',true)
  assert.equal(undone.id,thread.id)
  const snapshots=readdirSync(join(dir,'.humanstudy','thread-history',thread.id))
  const snapshot=JSON.parse(readFileSync(join(dir,'.humanstudy','thread-history',thread.id,snapshots[0]),'utf8'))
  assert.equal(snapshot.messages[0].parts[0].text,long)
  assert.equal(snapshot.messages[1].parts[0].text,long)
  native.archiveSession(sid);await native.flush()
  assert.equal((await native.list(dir)).length,0)
  const restarted=new T.ThreadManager(host,()=>{})
  const opened=await restarted.fromNative(dir,sid,[],'Native title')
  assert.equal(opened.id,thread.id,'opening an archived native session must reuse its local thread')
  assert.equal(opened.archived,false)
  const resumed=await restarted.resume(dir,thread.id)
  assert.deepEqual(resumed.nativeSelection,selection)
  assert.deepEqual(restored.at(-1),{sid,selection})
  await restarted.flush()
  assert.equal(readdirSync(join(dir,'.humanstudy','threads')).filter(n=>n.endsWith('.json')).length,1)
  rmSync(dir,{recursive:true,force:true})
}

await mgr.flush()
const file = join(project, '.humanstudy', 'threads', `${t.id}.json`)
assert.ok(existsSync(file))
const disk = JSON.parse(readFileSync(file, 'utf8'))
assert.equal(disk.kernelSessionId, t.kernelSessionId)
assert.equal(disk.messages.length, 2)
assert.ok(changed.some((c) => c.id === t.id && c.dir === project))

// kernel title replaces the auto title, a user rename wins over later kernel titles
mgr.onEvent({ sessionId: t.kernelSessionId, type: 'title', text: 'Study design overview' })
await new Promise((r) => setTimeout(r, 20))
assert.equal((await mgr.get(project, t.id)).title, 'Study design overview')
await mgr.rename(project, t.id, 'My name')
mgr.onEvent({ sessionId: t.kernelSessionId, type: 'title', text: 'Kernel again' })
assert.equal((await mgr.get(project, t.id)).title, 'My name')

// permission recorded and resolved
{
  const offs = []
  const sid = t.kernelSessionId
  const answered = new Promise((resolve) =>
    offs.push(
      kernel.onEvent((e) => {
        if (e.sessionId === sid && e.type === 'permission' && !e.permission.resolved)
          setTimeout(() => kernel.reply(sid, e.permission.id, 'always').then(resolve), 5)
      })
    )
  )
  await turn(mgr, sid, 'please run it')
  await answered
  offs.forEach((o) => o())
  got = await mgr.get(project, t.id)
  const perm = got.messages.at(-1).parts.find((p) => p.kind === 'permission')
  assert.equal(perm?.type, 'bash')
  assert.equal(perm?.resolved, 'always')
}

// second thread, list order, then a restart of everything (new kernel, new manager)
const t2 = await mgr.create(project)
await turn(mgr, t2.kernelSessionId, 'Second thread')
let list = await mgr.list(project)
assert.deepEqual(list.map((x) => x.id), [t2.id, t.id])
assert.equal(list[1].title, 'My name')
assert.equal(list[1].messageCount, got.messages.length)

await mgr.flush()
await kernel.dispose()
kernel = new K.MockKernel({ tickMs: 1 })
mgr = mk()
const r = await mgr.resume(project, t.id)
assert.equal(r.resumedWithContext, true, 'lost session -> new session with context')
assert.notEqual(r.kernelSessionId, t.kernelSessionId)
assert.equal(r.messages.length, got.messages.length)
const first = await turn(mgr, r.kernelSessionId, 'And what next?')
assert.match(first, /<transcript>[\s\S]*Summarise the study design[\s\S]*<\/transcript>[\s\S]*And what next\?$/)
const second = await turn(mgr, r.kernelSessionId, 'Thanks')
assert.equal(second, 'Thanks', 'context only goes with the first prompt')
const after = await mgr.get(project, t.id)
assert.equal(after.messages[got.messages.length].parts[0].text, 'And what next?', 'stored message is the original text')
assert.equal(after.kernelSessionId, r.kernelSessionId)

// resume while the kernel still has the session: re-attach, nothing lost, no context
const again = await mgr.resume(project, t.id)
assert.equal(again.kernelSessionId, r.kernelSessionId)
assert.equal(again.messages.length, after.messages.length)
await mgr.flush()

// adopt (legacy startSession path): lazily saved
const sid = await kernel.startSession(project)
const adopted = mgr.adopt(project, sid)
assert.ok(!existsSync(join(project, '.humanstudy', 'threads', `${adopted.id}.json`)))
await turn(mgr, sid, 'Legacy')
assert.ok(existsSync(join(project, '.humanstudy', 'threads', `${adopted.id}.json`)))

// delete and bad ids
await mgr.delete(project, t2.id)
assert.ok(!existsSync(join(project, '.humanstudy', 'threads', `${t2.id}.json`)))
assert.ok(!(await mgr.list(project)).some((x) => x.id === t2.id))
await assert.rejects(mgr.get(project, '../etc/passwd'))
await assert.rejects(mgr.delete(project, '../x'))
assert.equal(readdirSync(join(project, '.humanstudy', 'threads')).filter((f) => f.endsWith('.tmp')).length, 0)

// Real filesystem failure blocks quit; retry preserves the complete final reply.
const failDir = mkdtempSync(join(tmpdir(), 'threads-disk-failure-'))
const failing = new T.ThreadManager({kernelName:()=> 'mock',start:async()=> 'failed-session',resume:async()=>null},()=>{}, {saveDelayMs:60_000})
const unsaved = await failing.create(failDir)
writeFileSync(join(failDir, '.humanstudy'), 'blocks directory creation')
failing.beforeSend(unsaved.kernelSessionId, 'Keep the complete reply')
const lastReply = 'complete content '.repeat(10000) + 'FINAL SENTENCE'
failing.onEvent({sessionId:unsaved.kernelSessionId,type:'text',text:lastReply})
const oldError=console.error
try {
  console.error=()=>{}
  await assert.rejects(failing.flush(), /Could not save conversations/)
} finally { console.error=oldError }
unlinkSync(join(failDir,'.humanstudy'))
await failing.flush()
const saved=JSON.parse(readFileSync(join(failDir,'.humanstudy','threads',unsaved.id+'.json'),'utf8'))
assert.equal(saved.messages.at(-1).parts[0].text,lastReply)
rmSync(failDir,{recursive:true,force:true})

// Project sync: one project's pending conversations are written now, and after its files were replaced the
// in-memory copies are dropped so the next read loads the new files.
{
  const dir = mkdtempSync(join(tmpdir(), 'threads-sync-'))
  const m = new T.ThreadManager({kernelName:()=> 'mock',start:async()=> 'sync-session',resume:async()=>null},()=>{}, {saveDelayMs:60_000})
  const t = await m.create(dir)
  m.beforeSend(t.kernelSessionId, 'Pending until the project syncs')
  const file = join(dir, '.humanstudy', 'threads', t.id + '.json')
  assert.equal(existsSync(file), false, 'still waiting for its save delay')
  await m.flushDir(dir)
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).messages[0].parts[0].text, 'Pending until the project syncs')
  const pulled = JSON.parse(readFileSync(file, 'utf8'))
  pulled.title = 'From the other device'
  writeFileSync(file, JSON.stringify(pulled))
  await m.forgetDir(dir)
  assert.equal((await m.get(dir, t.id)).title, 'From the other device')
  await m.flush()
  assert.equal(JSON.parse(readFileSync(file, 'utf8')).title, 'From the other device', 'quitting never writes the old copy back')
  rmSync(dir, { recursive: true, force: true })
}

await mgr.flush()
await kernel.dispose()
rmSync(out, { recursive: true, force: true })
rmSync(project, { recursive: true, force: true })
// A conversation never continues on another model route (own key <-> hosted, another provider), not even by replay.
{
  let route = 'humanstudy', starts = 0
  const dir = mkdtempSync(join(tmpdir(), 'route-'))
  const m = new T.ThreadManager({ kernelName: () => 'mock', route: () => route, start: async () => `s${++starts}`, resume: async () => null }, () => undefined, { saveDelayMs: 1 })
  const th = await m.create(dir)
  assert.equal(th.route, 'humanstudy')
  m.beforeSend(th.kernelSessionId, 'hello')
  m.onEvent({ sessionId: th.kernelSessionId, type: 'done' })
  await m.flush()
  route = 'own:anthropic'
  const before = starts
  await assert.rejects(m.resume(dir, th.id), /model source changed/)
  assert.equal(starts, before, 'no session was started on the other route')
  route = 'humanstudy'
  const again = await m.resume(dir, th.id)
  assert.equal(again.route, 'humanstudy')
  await m.flush()
  // A legacy conversation (no route of its own) whose kernel session is known to another route, or whose host refuses
  // the resume for that reason, is refused too, never replayed on a new session.
  const legacyHost = { kernelName: () => 'mock', route: () => 'own:openai', sessionRoute: () => 'humanstudy', start: async () => { starts++; return 'x' }, resume: async () => { throw new Error(T.ROUTE_CHANGED) } }
  const legacy = new T.ThreadManager(legacyHost, () => undefined, { saveDelayMs: 1 })
  const n = starts
  await assert.rejects(legacy.resume(dir, th.id), /model source changed/)
  const refusing = new T.ThreadManager({ ...legacyHost, sessionRoute: () => undefined }, () => undefined, { saveDelayMs: 1 })
  route = 'own:openai'
  await assert.rejects(refusing.resume(dir, th.id), /model source changed/)
  assert.equal(starts, n)
  // After a restart (fresh manager, no session knowledge) the transcript's own route still decides.
  const fresh = new T.ThreadManager({ kernelName: () => 'mock', route: () => 'own:openai', start: async () => 'y', resume: async () => null }, () => undefined, { saveDelayMs: 1 })
  await assert.rejects(fresh.resume(dir, th.id), /model source changed/)
  // Settings changing while a resume is awaited: the replacement session is refused, never given the transcript.
  let live = 'humanstudy'
  const racing = new T.ThreadManager({ kernelName: () => 'mock', route: () => live, resume: async () => null,
    start: async () => { live = 'own:anthropic'; return 'z' } }, () => undefined, { saveDelayMs: 1 })
  await assert.rejects(racing.resume(dir, th.id), /model source changed/)
  // A->B->A while waiting: the replacement session runs on B (its recorded route) and is refused.
  const started = {}
  const aba = new T.ThreadManager({ kernelName: () => 'mock', route: () => 'humanstudy', resume: async () => null, sessionRoute: id => started[id],
    start: async () => { started.w = 'own:anthropic'; return 'w' } }, () => undefined, { saveDelayMs: 1 })
  await assert.rejects(aba.resume(dir, th.id), /model source changed/)
  // Opened natively on another route's kernel (route index lost): refused.
  const opener = new T.ThreadManager({ kernelName: () => 'mock', route: () => 'humanstudy', resume: async () => null, start: async () => 'v', sessionRoute: () => 'own:openai' }, () => undefined, { saveDelayMs: 1 })
  const reopened = await T.ThreadManager.prototype.load.call(opener, dir, th.id)
  await assert.rejects(opener.fromNative(dir, reopened.kernelSessionId, [], 't'), /model source changed/)
  rmSync(dir, { recursive: true, force: true })
}
console.log('threads ok')
