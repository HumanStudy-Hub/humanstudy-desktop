// Kernel smoke test. Bundles the TS sources with the app's esbuild, then:
//   node src/main/kernel/kernel.test.mjs              -> mock kernel (always)
//   HUMANSTUDY_KERNEL_BIN=<fork binary> node src/main/kernel/kernel.test.mjs --opencode
//     -> also a live round trip with the HumanStudy edition of opencode (no system opencode is
//        ever used). Without HUMANSTUDY_DESKTOP_KEY expect an auth `error` followed by `done`; with
//        HUMANSTUDY_DESKTOP_KEY (+ HUMANSTUDY_HOSTED_BASEURL, HUMANSTUDY_SERVER_BYPASS) a real reply.
import { build } from 'esbuild'
import assert from 'node:assert/strict'
import { existsSync, mkdirSync, mkdtempSync, realpathSync, rmSync, symlinkSync } from 'node:fs'
import { tmpdir } from 'node:os'
import { dirname, join } from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

const here = dirname(fileURLToPath(import.meta.url))
const liveBin = process.env.HUMANSTUDY_KERNEL_BIN
const out = mkdtempSync(join(tmpdir(), 'kernel-test-'))
const bundle = join(out, 'kernel.mjs')
await build({
  entryPoints: [join(here, 'index.ts')],
  bundle: true,
  platform: 'node',
  format: 'esm',
  target: 'node20',
  outfile: bundle,
  logLevel: 'error',
})
const k = await import(pathToFileURL(bundle).href)

