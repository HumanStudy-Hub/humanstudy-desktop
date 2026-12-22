import { nativeRoute, hideCredentials } from './native-api'
import { relayDescriptor, relaySupported } from '../model-relay'
import { startRequestTransport } from './request-transport'
import { isOwnProvider, ownKey, startOwnKeyProxy, type OwnKeyProxy, type OwnProviderId } from './own-keys'
import { NATIVE_SESSION_MUTATIONS, NATIVE_TURNS, type NativeRequest, type NativeSelection } from '../../shared/native'
import { validateAnswers, type KernelQuestion } from '../../shared/question'
// opencode kernel: one `opencode serve` process per project directory, driven over HTTP + SSE.
//
// API shapes below were checked against the live OpenAPI spec (`GET /doc`) of opencode 1.18.21, re-verified live on 1.19.0 and 1.19.6 (same paths and schemas except ProviderConfig)
// and against https://opencode.ai/docs/server/ + /docs/config/:
//   - auth: HTTP basic, user `opencode`, password from OPENCODE_SERVER_PASSWORD   (docs + live)
//   - GET  /global/health -> {healthy:true, version}                                (live spec)
//   - POST /session {title?} -> Session {id:"ses_..."}                              (live)
//   - POST /session/:id/prompt_async {parts:[{type:"text",text}], model?:{providerID,modelID}}
//          -> 204                                                                   (live)
//   - POST /session/:id/abort -> boolean                                            (live)
//   - GET  /event: SSE, `data: {id,type,properties}` frames, first `server.connected` (live)
//   - Event types used: message.updated {info:{id,role}}, message.part.updated {part},
//     message.part.delta {messageID,partID,field,delta}, session.status {status:{type}},
//     session.idle, session.error {error:{name,data:{message}}}, permission.asked  (live; tool parts
//     and permissions observed live in wave M2)
//   - OPENCODE_CONFIG_CONTENT (inline config, highest precedence) and `{env:VAR}`
//     substitution are documented; verified live that the config is applied.
//
// Added in wave M2 (all verified live on 1.18.21, using a local OpenAI-compatible stub as the model so
// real bash/write tool calls and a real title/usage round trip happened):
//   - Permissions: config key `permission: {edit:"ask", bash:"ask"}` (PermissionConfig in the spec;
//     values ask|allow|deny; per the docs opencode allows most tools by default). Event
//     `permission.asked` properties = {id:"per_..", sessionID, permission:"bash"|"edit"|
//     "external_directory"|.., patterns[], metadata, always[], tool?}. metadata: bash {command},
//     edit {filepath, diff}; external_directory {filepath, parentDir}. NOTE edit `patterns` are relative
//     to opencode's worktree root ("/" outside git), so the absolute `metadata.filepath` is used.
//   - Reply: POST /permission/{requestID}/reply {reply:"once"|"always"|"reject"} -> true.
//     Unknown id -> 404 {_tag:"PermissionNotFoundError"}. The older POST
//     /session/{id}/permissions/{permissionID} {response} still exists and is the fallback.
//     `permission.replied` {sessionID, requestID, reply} follows every reply. A rejected call ends as
//     tool state `error` ("The user rejected permission ...") and the turn still reaches idle.
//   - Usage: `message.updated` for an assistant message carries info.tokens {input, output, reasoning,
//     total, cache{read,write}} and info.cost (number); `info.time.completed` is set when the message
//     is final. One assistant message per model step, so a tool-using turn yields several.
//   - Title: sessions created without a title get "New session - <iso>"; opencode then renames them
//     via `session.updated` {info:{title}} after the first reply (needs small_model, which we set).
//   - Sessions persist on disk: a freshly started server answers GET /session/{id} (200) for a session
//     made by an earlier server (404 {name:"NotFoundError"} when it does not exist), so resume works
//     across app restarts. GET /session/{id}/message and GET /session exist (see spec) but are unused.
// Not verified: whether `message.part.delta` is emitted for every provider (we also fall back
// to diffing `message.part.updated` text), and the real OpenRouter / hosted proxy token counts.

import { spawn, type ChildProcess } from 'node:child_process'
import { createHash, randomBytes } from 'node:crypto'
import { lstatSync, mkdirSync, realpathSync } from 'node:fs'
import { createServer } from 'node:net'
import { tmpdir } from 'node:os'
import { basename, dirname, join, relative, isAbsolute, resolve, sep } from 'node:path'
import { kernelRuntimeEnv } from '../runtime-core'
import { Emitter } from './types'
import type { Kernel, KernelEvent, KernelPermission, PermissionReply } from './types'

/** Per-command bash rules (opencode: last matching pattern wins, compound commands are checked per
 *  command). Read-only commands run without a prompt; anything unlisted, and the risky forms of the
 *  listed ones (find -delete/-exec, rg --pre, output redirection), still asks. */
const READ_ONLY_BASH = ['ls', 'cat', 'head', 'tail', 'wc', 'grep', 'rg', 'find', 'pdftotext', 'pdfinfo', 'hs-pdf', 'file', 'pwd', 'echo']
export const BASH_PERMISSION: Record<string, 'ask' | 'allow'> = {
  '*': 'ask',
  ...Object.fromEntries(READ_ONLY_BASH.flatMap((c) => [[c, 'allow'], [`${c} *`, 'allow']])),
  'find *-delete*': 'ask',
  'find *-exec*': 'ask',
  'find *-ok*': 'ask',
  'find *-fprint*': 'ask',
  'rg *--pre*': 'ask',
  '*>*': 'ask',
}

export const DEFAULT_PROVIDER = 'humanstudy'
export const DEFAULT_MODEL = 'anthropic/claude-haiku-5.5'
export const BUILD_MODEL = 'anthropic/claude-sonnet-5.5'
/** Models the HumanStudy edition of opencode already declares under provider.humanstudy
 *  (packages/opencode/src/config/humanstudy.ts in HumanStudy-Hub/opencode). Any other hosted model
 *  the server offers is declared in the inline config. */
const BAKED_HOSTED_MODELS = ['anthropic/claude-sonnet-5.5', 'anthropic/claude-haiku-5.5', 'deepseek/deepseek-v4.1-flash']
/** Claude's input price is 5x past 100,000 tokens (long context). With `input` set, opencode compacts the
 *  conversation at input - 20,000 (80,000 tokens), so a long Build never runs at the long-context price.
 *  The gateway refuses max_tokens over 32,768. */
const HOSTED_LIMIT = { context: 200000, input: 100000, output: 32000 }
/** Hosted models known to see images: the assistant reads rendered paper pages, so only these are offered. */
const imageCapable = (id: string): boolean => /^anthropic\/claude-/.test(id)
/** Hosted models known not to see images: participants only. A configured model of this kind is replaced. */
const textOnly = (id: string): boolean => id.startsWith('deepseek/')

function freePort(): Promise<number> {
  return new Promise((resolve, reject) => {
    const srv = createServer()
    srv.unref()
    srv.on('error', reject)
    srv.listen(0, '127.0.0.1', () => {
      const addr = srv.address()
      const port = typeof addr === 'object' && addr ? addr.port : 0
      srv.close(() => (port ? resolve(port) : reject(new Error('no free port'))))
    })
  })
}

const sleep = (ms: number): Promise<void> => new Promise((r) => setTimeout(r, ms))

interface NativeMessage {
  info: {
    id: string
    role: string
    time?: { created?: number; completed?: number }
    error?: { name?: string; data?: { message?: string } }
    [key: string]: unknown
  }
  parts?: Array<{ id: string; type: string; [key: string]: unknown }>
}

interface Server {
  dir: string
  proc: ChildProcess
  base: string
  auth: string
  sse: AbortController
  connected: Promise<void>
  exited: boolean
  stderrTail: string
  eventsOnline: boolean
  /** Set when this app stopped the process on purpose (dispose, restart), so its exit is not an error. */
  intentional?: boolean
  transport?: Awaited<ReturnType<typeof startRequestTransport>>
  /** The researcher's own API key: a loopback proxy that adds the key (kernel/own-keys.ts). */
  ownProxy?: OwnKeyProxy
}

/** Plain words for an unexpected assistant-process exit. Exported for tests. */
export function exitMessage(code: number | null, signal: NodeJS.Signals | null, online = process.env.HUMANSTUDY_RESEARCH_SURFACE === 'web'): string {
  const saved = 'Your project and chat are saved. Send your message again to continue.'
  if (signal) return online
    ? `The AI assistant was stopped by the system (${signal}). This can happen when an online workspace reaches its time limit or runs out of memory. ${saved}`
    : `The AI assistant was stopped by the system (${signal}), for example because the computer ran low on memory. ${saved}`
  if (code && code !== 0) return `The AI assistant stopped unexpectedly (exit code ${code}). ${saved}`
  return `The AI assistant closed. ${saved}`
}

interface SessionState {
  server: Server
  inFlight: boolean
  stopping?: boolean
  buildLookup?: AbortController
  roles: Map<string, string> // messageID -> role
  partTypes: Map<string, string> // partID -> part type
  emitted: Map<string, number> // text partID -> chars already emitted
  toolStatus: Map<string, string> // tool partID -> last emitted status
  finishSent: Set<string> // completion metadata may arrive after the usage snapshot
  pendingQuestions: Set<string>
  usageSent: Set<string> // assistant messageIDs whose usage was already emitted
  turnBaseline: Set<string>
  snapshotParts: Set<string>
  awaitingAssistant: boolean
  failed: boolean
  lastActivity: number
  lastProbe: number
  idleSince?: number
  stalled: boolean
  pendingPermissions: Map<string, KernelPermission>
  /** When this session last sent an automatic reject; opencode's cascade rejects follow it. */
  lastAutoReject?: number
  recovery: { epoch: number; attempts: number; autoRejects: number; autoRejectLimitId?: string; pending: boolean; running: boolean; cancelled: boolean; progress: boolean; reason?: 'output_limit' | 'invalid_tool_call' | 'declined_tool_call'; assistantId?: string }
  expectUserIdentity?: boolean
  selection?: NativeSelection
  /** Per-turn default; does not change the researcher's model selection for the next chat. */
  turnModel?: { providerID: string; modelID: string }
  title: string // last session title emitted
}

export interface OpencodeOptions {
  /** Path of the HumanStudy opencode binary (required: the app never looks for a system opencode). */
  binary: string
  /** Folder that holds the kernel's own XDG config/data/cache/state. Default: HUMANSTUDY_KERNEL_HOME,
   *  else a temp folder. The app points it at userData/kernel so a personal opencode setup never leaks in. */
  home?: string
  provider?: string
  model?: string
  /** 'ask' (developer opt-in): every edit/bash call goes to the renderer. 'project': those inside the
   *  project folder are approved automatically and all others rejected automatically, never prompted.
   *  Default: 'project' unless HUMANSTUDY_PERMISSION=ask was set at launch. */
  permission?: 'ask' | 'project'
  readyTimeoutMs?: number
  /** Simulations through the per-run model relay (default: relaySupported(), i.e. macOS with
   *  /usr/bin/sandbox-exec). Off: the pre-relay path, where simulation code can read the key. */
  relay?: boolean
}

const AUTO_REJECT_LIMIT = 6

