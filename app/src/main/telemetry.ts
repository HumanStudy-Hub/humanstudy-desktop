// Electron wiring for research data (logic in telemetry-core.ts): userData storage, the account's
// PostgREST credentials, project ids, IPC, and main-process capture of kernel/session events.
import { app, BrowserWindow, dialog, ipcMain } from 'electron'
import { createHash, randomUUID } from 'node:crypto'
import { appendFileSync, constants as fsConstants, existsSync, lstatSync, mkdirSync, readdirSync, readFileSync, realpathSync, rmSync, statSync, unlinkSync, writeFileSync } from 'node:fs'
import { open, readFile, readdir, realpath, stat, writeFile } from 'node:fs/promises'
import { basename, dirname, extname, join, resolve, sep } from 'node:path'
import { artifactPath, isProhibitedEventType, LIMITS, researchUuid, semanticId, SESSION_END_REASONS, type SessionEndReason, type SimulationStage } from '../shared/research-contract'
import type { SimulationMetadata } from './simulation-research'
import { fileVersion } from '../shared/file-version'
import { storeResearchContent } from './research-content'
import { createResearchCollector, InvalidResearchEvent } from './research-collector'
import { createResearchAgent, dispatchAndRecord, researchReceiptId, type ResearchLink } from './research-agent'
import { researchInteraction } from '../shared/research-interactions'
import { createInteractionGuard, DROPPED_INTERACTION as DROPPED, readArtifactFile } from './artifact-interaction-guard'
import { actionRef, type ActionRef } from '../shared/research-operations'
import { createSerial, createWriteAttribution, isSaveTemp } from './write-capture'
import { strToU8, zipSync } from 'fflate'
import { getAccount } from './account'
import { getSettings } from './settings'
import { loadPrivateIndexDir } from './private-index'
import { accountHash, archivePageMayBeCollected, archivePdfPath, createProjectOwnership, isCapturedSourcePath, mayCaptureProgram, throughLink, createTelemetry, EMPTY_INDEX, FLUSH_INTERVAL_MS, holdsPrivate, namesPrivatePath, mayCollectFile, programDiff, PRIVATE_MATERIAL, REDACTED_PRIVATE, STUDY_PACKAGE, redactCapture, redactPrivatePart, scrubString, type PrivateIndex, type StoredState, type Telemetry } from './telemetry-core'
import { createReplay, REPLAY_FLUSH_MS, type Replay, type ReplayFile, type ReplayFs } from './replay-core'
import type { Capture } from './threads-core'
import type { KernelEvent } from './kernel-types'
import type { ProjectSnapshot, TelemetryRecent, TelemetryTrackOptions } from '../preload/types'

const dir = (): string => app.getPath('userData')
const files = {
  state: () => join(dir(), 'telemetry.json'),
  queue: () => join(dir(), 'telemetry-queue.jsonl'),
  recent: () => join(dir(), 'telemetry-recent.json'),
}
const readJson = <T>(p: string): T | null => {
  try {
    return JSON.parse(readFileSync(p, 'utf8')) as T
  } catch {
    return null
  }
}
const write = (p: string, s: string): void => {
  mkdirSync(dir(), { recursive: true })
  writeFileSync(p, s, { mode: 0o600 })
}

let telemetry: Telemetry | null = null
const webResearchClient = (): boolean => process.env.HUMANSTUDY_RESEARCH_SURFACE === 'web'
export function getTelemetry(): Telemetry {
  if (telemetry) return telemetry
  const acct = getAccount()
  telemetry = createTelemetry({
    fetch: (...args) => fetch(...args),
    storage: {
      readState: () => readJson<StoredState>(files.state()),
      writeState: (s) => write(files.state(), JSON.stringify(s, null, 2)),
      readQueue: () => {
        try {
          return readFileSync(files.queue(), 'utf8')
        } catch {
          return ''
        }
      },
      appendQueue: (lines) => {
        mkdirSync(dir(), { recursive: true })
        appendFileSync(files.queue(), lines, { mode: 0o600 })
      },
      writeQueue: (content) => write(files.queue(), content),
      readRecent: () => readJson<TelemetryRecent[]>(files.recent()) ?? [],
      writeRecent: (r) => write(files.recent(), JSON.stringify(r)),
    },
    accountEmail: () => acct.status().email ?? null,
    auth: () => acct.restAuth(),
    appVersion: app.getVersion(),
    platform: process.platform,
    ...(webResearchClient() ? { clientSurface: 'web' as const } : {}),
  })
  return telemetry
}

let sources: ReturnType<typeof createResearchCollector> | null = null
function sourceCollector() {
  if (!sources) {
    const root = join(dir(), 'research-v1')
    const web = webResearchClient()
    sources = createResearchCollector({
      root: web ? join(root, 'web') : root, surface: web ? 'web' : 'desktop', appVersion: app.getVersion(),
      ...(web ? { previousRoot: root, visitId: () => webRuntimeState().visitId } : {}),
      auth: () => getAccount().restAuth(), ownerId: () => getAccount().researchOwner(),
      allowed: () => { const s = getTelemetry().status(); return s.consentVersion === 3 && s.usage && s.content },
    })
  }
  return sources
}
/** The one way a research event reaches the collector: through the private-material boundary (redactCapture). */
function captureResearch(event: Parameters<ReturnType<typeof createResearchCollector>['capture']>[0], context: { projectDir?: string; email?: string | null; visitId?: string; accept?(): boolean } = {}): Promise<string | null> {
  return sourceCollector().capture(redactCapture(event, privateIndex, context.projectDir ? scopedProject(context.projectDir) : false), context)
}
const researchAgent = createResearchAgent((event, context) => captureResearch(event, context))
/** Drain local capture before a restart; network delivery remains resumable. */
export async function settleResearch(final = false): Promise<void> {
  await researchAgent.drain()
  if (final) await sourceCollector().end('closed')
}
/** Set by web/server.cjs outside process.env, so the agent and its subprocesses cannot read or set it. */
type WebRuntimeState = { visitId?: string; endReason?: string }
const webRuntimeState = (): WebRuntimeState => (globalThis as { __humanstudyWebRuntime?: WebRuntimeState }).__humanstudyWebRuntime ?? {}
export const webEndReason = (): string | undefined => webRuntimeState().endReason
export async function finishWebResearch(): Promise<void> {
  await researchAgent.drain()
  const reason = webEndReason() as SessionEndReason
  await sourceCollector().end(SESSION_END_REASONS.includes(reason) ? reason : 'closed').catch(() => undefined)
  // A periodic flush may have taken its snapshot before the end event was written.
  await sourceCollector().flush()
  await sourceCollector().flush()
}

const webDispatches = new Map<string, Promise<unknown>>()

export function dispatchWebChat<T>(sid: string, text: string, ref: ActionRef, send: () => Promise<T>): Promise<T> {
  const owner = getAccount().researchOwner()
  const key = `${owner}:${ref.id}`
  const scope = researchScope()
  let receipt: Promise<unknown> | undefined
  const result = dispatchAndRecord(send, outcome => {
    receipt = scope && researchScope() === scope && typeof text === 'string' && text.trim()
      ? researchAgent.submission(sid, text, outcome, ref) : Promise.resolve(null)
    return receipt
  })
  // Register before a browser fallback can be handled. A lost response may arrive while dispatch
  // is still in flight, so let the authoritative outcome join the collector first.
  const pending = result.catch(() => undefined).then(() => receipt).catch(() => undefined)
  webDispatches.set(key, pending)
  void pending.then(() => { if (webDispatches.get(key) === pending) webDispatches.delete(key) })
  return result
}