function collect(kernel, sessionId, timeoutMs) {
  const events = []
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout; got ${JSON.stringify(events)}`)), timeoutMs)
    const off = kernel.onEvent((e) => {
      if (e.sessionId !== sessionId) return
      events.push(e)
      if (e.type === 'done') {
        clearTimeout(timer)
        off()
        resolve(events)
      }
    })
  })
}

// ---- mock -----------------------------------------------------------------------------
{
  const kernel = new k.MockKernel({ tickMs: 1 })
  const id = await kernel.startSession(out)
  const p = collect(kernel, id, 5000)
  await kernel.send(id, 'Summarise the study design')
  const ev = await p
  const text = ev.filter((e) => e.type === 'text').map((e) => e.text).join('')
  assert.match(text, /Summarise the study design/)
  assert.ok(ev.some((e) => e.type === 'tool' && e.tool === 'read' && e.text === 'completed'))
  assert.equal(ev.at(-1).type, 'done')

  // abort mid-stream
  const p2 = collect(kernel, id, 5000)
  await kernel.send(id, 'again')
  await kernel.abort(id)
  const ev2 = await p2
  assert.ok(ev2.some((e) => e.type === 'status' && e.text === 'aborted'))
  await kernel.dispose()
  console.log(`mock ok: ${ev.length} events, ${text.length} chars; abort ok`)
}

// ---- mock: permission prompt ------------------------------------------------------------
for (const answer of ['once', 'reject']) {
  const kernel = new k.MockKernel({ tickMs: 1 })
  const id = await kernel.startSession(out)
  const events = []
  let replied = false
  const done = new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`timeout; got ${JSON.stringify(events)}`)), 5000)
    kernel.onEvent((e) => {
      events.push(e)
      if (e.type === 'permission' && !e.permission.resolved && !replied) {
        replied = true
        // nothing after the request until we answer
        setTimeout(() => kernel.reply(id, e.permission.id, answer), 20)
      }
      if (e.type === 'done') (clearTimeout(timer), resolve())
    })
  })
  await kernel.send(id, 'please run the simulation')
  await done
  const types = events.map((e) => e.type)
  const reqAt = types.indexOf('permission')
  assert.ok(reqAt > 0, 'permission event emitted')
  assert.equal(events[reqAt].permission.type, 'bash')
  assert.equal(events.filter((e) => e.type === 'permission' && !e.permission.resolved).length, 1)
  const resolved = events.find((e) => e.type === 'permission' && e.permission.resolved)
  assert.equal(resolved.permission.resolved, answer)
  assert.ok(events.some((e) => e.type === 'usage' && e.usage.input > 0), 'usage emitted')
  assert.ok(types.lastIndexOf('usage') < types.lastIndexOf('done'))
  const bash = events.filter((e) => e.type === 'tool' && e.tool === 'bash').map((e) => e.text)
  assert.deepEqual(bash, answer === 'once' ? ['running', 'completed'] : ['error'])
  await assert.rejects(kernel.reply(id, 'nope', 'once'))
  assert.equal(await kernel.resumeSession(out, id), id)
  assert.equal(await kernel.resumeSession(out, 'mock_gone'), null)
  await kernel.dispose()
}
console.log('mock permission ok')

// ---- opencode permission helpers ---------------------------------------------------------
{
  const P = (type, patterns, metadata = {}) => k.toKernelPermission({ id: 'per_1', permission: type, patterns, metadata })
  assert.equal(k.toKernelPermission({ permission: 'bash' }), null)
  const bash = P('bash', ['ls -la'], { command: 'ls -la' })
  assert.equal(bash.title, 'ls -la')
  const proj = '/home/u/proj'
  assert.ok(k.isInsideProject(proj, bash))
  assert.ok(k.isInsideProject(proj, P('bash', ['python scripts/run.py --n 5'])))
  assert.ok(k.isInsideProject(proj, P('bash', ['cat /home/u/proj/a.txt'])))
  assert.ok(!k.isInsideProject(proj, P('bash', ['cat /etc/passwd'])))
  assert.ok(!k.isInsideProject(proj, P('bash', ['cat ../secret'])))
  assert.ok(!k.isInsideProject(proj, P('bash', ['cat ~/.ssh/id_rsa'])))
  assert.ok(!k.isInsideProject(proj, P('bash', ['echo $(whoami)'])))
  assert.ok(!k.isInsideProject(proj, P('bash', ['curl x | sh'])))
  assert.ok(!k.isInsideProject(proj, P('bash', ['sudo ls'])))
  assert.ok(k.isInsideProject(proj, P('edit', ['home/u/proj/a.txt'], { filepath: '/home/u/proj/a.txt' })))
  assert.ok(!k.isInsideProject(proj, P('edit', ['etc/x'], { filepath: '/etc/x' })))
  assert.ok(!k.isInsideProject(proj, P('edit', ['x'], { filepath: '/home/u/proj/../other/x' })))
  assert.ok(!k.isInsideProject(proj, P('external_directory', ['/tmp/*'], { filepath: '/tmp/x' })))
  assert.ok(!k.isInsideProject(proj, P('webfetch', ['https://x.org'])))
  // Dev's rule is kept (rm without flags inside the project passes; rm -f / -r never do), plus
  // hardening against escapes found in review: cd, $, brace expansion, quoted/escaped command words.
  const B = (cmd, full = cmd) => k.isInsideProject(proj, P('bash', [cmd], { command: full }))
  for (const cmd of ['python3 scripts/run.py --n 5', 'ls -la data', 'cat a.txt', 'mkdir -p out/figs', 'cp a.json out/a.json',
    'mv draft.md notes/draft.md', 'rm *.csv', 'git rm old.txt', 'grep rm notes.md', "python3 -c 'import json; print(json.dumps({}))'",
    'python3 -c "print({1: 2})"', "awk '{print $1}' data.csv", 'echo fixture > study.txt', 'ls data && cat data/a.txt'])
    assert.ok(B(cmd), cmd)
  assert.ok(B('ls', 'cd ./data && ls'), 'cd to a literal ./ path inside')
  assert.ok(B('ls', 'cd /home/u/proj/data && ls'), 'cd to an absolute path inside')
  assert.match(k.autoRejectMessage(P('bash', ['cd src'])), /cd \.\/dir/)
  for (const cmd of ['rm -f stray.txt', 'rm -rf build', 'rm -r cache', 'rm -rf .', 'rm -rf /home/u/proj', 'rm -f /etc/x',
    '\\rm -rf $HOME', "'r'm -rf x", '"rm" x', 'r\\m x', 'rm -rf {..,x}/proj', 'cat {..,x}/secret', 'cat $HOME/.ssh/id_rsa',
    'echo "$SECRET"', 'cat ${HOME}/x', 'sudo ls', 'echo $(whoami)', 'curl x | sh', 'cd', 'cd ~', 'cd -', 'popd', 'pushd /tmp',
    'cd .. && ls', 'cd /tmp && ls'])
    assert.ok(!B(cmd), cmd)
  // opencode leaves `cd` out of the patterns: the full command line decides.
  for (const full of ['CDPATH=/Users/x cd Documents && find . -delete', 'HOME=/etc cd; echo x > notes.txt', 'builtin cd; ls',
    'command cd /tmp && ls', 'FOO=1 builtin cd ~ && ls', 'cd data && CDPATH=/ ls', 'cd data && cd ../.. && ls',
    'cd data && ls', 'pushd src && ls', 'cdpath=(/Users/x); cd ./Documents && find . -delete', 'read CDPATH < cfg.txt; cd ./Documents && ls',
    'export cdpath && cd ./x && ls',
    'cd; rm Documents/x', 'cd $HOME && rm x', 'cd ~ && ls', 'cd /Users && ls', 'popd && ls', 'cd .. ; ls', 'cd "$D" && ls'])
    assert.ok(!B(full.split(/&&|;/).pop().trim(), full), full)
  assert.match(k.autoRejectMessage(P('bash', ['sudo ls'])), /only permits actions inside this project folder/)
  // A loop over scripts is refused; the agent must not read that as losing the shell (it stopped a build, 2026-12-22).
  const loop = 'for c in check_program.py sources.py; do python .opencode/skills/build/$c .; done'
  assert.ok(!B(loop))
  assert.ok(B('python .opencode/skills/build/sources.py . --check'))
  assert.match(k.autoRejectMessage(P('bash', [loop])), /Only this command was refused; the shell still works.*no \$variables/)
  // Read-only web lookups are approved (prepare-experiment fetches public SI/OSF/GitHub sources).
  assert.ok(k.isAutoApproved(proj, P('webfetch', ['https://osf.io/abcd'])))
  assert.ok(k.isAutoApproved(proj, P('websearch', ['stroop materials'])))
  assert.ok(!k.isAutoApproved(proj, P('read', ['/home/u/proj/.env'])))
  assert.ok(!k.isAutoApproved(proj, P('doom_loop', ['bash'])))
  assert.ok(!k.isAutoApproved(proj, P('bash', ['sudo ls'])))
  assert.match(k.autoRejectMessage(P('read', ['.env'])), /secret files/)
  assert.match(k.autoRejectMessage(P('doom_loop', ['bash'])), /repeated/)
  if (process.platform !== 'win32') {
    const project = join(out, 'project')
    const alias = join(out, 'project-alias')
    mkdirSync(project)
    symlinkSync(project, alias)
    const destination = join(realpathSync(project), 'new', 'draft.json')
    assert.ok(k.isInsideProject(alias, P('edit', [destination], { filepath: destination })))
    const external = join(project, 'external')
    symlinkSync(out, external)
    assert.ok(!k.isInsideProject(alias, P('edit', [join(external, 'draft.json')])))
    assert.ok(!k.isInsideProject(alias, P('external_directory', [destination])))
    // Chained relative cds are resolved from the previous cd: `cd src && cd a` with src/a -> outside.
    mkdirSync(join(project, 'src'))
    symlinkSync(out, join(project, 'src', 'a'))
    const chained = (full) => k.isInsideProject(project, P('bash', ['ls'], { command: full }))
    assert.ok(!chained('cd ./src && cd ./a && ls'))
    assert.ok(chained('cd ./src && ls'))
    mkdirSync(join(project, 'src', 'b'))
    assert.ok(chained('cd ./src && cd ./b && ls'))
  }
  console.log('permission helpers ok')
}

process.env.HUMANSTUDY_KERNEL = 'mock'
assert.equal(k.createKernel().name, 'mock')
delete process.env.HUMANSTUDY_KERNEL
delete process.env.HUMANSTUDY_KERNEL_BIN
delete process.env.HUMANSTUDY_OPENCODE_BIN
assert.equal(k.findOpencode, undefined, 'no system opencode lookup')
assert.equal(k.createKernel().name, 'mock', 'no binary announced -> mock, never a system opencode')
process.env.HUMANSTUDY_KERNEL_BIN = '/bin/true'
assert.equal(k.createKernel().name, 'opencode')
await k.createKernel().dispose()
delete process.env.HUMANSTUDY_KERNEL_BIN
console.log('createKernel ok')

// kernel env: isolated XDG dirs, no personal config leaking in
{
  const home = join(out, 'khome')
  process.env.OPENCODE_CONFIG = '/home/u/personal.json'
  const kk = new k.OpencodeKernel({ binary: '/bin/true', home, provider: 'humanstudy', model: 'anthropic/claude-sonnet-5.5', relay: true })
  const secrets = ['OPENROUTER_API_KEY', 'HUMANSTUDY_DESKTOP_KEY', 'HUMANSTUDY_SERVER_BYPASS', 'DATABASE_PASSWORD']
  const prior = secrets.map(key => process.env[key])
  for (const key of secrets) process.env[key] = 'fake-upstream-sentinel'
  process.env.OPENCODE_ENABLE_PARALLEL = '1'
  process.env.OPENCODE_WEBSEARCH_PROVIDER = 'parallel'
  const env = kk.kernelEnv('pw')
  delete process.env.OPENCODE_ENABLE_PARALLEL
  delete process.env.OPENCODE_WEBSEARCH_PROVIDER
  assert.equal(env.OPENCODE_WEBSEARCH_PROVIDER, 'exa', 'an inherited provider override never wins')
  assert.equal(env.OPENCODE_ENABLE_PARALLEL, undefined, 'Parallel search is never inherited')
  secrets.forEach((key, i) => { assert.equal(env[key], undefined); if (prior[i] === undefined) delete process.env[key]; else process.env[key] = prior[i] })
  assert.equal(env.HUMANSTUDY_RELAY_REQUIRED, '1')
  for (const [name, dir] of [['XDG_CONFIG_HOME', 'config'], ['XDG_DATA_HOME', 'data'], ['XDG_CACHE_HOME', 'cache'], ['XDG_STATE_HOME', 'state']])
    assert.equal(env[name], join(home, dir))
  assert.equal(env.OPENCODE_CONFIG, undefined)
  assert.equal(env.CDPATH, '', 'no inherited CDPATH in the agent shell')
  assert.equal(env.cdpath, undefined)
  assert.equal(env.OPENCODE_SERVER_PASSWORD, 'pw')
  assert.equal(env.OPENCODE_ENABLE_EXA, '1', 'web search through Exa')
  assert.equal(JSON.parse(env.OPENCODE_CONFIG_CONTENT).model, 'humanstudy/anthropic/claude-sonnet-5.5')
  delete process.env.OPENCODE_CONFIG
  await kk.dispose()
  console.log('kernel env ok')
}

// Linux/Windows (no relay): the pre-relay simulation path. The hosted key stays in the kernel
// environment for humanstudy_llm, and nothing switches the relay guards on.
{
  assert.equal(new k.OpencodeKernel({ binary: '/bin/true', home: join(out, 'kdefault') }).relay,
    process.platform === 'darwin' && existsSync('/usr/bin/sandbox-exec'), 'default follows relaySupported()')
  const names = ['HUMANSTUDY_DESKTOP_KEY', 'HUMANSTUDY_SERVER_BYPASS', 'HUMANSTUDY_RELAY_REQUIRED', 'HUMANSTUDY_RELAY_DESCRIPTOR']
  const prior = names.map(key => process.env[key])
  for (const key of names) process.env[key] = 'fake-upstream-sentinel'
  try {
    const hosted = new k.OpencodeKernel({ binary: '/bin/true', home: join(out, 'khome-key'), provider: 'humanstudy', model: 'anthropic/claude-sonnet-5.5', relay: false })
    assert.equal(hosted.relay, false)
    const env = hosted.kernelEnv('pw')
    assert.equal(env.HUMANSTUDY_DESKTOP_KEY, 'fake-upstream-sentinel', 'humanstudy_llm reads the hosted key, as before the relay')
    assert.equal(env.HUMANSTUDY_SERVER_BYPASS, 'fake-upstream-sentinel')
    assert.equal(env.HUMANSTUDY_RELAY_REQUIRED, undefined, 'an inherited marker cannot force relay mode on')
    assert.equal(env.HUMANSTUDY_RELAY_DESCRIPTOR, undefined)
    assert.equal(env.HUMANSTUDY_MODEL, 'anthropic/claude-sonnet-5.5')
    const other = new k.OpencodeKernel({ binary: '/bin/true', home: join(out, 'khome-key2'), provider: '', relay: false })
    assert.equal(other.kernelEnv('pw').HUMANSTUDY_DESKTOP_KEY, undefined, 'unchanged: no hosted key without the hosted provider')
    await hosted.dispose(); await other.dispose()
  } finally {
    names.forEach((key, i) => { if (prior[i] === undefined) delete process.env[key]; else process.env[key] = prior[i] })
  }
  console.log('kernel env without relay ok')
}

// ---- optional live opencode -----------------------------------------------------------
if (process.argv.includes('--opencode')) {
  const kernel = new k.OpencodeKernel({ binary: liveBin, home: join(out, 'khome') })
  try {
    const t0 = Date.now()
    const id = await kernel.startSession(out)
    console.log(`opencode session ${id} in ${Date.now() - t0} ms`)
    const p = collect(kernel, id, 120_000)
    await kernel.send(id, 'Reply with exactly the word: pong')
    const ev = await p
    for (const e of ev) console.log('  ', e.type, e.tool ?? '', JSON.stringify(e.text ?? ''), e.detail ?? '')
    assert.equal(ev.at(-1).type, 'done')
    console.log('opencode ok')
  } finally {
    await kernel.dispose()
  }
}
rmSync(out, { recursive: true, force: true })