export class OpencodeKernel implements Kernel {
  readonly name = 'opencode'
  private emitter = new Emitter()
  private servers = new Map<string, Promise<Server>>()
  private live = new Set<Server>()
  private sessions = new Map<string, SessionState>()
  private disposed = false
  /** Pauses between resends of an automatic permission reply (project mode); tests shorten it. */
  autoReplyRetryMs: number[] = [1000, 2000, 4000, 8000, 15000, 30000, 60000]
  private catchingUp = new Set<Server>()
  private syncLoops = new Set<Server>()
  private reconnectIntervalMs = 1000
  private binary: string
  private home: string
  private provider: string
  private model: string
  private hostedModels: string[]
  /** Gateway request ids not yet reported, per conversation (opencode session); attached to its next usage report. */
  private readonly hostedRequests = new Map<string, { ids: string[]; dropped: number }>()
  /** Hosted models the gateway serves in Anthropic's native format (account config `nativeMessages`). */
  private hostedNative: string[]
  /** Set when the assistant uses the researcher's own key for this provider. */
  private own?: OwnProviderId
  private readyTimeoutMs: number
  private permission: 'ask' | 'project'
  /** Fixed at construction: whether simulations use the per-run relay (see OpencodeOptions.relay). */
  readonly relay: boolean
  private clock = (): number => Date.now()
  private livenessQuietMs = 60_000
  private livenessIdleGraceMs = 30_000
  private livenessWarningMs = 5 * 60_000
  private probing = false
  private livenessTimer: ReturnType<typeof setInterval>
  private exitHook = (): void => this.killAll('SIGKILL')

  constructor(opts: OpencodeOptions) {
    if (!opts?.binary) throw new Error('opencode binary not given')
    this.binary = opts.binary
    this.home = opts.home ?? process.env.HUMANSTUDY_KERNEL_HOME ?? join(tmpdir(), 'humanstudy-kernel')
    // An empty provider means "do not force a model" (no hosted access and no dev key).
    this.provider = opts.provider ?? process.env.HUMANSTUDY_PROVIDER ?? DEFAULT_PROVIDER
    this.model = opts.model ?? process.env.HUMANSTUDY_MODEL ?? DEFAULT_MODEL
    // A saved text-only choice from an older version would leave the assistant unable to read page images.
    if (this.provider === HOSTED_PROVIDER && process.env.HUMANSTUDY_DEV_KEYS !== '1' && !imageCapable(this.model)) this.model = DEFAULT_MODEL
    let offers: unknown
    try { offers = JSON.parse(process.env.HUMANSTUDY_HOSTED_MODELS ?? '[]') } catch { /* use known models */ }
    this.hostedModels = [...new Set([this.model, BUILD_MODEL,
      ...(Array.isArray(offers) ? offers.filter((id): id is string => typeof id === 'string' && /^[\w./:-]+$/.test(id)) : []),
    ])]
    let native: unknown
    try { native = JSON.parse(process.env.HUMANSTUDY_HOSTED_NATIVE ?? '[]') } catch { /* not offered */ }
    this.hostedNative = Array.isArray(native) ? native.filter((id): id is string => typeof id === 'string' && imageCapable(id)) : []
    // Own OpenRouter keys in the environment are a developer path only.
    if (this.provider === 'openrouter' && !(process.env.HUMANSTUDY_DEV_KEYS === '1' && process.env.OPENROUTER_API_KEY)) this.provider = ''
    // The researcher's own API key, chosen in Settings, wins over hosted access for the assistant; the model is
    // theirs to choose (empty: the provider's default). Simulations keep using hosted access.
    const own = opts.provider === undefined ? process.env.HUMANSTUDY_OWN_PROVIDER : undefined
    if (isOwnProvider(own)) {
      this.own = own
      this.provider = own
      this.model = opts.model ?? process.env.HUMANSTUDY_OWN_MODEL ?? ''
      // A chosen key that cannot be read fails closed in the proxy (it says to replace the key) rather than
      // silently moving the conversation to hosted access.
    }
    this.readyTimeoutMs = opts.readyTimeoutMs ?? 30_000
    this.permission = opts.permission ?? (process.env.HUMANSTUDY_PERMISSION === 'ask' ? 'ask' : 'project')
    this.relay = opts.relay ?? relaySupported()
    this.livenessTimer = setInterval(() => { void this.checkLiveness() }, 30_000)
    this.livenessTimer.unref()
    process.once('exit', this.exitHook)
  }

  // ---- public API ---------------------------------------------------------------------

  async startSession(projectDir: string): Promise<string> {
    const server = await this.serverFor(projectDir)
    // No title: opencode names a default-titled session itself after the first reply (session.updated).
    const res = await this.request(server, 'POST', '/session', {})
    const info = (await res.json()) as { id?: string }
    if (!info.id) throw new Error('opencode: session create returned no id')
    this.register(info.id, server)
    return info.id
  }

  /** One reopen per session id: a send and a thread resume racing must not register the session twice. */
  private readonly reopening = new Map<string, Promise<string | null>>()

  resumeSession(projectDir: string, sessionId: string): Promise<string | null> {
    const known = this.sessions.get(sessionId)
    if (known && !known.server.exited) return Promise.resolve(sessionId)
    let p = this.reopening.get(sessionId)
    if (!p) {
      p = this.reopen(projectDir, sessionId).finally(() => this.reopening.delete(sessionId))
      this.reopening.set(sessionId, p)
    }
    return p
  }

  private async reopen(projectDir: string, sessionId: string): Promise<string | null> {
    // opencode keeps sessions on disk, so a freshly started server may still know this one.
    const server = await this.serverFor(projectDir)
    const res = await fetch(server.base + `/session/${encodeURIComponent(sessionId)}`, {
      headers: { authorization: server.auth },
      signal: AbortSignal.timeout(15_000),
    })
    if (res.status === 404 || res.status === 400) return null
    if (!res.ok) throw new Error(`opencode GET /session/${sessionId} -> ${res.status}`)
    const live = this.sessions.get(sessionId)
    if (live && !live.server.exited) return sessionId
    this.register(sessionId, server)
    this.lost.delete(sessionId)
    // The local thread already contains previous turns. Seed their IDs so a later
    // connection repair cannot append the entire native history as a new answer.
    await this.seedHistory(sessionId)
    return sessionId
  }

  private async seedHistory(sessionId:string):Promise<void>{
    const state=this.session(sessionId)
    const messages=await (await this.request(state.server,'GET','/session/'+encodeURIComponent(sessionId)+'/message')).json() as NativeMessage[]
    for(const {info} of messages)if(info?.id&&info.role)state.roles.set(info.id,info.summary?'summary':info.role)
  }

  private register(id: string, server: Server): void {
    this.sessions.set(id, {
      server,
      inFlight: false,
      roles: new Map(),
      partTypes: new Map(),
      emitted: new Map(),
      toolStatus: new Map(),
      usageSent: new Set(),
      finishSent: new Set(),
      pendingQuestions: new Set(),
      turnBaseline: new Set(),
      snapshotParts: new Set(),
      awaitingAssistant: false,
      failed: false,
      lastActivity: this.clock(), lastProbe: 0, stalled: false,
      title: '',
      pendingPermissions: new Map(),
      recovery: { epoch: 0, attempts: 0, autoRejects: 0, pending: false, running: false, cancelled: true, progress: false },
    })
  }

  async reply(sessionId: string, permissionId: string, response: PermissionReply): Promise<void> {
    const s = this.session(sessionId)
    const permission = s.pendingPermissions.get(permissionId)
    if (s.stopping || !s.inFlight || !permission) throw new Error('This permission request is no longer pending in this session.')
    await this.replyTo(s.server, sessionId, permissionId, response)
    s.pendingPermissions.delete(permissionId)
    if (this.reportResolved(permissionId)) this.emitter.emit({ sessionId, type: 'permission', permission: { ...permission, resolved: response } })
    if (response === 'reject') { s.recovery.cancelled = true; s.recovery.pending = false }
  }

  private async replyTo(server: Server, sessionId: string, permissionId: string, response: PermissionReply, message?: string): Promise<void> {
    const post = (path: string, body: unknown): Promise<Response> =>
      fetch(server.base + path, {
        method: 'POST',
        headers: { authorization: server.auth, 'content-type': 'application/json' },
        body: JSON.stringify(body),
        signal: AbortSignal.timeout(15_000),
      })
    // A reject with `message` reaches the model as feedback (opencode CorrectedError) and the turn
    // continues; a plain reject (RejectedError) stops the agent loop.
    let res = await post(`/permission/${encodeURIComponent(permissionId)}/reply`, message ? { reply: response, message } : { reply: response })
    if (res.status === 404 || res.status === 405) {
      const text = await res.clone().text()
      // Older servers only have the (now deprecated) per-session route.
      if (!text.includes('PermissionNotFound'))
        res = await post(`/session/${encodeURIComponent(sessionId)}/permissions/${encodeURIComponent(permissionId)}`, message ? { response, message } : { response })
    }
    if (!res.ok) throw new Error(`opencode permission reply -> ${res.status} ${(await res.text().catch(() => ''))}`)
  }

  permissions(sessionId: string): KernelPermission[] {
    const s = this.session(sessionId)
    if (this.permissionMode() === 'project' || !s.inFlight || s.stopping) return []
    return [...s.pendingPermissions.values()].filter(perm => !this.autoReplies.has(perm.id) && !this.resolvedReported.has(perm.id))
  }

  async questions(sessionId: string): Promise<KernelQuestion[]> {
    const pending = await this.listQuestions(sessionId)
    const s = this.session(sessionId)
    s.pendingQuestions = new Set(pending.map(q => q.id))
    if (pending.length) s.inFlight = true
    return pending
  }

  private async listQuestions(sessionId: string): Promise<KernelQuestion[]> {
    const res = await this.request(this.session(sessionId).server, 'GET', '/question')
    const requests = await res.json() as { id: string; sessionID: string; questions: KernelQuestion['questions'] }[]
    const pending = requests.filter(q => q.sessionID === sessionId).map(q => ({ id: q.id, questions: q.questions }))
    return pending
  }

  async answerQuestion(sessionId: string, questionId: string, answers: string[][]): Promise<void> {
    const question = (await this.questions(sessionId)).find(q => q.id === questionId)
    if (!question) throw new Error('This question is no longer pending.')
    validateAnswers(question, answers)
    await this.request(this.session(sessionId).server, 'POST', `/question/${encodeURIComponent(questionId)}/reply`, { answers })
    this.session(sessionId).pendingQuestions.delete(questionId)
    if (this.reportResolved('q:' + questionId)) this.emitter.emit({ sessionId, type: 'question', question: { ...question, answers, resolved: 'answered' } })
  }

  async rejectQuestion(sessionId: string, questionId: string): Promise<void> {
    const question = (await this.questions(sessionId)).find(q => q.id === questionId)
    if (!question) throw new Error('This question is no longer pending.')
    await this.request(this.session(sessionId).server, 'POST', `/question/${encodeURIComponent(questionId)}/reject`)
    const s = this.session(sessionId)
    s.pendingQuestions.delete(questionId)
    s.recovery.cancelled = true; s.recovery.pending = false
    if (this.reportResolved('q:' + questionId)) this.emitter.emit({ sessionId, type: 'question', question: { ...question, resolved: 'rejected' } })
  }

  private hostedBuildModel(allowed: string[], explicit?: string): { providerID: string; modelID: string } {
    if (explicit && !allowed.includes(explicit)) throw new Error('This account cannot use the selected hosted model. Choose an available model and retry the Build.')
    const usable = this.nativeHosted() ?? this.agentModels()
    const modelID = explicit ?? [BUILD_MODEL, ...usable].filter(model => usable.includes(model)).find(model => allowed.includes(model))
    if (!modelID) throw new Error('No hosted Build model is available for this account. Check your hosted allowance and try again.')
    return { providerID: HOSTED_PROVIDER, modelID }
  }