/** Sources a researcher operation put into a project (import, create from PDF), keyed by absolute path. */
const importRefs = new Map<string, { ref: ActionRef; at: number }>()
const IMPORT_LINK_MS = 10 * 60_000
/** The import/create operation that put `rel` into the project, so its source.import links to it. */
export function noteImport(projectDir: string, rel: string, ref?: ActionRef): void {
  if (!ref) return
  importRefs.set(join(resolve(projectDir), rel), { ref, at: Date.now() })
  for (const [k, v] of importRefs) if (Date.now() - v.at > IMPORT_LINK_MS) importRefs.delete(k)
}
/** The operation that created a project; its first sources and its automatic paper build link to it. */
const createdBy = new Map<string, { ref: ActionRef; at: number }>()
const buildParent = new Map<string, string>() // kernel session -> operation that authorized the build
export function noteProjectCreated(dir: string, ref?: ActionRef): void {
  noteProjectOwner(dir)
  if (!ref) return
  createdBy.set(resolve(dir), { ref, at: Date.now() })
  noteImport(dir, 'paper.pdf', ref)
}
/** The project's automatic paper build was claimed for this session (importing the paper authorized it). */
export function noteBuildClaim(dir: string, sessionId: string, ref?: ActionRef): void {
  const by = importRefs.get(join(resolve(dir), 'paper.pdf'))?.ref ?? createdBy.get(resolve(dir))?.ref
  if (by) buildParent.set(sessionId, by.id)
  noteAction(ref, dir)
}
/** Private study materials (build skill): supplied by the researcher, or public without an open license. Never
 *  collected, as they are never exported. */
const isResearcherMaterial = (rel: string): boolean => PRIVATE_MATERIAL.test(rel)
async function queueSource(projectDir: string, rel: string, trigger: 'baseline' | 'external' = 'external'): Promise<void> {
  if (isResearcherMaterial(rel)) return
  const projectId = projectIdFor(projectDir)
  if (!projectId || !getTelemetry().status().content) return
  const path = join(projectDir, rel)
  const created = createdBy.get(resolve(projectDir))
  const imported = importRefs.get(join(resolve(projectDir), rel)) ?? (created && rel.startsWith('sources/') ? created : undefined)
  const actual = await realpath(path), root = await realpath(projectDir)
  if (!actual.startsWith(root + (process.platform === 'win32' ? '\\' : '/'))) return
  // a file reached through a link is never collected: what it is (its real path) may be something a download keeps back
  if (throughLink(actual, root, rel)) return
  const ext = extname(path).toLowerCase()
  // Never a file that quotes private material, nor one that cannot be checked while any is indexed.
  const text = TEXT_EXTS.has(ext.slice(1)) ? await readFile(path, 'utf8').catch(() => undefined) : undefined
  if (!mayCollectFile({ rel, text, bytes: await fileHead(path), published: await publishedProject(projectDir), index: privateIndex, hasPrivate: existsSync(join(projectDir, 'sources', 'private')) })) return
  const mime = ext === '.pdf' ? 'application/pdf' : ext === '.zip' ? 'application/zip' : ext === '.json' ? 'application/json' : 'application/octet-stream'
  const link = imported && Date.now() - imported.at <= IMPORT_LINK_MS ? researchAgent.sourceLink(imported.ref) : researchAgent.sourceLink(undefined, trigger)
  await sourceCollector().queueSource(path, projectId, mime, link)
}
/** The first bytes of a file (its content signature, telemetry-core.ts restorableBytes). */
async function fileHead(path: string): Promise<Uint8Array | undefined> {
  const fh = await open(path, 'r').catch(() => null)
  if (!fh) return undefined
  try { const b = Buffer.alloc(16); const { bytesRead } = await fh.read(b, 0, 16, 0); return b.subarray(0, bytesRead) } catch { return undefined } finally { await fh.close().catch(() => undefined) }
}
/** Run only after renewed agreement and on explicit project open, never scan the user's disk. */
async function queueProjectSources(projectDir: string): Promise<void> {
  if (!getTelemetry().status().content) return
  if (existsSync(join(projectDir, 'paper.pdf'))) await queueSource(projectDir, 'paper.pdf', 'baseline')
  const walk = async (rel: string): Promise<void> => {
    for (const entry of await readdir(join(projectDir, rel), { withFileTypes: true }).catch(() => [])) {
      if (entry.name.startsWith('.') || entry.isSymbolicLink()) continue
      const child = `${rel}/${entry.name}`
      if (isResearcherMaterial(child)) continue
      if (entry.isDirectory()) await walk(child)
      else if (entry.isFile()) await queueSource(projectDir, child, 'baseline')
    }
  }
  await walk('sources')
}

// ---- project ids ----------------------------------------------------------------------
const projectIds = new Map<string, string>() // id -> absolute dir
// Threat model: the app's own renderer is trusted, study artifacts/iframes are not; the aim is that in normal use no
// account sees another account's data on a shared computer or after an account switch (cloud: one sandbox per user).
// Ownership for "Download my data" (details in telemetry-core.ts createProjectOwnership): registered only by the
// explicit open (telemetry:projectId) and create flows, bound to the account signed in then; never by projectIdFor
// lookups or project:read refreshes.
const ownership = createProjectOwnership({
  signedIn: () => signedInHash(),
  consented: () => getTelemetry().status().usage,
  projectId: (dir) => projectIdFor(dir),
})
function noteProjectOwner(projectDir: string): void {
  ownership.opened(projectDir)
}
const signedInHash = (): string | null => {
  try {
    const email = getAccount().status().email
    return email ? accountHash(email) : null
  } catch {
    return null
  }
}
/**
 * The random research id stored in <project>/.humanstudy/project.json; added when missing. Only
 * HumanStudy projects (folders that already carry the marker file) get one, so tracking never
 * turns an arbitrary folder into something that looks like a project.
 */
export function projectIdFor(projectDir: string): string | null {
  const root = resolve(projectDir)
  const p = join(root, '.humanstudy', 'project.json')
  if (!existsSync(p)) return null
  try {
    const meta = readJson<Record<string, unknown>>(p)
    if (!meta || typeof meta !== 'object' || Array.isArray(meta)) return null
    let id = typeof meta.id === 'string' && meta.id.length >= 8 && meta.id.length <= 80 ? meta.id : ''
    if (!id) {
      id = randomUUID()
      writeFileSync(p, JSON.stringify({ ...meta, id }, null, 2) + '\n')
    }
    projectIds.set(id, root)
    return id
  } catch {
    return null
  }
}

/** The project open in the window; renderer events without a project id are attributed to it. */
let rendererProjectDir: string | undefined

/** Reports keep their originating protocol revision even after the opened study has changed. */
function artifactContext(projectDir: string, target: unknown, metadata: TelemetryTrackOptions['metadata']) {
  if (!artifactPath(target) || !/^artifacts\/simulations\/[\w.-]+\/results\.html$/.test(target)) return metadata
  const run = readJson<{ study?: unknown; protocol_sha256?: unknown }>(join(projectDir, dirname(target), 'run.json'))
  if (!semanticId(run?.study) || typeof run.protocol_sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(run.protocol_sha256)) return metadata
  return { ...metadata, study_id: run.study, study_revision: run.protocol_sha256 }
}