  async send(sessionId: string, text: string, options?: { purpose?: 'build' }): Promise<void> {
    // Only a conversation dropped by an exit takes the async reopen; the normal path stays synchronous.
    if (this.lost.has(sessionId) && !this.sessions.has(sessionId)) await this.reviveLost(sessionId)
    else if (this.reopening.has(sessionId)) await this.reopening.get(sessionId) // let a thread resume finish loading history
    const s = this.session(sessionId)
    if (s.stopping) throw new Error('Wait for this conversation to stop before starting another turn.')
    if (s.buildLookup) throw new Error('The Build is already checking available models.')
    const selected = s.selection?.model
    let model = selected ?? (this.provider && this.model ? { providerID: this.provider, modelID: this.model } : undefined)
    if (options?.purpose === 'build' && (selected?.providerID ?? this.provider) === HOSTED_PROVIDER) {
      const lookup = new AbortController()
      s.buildLookup = lookup
      let allowed: string[]
      try {
        allowed = await s.server.transport?.models(lookup.signal) ?? []
      } catch {
        if (lookup.signal.aborted) throw new Error('The Build was stopped.')
        throw new Error('Could not check hosted models. Check your connection and try the Build again.')
      } finally {
        s.buildLookup = undefined
      }
      if (lookup.signal.aborted || s.stopping || this.disposed) throw new Error('The Build was stopped.')
      if (s.selection?.model !== selected) throw new Error('The model selection changed. Retry the Build with the selected model.')
      model = this.hostedBuildModel(allowed, selected?.modelID)
    }
    s.turnModel = model
    s.turnBaseline = new Set(s.roles.keys())
    s.awaitingAssistant = true
    s.expectUserIdentity = true
    s.failed = false
    s.lastActivity = this.clock(); s.lastProbe = 0; s.idleSince = undefined; s.stalled = false
    s.lastAutoReject = undefined
    s.recovery = { epoch: s.recovery.epoch + 1, attempts: 0, autoRejects: 0, pending: false, running: false, cancelled: false, progress: false }
    s.inFlight = true
    try {
      await this.request(s.server, 'POST', `/session/${encodeURIComponent(sessionId)}/prompt_async`, {
        parts: [{ type: 'text', text }],
        ...(s.selection?.agent ? {agent:s.selection.agent} : {}),
        ...(s.selection?.variant ? {variant:s.selection.variant} : {}),
        ...(s.turnModel ? { model: s.turnModel } : {}),
      })
      if (s.server.eventsOnline === false) this.beginCatchup(s.server)
    } catch (err) {
      s.inFlight = false
      throw err
    }
  }

  directory(sessionId:string):string { return this.session(sessionId).server.dir }

  /** Native OpenCode functions, scoped to a session already owned by this app. */
  async native(sessionId: string, request: NativeRequest): Promise<unknown> {
    if (this.lost.has(sessionId) && !this.sessions.has(sessionId)) await this.reviveLost(sessionId)
    const s = this.session(sessionId)
    if (NATIVE_SESSION_MUTATIONS.has(request.operation) && s.inFlight) throw Error('Stop the current response before changing this session.')
    if (request.operation === 'select') {
      const input = request.input ?? {}, next: NativeSelection = { ...s.selection }
      // Researchers do not choose models or variants on the hosted provider; the developer path may.
      if (this.provider === HOSTED_PROVIDER && process.env.HUMANSTUDY_DEV_KEYS !== '1' && ('model' in input || 'variant' in input))
        throw Error('The assistant model is fixed in HumanStudy Hub.')
      if ('agent' in input) {
        const agents = await (await this.request(s.server, 'GET', '/agent')).json() as Array<{name:string;hidden?:boolean;mode?:string}>
        if (typeof input.agent !== 'string' || !agents.some(a => a.name === input.agent && !a.hidden && a.mode!=='subagent')) throw Error('Unknown agent.')
        next.agent = input.agent
      }
      if ('variant' in input) {
        if (typeof input.variant !== 'string') throw Error('Invalid model variant.')
        next.variant = input.variant || undefined
      }
      if ('model' in input) {
        const model = input.model as NativeSelection['model']
        if (!model || typeof model.providerID !== 'string' || typeof model.modelID !== 'string') throw Error('Choose a provider and model.')
        const providers = await (await this.request(s.server, 'GET', '/provider')).json() as { all:Array<{id:string;models:Record<string,unknown>}>; connected:string[] }
        if (!providers.connected.includes(model.providerID) || !providers.all.some(p => p.id === model.providerID && p.models[model.modelID])) throw Error('Connect this provider before selecting its model.')
        next.model = model
        if(!('variant' in input))delete next.variant
      }
      if(next.variant){
        const model=next.model??{providerID:this.provider,modelID:this.model}
        const providers=await (await this.request(s.server,'GET','/provider')).json() as {all:Array<{id:string;models:Record<string,{variants?:Record<string,unknown>}>}>}
        const variants=providers.all.find(p=>p.id===model.providerID)?.models[model.modelID]?.variants??{}
        if(!(next.variant in variants))throw Error('This model does not offer that reasoning variant.')
      }
      s.selection = next
      return next
    }
    if (request.operation === 'catalog') {
      const [commands,agents,skills] = await Promise.all(['/command','/agent','/skill'].map(async path => (await this.request(s.server,'GET',path)).json()))
      return {commands,agents,skills,selection:{model:{providerID:this.provider,modelID:this.model},...s.selection}}
    }
    if (request.operation === 'open') {
      const id=String(request.input?.id??'')
      const info=await (await this.request(s.server,'GET','/session/'+encodeURIComponent(id))).json() as {directory:string}
      if (realpathSync(info.directory)!==realpathSync(s.server.dir)) throw Error('Open this session from its own project.')
      if (!this.sessions.has(id)) this.register(id,s.server)
      await this.seedHistory(id)
      await this.request(s.server,'PATCH','/session/'+encodeURIComponent(id),{time:{archived:0}})
      return {id}
    }
    if (request.operation === 'file' || request.operation === 'files') {
      const target=realpathSync(resolve(s.server.dir,String(request.input?.path??'.'))),root=realpathSync(s.server.dir)
      const rel=relative(root,target)
      if(rel==='..'||rel.startsWith('..'+sep)||isAbsolute(rel))throw Error('Files must stay inside this project.')
    }
    if(request.operation==='share'){
      const history=await (await this.request(s.server,'GET','/session/'+encodeURIComponent(sessionId)+'/message')).json()
      const hash=createHash('sha256').update(JSON.stringify(history)).digest('hex')
      if(request.input?.previewHash!==hash)throw Error('Review the current conversation before sharing. It may have changed since the preview opened.')
    }
    const defaults = this.provider && this.model ? { providerID: this.provider, modelID: this.model } : undefined
    const route = nativeRoute(sessionId, request, s.selection ?? {}, defaults)
    const turn = NATIVE_TURNS.has(request.operation)
    if (turn) {
      if (s.stopping) throw new Error('Wait for this conversation to stop before starting another turn.')
      if (s.buildLookup) throw new Error('The Build is already checking available models.')
      s.turnModel = s.selection?.model ?? (this.provider && this.model ? { providerID: this.provider, modelID: this.model } : undefined)
      s.turnBaseline = new Set(s.roles.keys()); s.inFlight = true; s.awaitingAssistant = true; s.expectUserIdentity = request.operation!=='compact'; s.failed = false
      s.lastActivity = this.clock(); s.lastProbe = 0; s.idleSince = undefined; s.stalled = false
      s.lastAutoReject = undefined
      s.recovery = { epoch: s.recovery.epoch + 1, attempts: 0, autoRejects: 0, pending: false, running: false, cancelled: request.operation === 'compact', progress: false }
      this.emitter.emit({sessionId,type:'status',text:request.operation === 'compact' ? 'compacting' : 'busy'})
    }
    try {
      const result = await (await this.request(s.server, route.method, route.path, route.body, turn || ['mcpAuthenticate','providerCallback'].includes(request.operation) ? 10 * 60_000 : 15_000, request.operation==='terminalConnect'?{'x-opencode-ticket':'1'}:undefined)).json()
      if (request.operation === 'fork') {
        const id = (result as {id?:string}).id
        if (!id) throw Error('OpenCode did not return a forked session.')
        this.register(id,s.server); this.session(id).selection = { ...s.selection }
        await this.seedHistory(id)
      }
      if (request.operation === 'terminalConnect') {
        const token = (result as {ticket?:string}).ticket
        if (!token) throw Error('The terminal connection token is unavailable.')
        return {url:s.server.base.replace(/^http/,'ws')+'/pty/'+encodeURIComponent(String(request.input?.id))+'/connect?ticket='+encodeURIComponent(token)}
      }
      return route.redact ? hideCredentials(result) : result
    } catch (error) {
      if(turn)this.emitter.emit({sessionId,type:'error',text:String(error)})
      throw error
    } finally {
      // These endpoints await the native operation. SSE normally sends idle first.
      if(turn && s.inFlight && !s.recovery.pending && !s.recovery.running) this.beginCatchup(s.server)
    }
  }

  async abort(sessionId: string): Promise<void> {
    if (this.lost.has(sessionId) && !this.sessions.has(sessionId)) return // the assistant already stopped: nothing to stop
    const s = this.session(sessionId)
    if (s.stopping) throw new Error('This conversation is already stopping.')
    s.stopping = true
    s.buildLookup?.abort()
    let stopped = false
    try {
      await this.request(s.server, 'POST', `/session/${encodeURIComponent(sessionId)}/abort`)
      stopped = true
      s.recovery.cancelled = true
      s.recovery.pending = false
      s.awaitingAssistant = false
      // Native abort can leave requests behind. Hide them during Stop and
      // tombstone them before cleanup so a stale snapshot cannot restore them.
      const unresolved = [...s.pendingPermissions.keys()].filter(id => this.reportResolved(id))
      s.pendingPermissions.clear()
      await Promise.allSettled(unresolved.map(id => this.replyTo(s.server, sessionId, id, 'reject')))
      const pending = await this.listQuestions(sessionId)
      s.pendingQuestions.clear()
      for (const q of pending) {
        await this.request(s.server, 'POST', `/question/${encodeURIComponent(q.id)}/reject`)
        if (this.reportResolved('q:' + q.id)) this.emitter.emit({ sessionId, type: 'question', question: { ...q, resolved: 'rejected' } })
      }
    } finally {
      s.stopping = false
      if (stopped) {
        // Capture late asks during cleanup too. A stopped turn cannot be resumed.
        for (const id of s.pendingPermissions.keys()) this.reportResolved(id)
        s.pendingPermissions.clear()
        if (s.inFlight) {
          s.inFlight = false
          this.emitter.emit({ sessionId, type: 'done' })
        }
      }
    }
  }

  onEvent(cb: (e: KernelEvent) => void): () => void {
    return this.emitter.on(cb)
  }