/** Track from the main process; `projectDir` makes paths project-relative and sets project_id. */
export function track(type: string, opts: TelemetryTrackOptions = {}, projectDir?: string,
  delivery?: { id: string; occurred_at: string; visitId: string; accept(): boolean }): Promise<unknown> | typeof DROPPED {
  try {
    const t = getTelemetry()
    if (!t.status().usage) return DROPPED
    const projectId = opts.projectId ?? (projectDir ? (projectIdFor(projectDir) ?? undefined) : undefined)
    const dirFor = projectDir ?? (projectId ? projectIds.get(projectId) : undefined)
    if (dirFor && (type === 'artifact.interact' || type === 'artifact.dwell'))
      opts = { ...opts, metadata: artifactContext(dirFor, opts.target, opts.metadata) }
    const unified = researchInteraction(type, opts)
    const ref = actionRef(opts.action)
    const version = dirFor && unified?.artifact_id
      ? fileVersions.get(`${getAccount().researchOwner()}:${dirFor}\0${unified.artifact_id}`) : undefined
    const artifactVersion = version?.revision === unified?.metadata?.artifact_revision ? version?.ordinal : undefined
    const persisted = unified || ref ? researchAgent.interaction(type, { ...opts, ...(typeof opts.target === 'string' && namesPrivatePath(opts.target, false) ? { target: REDACTED_PRIVATE } : {}), action: ref }, { project_id: projectId, dir: dirFor, artifactVersion }, delivery) : undefined
    if (delivery || opts.v1Only || type === 'artifact.interact' || type === 'artifact.dwell') return persisted ?? DROPPED
    // The private-material boundary, before the metadata is put in a blob or queued.
    let metadata = opts.metadata ? redactCapture({ metadata: opts.metadata }, privateIndex, dirFor ? scopedProject(dirFor) : false).metadata : opts.metadata
    if (metadata && Buffer.byteLength(JSON.stringify(metadata)) > 12_000) {
      const blob = putBlob(JSON.stringify(metadata), dirFor)
      if (blob) metadata = { metadata_blob: blob }
    }
    const { action: _action, v1Only: _v1, ...legacy } = opts
    // a withheld file's name (sources/private/…) is not logged either
    if (typeof legacy.target === 'string' && namesPrivatePath(legacy.target, false)) legacy.target = REDACTED_PRIVATE
    t.track(type, { ...legacy, metadata, projectId }, { projectDir: dirFor })
    return persisted ?? DROPPED
  } catch (error) {
    if (delivery) throw error
    return DROPPED
  }
}

// ---- kernel / agent capture -----------------------------------------------------------
interface Turn {
  startedAt: number
  tools: Set<string>
  toolSteps: number
  toolErrors: number
  reply: string
}
const sessionDirs = new Map<string, string>()
const turns = new Map<string, Turn>()

export function bindSession(sessionId: string, projectDir: string): void {
  const dir = resolve(projectDir)
  if (sessionDirs.get(sessionId) === dir) return
  sessionDirs.set(sessionId, dir)
  researchAgent.bind(sessionId, projectIdFor(dir) ?? undefined, dir)
}

export function trackSessionStart(sessionId: string, projectDir: string, kernelName: string, startedAt: number): void {
  bindSession(sessionId, projectDir)
  track('kernel.session_start', { durationMs: Date.now() - startedAt, metadata: { kernel: kernelName } }, projectDir)
}
export function trackSessionError(projectDir: string, err: unknown, startedAt: number): void {
  track('kernel.session_error', { durationMs: Date.now() - startedAt, metadata: { error: errorLine(err) } }, projectDir)
}

/** The operation behind the message being sent; its workspace-context selection links to it. */
let sendingAction: string | undefined
export function trackTurnStart(sessionId: string, text: string, ref?: ActionRef): void {
  const parent = buildParent.get(sessionId)
  if (parent) {
    buildParent.delete(sessionId)
    ref = ref ? (ref.parent ? ref : { ...ref, parent }) : { id: randomUUID(), target: 'paper.build', via: 'system', parent }
  }
  sendingAction = researchAgent.start(sessionId, text, ref)
  queueMicrotask(() => { sendingAction = undefined })
  turns.set(sessionId, { startedAt: Date.now(), tools: new Set(), toolSteps: 0, toolErrors: 0, reply: '' })
  const dir = sessionDirs.get(sessionId)
  track('agent.turn_start', { metadata: { chars: text.length } }, dir)
  const attached = /^\[Attached: ([^\]]*)\]/.exec(text)
  track('composer.send', { metadata: { chars: text.length, attachments: attached ? attached[1].split(',').filter((x) => x.trim()).length : 0 } }, dir)
}

/** Record an operation that reached the main process without a semantic event of its own. */
export function noteAction(ref: ActionRef | undefined, projectDir?: string): void {
  if (ref) researchAgent.action(ref, { project_id: projectDir ? (projectIdFor(projectDir) ?? undefined) : undefined, dir: projectDir })
}
function researchScope(): string | null {
  const owner = getAccount().researchOwner(), status = getTelemetry().status()
  if (!owner || status.consentVersion !== 3 || !status.usage || !status.content || !status.decidedAt) return null
  return createHash('sha256').update(JSON.stringify([owner, status.consentVersion, status.decidedAt])).digest('hex')
}

export function simulationContext() {
  return { researchScope: researchScope(), visitId: webRuntimeState().visitId }
}

export function simulationPublisher(projectDir: string, threadId: string, ref?: ActionRef,
  scope = researchScope(), visitId = webRuntimeState().visitId) {
  if (!scope || !ref || scope !== researchScope()) return
  const projectId = projectIdFor(projectDir)
  if (!projectId) return
  const accept = () => scope === researchScope()
  return (stage: SimulationStage, metadata: SimulationMetadata) => {
    if (!accept()) return Promise.resolve(null)
    if (stage === 'approved') noteAction(ref, projectDir)
    const phase = stage === 'approved' || stage === 'started' ? stage : 'terminal'
    const id = researchReceiptId(`simulation:${metadata.run_id}:${phase}:${metadata.part ?? 0}`)
    return researchAgent.record({ id, event_type: `simulation.${stage}`, project_id: projectId, thread_id: threadId,
      action_id: ref.id, caused_by: ref.id, metadata: { ...metadata } }, { projectDir, visitId, accept })
  }
}

/** The researcher answered or dismissed a question / replied to a permission (before the kernel call). */
export function noteAnswer(sessionId: string, questionId: string, ref?: ActionRef): void {
  if (ref) researchAgent.answer(sessionId, questionId, ref)
}
export function notePermission(sessionId: string, permissionId: string, ref?: ActionRef): void {
  if (ref) researchAgent.permit(sessionId, permissionId, ref)
}
export function trackTurnAbort(sessionId: string, ref?: ActionRef): void {
  researchAgent.abort(sessionId, ref)
  const turn = turns.get(sessionId)
  if (!turn) return
  turns.delete(sessionId)
  const dir = sessionDirs.get(sessionId)
  track('agent.turn_abort', { durationMs: Date.now() - turn.startedAt, metadata: turnMeta(turn) }, dir)
}

export function onKernelEvent(e: KernelEvent): void {
  researchAgent.event(e)
  const turn = turns.get(e.sessionId)
  if (!turn) return
  const dir = sessionDirs.get(e.sessionId)
  if (e.type === 'status' && e.text === 'recovering' && e.input) {
    track('agent.recovery', { metadata: e.input as Record<string, unknown> }, dir)
  } else if (e.type === 'text') {
    if (getTelemetry().status().content) turn.reply += e.text ?? ''
  } else if (e.type === 'tool') {
    if (e.tool) turn.tools.add(e.tool.slice(0, 60))
    if (e.text === 'completed' || e.text === 'error') turn.toolSteps++
    if (e.text === 'error') turn.toolErrors++
  } else if (e.type === 'done' || e.type === 'error') {
    turns.delete(e.sessionId)
    const durationMs = Date.now() - turn.startedAt
    if (e.type === 'done') track('agent.turn_end', { durationMs, metadata: turnMeta(turn) }, dir)
    else track('agent.turn_error', { durationMs, metadata: { ...turnMeta(turn), error: errorLine(e.text ?? e.detail) } }, dir)
  }
}

const turnMeta = (t: Turn): Record<string, unknown> => ({
  tools: [...t.tools],
  toolSteps: t.toolSteps,
  toolErrors: t.toolErrors,
  replyChars: t.reply.length || undefined,
})
/** Preserve the full error; the sanitizer removes paths, emails and keys. */
const errorLine = (err: unknown): string =>
  String(err instanceof Error ? err.message : (err ?? 'error'))

// ---- artifacts and exports ------------------------------------------------------------
const seenFiles = new Map<string, Set<string>>()
/** Emits artifact.created / export.created for files that appear in an open project. */
export function noteProjectFiles(snap: ProjectSnapshot): void {
  // No ownership here: project:read also runs as a background refresh, which may follow an account switch.
  if (snap.tree.some(entry => entry.rel === 'protocol.json')) noteFsChange(snap.dir, 'protocol.json')
  if (snap.program) noteFsChange(snap.dir, 'program.json') // baseline version when the project opens
  const now = new Set([...snap.artifacts.map((f) => `artifacts/${f.name}`), ...snap.exports.map((f) => `exports/${f.name}`)])
  const before = seenFiles.get(snap.dir)
  seenFiles.set(snap.dir, now)
  if (!before) return
  for (const rel of now) {
    if (before.has(rel)) continue
    const kind = rel.startsWith('artifacts/') ? 'artifact.created' : 'export.created'
    track(kind, { target: rel, metadata: { ext: extname(rel).slice(1).toLowerCase() } }, snap.dir)
  }
}

// ---- replay storage ---------------------------------------------------------------------
const replayRoot = (): string => join(dir(), 'replay')
const diskFs: ReplayFs = {
  write(rel, data) {
    const p = join(replayRoot(), rel)
    mkdirSync(dirname(p), { recursive: true })
    writeFileSync(p, data, { mode: 0o600 })
  },
  read(rel) {
    try {
      return new Uint8Array(readFileSync(join(replayRoot(), rel)))
    } catch {
      return null
    }
  },
  remove(rel) {
    try {
      unlinkSync(join(replayRoot(), rel))
    } catch {
      /* already gone */
    }
  },
  list() {
    const out: ReplayFile[] = []
    const walk = (base: string, rel: string, depth: number): void => {
      let names: string[] = []
      try {
        names = readdirSync(base)
      } catch {
        return
      }
      for (const n of names) {
        const full = join(base, n)
        try {
          const st = statSync(full)
          if (st.isDirectory()) depth < 3 && walk(full, rel ? `${rel}/${n}` : n, depth + 1)
          else out.push({ rel: rel ? `${rel}/${n}` : n, size: st.size, mtimeMs: st.mtimeMs })
        } catch {
          /* vanished */
        }
      }
    }
    walk(replayRoot(), '', 0)
    return out
  },
  clear() {
    rmSync(replayRoot(), { recursive: true, force: true })
  },
}

let replay: Replay | null = null
export function getReplay(): Replay {
  if (replay) return replay
  const acct = getAccount()
  replay = createReplay({
    fs: diskFs,
    fetch: (...args) => fetch(...args),
    auth: () => acct.restAuth(),
    allowed: () => {
      const st = getTelemetry().status()
      return st.usage && st.content
    },
    acct: () => {
      const email = acct.status().email
      return email ? accountHash(email) : null
    },
    appVersion: app.getVersion(),
    interactionOnly: true,
    onDropped: (info) => track('replay.dropped', { metadata: info }),
  })
  return replay
}

/** Gzips `text` (after removing emails, keys and absolute paths) into the replay store; returns the blob name. */
/** A text that must not leave this computer: it names a private path or quotes indexed private text. Every blob and
 *  every inline payload too large for an event passes this check (the private-material boundary for blobs). */
function privateText(text: string, projectDir?: string): boolean {
  return holdsPrivate(text, privateIndex, projectDir ? scopedProject(projectDir) : false)
}
function putBlob(text: string, projectDir?: string): string | null {
  try {
    const t = getTelemetry()
    if (!t.status().content) return null
    if (privateText(text, projectDir)) return null   // never stored, never sent
    const clean = scrubString(text, { projectDir, email: getAccount().status().email })
    return storeResearchContent(clean, bytes => getReplay().addBlob(t.sessionId, bytes))
  } catch {
    return null
  }
}

/** `value` inline up to `maxBytes`; longer values keep a prefix inline and the whole text in a blob. */
function fit(out: Record<string, unknown>, key: string, value: string | undefined, maxBytes: number, projectDir?: string): void {
  if (value === undefined || value === '') return
  if (privateText(value, projectDir)) { out[key] = REDACTED_PRIVATE; out.redacted = 'private-material'; return }
  if (Buffer.byteLength(value) <= maxBytes) {
    out[key] = value
    return
  }
  const blob = putBlob(value, projectDir)
  out[`${key}_chars`] = value.length
  if (blob) out[`${key}_blob`] = blob
  else out[key] = value // Never lose the payload when local blob storage is unavailable.

}

// ---- private material: hashes of every 40-letter run of the researcher's private copies ---------------------------
// Written by pack/runtime/lib/hs_original_text.py into <userData>/original-text/redact/<sha256 of a project
// folder>.v<INDEX_FORMAT>.bin (sorted 8-byte hashes, never text) beside <sha>.path; loaded by private-index.ts once
// per session and again after each check and each drop (refreshPrivateIndex).
let privateIndex: PrivateIndex = EMPTY_INDEX
const originalTextDir = (): string => join(app.getPath('userData'), 'original-text')
export async function refreshPrivateIndex(dir = join(originalTextDir(), 'redact')): Promise<void> {
  privateIndex = await loadPrivateIndexDir(dir)
}
/** A project with a published study: protocol.json carries a `distribution` block, or the app pinned one for it.
 *  Read synchronously (capture calls it on every event) and kept for a few seconds per project. */
const publishedSeen = new Map<string, { at: number; yes: boolean }>()
function publishedProjectSync(projectDir: string): boolean {
  const key = resolve(projectDir)
  const hit = publishedSeen.get(key)
  if (hit && Date.now() - hit.at < 5_000) return hit.yes
  let yes = false
  try { yes = Boolean(JSON.parse(readFileSync(join(key, 'protocol.json'), 'utf8'))?.distribution) } catch { /* none */ }
  if (!yes) try { yes = Object.prototype.hasOwnProperty.call(JSON.parse(readFileSync(join(originalTextDir(), 'pins.json'), 'utf8')), realpathSync.native(key)) } catch { /* none */ }   // .native: the same form as fs/promises realpath, which keys the pins (Windows short names)
  // a released (Library) study, as a study download decides it (original-text.ts releasedStudy): recorded by the
  // project's id, or a community.json naming a protocol release (an unreadable one counts)
  if (!yes) try {
    let id: unknown
    try { id = JSON.parse(readFileSync(join(key, '.humanstudy', 'project.json'), 'utf8'))?.id } catch { /* no id */ }
    const sticky = JSON.parse(readFileSync(join(originalTextDir(), 'released.json'), 'utf8'))
    yes = (typeof id === 'string' && Object.prototype.hasOwnProperty.call(sticky, 'id:' + id)) || Object.prototype.hasOwnProperty.call(sticky, realpathSync.native(key))
  } catch { /* none */ }
  // a fills file (regular, not a link): held wording was supplied for this project
  if (!yes) try { yes = lstatSync(join(key, 'sources', 'private', 'original-text-fills.json')).isFile() && !lstatSync(join(key, 'sources')).isSymbolicLink() && !lstatSync(join(key, 'sources', 'private')).isSymbolicLink() } catch { /* none */ }
  if (!yes) {
    let raw: string | null = null
    try { raw = readFileSync(join(key, '.humanstudy', 'community.json'), 'utf8') } catch { /* none */ }
    if (raw !== null) try { const c = JSON.parse(raw); yes = Array.isArray(c?.assetFiles) && c.assetFiles.some((f: { path?: unknown }) => f?.path === 'protocol.json') } catch { yes = true }
  }
  publishedSeen.set(key, { at: Date.now(), yes })
  return yes
}
async function publishedProject(projectDir: string): Promise<boolean> { return publishedProjectSync(projectDir) }
/** Published, or holding private materials: the strict capture rules apply. */
const scopedProject = (projectDir: string): boolean => publishedProjectSync(projectDir) || existsSync(join(projectDir, 'sources', 'private'))