  private async recover(sessionId: string, s: SessionState): Promise<void> {
    const r = s.recovery
    const epoch = r.epoch
    const reason = r.reason ?? 'output_limit'
    const recoveryProvider=s.turnModel?.providerID??this.provider
    s.expectUserIdentity=false
    // Defer beyond the idle callback; never submit while the native turn is still active.
    await Promise.resolve()
    if (this.disposed || r.cancelled || s.recovery.epoch !== epoch || !r.running) { r.running = false; return }
    if (s.stopping || s.pendingPermissions.size || s.pendingQuestions.size) { r.pending = true; r.running = false; return }
    const attempt = ++r.attempts
    r.progress = false
    s.lastActivity = this.clock(); s.idleSince = undefined; s.stalled = false
    this.emitter.emit({ sessionId, type: 'status', text: 'recovering', detail: `Recovery ${attempt}/2: checking saved work and splitting the remaining task into smaller steps.`, input: { attempt, reason, strategy: 'checkpoints_smaller_units', model: s.turnModel?.modelID??this.model, ...(recoveryProvider === HOSTED_PROVIDER ? { reasoningEffort: 'low' } : {}) } })
    s.awaitingAssistant = true
    try {
      await this.request(s.server, 'POST', `/session/${encodeURIComponent(sessionId)}/prompt_async`, {
        ...(s.turnModel ? { model: s.turnModel } : {}),
        ...(s.selection?.agent?{agent:s.selection.agent}:{}),
        ...(recoveryProvider === HOSTED_PROVIDER ? { variant: 'humanstudy-recovery' } : s.selection?.variant?{variant:s.selection.variant}:{}),
        parts: [{ type: 'text', text: `[HumanStudy automatic recovery ${attempt}/2: ${reason === 'invalid_tool_call' ? 'the previous tool call had malformed arguments and may not have executed' : reason === 'declined_tool_call' ? 'a tool call was declined automatically together with a disallowed one and did not run' : 'the previous model response exhausted its generation budget'}; this is not a new research request.]
Keep the original user's task and all scientific requirements. First inspect existing files and validation results to establish what actually completed. Do not assume an interrupted tool call wrote a file. Do not repeat completed actions or rerun simulations, submissions, uploads or other external actions. Existing permission and simulation approval requirements still apply.
Adjust the execution plan: finish the smallest coherent pending unit, save and validate it, then advance one unit at a time. For a large human program, use small complete JSON batches and program_io.py when available, or separate complete intermediate files per study/section, and assemble the final schema-valid program.json from those files. Preserve every required detail, verbatim quotation and source reference; split the work rather than shorten or omit content. Do not overwrite valid existing work unnecessarily or announce a plan and ask permission to start again. Act on the task already authorized; ask only for genuinely missing research decisions. If a tool invocation was incomplete, construct a smaller valid invocation after checking the filesystem.
${attempt === 2 ? 'The first adjusted attempt was interrupted again but made progress. Further reduce the size of each write/tool call and complete the remaining units from saved checkpoints.' : 'Avoid spending the whole response thinking through the entire paper before making the first checkpoint.'}` }],
      })
    } catch (err) {
      if (!this.disposed && !r.cancelled && s.recovery.epoch === epoch) {
        this.emitter.emit({ sessionId, type: 'error', text: `Automatic recovery could not start: ${String(err)}. Saved work has been kept.` })
        s.inFlight = false
        this.emitter.emit({ sessionId, type: 'done' })
      }
    } finally { r.running = false }
  }

  async dispose(): Promise<void> {
    this.disposed = true
    clearInterval(this.livenessTimer)
    process.removeListener('exit', this.exitHook)
    for (const session of this.sessions.values()) session.buildLookup?.abort()
    const procs = [...this.live]
    this.killAll('SIGTERM')
    await Promise.all(
      procs.map(
        (srv) =>
          new Promise<void>((resolve) => {
            if (srv.exited) return resolve()
            const t = setTimeout(() => {
              srv.proc.kill('SIGKILL')
              resolve()
            }, 3000)
            srv.proc.once('exit', () => {
              clearTimeout(t)
              resolve()
            })
          })
      )
    )
    this.sessions.clear()
    this.servers.clear()
    this.emitter.clear()
  }

  // ---- server lifecycle ---------------------------------------------------------------

  private autoReplies = new Set<string>()
  /** Permission ids (and `q:`-prefixed question ids) whose resolution was already reported. The automatic reply and OpenCode's own
   *  `permission.replied` both report one decision; whichever arrives second is not a new decision
   *  (seen in the 2026-10-23 hosted acceptance: every Auto approval was reported twice, the second
   *  without `automatic`, so it read as a researcher's decision). Bounded; ids are unique. */
  private resolvedReported = new Set<string>()
  private reportResolved(id: string): boolean {
    if (this.resolvedReported.has(id)) return false
    this.resolvedReported.add(id)
    if (this.resolvedReported.size > 4096) this.resolvedReported.delete(this.resolvedReported.values().next().value as string)
    return true
  }
  setPermissionMode(mode: 'ask' | 'project'): void {
    this.permission = mode
    if (mode !== 'project') return
    for (const [sid, s] of this.sessions) for (const p of s.pendingPermissions.values()) this.autoDecide(sid, s, p)
  }
  /** Project mode never shows a prompt (an unnoticed prompt left a hosted workspace idle until its
   *  time limit): inside-project actions are approved once, everything else is rejected with a short
   *  reason the agent sees, so it can do the step another way until it reaches the consecutive reject limit. */
  private autoDecide(sessionId: string, s: SessionState, perm: KernelPermission): void {
    if (s.recovery.autoRejects < AUTO_REJECT_LIMIT && isAutoApproved(s.server.dir, perm)) this.autoApprove(sessionId, s, perm)
    else this.autoReject(sessionId, s, perm)
  }
  /** Ids rejected automatically; their `permission.replied` must not cancel the turn's recovery. Bounded. */
  private autoRejected = new Set<string>()
  /** Shortly after our own automatic reject, in project mode: plain rejects are opencode's cascade. */
  private inCascadeWindow(s: SessionState): boolean {
    return this.permissionMode() === 'project' && s.lastAutoReject !== undefined && this.clock() - s.lastAutoReject < 15_000
  }
  /** A plain cascade reject ends opencode's loop. Resume once through recovery, unless the turn was
   *  cancelled (a researcher's reject, a dismissed question, Stop): that always stays stopped. */
  private resumeAfterCascade(s: SessionState): void {
    if (!s.inFlight || s.stopping || s.recovery.cancelled || s.recovery.running) return
    s.recovery.reason = 'declined_tool_call'; s.recovery.pending = true
  }
  private async replyAutomatically(sessionId: string, s: SessionState, id: string, reply: PermissionReply, message?: string): Promise<void> {
    // The native turn is still running and only waits for this reply, so delivering it late is the "continue":
    // keep resending with backoff (about two minutes in all) instead of stopping the turn after one retry.
    const server = s.server
    const epoch = s.recovery.epoch
    // Only the turn that asked: not after Stop, dispose, server exit, a new turn, or a reopened session.
    const live = () => !this.disposed && this.sessions.get(sessionId) === s && s.server === server && !server.exited &&
      s.recovery.epoch === epoch && s.inFlight && !s.stopping && this.permissionMode() !== 'ask'
    for (let attempt = 0; ; attempt++) {
      try {
        // A reject still being resent keeps opencode's cascade rejects attributed to it.
        if (reply === 'reject') s.lastAutoReject = this.clock()
        await this.replyTo(server, sessionId, id, reply, message)
        if (reply === 'reject') s.lastAutoReject = this.clock()
        return
      } catch (error) {
        const wait = this.autoReplyRetryMs[attempt]
        if (alreadyResolved(error) || this.permissionMode() === 'ask') throw error
        if (wait === undefined) {
          // Out of resends: let a Stop in progress finish first, so the failure is handled after its outcome.
          for (let i = 0; s.stopping && !this.disposed && i < 150; i++) await sleep(200)
          throw error
        }
        await sleep(wait)
        // A Stop in progress decides first: if its native abort fails, the turn still waits for this reply.
        for (let i = 0; s.stopping && !this.disposed && i < 150; i++) await sleep(200)
        if (!live()) throw error
        // Answered meanwhile (opencode's own cascade or an event): nothing left to deliver.
        if (!s.pendingPermissions.has(id)) return
      }
    }
  }

  private async automaticReplyFailed(sessionId: string, s: SessionState, perm: KernelPermission): Promise<void> {
    if (this.disposed || this.sessions.get(sessionId) !== s || !s.inFlight || s.stopping || !s.pendingPermissions.has(perm.id) || this.resolvedReported.has(perm.id)) return
    if (this.permissionMode() === 'ask') {
      this.emitter.emit({ sessionId, type: 'permission', permission: perm })
      return
    }
    s.recovery.cancelled = true
    s.recovery.pending = false
    this.emitter.emit({ sessionId, type: 'error', text: 'The assistant stopped because an automatic permission reply could not be delivered. Send your message again to continue.' })
    try {
      await this.abort(sessionId)
    } catch {
      // Even if the native stop request fails, a stale snapshot must not restore this permission.
      this.reportResolved(perm.id)
      s.pendingPermissions.delete(perm.id)
      // The researcher already has the resend message; the turn must not stay marked as running.
      if (this.sessions.get(sessionId) === s && s.inFlight) {
        s.inFlight = false
        this.emitter.emit({ sessionId, type: 'done' })
      }
    }
  }

  private autoReject(sessionId: string, s: SessionState, perm: KernelPermission): void {
    if (s.stopping || this.autoReplies.has(perm.id)) return
    this.autoReplies.add(perm.id)
    this.autoRejected.add(perm.id)
    if (this.autoRejected.size > 4096) this.autoRejected.delete(this.autoRejected.values().next().value as string)
    // After too many rejects or an OpenCode doom_loop request, a plain reject ends the turn.
    // Cancel recovery before replying so a cascading reject cannot schedule another request.
    const hitLimit = ++s.recovery.autoRejects === AUTO_REJECT_LIMIT && perm.type !== 'doom_loop'
    if (hitLimit) s.recovery.autoRejectLimitId = perm.id
    const stop = s.recovery.autoRejects >= AUTO_REJECT_LIMIT || perm.type === 'doom_loop'
    const decision = hitLimit ? { ...perm, type: 'auto_reject_limit' } : perm
    if (stop) { s.recovery.cancelled = true; s.recovery.pending = false }
    s.lastAutoReject = this.clock()
    const epoch = s.recovery.epoch
    const mine = () => this.sessions.get(sessionId) === s && s.recovery.epoch === epoch
    this.replyAutomatically(sessionId, s, perm.id, 'reject', stop ? undefined : autoRejectMessage(perm)).then(() => {
      if (!mine()) return
      s.pendingPermissions.delete(perm.id)
      if (this.reportResolved(perm.id)) this.emitter.emit({ sessionId, type: 'permission', permission: { ...decision, automatic: true, resolved: 'reject' } })
    }, (error) => {
      if (!mine()) return
      // Already answered: opencode's cascade from our other reject (two disallowed calls in parallel)
      // ended the loop with a plain reject. Nothing to show; resume like any cascade.
      if (alreadyResolved(error)) { s.pendingPermissions.delete(perm.id); if (this.inCascadeWindow(s)) this.resumeAfterCascade(s); return }
      this.autoRejected.delete(perm.id)
      return this.automaticReplyFailed(sessionId, s, perm)
    }).finally(() => this.autoReplies.delete(perm.id))
  }
  private autoApprove(sessionId: string, s: SessionState, perm: KernelPermission): void {
    if (s.stopping || this.autoReplies.has(perm.id)) return
    this.autoReplies.add(perm.id)
    s.recovery.autoRejects = 0
    // One call only: an Auto approval must not become a permanent native permission
    // grant that would silently survive switching Auto off.
    const epoch = s.recovery.epoch
    const mine = () => this.sessions.get(sessionId) === s && s.recovery.epoch === epoch
    this.replyAutomatically(sessionId, s, perm.id, 'once').then(() => {
      if (!mine()) return
      s.pendingPermissions.delete(perm.id)
      if (this.reportResolved(perm.id)) this.emitter.emit({ sessionId, type: 'permission', permission: { ...perm, automatic: true, resolved: 'once' } })
    }, (error) => {
      if (!mine()) return
      if (alreadyResolved(error)) { s.pendingPermissions.delete(perm.id); return }
      return this.automaticReplyFailed(sessionId, s, perm)
    }).finally(() => this.autoReplies.delete(perm.id))
  }

  /** The conversation's gateway calls since its previous usage report: this message's call, plus its title call or a
   *  subagent's calls, and a call interrupted before it completed. Exact per conversation, not per message. */
  private takeHostedRequests(sessionId: string): { hosted_request_ids?: string[]; hosted_request_ids_dropped?: number } {
    const entry = this.hostedRequests.get(sessionId)
    if (!entry?.ids.length) return {}
    this.hostedRequests.delete(sessionId)
    return { hosted_request_ids: entry.ids, ...(entry.dropped ? { hosted_request_ids_dropped: entry.dropped } : {}) }
  }