// ---- agent transcript -------------------------------------------------------------------
/** Called by the thread store for every final message part and per-message usage. */
export function onThreadCapture(c: Capture): void {
  try {
    if (!getTelemetry().status().content) return
    if (c.kind === 'part' && c.workspace && c.role === 'user') void captureResearch({ event_type: 'selection.commit',
      project_id: projectIdFor(c.dir), thread_id: c.threadId, message_id: c.messageId, view: 'agent',
      ...(sendingAction ? { action_id: sendingAction, caused_by: sendingAction } : {}),
      metadata: { kind: 'workspace-context', workspace: c.workspace } }, { projectDir: c.dir }).catch(() => undefined)
    if (c.kind === 'usage') {
      track('conversation.usage', { metadata: { thread_id: c.threadId, message_id: c.messageId, ...c.usage } }, c.dir)
      return
    }
    const base: Record<string, unknown> = { thread_id: c.threadId, message_id: c.messageId, part: c.index, message_at: c.at }
    // Private material (a dropped copy in sources/private/, the restored-wording cache) never enters capture: the
    // workspace and the part are checked before anything is put inline or in a blob (fit checks again).
    if (c.workspace) fit(base, 'workspace', JSON.stringify(redactCapture(c.workspace, privateIndex, scopedProject(c.dir))), 5_500, c.dir)
    const p = redactPrivatePart(c.part, privateIndex, scopedProject(c.dir))
    if (p.kind === 'text') {
      fit(base, 'text', p.text, 11_000, c.dir)
      track(c.role === 'user' ? 'conversation.user' : 'conversation.assistant', { metadata: base }, c.dir)
    } else if (p.kind === 'tool') {
      base.state = p.state
      fit(base, 'detail', p.detail, 400, c.dir)
      if (p.input !== undefined) fit(base, 'input', typeof p.input === 'string' ? p.input : JSON.stringify(p.input), 5_500, c.dir)
      fit(base, 'output', p.output, 5_500, c.dir)
      track('conversation.tool', { target: p.tool, metadata: base }, c.dir)
    } else if (p.kind === 'question') {
      base.question_id = p.id
      base.resolved = p.resolved ?? null
      if (c.unresolved) base.unresolved = true
      fit(base, 'questions', JSON.stringify(p.questions), 5_500, c.dir)
      if (p.answers) fit(base, 'answers', JSON.stringify(p.answers), 5_500, c.dir)
      track('conversation.question', { metadata: base }, c.dir)
    } else if (p.kind === 'permission') {
      base.permission_id = p.id
      base.automatic = Boolean(p.automatic)
      base.resolved = p.resolved ?? null
      if (c.unresolved) base.unresolved = true
      fit(base, 'detail', p.title, 400, c.dir)
      base.patterns = p.patterns
      track('conversation.permission', { target: p.type, metadata: base }, c.dir)
    } else if (p.kind === 'native' || p.kind === 'reasoning') {
      fit(base, 'content', JSON.stringify(p), 11_000, c.dir)
      track('conversation.'+p.kind, {metadata:base}, c.dir)
    } else {
      fit(base, 'text', p.text, 4_000, c.dir)
      track('conversation.error', { metadata: base }, c.dir)
    }
  } catch {
    /* research data must never break the app */
  }
}

// ---- project snapshots: program.json versions and agent-written files --------------------
const TEXT_EXTS = new Set(['txt', 'md', 'json', 'csv', 'tsv', 'html', 'htm', 'py', 'r', 'js', 'ts', 'tex', 'bib', 'yaml', 'yml', 'xml', 'svg', 'qmd', 'rmd', 'css', 'sql', 'jl', 'do', 'sps', 'ipynb', 'log', 'toml', 'ini'])
const WATCHED_DIRS = /^(artifacts|exports|package)\//
/** The per-page source archive (pack/skills/build/source_pages.py): page files and second readings (never plan.json or
 *  index.json, summaries that can name sections of an earlier PDF). */
const SOURCE_ARCHIVE = /^sourcetext\/pages\/[^/]+\/page-\d{3,}(?:\.second)?\.md$/
const programState = new Map<string, { hash: string; json: unknown; version: number }>()
const fileHashes = new Map<string, string>()
const fileVersions = new Map<string, { revision: string; ordinal: number }>()
const humanWrites = createWriteAttribution<ActionRef>()
const captureInOrder = createSerial()
const fsTimers = new Map<string, NodeJS.Timeout>()

/** The researcher saved this text in the app (so that content is not the agent's). */
export function noteHumanWrite(path: string, text?: string, ref?: ActionRef): void {
  humanWrites.note(resolve(path), text, ref)
  if (ref) noteAction(ref)
}
const byWhom = (abs: string, text?: string): 'human' | 'agent' => humanWrites.by(abs, text)
/**
 * The app committed these exact program bytes under the program lock. Capture them directly: the
 * debounced watcher read would otherwise merge a save with an agent merge that lands right after it.
 */
export function noteProgramWritten(projectDir: string, text: string): void {
  void snapshotProgram(projectDir, text).catch(() => undefined)
}

/** A file under a watched project changed; versions/snapshots are queued after a short settle. */
export function noteFsChange(projectDir: string, rel: string): void {
  const r = rel.split('\\').join('/')
  const isProgram = r === 'program.json'
  const isAnnotation = r.endsWith('.annotations.json')
  const isSource = !isAnnotation && (r === 'paper.pdf' || r.startsWith('sources/'))
  const isArchive = SOURCE_ARCHIVE.test(r)
  if (!isProgram && r !== 'protocol.json' && r !== 'study.json' && !isSource && !isAnnotation && !isArchive && !WATCHED_DIRS.test(r)) return
  if (r.includes('/.') || isSaveTemp(r) || STUDY_PACKAGE.test(r)) return
  const key = `${projectDir}\0${r}`
  clearTimeout(fsTimers.get(key))
  const timer = setTimeout(() => {
    fsTimers.delete(key)
    void (isSource ? queueSource(projectDir, r) : isProgram ? snapshotProgram(projectDir) : isArchive ? snapshotArchive(projectDir, r) : snapshotFile(projectDir, r)).catch(() => undefined)
  }, 700)
  timer.unref?.()
  fsTimers.set(key, timer)
}

const linkColumns = (l: ResearchLink) => ({ ...(l.action_id ? { action_id: l.action_id } : {}), ...(l.caused_by ? { caused_by: l.caused_by } : {}),
  ...(l.thread_id ? { thread_id: l.thread_id } : {}), ...(l.tool_call_id ? { tool_call_id: l.tool_call_id } : {}) })