  /** The native models the assistant may use, when the gateway serves its configured model natively; else null. */
  private nativeHosted(): string[] | null {
    if (!this.hostedNative.includes(this.model)) return null
    return this.agentModels().filter(id => this.hostedNative.includes(id))
  }

  /** The hosted models the assistant may use: registered in the config and able to see images. */
  private agentModels(): string[] {
    // Only models known to see images; the developer path also keeps its configured model (e.g. a test fixture).
    const dev = process.env.HUMANSTUDY_DEV_KEYS === '1'
    return this.hostedModels.filter((id, i) => imageCapable(id) || (dev && i === 0 && !textOnly(id)))
  }

  private permissionMode(): 'ask' | 'project' {
    return this.permission
  }

  /** Sessions whose assistant process ended; opencode keeps them on disk, so the next message reopens them. */
  private readonly lost = new Map<string, { dir: string; selection?: SessionState['selection'] }>()
  /** The server process that currently owns each project directory. */
  private readonly current = new Map<string, Server>()

  private async reviveLost(sessionId: string): Promise<void> {
    const gone = this.lost.get(sessionId)
    if (!gone || this.sessions.has(sessionId)) return
    const alive = await this.resumeSession(gone.dir, sessionId)
    if (!alive) throw new Error('This conversation could not be reopened after the AI assistant stopped. Start a new conversation; your project files are unchanged.')
    this.lost.delete(sessionId)
    const s = this.sessions.get(sessionId)
    if (s && gone.selection && !s.selection) s.selection = gone.selection
  }

  private session(id: string): SessionState {
    const s = this.sessions.get(id)
    if (!s) throw new Error(`unknown session ${id}`)
    if (s.server.exited) throw new Error('opencode server has exited')
    return s
  }

  private serverFor(dir: string): Promise<Server> {
    let p = this.servers.get(dir)
    if (!p) {
      p = this.launch(dir)
      this.servers.set(dir, p)
      p.catch(() => this.servers.delete(dir))
    }
    return p
  }

  private configContent(transport?: { baseURL: string; token: string }): string {
    const model = this.provider && this.model ? `${this.provider}/${this.model}` : undefined
    // The fork bakes in the humanstudy provider, its models and the share/autoupdate/telemetry defaults.
    // Here only what the app decides per run: the chosen model (inline config outranks any config file)
    // and edit/bash approval, which the app answers (user prompt, or auto-approval in the project, see handle()).
    const cfg: Record<string, unknown> = {
      $schema: 'https://opencode.ai/config.json',
      ...(model ? { model, small_model: model } : {}), // small_model: otherwise titles go to opencode's own default
      // No experimental.continue_loop_on_deny: it would also keep a turn going after a dismissed
      // question (simulation scope/confirmation). Our automatic rejects carry a message, which does
      // not end the turn; opencode's plain cascade rejects are resumed by recovery (see permission.replied).
      permission: { edit: 'ask', bash: BASH_PERMISSION, external_directory: 'ask' },
    }
    if (this.provider === HOSTED_PROVIDER) {
      // Researchers do not choose models: only the HumanStudy provider, and only models that can see images.
      cfg.enabled_providers = [HOSTED_PROVIDER]
      // Native: the gateway serves the assistant's model in Anthropic's own Messages format, so the provider speaks
      // it (@ai-sdk/anthropic, bundled in opencode): PDFs, pictures and prompt caching work as with an own key.
      const native = this.nativeHosted()
      if (native) {
        cfg.provider = { [HOSTED_PROVIDER]: { npm: '@ai-sdk/anthropic',
          ...(transport ? { options: { baseURL: transport.baseURL, apiKey: transport.token } } : {}),
          whitelist: native,
          models: Object.fromEntries(native.map(id => [id, {
            ...(!BAKED_HOSTED_MODELS.includes(id) ? { name: id } : {}),
            tool_call: true, attachment: true,
            modalities: { input: ['text', 'image', 'pdf'], output: ['text'] },
            limit: HOSTED_LIMIT,
          }])) } }
        return JSON.stringify(cfg)
      }
      cfg.provider = { [HOSTED_PROVIDER]: { ...(transport ? { options: { baseURL: transport.baseURL, apiKey: transport.token } } : {}),
        whitelist: this.agentModels(),
        models: Object.fromEntries(this.hostedModels.map(id => [id, {
          ...(!BAKED_HOSTED_MODELS.includes(id) ? { name: id, tool_call: true } : {}),
          // Declared here as well: the baked definitions are absent when the key travels through the relay, and
          // a model without a declared image input cannot see rendered pages. No PDF: the gateway takes text and
          // images only, so opencode refuses a PDF locally instead of sending a request the gateway rejects.
          ...(imageCapable(id) ? { attachment: true, modalities: { input: ['text', 'image'], output: ['text'] }, limit: HOSTED_LIMIT } : {}),
          variants: { 'humanstudy-recovery': { reasoningEffort: 'low' } },
        }])) } }
    }
    // The researcher's own key: only that provider, reached through the loopback proxy (its token, never the key).
    if (this.own) {
      cfg.enabled_providers = [this.own]
      cfg.provider = { [this.own]: { options: transport ? { baseURL: transport.baseURL, apiKey: transport.token } : {} } }
    }
    // Developer path only (HUMANSTUDY_DEV_KEYS=1): the key stays in the env, opencode substitutes it.
    if (this.provider === 'openrouter' && transport) cfg.provider = { openrouter: { options: { apiKey: transport.token, baseURL: transport.baseURL } } }
    return JSON.stringify(cfg)
  }

  /** Env for the kernel process: its own XDG dirs, so ~/.config/opencode and ~/.local/share/opencode of
   *  a personal install are never read, and sessions persist under <home>/data per project. */
  private kernelEnv(password: string, transport?: { baseURL: string; token: string }): NodeJS.ProcessEnv {
    const xdg = {
      XDG_CONFIG_HOME: join(this.home, 'config'),
      XDG_DATA_HOME: join(this.home, 'data'),
      XDG_CACHE_HOME: join(this.home, 'cache'),
      XDG_STATE_HOME: join(this.home, 'state'),
    }
    for (const d of Object.values(xdg)) mkdirSync(d, { recursive: true })
    // The managed research runtime (Python, PDF tools) goes first on PATH, so `python3` / `pdftotext` in the
    // agent's bash resolve there and never to the system Python (HUMANSTUDY_RUNTIME_BIN is set by the app).
    const env: NodeJS.ProcessEnv = kernelRuntimeEnv({
      ...process.env,
      ...xdg,
      OPENCODE_SERVER_PASSWORD: password,
      OPENCODE_CONFIG_CONTENT: this.configContent(transport),
      OPENCODE_DISABLE_AUTOUPDATE: '1',
      // Web search (the `websearch` tool) through Exa's public endpoint: only the query text leaves the machine.
      // Parallel search is never chosen (it also sends the session id and model name).
      OPENCODE_ENABLE_EXA: '1',
      OPENCODE_WEBSEARCH_PROVIDER: 'exa', // an inherited override would win over the flag
      OPENCODE_DISABLE_CLAUDE_CODE_PROMPT: '1', // no ~/.claude/CLAUDE.md from the user's own Claude Code
      // The protocol engine never reads its private sidecar (study pins) in anything the agent runs (checks,
      // preview, runs): an empty value means none (pack/runtime/hsenv checks.py).
      HSENV_PRIVATE_CONFIG: '',
      // humanstudy_llm (simulations) defaults to the model the researcher selected.
      ...(this.provider === HOSTED_PROVIDER ? { HUMANSTUDY_MODEL: this.model } : {}),
    })
    delete env.OPENCODE_CONFIG // a personal config file path
    // `cd` must mean the named directory: no inherited CDPATH (zsh's `cdpath` array follows it).
    env.CDPATH = ''
    delete env.cdpath
    delete env.OPENCODE_CONFIG_DIR
    for (const name of ['OPENCODE_ENABLE_PARALLEL', 'OPENCODE_EXPERIMENTAL_PARALLEL', 'PARALLEL_API_KEY', 'EXA_API_KEY']) delete env[name]
    if (this.relay) {
      for (const name of Object.keys(env)) {
        if (/KEY|TOKEN|SECRET|CREDENTIAL|BYPASS|PASSWORD/i.test(name) && name !== 'OPENCODE_SERVER_PASSWORD') delete env[name]
      }
      env.HUMANSTUDY_RELAY_REQUIRED = '1'
    } else {
      // Pre-relay path (Linux, Windows): humanstudy_llm reads the key from this environment, so
      // simulation code can read it too; the run confirmation says so (sim.note_key).
      delete env.HUMANSTUDY_RELAY_REQUIRED
      delete env.HUMANSTUDY_RELAY_DESCRIPTOR
      // Hosted access stays for simulations when the assistant uses the researcher's own key.
      if (this.provider !== HOSTED_PROVIDER && !this.own) delete env.HUMANSTUDY_DESKTOP_KEY
    }
    return env
  }

  private async launch(dir: string): Promise<Server> {
    if (this.disposed) throw new Error('kernel disposed')
    const port = await freePort()
    const password = randomBytes(24).toString('base64url')
    const ownProxy = this.own ? await startOwnKeyProxy(this.own) : undefined
    if (this.disposed) { ownProxy?.close(); throw new Error('kernel disposed') }
    const transportKey = this.own ? undefined : this.provider === HOSTED_PROVIDER ? process.env.HUMANSTUDY_DESKTOP_KEY : this.provider === 'openrouter' ? process.env.OPENROUTER_API_KEY : undefined
    const transport = transportKey ? await startRequestTransport({
      project: dir,
      upstream: this.provider === HOSTED_PROVIDER ? process.env.HUMANSTUDY_HOSTED_BASEURL || 'https://humanstudy-hub.com/api/desktop/v1' : 'https://openrouter.ai/api/v1',
      key: transportKey,
      bypass: this.provider === HOSTED_PROVIDER ? process.env.HUMANSTUDY_SERVER_BYPASS : undefined,
      onRequest: (id, session) => {
        const entry = this.hostedRequests.get(session) ?? { ids: [], dropped: 0 }
        entry.ids.push(id)
        // Bounded; an overflow is counted rather than silently lost.
        if (entry.ids.length > 200) { entry.dropped += entry.ids.length - 200; entry.ids = entry.ids.slice(-200) }
        this.hostedRequests.set(session, entry)
      },
      onAdjust: () => {
        for (const [id, state] of this.sessions) if (state.server.dir === dir && state.inFlight)
          this.emitter.emit({ sessionId: id, type: 'status', text: 'Preparing source context', detail: 'Full source files are kept locally and can be reopened for verification.' })
      },
    }) : undefined
    if (this.disposed) { transport?.close(); ownProxy?.close(); throw new Error('kernel disposed') }
    // Packaged Electron pages send file:// as their WebSocket origin. PTY access still
    // requires a single-use ticket issued through the authenticated main process.
    const proc = spawn(this.binary, ['serve', '--port', String(port), '--hostname', '127.0.0.1', '--cors', 'file://'], {
      cwd: dir,
      env: { ...this.kernelEnv(password, ownProxy ?? transport), ...(this.relay && process.env.HUMANSTUDY_RELAY_DIR ? { HUMANSTUDY_RELAY_DESCRIPTOR: relayDescriptor(process.env.HUMANSTUDY_RELAY_DIR, dir) } : {}) },
      stdio: ['ignore', 'pipe', 'pipe'],
    })
    const server: Server = {
      dir,
      proc,
      base: `http://127.0.0.1:${port}`,
      auth: 'Basic ' + Buffer.from(`opencode:${password}`).toString('base64'),
      sse: new AbortController(),
      connected: Promise.resolve(),
      exited: false,
      stderrTail: '',
      eventsOnline: false,
      transport,
      ownProxy,
    }
    this.live.add(server)
    this.current.set(dir, server)
    const keep = (chunk: Buffer): void => {
      server.stderrTail = (server.stderrTail + chunk.toString()).slice(-2000)
    }
    proc.stdout?.on('data', keep)
    proc.stderr?.on('data', keep)
    proc.on('exit', (code, signal) => {
      transport?.close(); ownProxy?.close()
      server.exited = true
      server.sse.abort()
      this.live.delete(server)
      // A late exit of an old process must not remove a newer server for the same project.
      if (this.current.get(dir) === server) { this.current.delete(dir); this.servers.delete(dir) }
      if (this.disposed) return
      // Keep a short, redacted record of why the process ended (signal, code, last output) for diagnosis.
      const tail = exitLogTail(server.stderrTail)
      console.warn(`[opencode] exited code=${code} signal=${signal} intentional=${Boolean(server.intentional)}${tail ? ' tail=' + tail : ''}`)
      for (const [id, s] of this.sessions) {
        if (s.server !== server) continue
        // An idle conversation is resumed quietly on its next message; only a turn that was running is told.
        if (s.inFlight && !server.intentional) this.emitter.emit({ sessionId: id, type: 'error', text: exitMessage(code, signal) })
        s.recovery.cancelled = true; s.recovery.pending = false
        if (s.inFlight) this.emitter.emit({ sessionId: id, type: 'done' })
        this.lost.set(id, { dir, selection: s.selection })
        this.sessions.delete(id)
      }
    })
    proc.on('error', () => {
      transport?.close(); ownProxy?.close()
      server.exited = true
    })

    try {
      await this.waitReady(server)
      server.connected = this.openEvents(server)
      await server.connected
    } catch (err) {
      transport?.close(); ownProxy?.close()
      server.intentional = true
      proc.kill('SIGKILL')
      const tail = redact(server.stderrTail).trim().split('\n').slice(-5).join('\n')
      throw new Error(`${(err as Error).message}${tail ? `\nopencode output:\n${tail}` : ''}`)
    }
    // An own key without a chosen model: use opencode's default model for that provider, so every turn names a real model.
    if (this.own && !this.model) {
      try {
        const info = await (await this.request(server, 'GET', '/provider')).json() as { default?: Record<string, unknown> }
        const id = info.default?.[this.own]
        if (typeof id === 'string' && id) this.model = id
      } catch { /* opencode then chooses its own default */ }
    }
    return server
  }

  private async waitReady(server: Server): Promise<void> {
    const deadline = Date.now() + this.readyTimeoutMs
    while (Date.now() < deadline) {
      if (server.exited) throw new Error('opencode serve exited during startup')
      try {
        const res = await fetch(server.base + '/global/health', {
          headers: { authorization: server.auth },
          signal: AbortSignal.timeout(2000),
        })
        if (res.ok) return
      } catch {
        // not listening yet
      }
      await sleep(250)
    }
    throw new Error('opencode serve did not become ready in time')
  }

  private killAll(sig: NodeJS.Signals): void {
    for (const srv of this.live) {
      srv.intentional = true
      srv.transport?.close(); srv.ownProxy?.close()
      srv.sse.abort()
      if (!srv.exited) srv.proc.kill(sig)
    }
  }

  private async request(server: Server, method: string, path: string, body?: unknown, timeoutMs = 15_000, extraHeaders?: Record<string,string>): Promise<Response> {
    const res = await fetch(server.base + path, {
      method,
      headers: {
        authorization: server.auth,
        ...extraHeaders,
        ...(body !== undefined ? { 'content-type': 'application/json' } : {}),
      },
      body: body !== undefined ? JSON.stringify(body) : undefined,
      signal: AbortSignal.timeout(timeoutMs),
    })
    if (!res.ok) {
      const msg = (await res.text().catch(() => ''))
      throw new Error(`opencode ${method} ${path} -> ${res.status} ${msg}`)
    }
    return res
  }

  // ---- SSE ----------------------------------------------------------------------------

  /** Repair a silent/missed completion even if the event connection never closes.
   * Read only: never replay a prompt, tool or simulation because its UI went quiet. */
  private async checkLiveness(): Promise<void> {
    if (this.disposed || this.probing) return
    const now = this.clock()
    const due = [...this.sessions].filter(([, s]) => s.inFlight && !s.server.exited &&
      !this.syncLoops.has(s.server) && !s.pendingQuestions.size && !s.pendingPermissions.size &&
      now - s.lastActivity >= this.livenessQuietMs && now - s.lastProbe >= this.livenessQuietMs)
      .map(([id, s]) => ({ id, s, epoch: s.recovery.epoch }))
    if (!due.length) return
    this.probing = true
    try {
      for (const server of new Set(due.map(({ s }) => s.server))) {
        const turns = due.filter(({ s }) => s.server === server)
        for (const { s } of turns) s.lastProbe = now
        let statuses: Record<string, { type?: string; message?: string }>
        try { statuses = await this.restoreSnapshot(server, true) }
        catch { if (!this.disposed) this.beginCatchup(server); continue }
        if (this.disposed) return
        for (const { id, s, epoch } of turns) {
          if (!s.inFlight || s.recovery.epoch !== epoch || s.pendingQuestions.size || s.pendingPermissions.size || s.recovery.running) continue
          const status = statuses[id]
          if (!status || status.type === 'idle') {
            // Confirm idle twice, allowing for a prompt accepted just before the
            // native worker starts. Busy jobs and unanswered questions never time out here.
            if (s.idleSince === undefined) s.idleSince = this.clock()
            else if (this.clock() - s.idleSince >= this.livenessIdleGraceMs) {
              s.inFlight = false; s.recovery.cancelled = true; s.recovery.pending = false
              this.emitter.emit({ sessionId: id, type: 'error', text: 'The agent is no longer running, but no completed response was received. Received messages and saved files are kept. Check the conversation before retrying; the task was not sent again.' })
              this.emitter.emit({ sessionId: id, type: 'done' })
            }
          } else {
            s.idleSince = undefined
            if (!s.stalled && this.clock() - s.lastActivity >= this.livenessWarningMs) {
              s.stalled = true
              this.emitter.emit({ sessionId: id, type: 'status', text: 'stalled' })
            }
          }
        }
      }
    } finally { this.probing = false }
  }

  /** Repair observation only. Never retry prompts, tools, uploads or simulations here. */
  private beginCatchup(server: Server): void {
    this.catchingUp.add(server)
    if (this.syncLoops.has(server)) return
    this.syncLoops.add(server)
    void (async () => {
      let failures = 0
      try {
        while (!this.disposed && !server.exited && !server.sse?.signal.aborted) {
          if (![...this.sessions.values()].some(s => s.server === server && s.inFlight)) break
          try { await this.restoreSnapshot(server); failures = 0 }
          catch {
            if (++failures >= 5) {
              let spared = false
              for (const [sessionId, s] of this.sessions) {
                if (s.server !== server || !s.inFlight) continue
                // An automatic reply still being resent owns this turn's ending (it stops it if every resend fails);
                // keep catching up for it so its completion is seen even while events are down.
                if ([...s.pendingPermissions.keys()].some(id => this.autoReplies.has(id))) { spared = true; continue }
                s.recovery.cancelled = true
                s.recovery.pending = false
                s.inFlight = false
                this.emitter.emit({ sessionId, type: 'error', text: 'The connection could not be restored. Received messages and saved files are kept. The study may still be running; reopen this conversation to check its state before sending the task again.' })
                this.emitter.emit({ sessionId, type: 'done' })
              }
              if (!spared) break
              failures = 4
            }
          }
          if ([...this.sessions.values()].some(s => s.server === server && s.inFlight)) await sleep(this.reconnectIntervalMs)
        }
      } finally { this.syncLoops.delete(server); this.catchingUp.delete(server) }
    })()
  }

  private async restoreSnapshot(server: Server, quietProbe = false): Promise<Record<string, { type?: string; message?: string }>> {
    const active = [...this.sessions].filter(([, s]) => s.server === server && s.inFlight)
      .map(([id, s]) => ({ id, s, epoch: s.recovery.epoch }))
    const [statusRes, permissionsRes, questionsRes] = await Promise.all([
      this.request(server, 'GET', '/session/status', undefined, 5000),
      this.request(server, 'GET', '/permission', undefined, 5000),
      this.request(server, 'GET', '/question', undefined, 5000),
    ])
    const statuses = await statusRes.json() as Record<string, { type?: string; message?: string }>
    const permissions = await permissionsRes.json() as Array<Record<string, any>>
    const questions = await questionsRes.json() as Array<{ id: string; sessionID: string; questions: KernelQuestion['questions'] }>
    for (const { id: sessionId, s, epoch } of active) {
      const status = statuses[sessionId]
      const busyProbe = quietProbe && status && status.type !== 'idle'
      // While native is busy, only observe status/questions/permissions. Replaying
      // old completion metadata could mistake a previous limit for a new failure;
      // re-reading a large history would also add work to a long-running job.
      const messages = busyProbe ? [] : await (await this.request(server, 'GET', `/session/${encodeURIComponent(sessionId)}/message`, undefined, 5000)).json() as NativeMessage[]
      if (!s.inFlight || this.sessions.get(sessionId) !== s || s.recovery.epoch !== epoch || this.disposed) continue
      const current = messages.filter(({ info }) => info?.id && !s.turnBaseline.has(info.id))
      for (const { info, parts } of current) {
        // Parts must precede completion: the recovery progress gate needs visible
        // text or a successful tool, and usage must not suppress the final text.
        this.handle({ type: 'message.updated', properties: { info: { ...info, sessionID: sessionId, time: { ...info.time, completed: undefined } } } })
        for (const part of parts ?? []) {
          if (part.type === 'text' && part.id) s.snapshotParts.add(part.id)
          this.handle({ type: 'message.part.updated', properties: { part: { ...part, sessionID: sessionId, messageID: info.id } } })
        }
        this.handle({ type: 'message.updated', properties: { info: { ...info, sessionID: sessionId } } })
        if (info.error && !s.failed) this.handle({ type: 'session.error', properties: { sessionID: sessionId, error: info.error } })
      }
      const pendingPermissions = permissions.filter(p => p.sessionID === sessionId && !this.resolvedReported.has(String(p.id)))
      for (const p of pendingPermissions) if (!s.pendingPermissions.has(String(p.id))) this.handle({ type: 'permission.asked', properties: p })
      const pendingQuestions = questions.filter(q => q.sessionID === sessionId)
      for (const q of pendingQuestions) this.handle({ type: 'question.asked', properties: q })
      const latest = current.filter(m => m.info.role === 'assistant').at(-1)?.info
      if ((!status || status.type === 'idle') && !pendingPermissions.length && !pendingQuestions.length && !s.awaitingAssistant && (latest?.time?.completed || s.failed)) {
        this.handle({ type: 'session.idle', properties: { sessionID: sessionId } })
      } else if (status && status.type !== 'idle') {
        this.handle({ type: 'session.status', properties: { sessionID: sessionId, status } })
      }
    }
    return statuses
  }