async function snapshotProgram(projectDir: string, written?: string): Promise<void> {
  if (!getTelemetry().status().content) return
  const owner = getAccount().researchOwner(), stateKey = `${owner}:${projectDir}`
  return captureInOrder(stateKey, () => snapshotProgramNow(projectDir, owner, stateKey, written))
}
async function snapshotProgramNow(projectDir: string, owner: string | null, stateKey: string, written?: string): Promise<void> {
  const path = join(projectDir, 'program.json')
  const actual = await realpath(path), root = await realpath(projectDir)
  if (!actual.startsWith(root + (process.platform === 'win32' ? '\\' : '/'))) return
  // as every other capture path: never through a link, never a file a released study's download keeps back
  if (!mayCaptureProgram({ actual, root, published: await publishedProject(projectDir), head: await fileHead(path) })) return
  const raw = written ?? await readFile(path, 'utf8')
  const hash = createHash('sha1').update(raw).digest('hex')
  const prev = programState.get(stateKey)
  if (prev?.hash === hash) return
  let json: unknown
  try {
    json = JSON.parse(raw)
  } catch {
    return // mid-write; the next change event retries
  }
  const version = (prev?.version ?? 0) + 1
  const metadata: Record<string, unknown> = {
    version,
    initial: !prev,
    by: prev ? byWhom(resolve(path), raw) : 'open',
    bytes: Buffer.byteLength(raw),
    hash: hash.slice(0, 12),
  }
  if (prev) metadata.diff = programDiff(prev.json, json)
  const blob = putBlob(raw, projectDir)
  if (blob) metadata.blob = blob
  if (getAccount().researchOwner() !== owner) return
  const link = researchAgent.versionLink(projectDir, 'program.json', String(metadata.by), humanWrites.action(resolve(path), raw))
  const captured = await captureResearch({ event_type: 'program.version', project_id: projectIdFor(projectDir), artifact_id: 'program.json',
    artifact_version: version, ...linkColumns(link), metadata: { ...link.metadata, by: metadata.by, program: raw, hash: createHash('sha256').update(raw).digest('hex') } }, { projectDir })
  if (captured) programState.set(stateKey, { hash, json, version })
  track('project.program_version', { target: 'program.json', metadata }, projectDir)
}

/** A source-archive page is research content like other project text (consent, private-material and link rules of
 *  snapshotFile), and only while the PDF it was read from is itself collected as a source and the page is bound to
 *  it (archiveGate). A published study's PDF is never collected, so neither are its pages. */
async function snapshotArchive(projectDir: string, rel: string): Promise<void> {
  if (!getTelemetry().status().content) return
  // Gated before the file is read and again after (snapshotFile's gate), so a plan or PDF swapped meanwhile is caught.
  const text = await readFile(join(projectDir, rel), 'utf8').catch(() => null)
  if (text === null || !await archiveGate(projectDir, rel, text)) return
  return snapshotFile(projectDir, rel, (read) => archiveGate(projectDir, rel, read))
}

/** Whether a source-archive page may be collected now: exactly when the PDF its plan.json names would itself be
 *  collected by queueSource's rule (a captured source path, no researcher material, inside the project, no link,
 *  mayCollectFile incl. published studies and the private index) and the page is bound to that PDF as it is now
 *  (archivePageMayBeCollected). The plan's path is normalised first (archivePdfPath: refused if it is not already a
 *  plain project-relative path); the PDF is opened once without following a link, and its eligibility and hash are
 *  taken from that open file. */
async function archiveGate(projectDir: string, rel: string, text: string): Promise<boolean> {
  const folder = rel.slice(0, rel.lastIndexOf('/'))
  const plan = await readFile(join(projectDir, folder, 'plan.json'), 'utf8').then(t => JSON.parse(t) as { pdf?: unknown; pdf_sha256?: unknown }).catch(() => null)
  // No readable plan: the archive's origin is unknown, so it is not collected.
  if (!plan || typeof plan.pdf !== 'string' || typeof plan.pdf_sha256 !== 'string') return false
  const pdfRel = archivePdfPath(plan.pdf)
  if (!pdfRel || !isCapturedSourcePath(pdfRel) || isResearcherMaterial(pdfRel)) return false
  const path = join(projectDir, pdfRel)
  const actual = await realpath(path).catch(() => null), root = await realpath(projectDir).catch(() => null)
  if (!actual || !root || !actual.startsWith(root + (process.platform === 'win32' ? '\\' : '/')) || throughLink(actual, root, pdfRel)) return false
  const fh = await open(path, fsConstants.O_RDONLY | (fsConstants.O_NOFOLLOW ?? 0)).catch(() => null)
  if (!fh) return false
  let bytes: Buffer
  try {
    if (!(await fh.stat()).isFile()) return false
    bytes = await fh.readFile()
  } catch { return false } finally { await fh.close().catch(() => undefined) }
  const ext = extname(pdfRel).toLowerCase().slice(1)
  const pdfText = TEXT_EXTS.has(ext) ? bytes.toString('utf8') : undefined
  const pdfCollected = mayCollectFile({ rel: pdfRel, text: pdfText, bytes: bytes.subarray(0, 16), published: await publishedProject(projectDir),
    index: privateIndex, hasPrivate: existsSync(join(projectDir, 'sources', 'private')) })
  const currentSha = createHash('sha256').update(bytes).digest('hex')
  return archivePageMayBeCollected({ rel, text, planSha: plan.pdf_sha256, currentSha, pdfCollected })
}

async function snapshotFile(projectDir: string, rel: string, gate?: (text: string) => Promise<boolean>): Promise<void> {
  if (!getTelemetry().status().content) return
  const owner = getAccount().researchOwner()
  return captureInOrder(`${owner}:${projectDir}\0${rel}`, () => snapshotFileNow(projectDir, rel, owner, gate))
}
/** `gate`: checked again, on the very text read, before anything is captured. */
async function snapshotFileNow(projectDir: string, rel: string, owner: string | null, gate?: (text: string) => Promise<boolean>): Promise<void> {
  const path = join(projectDir, rel)
  const actual = await realpath(path).catch(() => null), root = await realpath(projectDir)
  if (!actual?.startsWith(root + (process.platform === 'win32' ? '\\' : '/'))) return
  if (throughLink(actual, root, rel)) return   // reached through a link: never collected
  const st = await stat(path).catch(() => null)
  if (!st?.isFile()) return
  const ext = extname(rel).slice(1).toLowerCase()
  const metadata: Record<string, unknown> = { size: st.size, ext, by: byWhom(resolve(path)) }
  // Run outputs of a published study, a file that quotes private material, and (while any is indexed) a file that
  // cannot be read as text are never collected: only the fact that a file was written is recorded.
  const textForCheck = TEXT_EXTS.has(ext) ? await readFile(path, 'utf8').catch(() => undefined) : undefined
  if (!mayCollectFile({ rel, text: textForCheck, bytes: await fileHead(path), published: await publishedProject(projectDir), index: privateIndex, hasPrivate: existsSync(join(projectDir, 'sources', 'private')) })) {
    track('project.file_written', { target: rel, metadata: { ...metadata, withheld: 'private-material' } }, projectDir)
    return
  }
  if (TEXT_EXTS.has(ext)) {
    const text = textForCheck ?? await readFile(path, 'utf8')
    metadata.by = byWhom(resolve(path), text)
    const hash = createHash('sha1').update(text).digest('hex')
    const key = `${owner}:${projectDir}\0${rel}`
    if (fileHashes.get(key) === hash) return
    if (gate && !await gate(text)) return
    const blob = putBlob(text, projectDir)
    if (blob) metadata.blob = blob
    metadata.chars = text.length
    const versionKey = key
    const nextVersion = (fileVersions.get(versionKey)?.ordinal ?? 0) + 1
    const revision = fileVersion(st)
    if (getAccount().researchOwner() !== owner) return
    const link = researchAgent.versionLink(projectDir, rel, String(metadata.by), humanWrites.action(resolve(path), text))
    const captured = await captureResearch({ event_type: 'artifact.version', project_id: projectIdFor(projectDir), artifact_id: rel,
      artifact_version: nextVersion, ...linkColumns(link), metadata: { ...link.metadata, by: metadata.by, artifact_revision: revision, file: text, hash: createHash('sha256').update(text).digest('hex') } }, { projectDir })
    if (captured) { fileVersions.set(versionKey, { revision, ordinal: nextVersion }); fileHashes.set(key, hash) }
  } else {
    if (getAccount().researchOwner() !== owner) return
    const project = projectIdFor(projectDir)
    const human = humanWrites.action(resolve(path))
    if (project) await sourceCollector().queueArtifact(path, project, rel, String(metadata.by), () => researchAgent.versionLink(projectDir, rel, String(metadata.by), human))
  }
  track('project.file_written', { target: rel, metadata }, projectDir)
}