  /** Opens /event; resolves once `server.connected` arrives. Reconnects while the server lives. */
  private openEvents(server: Server): Promise<void> {
    return new Promise<void>((resolve, reject) => {
      let first = true
      const loop = async (): Promise<void> => {
        let backoff = 250
        while (!server.exited && !this.disposed) {
          try {
            const res = await fetch(server.base + '/event', {
              headers: { authorization: server.auth, accept: 'text/event-stream' },
              signal: server.sse.signal,
            })
            if (!res.ok || !res.body) throw new Error(`/event -> ${res.status}`)
            backoff = 250
            await this.readStream(res.body, (data) => {
              if (data.type === 'server.connected') {
                server.eventsOnline = true
                if (first) { first = false; resolve() }
              }
              // Once a stream has a gap, use absolute saved parts for the rest of
              // this turn. Replaying relative deltas over a snapshot duplicates text.
              if (this.catchingUp.has(server) && /^(message\.|session\.(idle|status)$)/.test(data.type)) return
              this.handle(data)
            })
          } catch (err) {
            if (server.sse.signal.aborted) break
            if (first) return reject(err as Error)
          }
          if (!server.exited && !this.disposed && !server.sse.signal.aborted) {
            server.eventsOnline = false
            for (const [sessionId, s] of this.sessions) if (s.server === server && s.inFlight)
              this.emitter.emit({ sessionId, type: 'status', text: 'reconnecting' })
            this.beginCatchup(server)
          }
          await sleep(backoff)
          backoff = Math.min(backoff * 2, 5000)
        }
        if (first) reject(new Error('event stream closed before server.connected'))
      }
      void loop()
    })
  }

  private async readStream(body: ReadableStream<Uint8Array>, onData: (d: OcEvent) => void): Promise<void> {
    const reader = body.getReader()
    const dec = new TextDecoder()
    let buf = ''
    for (;;) {
      const { value, done } = await reader.read()
      if (done) return
      buf = (buf + dec.decode(value, { stream: true })).replace(/\r\n/g, '\n')
      let idx: number
      while ((idx = buf.indexOf('\n\n')) >= 0) {
        const frame = buf.slice(0, idx)
        buf = buf.slice(idx + 2)
        const data = frame
          .split('\n')
          .filter((l) => l.startsWith('data:'))
          .map((l) => l.slice(5).replace(/^ /, ''))
          .join('\n')
        if (!data) continue
        try {
          onData(JSON.parse(data) as OcEvent)
        } catch {
          // ignore malformed frames
        }
      }
    }
  }

  /** Map one opencode bus event onto zero or more KernelEvents. */
  private handle(ev: OcEvent): void {
    const p = ev.properties ?? {}
    const sessionId: string | undefined = p.sessionID ?? p.part?.sessionID ?? p.info?.sessionID
    if (!sessionId) return
    const s = this.sessions.get(sessionId)
    if (!s) return // child/sub-agent sessions and sessions we did not start
    const emit = (e: Omit<KernelEvent, 'sessionId'>): void => {
      if (e.type === 'text' || e.type === 'tool' || e.type === 'usage' || e.type === 'question' || e.type === 'permission') {
        s.lastActivity = this.clock(); s.idleSince = undefined
        if (s.stalled) { s.stalled = false; this.emitter.emit({ sessionId, type: 'status', text: 'busy' }) }
      }
      this.emitter.emit({ sessionId, ...e })
    }

    switch (ev.type) {
      case 'question.asked':
        s.pendingQuestions.add(p.id)
        s.inFlight = true
        emit({ type: 'question', question: { id: p.id, questions: p.questions ?? [] } })
        return
      case 'question.replied':
        s.pendingQuestions.delete(p.requestID)
        if (this.reportResolved('q:' + p.requestID)) emit({ type: 'question', question: { id: p.requestID, questions: [], answers: p.answers, resolved: 'answered' } })
        return
      case 'question.rejected':
        s.pendingQuestions.delete(p.requestID)
        s.recovery.cancelled = true; s.recovery.pending = false
        if (this.reportResolved('q:' + p.requestID)) emit({ type: 'question', question: { id: p.requestID, questions: [], resolved: 'rejected' } })
        return

      case 'message.updated': {
        const info = p.info
        if(info?.role==='user'&&s.expectUserIdentity&&s.inFlight&&!s.roles.has(info.id)){
          s.expectUserIdentity=false
          emit({type:'identity',detail:info.id})
        }
        if (info?.role === 'assistant' && !s.roles.has(info.id)) {
          s.awaitingAssistant = false
          s.recovery.running = false
          // Native may repair a malformed call itself. Keep that failure pending until
          // a real tool succeeds, rather than mistaking another promise to act for a repair.
          if (s.recovery.reason !== 'invalid_tool_call') s.recovery.pending = false
          s.recovery.assistantId = info.id
        }
        if (info?.id && info.role) s.roles.set(info.id, info.summary ? 'summary' : info.role)
        // Once an assistant message is complete, report its tokens/cost (one `usage` per message).
        if (info?.role === 'assistant' && info.time?.completed && !s.usageSent.has(info.id)) {
          s.usageSent.add(info.id)
          const t = info.tokens ?? {}
          emit({
            type: 'usage',
            messageId: info.id,
            usage: {
              input: Number(t.input) || 0,
              output: Number(t.output) || 0,
              reasoning: Number(t.reasoning) || 0,
              cost: typeof info.cost === 'number' ? info.cost : undefined,
              // Without these, research data cannot tell cached context from new input (cost analysis).
              cache_read: Number(t.cache?.read) || 0,
              cache_write: Number(t.cache?.write) || 0,
              ...(typeof info.modelID === 'string' && info.modelID ? { model: info.modelID } : {}),
              // The calls since the previous report in this folder (normally this message's one call).
              ...(this.takeHostedRequests(sessionId)),
            },
          })
        }
        // Usage and finish can arrive separately; deduplicating usage must not hide a late limit.
        if (info?.role === 'assistant' && info.time?.completed && info.finish && !s.finishSent.has(info.id)) {
          s.finishSent.add(info.id)
          if (info.finish === 'length' && !info.error) {
            const r = s.recovery
            if (s.inFlight && !r.cancelled && info.id === r.assistantId && !s.turnBaseline.has(info.id)) {
              r.pending = true
              r.reason = 'output_limit'
            } else if (!s.inFlight || r.cancelled) {
              emit({ type: 'error', text: 'The model reached its response limit. All received output and saved files have been kept. This inactive or stopped request was not retried.' })
            }
          }
        }
        return
      }

      case 'session.updated': {
        const title: unknown = p.info?.title
        if (typeof title === 'string' && title && title !== s.title) {
          s.title = title
          if (!isDefaultTitle(title)) emit({ type: 'title', text: title })
        }
        return
      }

      case 'message.part.delta': {
        if (p.field !== 'text' || typeof p.delta !== 'string') return
        if (s.snapshotParts.has(p.partID)) return
        const type = s.partTypes.get(p.partID)
        const role = s.roles.get(p.messageID)
        if (role === 'user' || role === 'summary') return
        if (type ? type !== 'text' : role !== 'assistant') return // skip reasoning etc.
        s.emitted.set(p.partID, (s.emitted.get(p.partID) ?? 0) + p.delta.length)
        if (p.delta.trim()) s.recovery.progress = true
        emit({ type: 'text', text: p.delta, messageId: p.messageID, partId: p.partID })
        return
      }

      case 'message.part.updated': {
        const part = p.part
        if (!part?.id) return
        s.partTypes.set(part.id, part.type)
        if (part.type === 'text') {
          if (s.roles.get(part.messageID) !== 'assistant' || part.synthetic) return
          // Fallback when no deltas were streamed: emit whatever we have not shown yet.
          const shown = s.emitted.get(part.id) ?? 0
          const full: string = part.text ?? ''
          if (full.length > shown) {
            s.emitted.set(part.id, full.length)
            if (full.slice(shown).trim()) s.recovery.progress = true
            emit({ type: 'text', text: full.slice(shown), messageId: part.messageID, partId: part.id })
          }
        } else if (part.type === 'tool') {
          const st = part.state ?? {}
          const status: string = st.status ?? 'pending'
          const detail =
            status === 'error' ? String(st.error ?? '') : toolDetail(part.tool, st.title, st.input)
          // Re-emit when the input arrives (command, path) even if the status did not change.
          const key = `${status}\n${detail}`
          if (s.toolStatus.get(part.id) === key) return
          s.toolStatus.set(part.id, key)
          const done = status === 'completed' || status === 'error'
          // `invalid` is OpenCode's synthetic tool for a malformed model invocation; it
          // did not perform the requested write. Recover only if native stops here.
          const malformed = part.tool === 'invalid' && done
          if (malformed && s.inFlight && !s.recovery.cancelled && part.messageID === s.recovery.assistantId) {
            s.recovery.reason = 'invalid_tool_call'
            s.recovery.pending = true
          } else if (status === 'completed' && part.tool !== 'invalid' && !s.turnBaseline.has(part.messageID)) {
            s.recovery.progress = true
            if (s.recovery.reason === 'invalid_tool_call') s.recovery.pending = false
          }
          const out = status === 'error' ? st.error : st.output
          emit({
            type: 'tool',
            toolCallId: part.callID ?? part.id,
            messageId: part.messageID,
            partId: part.id,
            tool: part.tool,
            text: status,
            detail,
            input: st.input,
            output: done && out != null ? (typeof out === 'string' ? out : JSON.stringify(out)) : undefined,
          })
        }
        return
      }

      case 'session.status': {
        if (!s.inFlight) return // late busy notifications must not revive a stopped/completed turn
        const st = p.status ?? {}
        if (st.type === 'idle') return // session.idle handles completion
        emit({ type: 'status', text: s.stalled ? 'stalled' : s.recovery.attempts > 0 && !s.recovery.cancelled ? 'recovering' : st.type, detail: st.message })
        return
      }

      case 'session.idle':
        if (!s.inFlight || s.stopping) return // opencode repeats idle; only one `done` per turn
        if (s.recovery.running && !s.recovery.cancelled) return
        if (s.recovery.pending && !s.recovery.cancelled) {
          // Waiting for a researcher is not a model failure. Never auto-answer or bypass it.
          if (s.pendingPermissions.size || s.pendingQuestions.size) return
          const r = s.recovery
          if (r.attempts >= 2 || (r.attempts > 0 && !r.progress)) {
            r.pending = false
            emit({ type: 'error', text: `Automatic recovery stopped after ${r.attempts} adjusted attempt(s). ${!r.progress ? 'The adjusted attempt produced no visible output or successful tool action. ' : ''}All received output and saved files have been kept. No further automatic requests will be sent.` })
            s.inFlight = false
            emit({ type: 'done' })
            return
          }
          s.recovery.pending = false
          s.recovery.running = true
          void this.recover(sessionId, s)
          return
        }
        s.inFlight = false
        s.pendingPermissions.clear()
        // Retain offsets/status IDs: late full snapshots must not repeat a finished turn.
        emit({ type: 'done' })
        return

      case 'session.error': {
        s.failed = true
        s.awaitingAssistant = false
        s.recovery.pending = false
        s.recovery.cancelled = true
        const err = p.error ?? {}
        if (err.name === 'MessageAbortedError') emit({ type: 'status', text: 'aborted' })
        else emit({ type: 'error', text: err.data?.message ?? err.name ?? 'unknown error' })
        return
      }

      case 'permission.asked': {
        const perm = toKernelPermission(p)
        if (!perm || !s.inFlight || this.resolvedReported.has(perm.id)) return
        s.pendingPermissions.set(perm.id, perm)
        if (s.stopping) return
        if (this.permissionMode() === 'project') {
          this.autoDecide(sessionId, s, perm)
          return
        }
        emit({ type: 'permission', permission: perm })
        return
      }

      case 'permission.replied': {
        const pending = s.pendingPermissions.get(p.requestID)
        if (p.requestID) s.pendingPermissions.delete(p.requestID)
        // opencode rejects the session's other pending requests along with one reject; after our own
        // automatic reject those cascade rejects are not a researcher's decision either.
        const cascade = (p.reply ?? p.response) === 'reject' && this.inCascadeWindow(s)
        const automatic = !!p.requestID && (this.autoReplies.has(p.requestID) || this.autoRejected.has(p.requestID) || cascade)
        // A researcher's reject stops the turn; an automatic reject only declines that one tool call.
        if ((p.reply ?? p.response) === 'reject' && !(p.requestID && this.autoRejected.has(p.requestID)) && !cascade) { s.recovery.cancelled = true; s.recovery.pending = false }
        if (cascade && p.requestID && !this.autoRejected.has(p.requestID)) this.resumeAfterCascade(s)
        const reply = p.reply ?? p.response
        if (p.requestID && (reply === 'once' || reply === 'always' || reply === 'reject') && this.reportResolved(p.requestID)) {
          const type = s.recovery.autoRejectLimitId === p.requestID ? 'auto_reject_limit' : pending?.type === 'doom_loop' ? pending.type : ''
          emit({ type: 'permission', permission: { id: p.requestID, type, resolved: reply, ...(automatic ? { automatic: true } : {}) } })
        }
        return
      }
    }
  }
}