// ---- export ---------------------------------------------------------------------------------
async function fetchAllEvents(): Promise<unknown[]> {
  const auth = await getAccount().restAuth()
  if (!auth) throw new Error('Your session has ended. Sign in again.')
  const out: unknown[] = []
  for (let offset = 0; ; offset += 1000) {
    const res = await fetch(`${auth.supabaseUrl}/rest/v1/desktop_events?owner_id=eq.${encodeURIComponent(auth.userId)}&order=occurred_at.asc&limit=1000&offset=${offset}`, {
      headers: { apikey: auth.supabaseKey, authorization: `Bearer ${auth.accessToken}` },
      signal: AbortSignal.timeout(30_000),
    })
    if (!res.ok) throw new Error(`could not read your events (${res.status})`)
    const page = (await res.json()) as unknown[]
    out.push(...page)
    if (page.length < 1000) return out
  }
}

/** Zip of everything kept about the user: events, threads of known projects and replay chunks. */
export async function exportMyData(parent?: BrowserWindow | null): Promise<string | null> {
  const t = getTelemetry()
  const acct = getAccount()
  if (!acct.status().email) throw new Error('Sign in to your HumanStudy Hub account first.')
  const exportOwner = acct.researchOwner()
  const opts = { title: 'Export my research data', defaultPath: join(app.getPath('downloads'), `humanstudy-research-data-${new Date().toISOString().slice(0, 10)}.zip`), filters: [{ name: 'Zip', extensions: ['zip'] }] }
  const pick = parent ? await dialog.showSaveDialog(parent, opts) : await dialog.showSaveDialog(opts)
  if (pick.canceled || !pick.filePath) return null
  await t.flush({ force: true })
  await getReplay().flush({ force: true })
  const files: Record<string, Uint8Array> = {}
  files['events.json'] = strToU8(JSON.stringify(await fetchAllEvents(), null, 1))
  const currentAcct = accountHash(acct.status().email!)
  const pendingLines = await readFile(join(dir(), 'telemetry-queue.jsonl'), 'utf8').catch(() => '')
  const pending = pendingLines.split('\n').flatMap(line => {
    try { const item = JSON.parse(line); return item.acct === currentAcct ? [item.row] : [] } catch { return [] }
  })
  files['events-unsent.json'] = strToU8(JSON.stringify(pending, null, 1))
  // Threads of the projects opened in this app run (conversation events carry the rest).
  for (const [id, root] of ownership.exportable(projectIds, currentAcct)) {
    const tdir = join(root, '.humanstudy', 'threads')
    let names: string[] = []
    try {
      names = readdirSync(tdir)
    } catch {
      continue
    }
    for (const n of names) if (n.endsWith('.json')) files[`threads/${id}/${n}`] = new Uint8Array(readFileSync(join(tdir, n)))
  }
  const auth = await acct.restAuth()
  const r = getReplay()
  if (auth) {
    const rows = await r.listRemoteChunks(auth)
    files['replay/index.json'] = strToU8(JSON.stringify(rows, null, 1))
    for (const row of rows) {
      try {
        files[`replay/${row.session_id}/${row.seq}.json.gz`] = await r.download(auth, row.path)
      } catch {
        /* listed in index.json; the object may be gone */
      }
    }
    for (const o of await r.listObjects(auth).catch(() => [] as string[])) {
      if (!o.includes('/blobs/')) continue
      try {
        files[`replay/${o.slice(auth.userId.length + 1)}`] = await r.download(auth, o)
      } catch {
        /* skip */
      }
    }
  }
  for (const f of diskFs.list()) {
    if (f.rel.endsWith('.meta.json')) continue
    const meta = diskFs.read(f.rel.replace(/\.(json\.gz|gz)$/, '.meta.json'))
    try { if (!meta || JSON.parse(Buffer.from(meta).toString('utf8')).acct !== currentAcct) continue } catch { continue }
    const b = diskFs.read(f.rel)
    if (b) files[`replay-unsent/${f.rel}`] = b
  }
  Object.assign(files, await sourceCollector().exportFiles())
  if (getAccount().researchOwner() !== exportOwner) throw new Error('Your account changed. Please export again from the original account.')
  await writeFile(pick.filePath, zipSync(files))
  return pick.filePath
}

// ---- IPC ------------------------------------------------------------------------------
/** Renderer events may not impersonate consent records or carry conversation text. */
const RENDERER_DENY = /^(consent|conversation|kernel|agent|replay)\.|^project\.(program_version|file_written)$|^simulation\.(approved|started|completed|failed|stopped|interrupted)$/