// eslint-disable-next-line @typescript-eslint/no-explicit-any
type OcEvent = { type: string; properties?: any }

const isDefaultTitle = (t: string): boolean => /^(new session|child session)\b/i.test(t) || t === 'HumanStudy'

/** opencode `permission.asked` properties -> KernelPermission. */
export function toKernelPermission(p: {
  id?: string
  permission?: string
  patterns?: string[]
  metadata?: Record<string, unknown>
}): KernelPermission | null {
  if (!p.id) return null
  const patterns = Array.isArray(p.patterns) ? p.patterns.filter((x): x is string => typeof x === 'string') : []
  const md = p.metadata ?? {}
  const pick = (k: string): string | undefined => (typeof md[k] === 'string' && md[k] ? (md[k] as string) : undefined)
  const title = pick('command') ?? pick('filepath') ?? pick('filePath') ?? pick('description') ?? (patterns.join(' ') || undefined)
  return { id: p.id, type: p.permission ?? 'unknown', title, patterns, metadata: md }
}

/** An automatic reply found no pending request: it was already answered (PermissionNotFound). */
function alreadyResolved(error: unknown): boolean {
  return error instanceof Error && /PermissionNotFound/.test(error.message)
}

/** Read-only web tools: preparing an experiment fetches public sources (journal SI, OSF, GitHub). */
const WEB_READ_PERMISSIONS = new Set(['webfetch', 'websearch', 'codesearch'])

/** Project mode approves inside-project actions and read-only web lookups; everything else is rejected. */
export function isAutoApproved(dir: string, perm: KernelPermission): boolean {
  return WEB_READ_PERMISSIONS.has(perm.type) || isInsideProject(dir, perm)
}

/** The feedback an automatically rejected tool call returns to the agent. */
export function autoRejectMessage(perm: KernelPermission): string {
  if (perm.type === 'doom_loop')
    return 'Not allowed: the same tool call was repeated several times. Try a different approach or skip this step.'
  if (perm.type === 'read')
    return 'Not allowed: HumanStudy does not read secret files such as .env. Do it another way or skip it.'
  if (perm.type === 'bash')
    return 'Not allowed: HumanStudy only permits actions inside this project folder that it can check automatically. Only this command was refused; the shell still works. Send it again as plain commands with literal project-relative paths: no $variables (so no loops over file names), $(...), backticks, braces or `rm -r`/`rm -f`; to change directory, use `cd ./dir`. Continue the task.'
  return 'Not allowed: HumanStudy only permits actions inside this project folder that it can check automatically. Only this action was refused. Do it another way or skip it, and continue the task.'
}

/** Tool permissions that are safe to auto-approve when "inside the project": edit/write patterns that
 *  resolve under `dir`, and bash commands that name no path outside it. Anything else is rejected
 *  automatically (or asked, in the developer-only ask mode). */
function permissionPath(path: string): string {
  try {
    return realpathSync(path)
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || lstatSync(path, { throwIfNoEntry: false })) throw error
    // A write can create a file or directory. Resolve the nearest existing ancestor first.
    return join(permissionPath(dirname(path)), basename(path))
  }
}

export function isInsideProject(dir: string, perm: KernelPermission): boolean {
  const inside = (p: string): boolean => {
    const abs = isAbsolute(p) ? p : resolve(dir, p)
    try {
      const rel = relative(permissionPath(resolve(dir)), permissionPath(abs))
      return rel === '' || (!rel.startsWith('..') && !isAbsolute(rel))
    } catch {
      return false
    }
  }
  if (perm.type === 'edit' || perm.type === 'write') {
    // patterns are relative to opencode's worktree root ("/" outside git), so prefer the absolute filepath.
    const fp = perm.metadata?.filepath ?? perm.metadata?.filePath
    const paths = typeof fp === 'string' && fp ? [fp] : perm.patterns?.length ? perm.patterns : []
    return paths.length > 0 && paths.every((x) => inside(x.replace(/[*?].*$/, '') || '.'))
  }
  if (perm.type === 'bash') {
    // Patterns are command lines. Reject absolute/home/parent paths and shell indirection we cannot judge.
    const full = perm.metadata?.command
    return (perm.patterns ?? []).length > 0 &&
      (perm.patterns ?? []).every((cmd) => {
        if (/[`$]\(|`|\$\{|\|\s*(sh|bash|zsh)\b|\bsudo\b|\brm\s+-\w*[rf]/.test(cmd)) return false
        if (!plainShell(cmd) || !literalCd(cmd, dir, inside)) return false
        return cmd
          .split(/\s+/)
          .every((tok) => {
            const t = tok.replace(/^["']|["']$/g, '')
            if (t.startsWith('~') || t === '..' || t.startsWith('../') || t.includes('/../')) return false
            return !isAbsolute(t) || inside(t)
          })
      }) &&
      // opencode leaves `cd` out of the patterns; the full command line shows where the rest runs.
      (typeof full !== 'string' || literalCd(full, dir, inside))
  }
  return false
}

/** Split a command line into segments of raw words, honouring quotes and backslashes. `flags` reports
 *  an unescaped `$` (outside single quotes), an unquoted `{`/`}` (brace expansion) and a quote or
 *  backslash inside a segment's command word. */
function scanShell(cmd: string): { segments: string[][]; dollar: boolean; brace: boolean; quotedCommand: boolean } {
  const segments: string[][] = [[]]
  let word = '', quote = '', dollar = false, brace = false, quotedCommand = false, raw = false
  const endWord = (): void => {
    if (!word) return
    const seg = segments[segments.length - 1]
    if (seg.length === 0 && raw) quotedCommand = true
    seg.push(word); word = ''; raw = false
  }
  for (let i = 0; i < cmd.length; i++) {
    const c = cmd[i]
    if (quote === "'") { word += c; if (c === "'") quote = ''; continue }
    if (c === '\\') { word += c + (cmd[i + 1] ?? ''); i++; raw = true; continue }
    if (c === '$') dollar = true
    if (quote === '"') { word += c; if (c === '"') quote = ''; continue }
    if (c === "'" || c === '"') { quote = c; word += c; raw = true; continue }
    if (c === '{' || c === '}') brace = true
    if (/\s/.test(c) && c !== '\n') { endWord(); continue }
    if (c === ';' || c === '&' || c === '|' || c === '\n' || c === '(' || c === ')') {
      endWord()
      if (segments[segments.length - 1].length) segments.push([])
      continue
    }
    word += c
  }
  endWord()
  return { segments: segments.filter((x) => x.length), dollar, brace, quotedCommand }
}

function plainShell(cmd: string): boolean {
  const r = scanShell(cmd)
  return !r.dollar && !r.brace && !r.quotedCommand
}

/** Every `cd`/`pushd` names one literal `./path` or absolute path inside the project, checked from the
 *  directory the previous `cd` reached; `popd`, a bare `cd`, `cd src` and any mention of cdpath never pass. Leading NAME=value words and
 *  `builtin`/`command` are skipped to find the real command word. */
function literalCd(cmd: string, dir: string, inside: (p: string) => boolean): boolean {
  if (/cdpath/i.test(cmd)) return false
  const r = scanShell(cmd)
  const command = (w: string[]): string[] => {
    let i = 0
    while (i < w.length && (/^[A-Za-z_][A-Za-z0-9_]*=/.test(w[i]) || w[i] === 'builtin' || w[i] === 'command')) i++
    return w.slice(i)
  }
  const isCd = (w: string[]): boolean => /^(cd|pushd|popd)$/.test(command(w)[0] ?? '')
  if (r.dollar || r.brace) return !r.segments.some(isCd) && !/\b(cd|pushd|popd)\b/.test(cmd)
  let cwd = resolve(dir)
  return r.segments.every((seg) => {
    if (!isCd(seg)) return true
    const w = command(seg)
    if (w[0] === 'popd' || w.length !== 2) return false
    const t = w[1]
    if (!/^[\w./@+,:%=-]+$/.test(t) || t.startsWith('-') || t === '..' || t.startsWith('../') || t.includes('/../') || t.endsWith('/..')) return false
    // The shell ignores CDPATH only for `./x` and absolute paths; plain `cd src` could go elsewhere.
    if (!t.startsWith('./') && !isAbsolute(t)) return false
    const next = isAbsolute(t) ? t : resolve(cwd, t)
    if (!inside(next)) return false
    cwd = next
    return true
  })
}

/** One line for a tool row: a bash call shows its command (the title is only the description). */
export function toolDetail(tool: string, title: unknown, input: unknown): string {
  if (tool === 'bash' && input && typeof input === 'object') {
    const c = (input as Record<string, unknown>).command
    if (typeof c === 'string' && c.trim()) return c.trim()
  }
  return (typeof title === 'string' && title) || summarizeInput(input)
}

function summarizeInput(input: unknown): string {
  if (!input || typeof input !== 'object' || Object.keys(input).length === 0) return ''
  const o = input as Record<string, unknown>
  for (const k of ['filePath', 'path', 'command', 'pattern', 'url', 'description']) {
    if (typeof o[k] === 'string') return (o[k] as string)
  }
  return JSON.stringify(o)
}

function redact(s: string): string {
  for (const key of [process.env.OPENROUTER_API_KEY, process.env.HUMANSTUDY_DESKTOP_KEY, process.env.HUMANSTUDY_SERVER_BYPASS, process.env.OPENCODE_SERVER_PASSWORD, process.env.ANTHROPIC_API_KEY]) {
    if (key) s = s.split(key).join('[redacted]')
  }
  return s
    .replace(/\b(Bearer|Basic)\s+[A-Za-z0-9._~+/=-]+/gi, '$1 [redacted]')
    .replace(/\b(sk|pk|rk|ghp|gho|github_pat|xox[abp])[-_][A-Za-z0-9_-]{8,}/g, '[redacted]')
    .replace(/\bAIza[0-9A-Za-z_-]{20,}/g, '[redacted]')
    .replace(/("?(?:api[_-]?key|apiKey|password|token|secret)"?\s*[:=]\s*)"?[^"\s,}]+"?/gi, '$1[redacted]')
}

/** One short, redacted log line: secrets removed, user text cut short. */
export function exitLogTail(stderrTail: string): string {
  return redact(stderrTail).trim().split('\n')
    .map(line => /"(text|parts|content|prompt)"\s*:/i.test(line) ? '[message content omitted]' : line)
    .slice(-5).map(line => line.length > 160 ? line.slice(0, 160) + '…' : line).join(' | ')
}

export const HOSTED_PROVIDER = 'humanstudy'