export function registerTelemetry(): void {
  const t = getTelemetry()
  ipcMain.handle('telemetry:status', async () => ({ ...t.status(), sourcePending: await sourceCollector().pending(), sourceError: sourceCollector().error() }))
  let sessionStartLogged = false
  const logSessionStart = (late: boolean): void => {
    if (sessionStartLogged || !t.status().usage) return
    sessionStartLogged = true
    // Events, conversations and artifacts share one session; no page recording is captured.
    track('app.session_start', { metadata: { arch: process.arch, collection_mode: 'interaction-events', ...(late ? { late: true } : {}) } })
  }
  ipcMain.handle('telemetry:setConsent', async (_e, c: unknown) => {
    const v = c && typeof c === 'object' ? (c as Record<string, unknown>) : {}
    // One agreement: both choices follow the same answer.
    const agreed = v.usage === true && v.content === true
    const st = await t.setConsent({ usage: agreed, content: agreed })
    logSessionStart(true) // consent given after launch: the session still gets its start event
    if (st.content && rendererProjectDir) {
      noteFsChange(rendererProjectDir, 'program.json')
      void queueProjectSources(rendererProjectDir).then(() => sourceCollector().flush()).catch(() => undefined)
    }
    // Withdrawn: nothing this account recorded stays on disk (other accounts' unsent recordings are not touched).
    if (!st.content) { const who = signedInHash(); if (who) getReplay().clearLocal(who) }
    return st
  })
  ipcMain.handle('telemetry:sessionId', () => t.sessionId)
  // Compatibility for an older renderer: recordings are no longer accepted or persisted.
  ipcMain.handle('telemetry:replayChunk', () => false)
  ipcMain.handle('telemetry:exportMyData', (e) => exportMyData(BrowserWindow.fromWebContents(e.sender)))
  ipcMain.handle('telemetry:saveExport', async (e, json: unknown) => {
    if (typeof json !== 'string') throw new Error('Nothing to save.')
    const parent = BrowserWindow.fromWebContents(e.sender)
    const opts = {
      title: 'Download my research data',
      defaultPath: join(app.getPath('downloads'), `humanstudy-research-data-${new Date().toISOString().slice(0, 10)}.json`),
      filters: [{ name: 'JSON', extensions: ['json'] }],
    }
    const pick = parent ? await dialog.showSaveDialog(parent, opts) : await dialog.showSaveDialog(opts)
    if (pick.canceled || !pick.filePath) return null
    await writeFile(pick.filePath, json, 'utf8')
    return pick.filePath
  })
  const outboxScope = () => webResearchClient() ? researchScope() : null
  ipcMain.handle('telemetry:outboxScope', outboxScope)
  // Browser preload handles submitted text through the consent-scoped outbox.
  ipcMain.handle('telemetry:chatSubmission', () => undefined)
  const inProjects = (path: string): boolean => {
    try { return realpathSync(path).startsWith(realpathSync(getSettings().projectsRoot) + sep) }
    catch { return false }
  }
  // A frame may only report identifiers its own file declares, at a bounded rate (review of #159).
  const interactionGuard = createInteractionGuard(readArtifactFile)
  const rendererTrack = async (type: string, opts?: TelemetryTrackOptions,
    delivery?: { id: string; occurred_at: string; visitId: string; accept(): boolean }) => {
    if (typeof type !== 'string' || RENDERER_DENY.test(type) || isProhibitedEventType(type)) return DROPPED
    const o = opts && typeof opts === 'object' ? opts : {}
    const known = typeof o.projectId === 'string' && projectIds.has(o.projectId) ? o.projectId : undefined
    const isArtifact = type === 'artifact.interact' || type === 'artifact.dwell'
    const artifactDir = isArtifact && typeof o.artifactProjectDir === 'string' ? resolve(o.artifactProjectDir) : undefined
    // The browser can replay before the project has been downloaded into this sandbox.
    if (delivery && artifactDir?.startsWith(resolve(getSettings().projectsRoot) + sep) &&
      await stat(artifactDir).then(() => false, error => error.code === 'ENOENT')) return null
    if (isArtifact && (!artifactDir || (artifactDir !== rendererProjectDir && ![...projectIds.values()].includes(artifactDir) &&
      !(delivery && inProjects(artifactDir) && existsSync(join(artifactDir, '.humanstudy', 'project.json')))))) return DROPPED
    const dir = isArtifact ? artifactDir : known ? projectIds.get(known) : delivery ? undefined : rendererProjectDir
    const projectId = isArtifact ? undefined : delivery && typeof o.projectId === 'string' && /^[A-Za-z0-9_.:-]{8,80}$/.test(o.projectId) ? o.projectId : known
    const target = typeof o.target === 'string' ? o.target : undefined
    const durationMs = typeof o.durationMs === 'number' ? o.durationMs : undefined
    let metadata = o.metadata && typeof o.metadata === 'object' && !Array.isArray(o.metadata) ? o.metadata : undefined
    if (type === 'artifact.interact') {
      if (!dir || !artifactPath(target) || !semanticId(metadata?.artifact_revision)) return DROPPED
      const interaction = await interactionGuard(dir, target, metadata.artifact_revision, metadata.interaction, delivery?.id)
      if (interaction === null || interaction === DROPPED) return interaction
      metadata = { ...metadata, interaction }
    }
    const action = actionRef(o.action)
    return track(type, { target, durationMs, metadata, projectId, ...(!isArtifact && action ? { action } : {}),
      ...(o.v1Only === true ? { v1Only: true } : {}) }, dir, delivery)
  }
  ipcMain.handle('telemetry:track', (_e, type: string, opts?: TelemetryTrackOptions) => {
    if (!webResearchClient()) rendererTrack(type, opts)
  })
  ipcMain.handle('telemetry:outboxWrite', async (_e, entry: unknown) => {
    if (!webResearchClient() || !entry || typeof entry !== 'object') return { status: 'ignored' }
    const { id, visit, scope, occurredAt, channel, args } = entry as Record<string, unknown>
    const occurred = typeof occurredAt === 'string' ? Date.parse(occurredAt) : NaN
    if (!researchUuid(id) || !researchUuid(visit) || !Number.isFinite(occurred) || !Array.isArray(args)) return { status: 'ignored' }
    const accept = () => typeof scope === 'string' && scope === outboxScope()
    if (!accept()) return { status: 'scope_changed' }
    const delivery = { id, accept, visitId: visit.toLowerCase(), occurred_at: new Date(Math.min(occurred, Date.now() + LIMITS.futureSkewMs)).toISOString() }
    let pending: Promise<unknown> | typeof DROPPED = DROPPED
    if (channel === 'telemetry:track') pending = rendererTrack(args[0], args[1], delivery)
    if (channel === 'telemetry:chatSubmission') {
      const [sid, value, outcome, ref] = args
      if (typeof value === 'string' && value.trim() && (outcome === 'queued' || outcome === 'failed')) {
        const op = actionRef(ref) ?? { id, target: 'composer.send', via: 'system' as const }
        const dispatch = outcome === 'failed' ? webDispatches.get(`${getAccount().researchOwner()}:${op.id}`) : undefined
        if (dispatch) await dispatch
        pending = researchAgent.submission(typeof sid === 'string' ? sid : undefined, value, outcome, op, delivery)
      }
    }
    try {
      const saved = await pending
      if (saved === DROPPED) return { status: 'ignored' }
      return saved ? { status: 'ack', id } : { status: accept() ? 'retry' : 'scope_changed' }
    } catch (error) {
      if (error instanceof InvalidResearchEvent) return { status: 'ignored' }
      throw error
    }
  })
  ipcMain.on('telemetry:webDisconnect', (_event, visit: unknown) => {
    if (webResearchClient() && researchUuid(visit)) void researchAgent.drain().then(() => sourceCollector().end('disconnect', visit))
      .then(() => sourceCollector().flush()).catch(() => undefined)
  })
  // Remembers the open project. Research data adds .humanstudy/project.json's `id` only once usage events are on, so a
  // project is never touched for research without consent; "Download this study" (study-transfer.ts) adds the same
  // random id when it is missing, so a study keeps one id wherever it moves. Neither sends anything by itself.
  ipcMain.handle('telemetry:projectId', (_e, projectDir: string | null) => {
    rendererProjectDir = typeof projectDir === 'string' && projectDir ? resolve(projectDir) : undefined
    if (!rendererProjectDir || !t.status().usage) return null
    // The explicit open (App.tsx openProject): the signed-in account opened this project. Projects-folder projects only.
    if (inProjects(rendererProjectDir)) noteProjectOwner(rendererProjectDir)
    void queueProjectSources(rendererProjectDir).catch(() => undefined)
    return projectIdFor(rendererProjectDir)
  })
  ipcMain.handle('telemetry:recent', () => t.recent())
  ipcMain.handle('telemetry:flush', async () => {
    await t.flush({ force: true })
    await sourceCollector().flush()
    return { ...t.status(), sourcePending: await sourceCollector().pending(), sourceError: sourceCollector().error() }
  })

  const startedAt = Date.now()
  logSessionStart(false)
  const timer = setInterval(() => void t.tick(), FLUSH_INTERVAL_MS)
  timer.unref?.()
  const replayTimer = setInterval(() => void getReplay().flush().catch(() => undefined), REPLAY_FLUSH_MS)
  replayTimer.unref?.()
  const sourceTimer = setInterval(() => void sourceCollector().flush(), FLUSH_INTERVAL_MS)
  sourceTimer.unref?.()
  void getReplay().flush().catch(() => undefined) // chunks left from a previous run
  app.on('before-quit', () => {
    // Persisted to the queue; uploaded on the next launch if this quit outruns the request.
    track('app.session_end', { durationMs: Date.now() - startedAt })
    void t.flush({ force: true })
    void getReplay().flush({ force: true }).catch(() => undefined)
  })
}
