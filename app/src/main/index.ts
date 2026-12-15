import { NATIVE_TURNS, NATIVE_MUTATIONS, type NativeRequest, type NativeSelection } from '../shared/native'
import { refuseAppPrivate } from './app-private'
import { nativeMessages } from './native-history'
import { createHash, randomUUID } from 'node:crypto'
import { app, BrowserWindow, dialog, ipcMain, net, protocol, shell } from 'electron'
import { applyCredentials, ownKeysPlatform, providers, setKey } from './credentials'
import { applyAccount, getAccount, hubFetch, hubServer } from './account'
import { cleanupPublishRoot, publishProfile, publishSessions } from './community-publish'
import * as telemetry from './telemetry'
import { setupMenu } from './menu'
import { createSupport } from './support-core'
import * as notify from './notify'
import { cancelAssistantInstall, ensureAssistant, installStatus, onInstallProgress } from './assistant-install'
import { kernelBinary, managedBinary } from './opencode-install'
import {
  communityStudies,
  communityStudy,
  fetchReleasedProtocol,
  forkCommunityStudy,
  isAllowedExternal,
  setCommunityCacheDir,
} from './community'
import { createProject, isInside, isProject, isWithin, listProjects, MAX_PAPER_MATERIALS, nameKey, portableName, renameProject, trashProject } from './projects'

/** One import at a time per destination folder (name allocation and copy). */
const folderLocks = new Map<string, Promise<void>>()
async function lockFolder(dir: string): Promise<() => void> {
  const before = folderLocks.get(dir) ?? Promise.resolve()
  let release!: () => void
  const mine = new Promise<void>(r => { release = r })
  const chained = before.then(() => mine)
  folderLocks.set(dir, chained)
  await before
  return () => { release(); if (folderLocks.get(dir) === chained) folderLocks.delete(dir) }
}
import { exportStudy, importStudy, includesChat, PACKAGE_SUFFIX, packageName, previewExport, sweepImports, TransferError } from './study-transfer'
import { createProjectSync, sweepSyncTemps, type PendingDelete, type SyncEngine } from './project-sync'
import { createCloud } from './project-sync-cloud'
import { deviceLabel } from './project-sync-core'
import { hostname, tmpdir } from 'node:os'
import { applySettings, ensureProjectsRoot, getSettings, setSettings } from './settings'
import { checkForUpdates, installUpdate, startUpdates, stopUpdates, updateStatus } from './updates'
import { createReadStream, existsSync } from 'node:fs'
import { watchFolder, type FolderWatch } from './project-watch'
import { fileVersion } from '../shared/file-version'
import { manifestSourceDigests, protocolSourceDigests } from '../shared/source-target'
import { copyFile, mkdir, readFile, readdir, realpath, rm, stat, writeFile } from 'node:fs/promises'
import { readFileSync, writeFileSync } from 'node:fs'
import { basename, dirname, extname, join, relative, resolve, sep } from 'node:path'
import { pathToFileURL } from 'node:url'
import * as kernelModule from './kernel'
import { isVersioned, readVersion, relOf, snapshot, versionsOf } from './versions'
import { createThreads, threads } from './threads'
import { ROUTE_CHANGED } from './threads-core'
import { assertProjectWritePath, saveProjectCopy, saveProjectText } from './program-save'
import { createPaperBuilds, isBuildTurn } from './paper-build'
import { createShutdown, webQuitWithin } from './shutdown-core'
import { previewTemplateVersion, refreshAppOwned, refreshPack, trustedBudgetFiles, trustedCheckFiles, trustedEngineFiles, trustedOriginalTextFiles, trustedPreviewFiles, trustedRunFiles, trustedShareFiles } from './pack'
import { createPreviewPreparation } from './preview-preparation'
import { isValidatedProtocol } from '../shared/research-search'
import { confirmedLibrarySha, heldTextsOf, passedProtocolSha, selectedResults, shareExport, ShareError, shareFileName, sharePlan, type ShareRuntime } from './share-layers'
import { legacyFileIsolationAvailable, scientificReadiness } from './scientific-readiness'
import { onRuntimeProgress, readyPython } from './runtime-install'
import { assertRunnablePackage, projectPackageReadiness, configureScientificChecks, configureProtocolChecks, configureOriginalText, originalTextProblemsOf, protocolProblems } from './package-readiness'
import { fillOriginalText, heldPinProblem, indexPrivateCopies, isPublishedStudy, moveProjectRecords, originalTextProblems, releaseBaseline, releasedStudy, restoredChecksProblem, restoredProtocolText, restoredRunFiles, restoreSlot, UNVERIFIED_RELEASE, writeAgentStatus } from './original-text'
type ScientificProblemLike = { check: string; reason: string }
import { configureReceivedProtocol, releaseUnconfirmed, participantsCheck, protocolBudget, protocolReadiness, protocolDraftCertificate, restoredReadiness, sourceTextArgs } from './protocol-readiness'
import { startModelRelay, relaySupported } from './model-relay'
import { approvedRunLimits } from './run-approval'
import { closeProjectRelays, isRunStop } from './run-stop'
import { RunRegistry } from './run-registry'
import { launchProtocolRun, newRunFolder, sweepRunCopies, type Binding as ProtocolBinding } from './protocol-run'
import type { Kernel, KernelEvent } from './kernel-types'
import { detachedRunJournal, simulationResearch, type DetachedRunResearch } from './simulation-research'
import { semanticId } from '../shared/research-contract'
import { actionRef, type ActionRef } from '../shared/research-operations'
import { withPrivateCopyNote } from '../shared/workspace-context'
import type { ProjectEntry, ProjectFile, ProjectSnapshot, PublishPrepared, PublishProfile, PublishResult, PublishSubmitOptions, Settings, ShareOptions, ShareResult, SharePreview, StudyExportOptions, StudyExportResult, StudyImportResult, StudyTransferFailure, UnsavedPrompt, WorkspaceContext } from '../preload/types'

// macOS with /usr/bin/sandbox-exec: simulations go through a per-run relay. Elsewhere they use the
// pre-relay path and the run confirmation says that the study's code can read the key.
const RELAY = relaySupported()
const runs = new RunRegistry()
const runRelays = runs.relays
type RunResearch = ReturnType<typeof simulationResearch> & { detached?: Omit<DetachedRunResearch, 'runDir' | 'pid'> }
const activeRunResearch = new Map<string, RunResearch>()
const webRunStops = new Map<string, () => Promise<void>>()
let reconcileDetachedRuns: ((sandboxStop?: boolean) => Promise<void>) | undefined
async function closeRunRelay(id: string) {
  await runs.closeCurrent(id)   // the relay's onClose frees its project (owner-checked)
}

// ---- kernel: accept a factory, a default export, a class, or an instance -------------
function loadKernel(): Kernel {
  const m = kernelModule as unknown as Record<string, unknown>
  for (const key of ['createKernel', 'getKernel', 'default', 'kernel', 'Kernel']) {
    const v = m[key]
    if (!v) continue
    if (typeof v === 'object' && 'send' in v) return v as Kernel
    if (typeof v === 'function') {
      try {
        return (v as () => Kernel)()
      } catch {
        return new (v as new () => Kernel)()
      }
    }
  }
  throw new Error('kernel module exports no Kernel (expected createKernel/default)')
}
// Kernels read the model and API keys from process.env when they are created (and opencode
// servers inherit env at spawn), so a settings/key change marks the current kernel stale and the
// next session gets a fresh one. Running sessions stay on the kernel that created them.
let kernel: Kernel | null = null
const allKernels = new Set<Kernel>()
const sessionKernel = new Map<string, Kernel>()
/** The project folder of each session (for checks that need it before the kernel sees a message). */
const sessionProject = new Map<string, string>()
const activeTurns = new Set<string>()
/** Project sync (project-sync.ts), set up when the app is ready. */
let projectSync: SyncEngine | null = null
// The automatic paper build; its state file is under .humanstudy, which the project watcher ignores.
const paperBuilds = createPaperBuilds(dir => {
  previewPreparation.resume(dir)
  broadcast('project:changed', dir)
}, async dir => protocolDraftCertificate(
  await readyPython(), trustedEngineFiles(), dir, process.env.HUMANSTUDY_RUNTIME_BIN || ''))
const previewPreparation = createPreviewPreparation({
  python: readyPython,
  files: trustedPreviewFiles,
  version: previewTemplateVersion,
  busy: dir => shutdown.closing() || projectTurnActive(dir) || paperBuilds.isRunning(dir),
  settled: (dir, { written, error }) => {
    if (written) {
      projectSync?.touch(dir)
      telemetry.track('project.preview_prepared', { target: 'artifacts/preview.html' }, dir)
    }
    if (error) {
      console.error('Participant preview preparation failed', error)
      telemetry.track('project.preview_failed', { target: 'artifacts/preview.html', metadata: { error } }, dir)
    }
    broadcast('project:changed', dir)
  },
})
const preparePreview = previewPreparation.prepare
function projectTurnActive(dir: string): boolean {
  return [...activeTurns].some(sid => sessionProject.get(sid) === dir)
}

let threadsInitialized = false
const webRuntime = process.env.HUMANSTUDY_RESEARCH_SURFACE === 'web'
const shutdown = createShutdown({
  busy: () => activeTurns.size > 0,
  confirm: async restart => {
    const result = await dialog.showMessageBox({
      type: 'question',
      message: 'The study agent is still working.',
      detail: 'Stopping now will interrupt the current work. Your conversation will be saved.',
      buttons: ['Keep working', restart ? 'Stop and restart' : 'Stop and quit'],
      defaultId: 0, cancelId: 0, noLink: true,
    })
    return result.response === 1
  },
  flush: async () => {
    if (threadsInitialized) await threads().flush()
    await telemetry.settleResearch(!webRuntime && activeTurns.size === 0 && activeRunResearch.size === 0)
    // Best effort and bounded: a sync that cannot finish now runs on the next start. The web sandbox
    // syncs after the agent stops, alongside research delivery (webQuitWithin), not inside prepare.
    if (!webRuntime) await projectSync?.flushAll(8_000).catch(() => undefined)
  },
  quiesce: async () => {
    // Preserve kernel/session bindings until exit so an unsuccessful quit remains usable.
    const reason = telemetry.webEndReason()
    const sandboxStop = webRuntime && (reason === 'timeout' || reason === 'user_stop')
    const abortTurns = () => Promise.all([...activeTurns].map(id => kernelFor(id).abort(id)))
    if (sandboxStop) {
      const runs = [...activeRunResearch].filter(([id]) => !webRunStops.has(id))
      const stopRuns = async () => {
        await Promise.allSettled([
          ...[...webRunStops.values()].map(stop => stop()),
          ...runs.map(([, run]) => run.interrupt()),
        ])
        // A server restart can leave a run owned by the previous process.
        await reconcileDetachedRuns?.(true)
      }
      await Promise.all([abortTurns(), stopRuns()])
      return
    }
    await abortTurns()
    await Promise.all([...activeRunResearch].map(async ([id, run]) => {
      await run.quit()
      if (!run.detached) activeRunResearch.delete(id)
    }))
  },
  failed: error => {
    console.error('shutdown: could not save', error)
    dialog.showErrorBox('Your conversation could not be saved', 'The app stayed open. Check free disk space and project folder access, then try quitting again.')
  },
})
/** Which account pays for a kernel's model calls: the hosted allowance or the researcher's own key for one
 *  provider. A conversation never continues on a different route than the one it started on. */
const kernelRoute = new WeakMap<Kernel, string>()
/** The route each conversation started on, kept across restarts so a resumed conversation never moves. */
const routesFile = (): string => join(app.getPath('userData'), 'conversation-routes.json')
let sessionRoutes: Record<string, string> | null = null
function routes(): Record<string, string> {
  if (sessionRoutes) return sessionRoutes
  try { sessionRoutes = JSON.parse(readFileSync(routesFile(), 'utf8')) as Record<string, string> } catch { sessionRoutes = {} }
  return sessionRoutes
}
function rememberRoute(id: string, route: string): void {
  const all = routes()
  if (all[id] === route) return
  all[id] = route
  const ids = Object.keys(all)
  for (const old of ids.slice(0, Math.max(0, ids.length - 5000))) delete all[old] // bounded
  try { writeFileSync(routesFile(), JSON.stringify(all), { mode: 0o600 }) } catch { /* in memory still guards this run */ }
}
const currentRoute = (): string => process.env.HUMANSTUDY_OWN_PROVIDER ? `own:${process.env.HUMANSTUDY_OWN_PROVIDER}` : process.env.HUMANSTUDY_PROVIDER || 'none'
/** Sessions refused because their transcript belongs to another route (native open with a lost route index). */
const refusedSessions = new Set<string>()
/** Sessions whose native open is still checking the transcript's route: no send until it settles. */
const openingSessions = new Set<string>()
function forgetRoute(id: string): void {
  const all = routes()
  if (!(id in all)) return
  delete all[id]
  try { writeFileSync(routesFile(), JSON.stringify(all), { mode: 0o600 }) } catch { /* in memory still guards this run */ }
}
function assertSameRoute(id: string): void {
  if (refusedSessions.has(id)) throw new Error(ROUTE_CHANGED)
  if (openingSessions.has(id)) throw new Error('This conversation is still opening. Try again in a moment.')
  syncAccess()
  // Both the route the conversation started on and the route of the kernel it is bound to must be the current one.
  const now = currentRoute()
  for (const route of [routes()[id], kernelRoute.get(kernelFor(id))]) if (route !== undefined && route !== now) throw new Error(ROUTE_CHANGED)
}
function currentKernel(): Kernel {
  if (!kernel) {
    kernel = loadKernel()
    kernelRoute.set(kernel, currentRoute())
    allKernels.add(kernel)
    kernel.onEvent((e: KernelEvent) => {
      // A cancelled quit must leave queued prompts in place rather than dispatching them
      // into the closing gate when the interrupted turn reports completion.
      if (shutdown.closing() && e.type === 'done') e = { ...e, detail: 'shutdown' }
      if (e.type === 'done') {
        activeTurns.delete(e.sessionId)
        // A finished turn saved the conversation and whatever the agent wrote: push once the project is quiet.
        const turnDir = sessionProject.get(e.sessionId)
        if (turnDir) projectSync?.touch(turnDir)
      }
      else if (e.type === 'text' || e.type === 'tool' || (e.type === 'status' && e.text === 'busy') || (e.type === 'question' && !e.question?.resolved) || (e.type === 'permission' && !e.permission?.resolved)) activeTurns.add(e.sessionId)
      try { void Promise.resolve(paperBuilds.event(e)).catch(err => console.error('paper build check', err)) } catch (err) { console.error('paper build state', err) } // never blocks events
      if (e.type === 'done') {
        const dir = sessionProject.get(e.sessionId)
        if (dir) previewPreparation.resume(dir)
      }
      threads().onEvent(e) // record before the renderer hears about it
      broadcast('kernel:event', e)
    })
    kernel.onEvent(telemetry.onKernelEvent)
    kernel.onEvent(notify.onKernelEvent)
  }
  return kernel
}
function markKernelStale(): void {
  kernel = null
}
// Model access (own key / hosted / none) decides the kernel's provider; when it changes, new
// sessions get a fresh kernel. Checked on every change and before each new session, because a
// desktop key can expire while the app is open.
let appliedAccess = ''
function syncAccess(): void {
  const sig = applyAccount()
  if (sig !== appliedAccess) {
    appliedAccess = sig
    markKernelStale()
  }
}
/** The implementation's name ("opencode" | "mock"); kernel/types.ts declares it, kernel-types.ts does not. */
function kernelName(k: Kernel): string {
  const name: unknown = (k as Partial<Record<'name', unknown>>).name
  return typeof name === 'string' && name ? name.slice(0, 40) : 'unknown'
}
function kernelFor(id: string): Kernel {
  const k = sessionKernel.get(id)
  if (!k) throw new Error(`unknown session ${id}`)
  return k
}

// ---- project files over a private protocol, limited to opened projects --------------
protocol.registerSchemesAsPrivileged([
  { scheme: 'hsfile', privileges: { standard: true, secure: true, supportFetchAPI: true, stream: true } },
])
// Folders opened explicitly with the Open dialog; everything under projectsRoot is allowed too.
const allowedRoots = new Set<string>()
function isAllowed(p: string): boolean {
  const q = resolve(p)
  if (isWithin(getSettings().projectsRoot, q)) return true
  return [...allowedRoots].some((r) => isWithin(r, q))
}
const toUrl = (p: string): string => 'hsfile://local/' + encodeURIComponent(p)
const ARTIFACT_CSP =
  "default-src 'none'; script-src 'unsafe-inline'; style-src 'unsafe-inline'; img-src data: blob: hsfile:; font-src data:; media-src data: blob: hsfile:; connect-src 'none'; base-uri 'none'; form-action 'none'"

async function listDir(dir: string): Promise<ProjectFile[]> {
  if (!existsSync(dir)) return []
  const names = (await readdir(dir, { withFileTypes: true }))
    .filter((d) => d.isFile() && !d.name.startsWith('.'))
    .map((d) => d.name)
    .sort()
  return names.map((name) => {
    const path = join(dir, name)
    return { name, path, url: toUrl(path), ext: extname(name).slice(1).toLowerCase() }
  })
}

// The Program tab shows the project as files, like an editor's explorer. App and kernel internals
// stay out of it; the agent's skills live in .opencode and the marker in .humanstudy.
const HIDDEN_DIRS = new Set(['.humanstudy', '.opencode', 'node_modules', '__pycache__', '.git', '.venv', '.DS_Store'])
// Engineering files the pack installs for the agent. The agent reads them from disk; researchers never need to see them.
const HIDDEN_TOP = new Set(['AGENTS.md', 'PROJECT_FORMAT.md', 'schema'])
const TREE_LIMIT = 3000
// Local viewer identity only. Reuse the digest across refreshes while the file version matches.
const pdfHashes = new Map<string, { version: string; digest: Promise<string | undefined> }>()
function pdfHash(path: string, version: string): Promise<string | undefined> {
  const cached = pdfHashes.get(path)
  if (cached?.version === version) return cached.digest
  const digest = (async () => {
    const hash = createHash('sha256')
    for await (const chunk of createReadStream(path)) hash.update(chunk)
    return fileVersion(await stat(path)) === version ? hash.digest('hex') : undefined
  })().catch(() => undefined)
  if (pdfHashes.size >= TREE_LIMIT) pdfHashes.clear()
  pdfHashes.set(path, { version, digest })
  return digest
}

async function listTree(root: string, dir: string, depth: number, count: { n: number }): Promise<ProjectEntry[]> {
  if (!existsSync(dir) || depth > 8) return []
  const entries = (await readdir(dir, { withFileTypes: true })).filter((d) => !HIDDEN_DIRS.has(d.name) && !d.name.startsWith('.') && !(depth === 0 && HIDDEN_TOP.has(d.name)))
  entries.sort((a, b) => Number(b.isDirectory()) - Number(a.isDirectory()) || a.name.localeCompare(b.name))
  const out: ProjectEntry[] = []
  for (const d of entries) {
    if (count.n++ > TREE_LIMIT) break
    const path = join(dir, d.name)
    const rel = relative(root, path).split(sep).join('/')
    if (d.isDirectory()) out.push({ name: d.name, path, rel, kind: 'dir', ext: '', children: await listTree(root, path, depth + 1, count) })
    else if (d.isFile()) {
      let size: number | undefined
      let mtime: number | undefined
      let version: string | undefined
      let sha256: string | undefined
      try {
        const st = await stat(path)
        size = st.size
        mtime = Math.round(st.mtimeMs)
        version = fileVersion(st)
        if (/\.pdf$/i.test(d.name)) sha256 = await pdfHash(path, version)
      } catch {
        /* unreadable */
      }
      out.push({ name: d.name, path, rel, kind: 'file', ext: extname(d.name).slice(1).toLowerCase(), url: toUrl(path), size, mtime, version, sha256 })
    }
  }
  return out
}

const TEXT_LIMIT = 4 * 1024 * 1024
function ownedPath(p: string): string {
  const q = resolve(p)
  if (!isAllowed(q)) throw new Error('that file is outside the opened projects')
  if (q.split(sep).includes('.humanstudy')) throw new Error('app state is not editable')
  return q
}

async function readProject(dir: string, refreshPreview: boolean): Promise<ProjectSnapshot> {
  dir = resolve(dir)
  if (!isInside(getSettings().projectsRoot, dir) && !allowedRoots.has(dir))
    throw new Error('project folder is not under the projects folder and was not opened')
  const previewPreparation = await preparePreview(dir, refreshPreview)
  let program: unknown | null = null
  let programError: string | undefined
  const programPath = join(dir, 'program.json')
  if (existsSync(programPath)) {
    try {
      program = JSON.parse(await readFile(programPath, 'utf8'))
    } catch (e) {
      programError = String(e)
    }
  }
  const tree = await listTree(dir, dir, 0, { n: 0 })
  const paper = tree.find((entry) => entry.rel === 'paper.pdf' && entry.kind === 'file')
  let pdf: ProjectFile | null = paper?.url ? { ...paper, url: paper.url } : null
  if (!pdf) {
    // Existing projects can have a linked paper.pdf, which isn't a regular tree entry.
    const path = join(dir, 'paper.pdf')
    const info = await stat(path).catch(() => null)
    if (info?.isFile()) {
      const version = fileVersion(info)
      pdf = { name: 'paper.pdf', path, url: toUrl(path), ext: 'pdf', size: info.size,
        mtime: Math.round(info.mtimeMs), version, sha256: await pdfHash(path, version) }
    }
  }
  const [manifestDigests, protocolDigests] = await Promise.all([
    readFile(join(dir, 'sources', 'SOURCE.json'), 'utf8').then(manifestSourceDigests).catch(() => undefined),
    readFile(join(dir, 'protocol.json'), 'utf8').then(protocolSourceDigests).catch(() => undefined),
  ])
  return {
    dir,
    name: basename(dir),
    program,
    programError,
    build: paperBuilds.readOnly(dir),
    previewPreparation,
    artifacts: await listDir(join(dir, 'artifacts')),
    exports: await listDir(join(dir, 'exports')),
    pdf,
    sourceDigests: { ...manifestDigests, ...protocolDigests },
    tree,
  }
}

// ---- watch the open project so new artifacts appear without a reload -----------------
const watchers = new Map<string, FolderWatch>()
// Open projects, kept apart from their watchers: a watcher that died (EPERM on Windows) must not make
// version history or the pre-save snapshot think the project was closed.
const openProjects = new Set<string>()
// A watcher that keeps failing is retried at most every few seconds, not on every re-read it triggers.
const watchFailedAt = new Map<string, number>()
const snapTimers = new Map<string, NodeJS.Timeout>()
function watchProject(dir: string): void {
  openProjects.add(dir)
  if (watchers.has(dir) || Date.now() - (watchFailedAt.get(dir) ?? 0) < 5_000) return
  try {
    const w = watchFolder(dir, {
      ignore: (file) => file.startsWith('.humanstudy'),
      onFile: (file) => {
        telemetry.noteFsChange(dir, file)
        projectSync?.touch(dir)
        // A history for what the agent (or the researcher) wrote; debounced so one write is one version.
        const rel = file.split(sep).join('/')
        if (isVersioned(rel)) {
          const k = `${dir}\n${rel}`
          clearTimeout(snapTimers.get(k))
          snapTimers.set(k, setTimeout(() => { snapTimers.delete(k); void snapshot(dir, rel).catch(() => undefined) }, 600))
        }
      },
      // Replacing a file is often several events (temporary file, rename, delete + create); one
      // broadcast after they settle, and the renderer compares version stamps.
      onSettled: () => broadcast('project:changed', dir),
      // Watching died (e.g. EPERM on Windows): forget it so the next project read watches again,
      // and let the renderer re-read now. It also re-checks on window focus and tab switches.
      onError: () => {
        if (watchers.get(dir) === w) watchers.delete(dir)
        watchFailedAt.set(dir, Date.now())
        broadcast('project:changed', dir)
      },
      debounceMs: 300,
    })
    watchers.set(dir, w)
  } catch {
    /* watching is a convenience: the renderer also re-reads on focus and tab switches */
  }
}

/** The opened project folder a file belongs to. */
function projectRootOf(file: string): string {
  const q = resolve(file)
  for (const d of openProjects) if (isInside(d, q)) return d
  throw new Error('that file is not in an opened project')
}

function unwatch(dir: string): void {
  watchers.get(dir)?.close()
  watchers.delete(dir)
  watchFailedAt.delete(dir)
  openProjects.delete(dir)
}

function broadcast(channel: string, payload: unknown): void {
  for (const w of BrowserWindow.getAllWindows()) w.webContents.send(channel, payload)
}

/** Project folder a threads call may touch: under the projects folder or opened with the Open dialog. */
function threadDir(dir: string): string {
  const d = resolve(dir)
  if (!isAllowed(d)) throw new Error('project folder is not under the projects folder and was not opened')
  return d
}

// ---- unsaved edits: a window that reports drafts asks before it closes or the app quits ----------
const unsaved = new Map<number, UnsavedPrompt>()
/** True when the window may close: no drafts, or the researcher chose to discard them. */
function confirmDiscard(win: BrowserWindow, forget = true): boolean {
  const id = win.webContents.id
  const prompt = unsaved.get(id)
  if (!prompt) return true
  const choice = dialog.showMessageBoxSync(win, { type: 'warning', message: prompt.message, detail: prompt.detail, buttons: [prompt.discard, prompt.cancel], defaultId: 1, cancelId: 1, noLink: true })
  if (choice !== 0) return false
  if (forget) unsaved.delete(id)
  return true
}
/** Every window agrees to discard its drafts; a Cancel in any one keeps all of them. */
function confirmDiscardAll(): boolean {
  const wins = BrowserWindow.getAllWindows()
  if (!wins.every((w) => confirmDiscard(w, false))) return false
  for (const w of wins) unsaved.delete(w.webContents.id)
  return true
}
ipcMain.on('app:unsaved', (e, prompt: UnsavedPrompt | null) => {
  const ok = prompt && typeof prompt === 'object' && ['message', 'detail', 'discard', 'cancel'].every((k) => typeof (prompt as unknown as Record<string, unknown>)[k] === 'string')
  if (ok) unsaved.set(e.sender.id, prompt)
  else unsaved.delete(e.sender.id)
})

function createWindow(): void {
  const win = new BrowserWindow({
    width: 1440,
    height: 900,
    minWidth: 960,
    minHeight: 600,
    titleBarStyle: 'hiddenInset',
    trafficLightPosition: { x: 16, y: 18 },
    backgroundColor: '#00000000',
    vibrancy: 'sidebar',
    show: false,
    webPreferences: { preload: join(__dirname, '../preload/index.js'), sandbox: false, contextIsolation: true },
  })
  win.once('ready-to-show', () => win.show())
  const contentsId = win.webContents.id
  win.on('close', (e) => { if (!confirmDiscard(win)) e.preventDefault() })
  win.on('closed', () => unsaved.delete(contentsId))
  // Back from the trackpad (macOS "swipe between pages") and the mouse back button (Windows).
  win.on('swipe', (_e, direction) => { if (direction === 'left') win.webContents.send('menu:command', { command: 'back' }) })
  win.on('app-command', (_e, command) => { if (command === 'browser-backward') win.webContents.send('menu:command', { command: 'back' }) })
  win.webContents.setWindowOpenHandler(({ url }) => {
    if (/^(https?:|mailto:)/i.test(url)) void shell.openExternal(url)
    return { action: 'deny' }
  })
  if (process.env.ELECTRON_RENDERER_URL) void win.loadURL(process.env.ELECTRON_RENDERER_URL)
  else void win.loadFile(join(__dirname, '../renderer/index.html'))
}

// A second app launch must not spawn another renderer/kernel/telemetry pipeline.
const primaryInstance = app.requestSingleInstanceLock()
if (!primaryInstance) app.quit()
app.on('second-instance', () => {
  const win = BrowserWindow.getAllWindows()[0]
  if (!win) return
  if (win.isMinimized()) win.restore()
  win.show()
  win.focus()
})

/** App storage for published studies' original wording (downloads and restored protocols; never in a project). */
/** Per project: the paths of copies dropped into sources/private/ of a published study (for the agent's note). */
const privateImports = new Map<string, Set<string>>()
const originalTextCache = (): string => join(app.getPath('userData'), 'original-text')
/** The contents of the project's sourcetext/ files the checks read (part of the restored-copy check's cache key). */
async function sourceTextStamp(project: string): Promise<string> {
  const h = createHash('sha256')
  const args = await sourceTextArgs(project)
  for (let i = 1; i < args.length; i += 2) h.update(args[i]).update(await readFile(args[i].slice(args[i].indexOf('=') + 1)).catch(() => Buffer.from('missing')))
  return h.digest('hex')
}
const studyTitle = (restored: string): string => { try { const t = JSON.parse(restored)?.meta?.title; return typeof t === 'string' ? t.slice(0, 200) : '' } catch { return '' } }

app.whenReady().then(() => {
  // Per-run code copies of protocol runs that a quit or a crash left behind.
  void sweepRunCopies(join(app.getPath('userData'), 'protocol-runs'))
  process.env.HUMANSTUDY_DESKTOP_APP = '1'
  process.env.HUMANSTUDY_RELAY_DIR = join(app.getPath('userData'), 'run-relays')
  // `ready` needs every build check (pack/skills/build/check_readiness.py), run from the app's own copy.
  const checkFiles = trustedCheckFiles()
  const legacyExecution = RELAY && legacyFileIsolationAvailable()
  configureScientificChecks(async (project, slug) => scientificReadiness(await readyPython(), checkFiles, project, slug,
    process.env.HUMANSTUDY_RUNTIME_BIN || '', undefined, !legacyExecution),
    app.getVersion() + ':' + createHash('sha256').update(JSON.stringify(checkFiles)).digest('hex').slice(0, 16) + ':' + legacyExecution,
    legacyExecution, join(app.getPath('userData'), 'scientific-readiness'))
  // The protocol route: protocol.json checked by the bundled engine (pack/runtime/hsenv), never the project's copy.
  const engine = trustedEngineFiles()
  const budgetFiles = trustedBudgetFiles()
  configureProtocolChecks(async (project) => protocolReadiness(await readyPython(), engine, project, process.env.HUMANSTUDY_RUNTIME_BIN || ''),
    app.getVersion() + ':' + createHash('sha256').update(JSON.stringify([engine, budgetFiles])).digest('hex').slice(0, 16),
    async (project) => protocolBudget(await readyPython(), budgetFiles, project, process.env.HUMANSTUDY_RUNTIME_BIN || ''))
  // A published study's original wording, filled in on this computer (original-text.ts): downloads and the restored
  // protocol stay in app storage; the project gets only a status for the agent.
  const textFiles = trustedOriginalTextFiles()
  // The published checks compare with the Library release the project names, fetched and verified (never the
  // project's own copy or anything a study file carried); unconfirmed, nothing counts as received and the next check
  // tries again (original-text.ts releaseBaseline).
  configureReceivedProtocol(async (project) => {
    const b = await releaseBaseline(originalTextCache(), project, fetchReleasedProtocol)
    return b === null ? null : b === 'unverified' ? UNVERIFIED_RELEASE : JSON.parse(b.protocol.toString('utf8'))
  })
  void telemetry.refreshPrivateIndex().catch(() => undefined)
  const restoredChecks = new Map<string, ScientificProblemLike[]>()
  configureOriginalText(async (project) => {
    await releasedStudy(originalTextCache(), project).catch(() => undefined)   // recorded the first time it is seen
    const pinned = await heldPinProblem(originalTextCache(), project).catch(() => null)
    if (pinned) return [pinned]
    if (!(await isPublishedStudy(project))) return []
    const python = await readyPython()
    if (!python) return [{ check: 'runtime', reason: "The research runtime is not installed yet, so the study's original wording cannot be filled in." }]
    try {
      const status = await fillOriginalText(python, textFiles, project, originalTextCache(), process.env.HUMANSTUDY_RUNTIME_BIN || '')
      await telemetry.refreshPrivateIndex().catch(() => undefined)   // the helper indexed the private copies it read
      await writeAgentStatus(project, status).catch(() => undefined)
      const problems = originalTextProblems(status)
      if (problems.length || !status.complete || !status.projectionSha256) return problems
      // The engine's checks once on the restored copy (leaks, expressions, verbatim), in app storage, per copy.
      const slot = status.slot ?? await restoreSlot(project, status.projectionSha256)
      const restored = await restoredProtocolText(originalTextCache(), status.projectionSha256, slot)
      if (restored === null) return [{ check: 'runtime', reason: "The study's original wording could not be filled in. Retry." }]
      // Keyed by the restored copy and the project's source texts; only a completed report is kept (a runtime
      // failure or a time/memory stop is checked again next time).
      const key = createHash('sha256').update(restored).update(await sourceTextStamp(project)).digest('hex')
      if (!restoredChecks.has(key)) {
        const unconfirmed = await releaseUnconfirmed(project)   // snapshot before the check decides whether it is kept
        const found = await restoredReadiness(python, engine, project, restored, join(originalTextCache(), slot), process.env.HUMANSTUDY_RUNTIME_BIN || '')
        if (found.some((p) => p.check === 'runtime' || p.check === 'limits')) return found.map((p) => ({ check: 'runtime', reason: "The study's checks with its original wording filled in could not complete. Retry." }))
        const outcome = found.length ? [restoredChecksProblem(studyTitle(restored))] : []
        // checked without the Library release (not fetched yet): a failure may clear once it is, so it is not kept
        if (outcome.length && unconfirmed) return outcome.map((p) => ({ ...p, retry: true }))
        restoredChecks.set(key, outcome)
      }
      return restoredChecks.get(key)!
    } catch {
      return [{ check: 'runtime', reason: "The study's original wording could not be filled in. Retry; if it persists, reinstall the research runtime." }]
    }
  })
  if (!primaryInstance) return
  applyCredentials()
  const runJournal = detachedRunJournal(join(app.getPath('userData'), 'protocol-run-research'))
  reconcileDetachedRuns = sandboxStop => runJournal.reconcile(run =>
    telemetry.simulationPublisher(run.projectDir, run.threadId, run.action, run.researchScope, run.visitId), sandboxStop)
  void reconcileDetachedRuns()
  try {
    applySettings()
  } catch (e) {
    console.error('settings: could not apply', e)
  }
  syncAccess()
  // Fetch the server's model list in the background; hosted sessions use it once it arrives.
  void getAccount()
    .getConfig()
    .then(syncAccess)
    .catch(() => undefined)

  protocol.handle('hsfile', (req) => {
    const p = resolve(decodeURIComponent(new URL(req.url).pathname.slice(1)))
    if (!isAllowed(p)) return new Response('forbidden', { status: 403 })
    if (!/\.html?$/i.test(p)) return net.fetch(pathToFileURL(p).toString())
    // Project HTML is an agent-made artifact: inline code only, no network (see renderer/bridge.ts).
    return net.fetch(pathToFileURL(p).toString()).then((res) => {
      const headers = new Headers(res.headers)
      headers.set('Content-Security-Policy', ARTIFACT_CSP)
      headers.set('Content-Type', 'text/html; charset=utf-8')
      return new Response(res.body, { status: res.status, headers })
    })
  })

  ipcMain.handle('project:open', async () => {
    const win = BrowserWindow.getFocusedWindow()
    const opts = {
      title: 'Open a HumanStudy Hub project',
      defaultPath: ensureProjectsRoot(),
      properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>,
    }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    const picked = r.canceled ? null : (r.filePaths[0] ?? null)
    if (picked) allowedRoots.add(resolve(picked))
    return picked
  })
  ipcMain.handle('project:read', async (_e, dir: string, refreshPreview?: boolean) => {
    const snap = await readProject(dir, refreshPreview === true)
    watchProject(snap.dir)
    telemetry.noteProjectFiles(snap)
    return snap
  })
  ipcMain.handle('project:startBuild', (_e, dir: string, sid: string, action?: unknown) => {
    const claimed = paperBuilds.start(ownedPath(dir), sid)
    if (claimed) telemetry.noteBuildClaim(ownedPath(dir), sid, actionRef(action))
    return claimed
  })
  ipcMain.handle('project:releaseBuild', (_e, dir: string, sid: string) => paperBuilds.release(ownedPath(dir), sid))
  ipcMain.handle('project:retryBuild', (_e, dir: string, action?: unknown) => {
    telemetry.noteAction(actionRef(action), ownedPath(dir))
    return paperBuilds.retry(ownedPath(dir))
  })
  ipcMain.handle('project:reveal', (_e, p: string) => shell.showItemInFolder(p))
  ipcMain.handle('project:versions', async (_e, p: string) => {
    const q = ownedPath(p)
    const root = projectRootOf(q)
    return versionsOf(root, relOf(root, q))
  })
  ipcMain.handle('project:readVersion', async (_e, p: string, id: string) => {
    const q = ownedPath(p)
    const root = projectRootOf(q)
    return readVersion(root, relOf(root, q), id)
  })
  ipcMain.handle('project:saveCopy', async (e, p: string) => {
    const q = ownedPath(p)
    const win = BrowserWindow.fromWebContents(e.sender)
    const opts = { defaultPath: join(app.getPath('downloads'), basename(q)) }
    const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
    if (r.canceled || !r.filePath) return null
    await saveProjectCopy(q, r.filePath)
    return r.filePath
  })
  ipcMain.handle('project:packageReadiness', async (_e, dir: string, studyId: string, execute?: boolean) => ({ ...await projectPackageReadiness(ownedPath(dir), studyId, execute === true, true), modelAccess: RELAY ? 'relay' as const : 'key' as const }))
  // Who takes part (the Simulation tab's summary): the app's own participants.py, with the hashes it read.
  ipcMain.handle('project:participants', async (_e, dir: string) =>
    participantsCheck(await readyPython(), trustedBudgetFiles(), ownedPath(dir), process.env.HUMANSTUDY_RUNTIME_BIN || ''))
  ipcMain.handle('project:readText', async (_e, p: string) => {
    const q = ownedPath(p)
    if ((await stat(q)).size > TEXT_LIMIT) throw new Error('file is larger than 4 MB')
    return readFile(q, 'utf8')
  })
  ipcMain.handle('project:writeText', async (_e, p: string, text: string, ifUnchanged?: string | null, action?: unknown) => {
    const q = ownedPath(p)
    await assertProjectWritePath(projectRootOf(q), q)
    const ref = actionRef(action)
    if (typeof text !== 'string' || text.length > TEXT_LIMIT) throw new Error('text is too large')
    telemetry.noteAction(ref, [...openProjects].find((d) => isInside(d, q))) // the save operation, with its project
    await saveProjectText(q, text, { ifUnchanged, beforeWrite: async () => {
      const root = [...openProjects].find((d) => isInside(d, q))
      if (root) await snapshot(root, relOf(root, q)).catch(() => undefined)
      telemetry.noteHumanWrite(q, text, ref)
    } })
    if (basename(q).toLowerCase() === 'program.json') {
      const root = projectRootOf(q)
      telemetry.noteProgramWritten(root, text) // the version actually committed under the lock
      paperBuilds.humanSaved(root)
    }
    if (basename(q).toLowerCase() === 'protocol.json') paperBuilds.humanSaved(projectRootOf(q))
    telemetry.track('file.edited', { target: extname(q).slice(1) || 'file', ...(ref ? { action: ref } : {}) })
    // The researcher's Stop: the run's model access ends now, not when the relay expires.
    const stopRoot = [...openProjects].find((d) => isInside(d, q))
    if (stopRoot && isRunStop(stopRoot, q)) await closeProjectRelays(stopRoot, runRelays, closeRunRelay)
  })

  ipcMain.handle('project:importFiles', async (_e, dir: string, paths: string[], action?: unknown) => {
    const root = ownedPath(dir)
    const ref = actionRef(action)
    telemetry.noteAction(ref, root)
    if (!Array.isArray(paths) || paths.length > 50) throw new Error('too many files')
    // A published study: a dropped file is the researcher's copy of a source whose wording fills in the study's
    // screens. It goes to sources/private/ (this project only: never exported, never collected) and never becomes
    // paper.pdf.
    const published = await isPublishedStudy(root)
    const folder = published ? join('sources', 'private') : 'sources'
    const hasPaper = existsSync(join(root, 'paper.pdf'))
    let paperTaken = hasPaper || published
    const out: ProjectFile[] = []
    for (const src of paths) {
      if (typeof src !== 'string' || !(await stat(src)).isFile()) continue
      // Never from the app's private stores (another account's research data, keys, settings): see import-guard.ts.
      refuseAppPrivate(src) // never another account's research data, keys or settings (app-private.ts)
      let name = basename(src)
      let target: string
      if (!paperTaken && extname(name).toLowerCase() === '.pdf') {
        target = join(root, 'paper.pdf')
        paperTaken = true
      } else {
        await assertProjectWritePath(root, join(root, folder))
        await mkdir(join(root, folder), { recursive: true })
        // A name the study/cloud transfer keeps, unique ignoring case among the files already there; allocated and
        // copied under one lock per folder, so two imports never pick names that collide.
        const dest = join(root, folder)
        const release = await lockFolder(dest)
        try {
          const taken = new Set((await readdir(dest).catch(() => [] as string[])).map(nameKey))
          name = portableName(name, folder.split(sep).join('/'), taken)
          target = join(dest, name)
          await assertProjectWritePath(root, target)
          telemetry.noteImport(root, relative(root, target), ref)
          await copyFile(src, target, 1) // COPYFILE_EXCL: never overwrite
        } finally { release() }
        telemetry.noteFsChange(root, relative(root, target))
        out.push({ name: basename(target), path: target, url: toUrl(target), ext: extname(target).slice(1).toLowerCase() })
        if (published) privateImports.set(root, new Set([...(privateImports.get(root) ?? []), relative(root, target).split(sep).join('/')]))
        continue
      }
      await assertProjectWritePath(root, target)
      telemetry.noteImport(root, relative(root, target), ref)
      await copyFile(src, target, 1) // COPYFILE_EXCL: never overwrite
      // Import is a known completed action; don't rely on fs.watch reporting a filename on Windows.
      telemetry.noteFsChange(root, relative(root, target))
      out.push({ name: basename(target), path: target, url: toUrl(target), ext: extname(target).slice(1).toLowerCase() })
      if (published) privateImports.set(root, new Set([...(privateImports.get(root) ?? []), relative(root, target).split(sep).join('/')]))
    }
    if (published && out.length) {
      // Recognise the copy in research capture before the agent hears of it, then fill in what it can.
      const python = await readyPython()
      if (python) await indexPrivateCopies(python, trustedOriginalTextFiles(), root, originalTextCache(), process.env.HUMANSTUDY_RUNTIME_BIN || '').catch(() => undefined)
      await telemetry.refreshPrivateIndex().catch(() => undefined)
      void originalTextProblemsOf(root).catch(() => undefined)
    }
    return out
  })

  ipcMain.handle('projects:list', async () => {
    try {
      return await listProjects()
    } catch (err) {
      const e = err as NodeJS.ErrnoException
      if (e.code === 'EPERM' || e.code === 'EACCES')
        throw new Error(
          `macOS did not allow the app to read ${getSettings().projectsRoot}. Allow it under System Settings → Privacy & Security → Files and Folders, or choose another projects folder in Settings → General.`
        )
      throw err
    }
  })
  ipcMain.handle('projects:create', async (_e, input: { name: string; pdfPath?: string; materials?: string[]; sample?: boolean }, action?: unknown) => {
    const ref = actionRef(action)
    const dir = await createProject(input)
    await projectSync?.claim(dir) // made while signed in: this account's, never uploaded to another
    telemetry.noteProjectCreated(dir, ref)
    telemetry.track('project.created', { metadata: { sample: Boolean(input?.sample), withPaper: Boolean(input?.pdfPath), materials: Array.isArray(input?.materials) ? input.materials.length : 0 }, ...(ref ? { action: ref } : {}) }, dir)
    return dir
  })
  ipcMain.handle('projects:pickPdf', async () => {
    const win = BrowserWindow.getFocusedWindow()
    const opts = {
      title: 'Choose a paper (PDF)',
      properties: ['openFile'] as Array<'openFile'>,
      filters: [{ name: 'PDF', extensions: ['pdf'] }],
    }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    return r.canceled ? null : (r.filePaths[0] ?? null)
  })
  // The paper with its appendix, instructions or other materials in one choice; the renderer asks which is the paper.
  ipcMain.handle('projects:pickPapers', async () => {
    const win = BrowserWindow.getFocusedWindow()
    const opts = {
      title: 'Choose the paper and any supplementary files',
      properties: ['openFile', 'multiSelections'] as Array<'openFile' | 'multiSelections'>,
      filters: [{ name: 'Papers and materials', extensions: ['pdf', 'docx', 'doc', 'txt', 'md', 'rtf', 'csv', 'xlsx', 'xls', 'qsf', 'json', 'zip', 'png', 'jpg', 'jpeg'] }, { name: 'All files', extensions: ['*'] }],
    }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (r.canceled) return []
    if (r.filePaths.length > MAX_PAPER_MATERIALS + 1) throw new Error(`Choose at most ${MAX_PAPER_MATERIALS + 1} files: the paper and up to ${MAX_PAPER_MATERIALS} supplements.`)
    return r.filePaths
  })
  ipcMain.handle('projects:rename', async (_e, dir: string, name: string) => {
    const from = resolve(dir)
    const fromReal = await realpath(from).catch(() => from)
    const to = await renameProject(from, name)
    if (to !== from) unwatch(from)
    // path-keyed app records (held-list pin, received copy) follow the project, never stay for the old path
    if (to !== from) await moveProjectRecords(originalTextCache(), fromReal, await realpath(to).catch(() => to)).catch(() => undefined)
    projectSync?.touch(to) // the cloud copy takes the new name
    return to
  })
  ipcMain.handle('projects:trash', async (_e, dir: string) => {
    unwatch(resolve(dir))
    // The cloud copy is soft-deleted first (restorable for 30 days); offline, the delete is sent later.
    if (isInside(getSettings().projectsRoot, resolve(dir)) && isProject(resolve(dir))) await projectSync?.trashed(resolve(dir)).catch(() => undefined)
    const real = await realpath(resolve(dir)).catch(() => null)
    await trashProject(dir)
    if (real) await moveProjectRecords(originalTextCache(), real, null).catch(() => undefined)
  })

  // ---- project sync: every project privately in the account's cloud storage (project-sync.ts) -------------------
  void sweepSyncTemps(ensureProjectsRoot())
  const pendingFile = (): string => join(app.getPath('userData'), 'sync-pending-deletes.json')
  projectSync = createProjectSync({
    cloud: createCloud({ auth: () => getAccount().restAuth(), fetch }),
    signedInUser: () => getAccount().researchOwner(),
    projectsRoot: () => ensureProjectsRoot(),
    // Folders opened with Open (outside the projects folder) stay local.
    syncable: (dir) => isInside(getSettings().projectsRoot, dir) && isProject(dir),
    // Online, a sandbox can be reclaimed without a quit: push sooner after the last change.
    debounceMs: process.env.HUMANSTUDY_RESEARCH_SURFACE === 'web' ? 20_000 : undefined,
    localProjects: async () => {
      const root = ensureProjectsRoot()
      return (await readdir(root, { withFileTypes: true }).catch(() => []))
        .filter((d) => d.isDirectory() && !d.name.startsWith('.'))
        .map((d) => join(root, d.name))
        .filter(isProject)
    },
    device: deviceLabel(process.env.HUMANSTUDY_RESEARCH_SURFACE === 'web' ? 'online' : 'desktop', hostname()),
    platform: process.env.HUMANSTUDY_RESEARCH_SURFACE === 'web' ? 'online' : 'desktop',
    appVersion: app.getVersion(),
    // The app's agent files never travel (they can hold a provider key): install this version's.
    afterInstall: (dir) => refreshPack(dir),
    busy: projectTurnActive,
    release: async (dir) => {
      unwatch(dir)
      if (threadsInitialized) await threads().forgetDir(dir)
    },
    onChange: () => broadcast('sync:changed', null),
    // a rename that arrives through sync moves the path-keyed records as the app's own rename does
    moved: (from, to) => moveProjectRecords(originalTextCache(), from, to),
    readPending: () => {
      try {
        const v = JSON.parse(readFileSync(pendingFile(), 'utf8')) as unknown
        return Array.isArray(v)
          ? v.filter((x): x is PendingDelete => typeof x === 'string' || (!!x && typeof x === 'object' && typeof (x as { projectId?: unknown }).projectId === 'string' && typeof (x as { userId?: unknown }).userId === 'string'))
          : []
      } catch {
        return []
      }
    },
    writePending: (ids) => {
      try { writeFileSync(pendingFile(), JSON.stringify(ids), { mode: 0o600 }) } catch { /* next time */ }
    },
  })
  /** A project folder sync may touch: a HumanStudy project inside the projects folder. */
  const syncProjectDir = (dir: unknown): string => {
    const d = resolve(String(dir ?? ''))
    if (!isInside(getSettings().projectsRoot, d) || !isProject(d)) throw new Error('This folder is not a HumanStudy project.')
    return d
  }
  ipcMain.handle('sync:list', () => projectSync!.list())
  ipcMain.handle('sync:beforeOpen', async (_e, dir: string) => {
    const d = resolve(String(dir ?? ''))
    // Folders opened with Open (outside the projects folder) stay local, as do non-projects.
    if (!isInside(getSettings().projectsRoot, d) || !isProject(d)) return { dir: d }
    if (threadsInitialized) await threads().flushDir(d).catch(() => undefined) // decide on what is saved
    return projectSync!.beforeOpen(d)
  })
  ipcMain.handle('sync:download', (_e, projectId: string) => projectSync!.download(String(projectId ?? '')))
  ipcMain.handle('sync:closed', (_e, dir: string) => { try { projectSync!.closed(syncProjectDir(dir)) } catch { /* not a synced folder */ } })
  ipcMain.handle('sync:restore', (_e, projectId: string) => projectSync!.restore(String(projectId ?? '')))

  // ---- "Download this study" / "Open a downloaded study" (study-transfer.ts) -------------------------
  // Only on the researcher's explicit action; research data never sees the file or what is in it (only counts).
  const ONLINE = process.env.HUMANSTUDY_RESEARCH_SURFACE === 'web'
  const transferFailure = (e: unknown): StudyTransferFailure =>
    e instanceof TransferError ? { ok: false, code: e.code, ...(e.file ? { file: e.file } : {}), detail: e.message }
      : { ok: false, code: 'failed', detail: e instanceof Error ? e.message : String(e) }
  /** A project folder a download may read: a HumanStudy project under the projects folder or opened with Open. */
  const transferProject = (dir: string): string | null => {
    const d = resolve(String(dir ?? ''))
    return isAllowed(d) && isProject(d) && d !== resolve(getSettings().projectsRoot) ? d : null
  }
  void sweepImports(ensureProjectsRoot())
  /** Online only: study files from earlier downloads (each save gets downloads/<n>/), older than ten minutes. */
  async function sweepOnlineDownloads(current: string): Promise<void> {
    const root = app.getPath('downloads')
    for (const d of await readdir(root, { withFileTypes: true }).catch(() => [])) {
      const folder = join(root, d.name)
      if (!d.isDirectory() || folder === current) continue
      const names = await readdir(folder).catch(() => [] as string[])
      if (!names.length || !names.every((n) => n.toLowerCase().endsWith(PACKAGE_SUFFIX))) continue
      const st = await stat(folder).catch(() => null)
      if (st && Date.now() - st.mtimeMs > 10 * 60_000) await rm(folder, { recursive: true, force: true }).catch(() => undefined)
    }
  }
  ipcMain.handle('projects:exportPreview', async (_e, dir: string) => {
    const d = transferProject(dir)
    if (!d) throw new Error('This folder is not a HumanStudy project.')
    return previewExport(d, { published: await isPublishedStudy(d).catch(() => false), released: await releasedFor(d) })
  })
  /** A released (Library) study: the sha256 of every file its verified release shipped (none while unconfirmed). */
  async function releasedFor(d: string): Promise<{ shipped: Set<string> } | undefined> {
    if (!(await releasedStudy(originalTextCache(), d))) return undefined
    const b = await releaseBaseline(originalTextCache(), d, fetchReleasedProtocol).catch(() => 'unverified' as const)
    return { shipped: new Set(b && b !== 'unverified' ? b.assetFiles.map((f) => f.sha256) : []) }
  }
  ipcMain.handle('projects:exportStudy', async (e, dir: string, options: StudyExportOptions): Promise<StudyExportResult | null> => {
    const d = transferProject(dir)
    if (!d) return { ok: false, code: 'not-project' }
    const win = BrowserWindow.fromWebContents(e.sender)
    const opts = {
      title: 'Download this study',
      defaultPath: join(app.getPath('downloads'), packageName(basename(d))),
      filters: [{ name: 'HumanStudy study', extensions: ['zip'] }],
    }
    const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
    if (r.canceled || !r.filePath) return null
    // Always <name>.humanstudy.zip: saved inside a project, a study file is then never part of the next download and
    // never collected by research data (study-transfer.ts classify, telemetry-core.ts STUDY_PACKAGE).
    const target = r.filePath.replace(/(?:\.humanstudy)?\.zip$/i, '') + PACKAGE_SUFFIX
    // Online, earlier study files left in the sandbox's download folder (the browser has its copy) are removed.
    if (ONLINE) await sweepOnlineDownloads(dirname(target))
    try {
      const released = await releasedFor(d)
      // a released (Library) study's chat history never goes in (it may quote original wording the researcher
      // supplied); the result says so
      const out = await exportStudy(d, target, {
        conversations: includesChat(Boolean(released), options?.conversations),
        released,
        source: { platform: ONLINE ? 'online' : 'desktop', appVersion: app.getVersion() },
        published: await isPublishedStudy(d).catch(() => false),
      })
      telemetry.track('project.exported', { metadata: { files: out.files, bytes: out.bytes, conversations: out.manifest.includes.conversations, privateFiles: out.manifest.includes.privateFiles.length } }, d)
      return { ok: true, savedPath: out.path, bytes: out.bytes, files: out.files, ...(released ? { chatLeftOut: true } : {}) }
    } catch (err) {
      return transferFailure(err)
    }
  })
  // Sharing (share-layers.ts): the study overview, the runnable experiment and ticked results, prepared by the app's
  // own copy of the community exporter. Unlike "Download this study" and private sync, never everything.
  async function shareRuntime(d: string): Promise<ShareRuntime> {
    const python = await readyPython()
    const runtime: ShareRuntime = { python, files: trustedShareFiles(), bin: process.env.HUMANSTUDY_RUNTIME_BIN || '' }
    if (!python) return runtime
    const raw = await readFile(join(d, 'protocol.json')).catch(() => null)
    if (!raw) return runtime
    if (await isPublishedStudy(d).catch(() => false)) {
      // Validated is confirmed against the library catalog, never taken from the project's own files.
      runtime.libraryValidated = await confirmedLibrarySha(d, communityStudies, (entry) => isValidatedProtocol(entry))
      const version = createHash('sha256').update(raw).digest('hex')
      const restored = await restoredProtocolText(originalTextCache(), version, await restoreSlot(d, version))
      if (restored) runtime.heldTexts = heldTextsOf(raw.toString('utf8'), restored)
    } else {
      runtime.checksPassed = await passedProtocolSha(d, (p) => protocolProblems(p))
    }
    return runtime
  }
  ipcMain.handle('projects:sharePreview', async (_e, dir: string): Promise<SharePreview> => {
    const d = transferProject(dir)
    if (!d) throw new Error('This folder is not a HumanStudy project.')
    return sharePlan(await shareRuntime(d), d)
  })
  ipcMain.handle('projects:shareStudy', async (e, dir: string, options: ShareOptions): Promise<ShareResult | null> => {
    const d = transferProject(dir)
    if (!d) return { ok: false, code: 'not-project' }
    const layer = options?.layer === 'experiment' ? 'experiment' : 'overview'
    const win = BrowserWindow.fromWebContents(e.sender)
    const opts = {
      title: 'Share this study',
      defaultPath: join(app.getPath('downloads'), shareFileName(basename(d), layer)),
      filters: [{ name: 'Shared study', extensions: ['zip'] }],
    }
    const r = win ? await dialog.showSaveDialog(win, opts) : await dialog.showSaveDialog(opts)
    if (r.canceled || !r.filePath) return null
    const target = /\.zip$/i.test(r.filePath) ? r.filePath : r.filePath + '.zip'
    try {
      const runtime = await shareRuntime(d)
      // Results are re-listed now: only ids that are still shareable reach the exporter, which checks them again.
      const results = Array.isArray(options?.results) && options.results.length ? selectedResults(options.results, await sharePlan(runtime, d)) : []
      const out = await shareExport(runtime, d, layer, results, target)
      telemetry.track('project.shared', { metadata: { layer, results: results.length, files: out.files.length, bytes: out.bytes } }, d)
      return { ok: true, savedPath: target, bytes: out.bytes, files: out.files.length }
    } catch (err) {
      if (err instanceof ShareError) return { ok: false, code: err.code, detail: err.message }
      return { ok: false, code: 'failed', detail: err instanceof Error ? err.message.slice(0, 300) : undefined }
    }
  })
  // Publish to community (community-publish.ts): the community share ZIP (same exporter and checks as Save; result
  // files the community refuses stay on this computer) is built when the confirmation opens, held in a private temp
  // folder, and exactly those bytes are uploaded after the user confirms. Usage events carry codes and counts only.
  const publishRoot = join(tmpdir(), 'humanstudy-publish')
  void cleanupPublishRoot(publishRoot)
  const publishing = publishSessions({
    root: publishRoot, server: hubServer(), fetch: hubFetch, auth: () => getAccount().restAuth(),
    build: async (d, opts, target) => {
      const runtime = await shareRuntime(d)
      const results = opts.results.length ? selectedResults(opts.results, await sharePlan(runtime, d)) : []
      return shareExport(runtime, d, opts.layer, results, target, { community: true })
    },
    track: (type, metadata, d) => { telemetry.track(type, { metadata }, d) },
  })
  ipcMain.handle('projects:publishProfile', (): Promise<PublishProfile> => publishProfile({ fetch: hubFetch, auth: () => getAccount().restAuth() }))
  ipcMain.handle('projects:publishPrepare', async (_e, dir: string, options: ShareOptions): Promise<PublishPrepared> => {
    const d = transferProject(dir)
    if (!d) return { ok: false, code: 'not-project' }
    const opts: ShareOptions = { layer: options?.layer === 'experiment' ? 'experiment' : 'overview', results: Array.isArray(options?.results) ? options.results.filter((r) => typeof r === 'string') : [] }
    try {
      return await publishing.prepare(d, opts)
    } catch (err) {
      if (err instanceof ShareError) return { ok: false, code: err.code, detail: err.message }
      return { ok: false, code: 'failed' }
    }
  })
  ipcMain.handle('projects:publishSubmit', async (_e, token: string, options: PublishSubmitOptions): Promise<PublishResult> => {
    if (typeof token !== 'string' || options?.publicReviewed !== true) return { ok: false, code: 'not-reviewed' }
    try {
      return await publishing.submit(token, options)
    } catch (err) {
      if (err instanceof ShareError) return { ok: false, code: err.code, detail: err.message }
      return { ok: false, code: 'failed' }
    }
  })
  ipcMain.handle('projects:publishLookup', (_e, token: string): Promise<PublishResult> => publishing.lookup(String(token)))
  ipcMain.handle('projects:publishDiscard', (_e, token: string): Promise<void> => publishing.discard(String(token)))
  ipcMain.handle('projects:pickStudy', async () => {
    const win = BrowserWindow.getFocusedWindow()
    const opts = {
      title: 'Open a downloaded study',
      properties: ['openFile'] as Array<'openFile'>,
      filters: [{ name: 'HumanStudy study', extensions: ['zip'] }],
    }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    return r.canceled ? null : (r.filePaths[0] ?? null)
  })
  ipcMain.handle('projects:importStudy', async (_e, path: string): Promise<StudyImportResult> => {
    if (typeof path !== 'string' || !path) return { ok: false, code: 'not-package' }
    const file = resolve(path)
    try {
      refuseAppPrivate(file)
      const out = await importStudy(file, ensureProjectsRoot())
      // The app's own agent files are not in a study file (they may hold a provider key): install this version's.
      await refreshPack(out.dir).catch(() => undefined)
      if (out.privateFiles > 0 && (await isPublishedStudy(out.dir).catch(() => false))) {
        // Private copies arrived: research capture must recognise their wording before anything else reads them.
        const python = await readyPython()
        if (python) await indexPrivateCopies(python, trustedOriginalTextFiles(), out.dir, originalTextCache(), process.env.HUMANSTUDY_RUNTIME_BIN || '').catch(() => undefined)
        await telemetry.refreshPrivateIndex().catch(() => undefined)
      }
      telemetry.track('project.imported', { metadata: { files: out.manifest.files.length, conversations: out.conversations, privateFiles: out.privateFiles, from: out.manifest.source.platform, renamed: out.renamed } }, out.dir)
      return { ok: true, dir: out.dir, name: out.name, renamed: out.renamed, conversations: out.conversations, privateFiles: out.privateFiles }
    } catch (err) {
      return transferFailure(err)
    } finally {
      // Online, the picked file was uploaded into the sandbox only for this: do not keep a second copy there.
      if (ONLINE && isInside(join(app.getPath('userData'), 'uploads'), dirname(file))) void rm(dirname(file), { recursive: true, force: true }).catch(() => undefined)
    }
  })

  setCommunityCacheDir(app.getPath('userData'))
  ipcMain.handle('community:studies', () => communityStudies())
  ipcMain.handle('community:study', (_e, id: string, expectedRevision?: string, refresh?: boolean) => communityStudy(id, expectedRevision ?? undefined, refresh))
  ipcMain.handle('community:fork', async (_e, id: string, expectedRevision?: string) => {
    const dir = await forkCommunityStudy(id, (input) => createProject(input), expectedRevision ?? undefined)
    await projectSync?.claim(dir)
    telemetry.track('project.forked', { target: String(id).slice(0, 80) }, dir)
    void preparePreview(dir)
    return dir
  })
  ipcMain.handle('community:openExternal', async (_e, url: string) => {
    if (!isAllowedExternal(url)) throw new Error('refusing to open an unsupported community link')
    await shell.openExternal(url)
  })

  const support = createSupport({
    auth: () => getAccount().restAuth(), fetch,
    diagnostics: { version: app.getVersion(), platform: process.platform, arch: process.arch },
    contactEmail: import.meta.env.MAIN_VITE_HUMANSTUDY_SUPPORT_EMAIL?.trim(),
  })
  ipcMain.handle('support:status', () => support.status())
  ipcMain.handle('support:submit', (_e, input) => support.submit(input))

  ipcMain.handle('settings:get', () => getSettings())
  ipcMain.handle('settings:set', (_e, patch: Partial<Settings>) => {
    const before = getSettings()
    const next = setSettings(patch)
    if (next.model !== before.model) markKernelStale()
    syncAccess()
    if (next.ownProvider !== before.ownProvider || next.ownModel !== before.ownModel) broadcast('account:changed', getAccount().status())
    return next
  })
  ipcMain.handle('settings:pickProjectsRoot', async () => {
    const win = BrowserWindow.getFocusedWindow()
    const opts = {
      title: 'Choose the projects folder',
      defaultPath: getSettings().projectsRoot,
      properties: ['openDirectory', 'createDirectory'] as Array<'openDirectory' | 'createDirectory'>,
    }
    const r = win ? await dialog.showOpenDialog(win, opts) : await dialog.showOpenDialog(opts)
    if (r.canceled || !r.filePaths[0]) return null
    const next = setSettings({ projectsRoot: r.filePaths[0] })
    syncAccess()
    return next
  })
  ipcMain.handle('settings:providers', () => providers())
  ipcMain.handle('settings:setKey', (_e, id: 'openai' | 'anthropic' | 'google' | 'openrouter', key: string) => {
    if (webRuntime && process.env.HUMANSTUDY_DEV_KEYS !== '1' && key) throw new Error('Own API keys are available in the desktop app only.')
    if (!ownKeysPlatform() && key) throw new Error('Own API keys are available in the macOS desktop app for now: on this system the assistant could read a stored key.')
    const r = setKey(id, key)
    markKernelStale()
    syncAccess()
    broadcast('account:changed', getAccount().status())
    return r
  })

  const acct = getAccount()
  const afterAccount = <T>(v: T): T => {
    syncAccess()
    // A sync running for the previous account stops; it never continues in the new account's storage.
    projectSync?.accountChanged()
    return v
  }
  // Signed in without a valid desktop key (new device, expired key): an invited account gets one
  // in the background. autoUnlock tries once per app start or sign-in, so repeated calls stay local.
  const silentUnlock = <T>(v: T): T => {
    void acct.autoUnlock().then((got) => {
      if (!got) return
      syncAccess()
      broadcast('account:changed', acct.status())
    })
    return v
  }
  ipcMain.handle('account:status', () => silentUnlock(acct.status()))
  ipcMain.handle('account:signIn', async (_e, email: string, password: string) =>
    silentUnlock(afterAccount(await acct.signIn(email, password)))
  )
  ipcMain.handle('account:signUp', async (_e, email: string, password: string, code: string) =>
    silentUnlock(afterAccount(await acct.signUp(email, password, code)))
  )
  ipcMain.handle('account:forgotPassword', (_e, email: string) => acct.forgotPassword(email))
  ipcMain.handle('account:resendConfirmation', (_e, email: string) => acct.resendConfirmation(email))
  ipcMain.handle('account:changePassword', async (_e, currentPassword: string, newPassword: string) =>
    afterAccount(await acct.changePassword(currentPassword, newPassword))
  )
  ipcMain.handle('account:allowance', (_e, refresh?: boolean) => acct.allowance(Boolean(refresh)))
  ipcMain.handle('account:signOut', async () => afterAccount(await acct.signOut()))
  ipcMain.handle('account:unlock', async (_e, code: string) => {
    await acct.getConfig().catch(() => undefined) // the hosted model list, if reachable
    return afterAccount(await acct.unlock(code))
  })

  // One place that starts kernel sessions: the legacy kernel:startSession and threads.create/resume.
  async function startKernelSession(dir: string): Promise<string> {
    if (shutdown.closing()) throw new Error('The app is saving before closing. Please wait.')
    syncAccess()
    if (existsSync(join(dir, '.humanstudy', 'project.json'))) await refreshPack(dir)
    // No opencode installed: fetch the managed one first, and replace a mock kernel created before it arrived.
    if (process.env.HUMANSTUDY_KERNEL !== 'mock') {
      await ensureAssistant().catch((err) => console.error('assistant install failed', err))
      const bin = kernelBinary() // also publishes HUMANSTUDY_OPENCODE_BIN for the kernel factory
      if (kernel && kernelName(kernel) === 'mock' && bin) markKernelStale()
    }
    const k = currentKernel()
    const started = Date.now()
    let id: string
    try {
      id = await k.startSession(dir)
    } catch (err) {
      telemetry.trackSessionError(dir, err, started)
      throw err
    }
    sessionKernel.set(id, k)
    rememberRoute(id, kernelRoute.get(k) ?? currentRoute())
    sessionProject.set(id, dir)
    paperBuilds.bind(id, dir)
    notify.noteSession(id, dir)
    telemetry.trackSessionStart(id, dir, kernelName(k), started)
    return id
  }
  createThreads(
    {
      kernelName: () => kernelName(currentKernel()),
      route: () => { syncAccess(); return currentRoute() },
      sessionRoute: (sid: string) => routes()[sid],
      restore: async (sid,selection) => {const k=kernelFor(sid);if(k.native)await k.native(sid,{operation:'select',input:selection as Record<string,unknown>})},
      start: startKernelSession,
      resume: async (dir, sid) => {
        // A conversation resumes only on the route it started on (an unknown older one takes the current route).
        if (!sessionKernel.has(sid)) { syncAccess(); const was = routes()[sid]; if (was !== undefined && was !== currentRoute()) throw new Error(ROUTE_CHANGED) }
        const k = sessionKernel.get(sid) ?? currentKernel()
        const alive = await k.resumeSession(dir, sid)
        if (alive) {
          sessionKernel.set(alive, k)
          rememberRoute(alive, routes()[sid] ?? kernelRoute.get(k) ?? currentRoute())
          sessionProject.set(alive, dir)
          paperBuilds.bind(alive, dir)
          telemetry.bindSession(alive, dir)
        }
        return alive
      },
    },
    (e) => broadcast('threads:changed', e),
    { onCapture: telemetry.onThreadCapture }
  )
  ipcMain.handle('kernel:startSession', async (_e, dir: string) => {
    const id = await startKernelSession(dir)
    threads().adopt(dir, id) // recorded as a thread once the first message is sent
    return id
  })
  threadsInitialized = true
  async function approveRunResearch(projectDir: string, threadId: string, binding: ProtocolBinding,
    plan: { perCondition?: unknown; model?: unknown } | undefined, initiator: ActionRef, detached = false): Promise<RunResearch | undefined> {
    const context = telemetry.simulationContext()
    if (!context.researchScope) return
    const publish = telemetry.simulationPublisher(projectDir, threadId, initiator, context.researchScope, context.visitId)
    if (!publish || !semanticId(plan?.model) || !Number.isSafeInteger(plan.perCondition) ||
      Number(plan.perCondition) < 1 || Number(plan.perCondition) > 60) return
    const bytes = await readFile(join(projectDir, 'protocol.json')).catch(() => null)
    if (!bytes || createHash('sha256').update(bytes).digest('hex') !== binding.protocolSha256) return
    let studyId: unknown
    try { studyId = JSON.parse(bytes.toString('utf8'))?.id } catch { /* the runner handles an invalid study */ }
    const scope = {
      study_id: semanticId(studyId) ? studyId : 'protocol', revision: binding.protocolSha256,
      per_condition: Number(plan.perCondition), model: plan.model,
    }
    const research: RunResearch = simulationResearch(binding.runId, scope, publish)
    if (detached) research.detached = { ...context, researchScope: context.researchScope, projectDir, threadId, action: initiator, scope }
    activeRunResearch.set(binding.runId, research)
    return research
  }

  async function finishRunResearch(binding: ProtocolBinding, code: number | null, signal: NodeJS.Signals | null = null, interrupted = false) {
    const research = activeRunResearch.get(binding.runId)
    try {
      const saved = await research?.finish(code, signal, interrupted)
      if (saved && research?.detached) await runJournal.forget(binding.runId)
    } catch { /* a detached run's journal remains for startup reconciliation */ }
    finally { activeRunResearch.delete(binding.runId) }
  }

  /** An approved protocol run, started here from the app's trusted copy (review 4, S1), never by the agent: the
   *  run folder and plan.json come from the checked approval, and the run ends its relay when it exits. */
  async function startProtocolRun(projectDir: string, approved: { lang?: unknown; participantsSha256?: unknown; programSha256?: unknown; plan?: { perCondition?: unknown; model?: unknown; conditions?: unknown } }, binding: ProtocolBinding, relay: { baseURL: string; token: string; model: string; expiresAt: number } | undefined, ended: () => void, images = false) {
    const per = approved.plan?.perCondition
    if (!Number.isSafeInteger(per) || (per as number) < 1 || (per as number) > 60) throw Error('Participants per condition must be a whole number from 1 to 60. Review the simulation scope again.')
    // Who takes part is part of the approval: the SHA-256 of simulation/participants.json the Simulation tab showed
    // (null: no file, sample-matched). launchProtocolRun and app_run both refuse a file that is not that one.
    const participants = approved.participantsSha256 ?? null
    const programSha = approved.programSha256 ?? null
    for (const v of [participants, programSha]) if (v !== null && (typeof v !== 'string' || !/^[0-9a-f]{64}$/.test(v)))
      throw Error('The approval names an unreadable participant description. Review the simulation scope again.')
    const python = await readyPython()
    if (!python) throw Error('The research runtime is not installed yet, so the run cannot start. Try again in a minute.')
    const runDir = newRunFolder(projectDir)
    // A published study runs from its wording restored on this computer for exactly the approved version.
    const restored = await restoredRunFiles(projectDir, originalTextCache(), binding.protocolSha256)
    const research = activeRunResearch.get(binding.runId)
    const detached = research?.detached
    if (detached) await runJournal.prepare()
    await launchProtocolRun({
      python, files: [...trustedRunFiles(), ...restored], codeDir: join(app.getPath('userData'), 'protocol-runs', binding.runId), project: projectDir, runDir, binding,
      plan: { perArm: per as number, arms: null, seeds: [1], temperature: 1.0, participantsSha256: participants as string | null, programSha256: programSha as string | null, images: Boolean(relay) && images },
      relay: relay ? { baseURL: relay.baseURL, token: relay.token, model: relay.model, expiresAt: relay.expiresAt } : undefined,
      // Pre-relay path: the same environment the agent's runs get there (the run confirmation said the key is readable).
      env: relay ? { PATH: (process.env.HUMANSTUDY_RUNTIME_BIN ? process.env.HUMANSTUDY_RUNTIME_BIN + (process.platform === 'win32' ? ';' : ':') : '') + (process.env.PATH ?? '') } : { ...process.env,
        ...(typeof approved.plan?.model === 'string' && approved.plan.model ? { HUMANSTUDY_SIM_MODEL: approved.plan.model } : {}) },
      beforeSpawn: () => {
        if (shutdown.closing()) throw Error('The app is saving before closing. Please wait.')
      },
      exitFile: detached ? runJournal.exitFile(binding.runId) : undefined,
      onStart: (pid, interrupt) => {
        if (webRuntime) webRunStops.set(binding.runId, async () => {
          try { interrupt() }
          finally { await finishRunResearch(binding, null, null, true) }
        })
        research?.started(runDir, detached && runJournal.remember(binding.runId, { ...detached, runDir, pid }))
      },
      onExit: (code, signal) => {
        webRunStops.delete(binding.runId)
        void finishRunResearch(binding, code, signal)
        ended()
      },
      lang: approved.lang === 'zh-CN' ? 'zh-CN' : 'en',
    })
  }

  const sendToKernel = async (id: string, text: string, workspace?: WorkspaceContext, action?: unknown) => {
    if (shutdown.closing()) throw new Error('The app is saving before closing. Please wait.')
    assertSameRoute(id)
    const k = kernelFor(id)
    // A simulation approval only reaches the agent when the package can run (the Simulation tab checks
    // the same; this is the second line of defence).
    let projectDir = sessionProject.get(id)
    try { projectDir ??= k.directory?.(id) } catch { /* unknown to the kernel; it will refuse the send itself */ }
    await assertRunnablePackage(projectDir, text)
    // The run checks its approval binding and computes its scores with the project's .opencode copy of the app's
    // code; put that copy back at the shipped version before any model access exists (review 3, S3).
    if (projectDir && text.startsWith('[Simulation scope approved]')) await refreshAppOwned(projectDir)
    let startedRelay = false
    let protocolBinding: ProtocolBinding | undefined
    let initiatingAction = actionRef(action)
    // Simulations run on hosted access (or the developer key), never on the researcher's own assistant key;
    // checked before anything claims the project.
    if (text.startsWith('[Simulation scope approved]') && !(process.env.HUMANSTUDY_DESKTOP_KEY || (process.env.HUMANSTUDY_DEV_KEYS === '1' && process.env.OPENROUTER_API_KEY)))
      throw Error('Sign in to HumanStudy Hub before running a simulation. Simulations use your HumanStudy allowance, not your own API key.')
    if (RELAY && text.startsWith('[Simulation scope approved]')) {
      const approved = JSON.parse(text.split('\n')[1])
      const model = approved.plan?.model
      if (typeof model !== 'string' || !model) throw Error('Select a model before running.')
      const owner = projectDir ? runs.claim(projectDir) : null
      if (!projectDir || !owner) throw Error('A simulation is already active in this project.')
      const key = process.env.HUMANSTUDY_DESKTOP_KEY || (process.env.HUMANSTUDY_DEV_KEYS === '1' ? process.env.OPENROUTER_API_KEY : undefined)
      if (!key) throw Error('Sign in before running a simulation.')
      try {
        // The cap and lifetime follow the approved plan (the same figures the run confirmation showed),
        // rebuilt from the hashed program.json; a forged participant count is refused.
        const limits = await approvedRunLimits(projectDir, text)
        // The run capability names what it may run (review 2, S6): the route the approval names, the SHA-256 of
        // protocol.json as the app reads it now (never a hash typed by the agent), a fresh run id and when it was
        // approved (a stopped run restarts only under a later approval). run_confined.py
        // hands them to the run, and skills/run refuses anything else.
        const route: 'protocol' | 'package' = approved.route === 'protocol' || (approved.route === undefined && approved.protocolHash !== undefined) ? 'protocol' : 'package'
        const binding = { route, runId: randomUUID(), approvedAt: Date.now(), ...(route === 'protocol' ? { protocolSha256: createHash('sha256').update(await readFile(join(projectDir, 'protocol.json'))).digest('hex') } : {}) }
        if (route === 'protocol') {
          if (binding.protocolSha256 !== approved.protocolHash) throw Error('The study changed after approval. Review the simulation scope again.')
          protocolBinding = binding as ProtocolBinding
          initiatingAction ??= { id: randomUUID(), target: 'simulation.run', via: 'system' }
          await approveRunResearch(projectDir, id, protocolBinding, approved.plan, initiatingAction)
        }
        // A protocol run gets its capability from the app directly: no descriptor for the agent (review 5, M3).
        // Removals are by owner, so this relay closing late never frees the next run's (review 5, M2).
        let ownClose: (() => Promise<void>) | undefined
        // Pictures go to the model on protocol runs: OpenRouter with the user's own key, or the hosted HumanStudy Hub
        // endpoint, which accepts image parts for image-capable models (humanstudy-hub-web#134). Whether a
        // model is sent pictures at all is skills/run's image_choice (participants.IMAGE_MODELS); run.json says so.
        const images = route === 'protocol'
        const relay = await startModelRelay({ images, project: projectDir, model, key, storage: process.env.HUMANSTUDY_RELAY_DIR!, tokenCap: limits.tokens, expiryMinutes: limits.minutes, binding, publish: route !== 'protocol',
        onClose: () => { if (ownClose) runs.forget(id, ownClose); runs.release(projectDir!, owner) },
        upstream: process.env.HUMANSTUDY_DESKTOP_KEY ? process.env.HUMANSTUDY_HOSTED_BASEURL || 'https://humanstudy-hub.com/api/desktop/v1' : 'https://openrouter.ai/api/v1',
        bypass: process.env.HUMANSTUDY_DESKTOP_KEY ? process.env.HUMANSTUDY_SERVER_BYPASS : undefined })
        ownClose = relay.close
        runs.register(id, { project: projectDir, close: relay.close })
        startedRelay = true
        if (route === 'protocol') await startProtocolRun(projectDir, approved, binding as ProtocolBinding, relay, () => { runs.forget(id, relay.close); void relay.close() }, images)
      } catch (error) {
        if (protocolBinding) await finishRunResearch(protocolBinding, null)
        if (startedRelay) await closeRunRelay(id)
        runs.release(projectDir, owner)
        throw error
      }
    } else if (projectDir && text.startsWith('[Simulation scope approved]')) {
      // Pre-relay path (Linux, Windows): no relay, but a protocol run is still started by the app from its trusted copy.
      const approved = JSON.parse(text.split('\n')[1])
      if (approved.route === 'protocol' || (approved.route === undefined && approved.protocolHash !== undefined)) {
        const binding: ProtocolBinding = { route: 'protocol', runId: randomUUID(), approvedAt: Date.now(),
          protocolSha256: createHash('sha256').update(await readFile(join(projectDir, 'protocol.json'))).digest('hex') }
        if (binding.protocolSha256 !== approved.protocolHash) throw Error('The study changed after approval. Review the simulation scope again.')
        // No relay here, so no cap: one protocol run per project at a time, held until its process exits (review 5, S5).
        const owner = runs.claim(projectDir)
        if (!owner) throw Error('A simulation is already active in this project.')
        try {
          initiatingAction ??= { id: randomUUID(), target: 'simulation.run', via: 'system' }
          await approveRunResearch(projectDir, id, binding, approved.plan, initiatingAction, true)
          await startProtocolRun(projectDir, approved, binding, undefined, () => runs.release(projectDir, owner))
        } catch (error) {
          await finishRunResearch(binding, null)
          runs.release(projectDir, owner)
          throw error
        }
      }
    }
    telemetry.trackTurnStart(id, text, initiatingAction)
    const prompt = withPrivateCopyNote(threads().beforeSend(id, text, workspace), text, projectDir ? privateImports.get(resolve(projectDir)) ?? [] : [])
    const alreadyActive = activeTurns.has(id)
    activeTurns.add(id)
    const buildState = projectDir ? paperBuilds.read(projectDir) : undefined
    const purpose = isBuildTurn(buildState, id, actionRef(action)?.target) ? 'build' as const : undefined
    try { await k.send(id, prompt, { purpose }) }
    catch (error) {
      if (startedRelay) await closeRunRelay(id)
      if (!alreadyActive) activeTurns.delete(id)
      paperBuilds.sendFailed(id, error)
      if (projectDir) previewPreparation.resume(projectDir)
      throw error
    }
  }
  ipcMain.handle('kernel:send', async (_e, id: string, text: string, workspace?: WorkspaceContext, action?: unknown) => {
    // Desktop and cloud both record the dispatch outcome (conversation.submission); the desktop path skipped it
    // from 0.8.5 on, so no desktop submission reached research data.
    const ref = actionRef(action) ?? {
      id: randomUUID(), via: 'system' as const,
      target: typeof text === 'string' && text.startsWith('[Simulation scope approved]') ? 'simulation.run' : 'composer.send',
    }
    // The receipt joins the collector's serialized queue (drained at quit); the reply never waits for it.
    return telemetry.dispatchWebChat(id, text, ref, () => sendToKernel(id, text, workspace, ref))
  })
  ipcMain.handle('kernel:export', async (_e,sid:string) => {
    const k=kernelFor(sid)
    if(!k.native)throw Error('OpenCode is unavailable.')
    const [session,messages]=await Promise.all([k.native(sid,{operation:'session'}),k.native(sid,{operation:'history'})])
    const choice=await dialog.showSaveDialog({title:'Export complete conversation',defaultPath:'conversation-'+sid+'.json',filters:[{name:'JSON',extensions:['json']},{name:'Markdown',extensions:['md']}]})
    if(choice.canceled||!choice.filePath)return null
    const content=JSON.stringify({session,messages},null,2)+'\n'
    await writeFile(choice.filePath,choice.filePath.endsWith('.md')?'# Conversation\n\n```json\n'+content+'```\n':content,'utf8')
    return choice.filePath
  })
  ipcMain.handle('kernel:native', async (_e, sid: string, request: NativeRequest, action?: unknown) => {
    const ref = actionRef(action)
    if (!request || typeof request.operation !== 'string') throw Error('Choose an OpenCode action.')
    if (shutdown.closing() && NATIVE_MUTATIONS.has(request.operation)) throw Error('The app is saving before closing.')
    // A fork copies this conversation's history into a new session: its source must be on the current route too
    // (and not still being checked by an open), like a turn.
    if (NATIVE_TURNS.has(request.operation) || request.operation === 'fork') assertSameRoute(sid)
    const k=kernelFor(sid)
    if (!k.native) throw Error('This action needs the OpenCode kernel. It is unavailable in mock mode.')
    let operation=request
    if(request.operation==='undo' && !request.input?.messageID){
      const history=await k.native(sid,{operation:'history'}) as Array<{info:{id:string;role:string}}>
      const info=await k.native(sid,{operation:'session'}) as {revert?:{messageID:string}}
      const boundary=info.revert?history.findIndex(m=>m.info.id===info.revert!.messageID):history.length
      const last=history.slice(0,boundary<0?history.length:boundary).filter(m=>m.info.role==='user').at(-1)
      if(!last)throw Error('There is no earlier user turn to undo.')
      operation={...request,input:{...request.input,messageID:last.info.id}}
    }
    const startsTurn = NATIVE_TURNS.has(request.operation)
    const alreadyActive = activeTurns.has(sid)
    if(startsTurn){
      activeTurns.add(sid)
      if(request.operation!=='compact')threads().beforeSend(sid, request.operation==='shell' ? '!'+String(request.input?.command??'') : '/'+String(request.input?.command??'')+' '+String(request.input?.arguments??''))
      telemetry.trackTurnStart(sid,'/'+request.operation,ref)
    } else if (ref && (ref.via !== 'system' || NATIVE_MUTATIONS.has(request.operation))) telemetry.noteAction(ref, sessionProject.get(sid)) // background reads are not operations
    telemetry.track('agent.native_action',{target:request.operation})
    const result = await k.native(sid, operation).catch(error => {
      if (startsTurn && !alreadyActive) {
        activeTurns.delete(sid)
        const dir = sessionProject.get(sid)
        if (dir) previewPreparation.resume(dir)
      }
      throw error
    })
    if(request.operation==='select'){threads().rememberSelection(sid,result as NativeSelection);telemetry.track('agent.configuration',{metadata:result as Record<string,unknown>})}
    if(['open','fork','undo','redo'].includes(request.operation)){
      const next=['open','fork'].includes(request.operation)?(result as {id:string}).id:sid
      let addedRoute:string|undefined
      const current=await k.native(next,{operation:'session'}) as {title:string;directory:string;revert?:{messageID:string}}
      const history=await k.native(next,{operation:'history'}) as any[]
      const dir=ownedPath(k.directory?.(next)??current.directory)
      if(['open','fork'].includes(request.operation)){const was=routes()[request.operation==='open'?next:sid],kr=kernelRoute.get(k);if(was&&kr&&was!==kr)throw new Error(ROUTE_CHANGED);openingSessions.add(next);sessionKernel.set(next,k);if(!routes()[next]){rememberRoute(next,routes()[sid]??kernelRoute.get(k)??currentRoute());addedRoute=next};sessionProject.set(next,dir);paperBuilds.bind(next,dir);notify.noteSession(next,dir);telemetry.trackSessionStart(next,dir,kernelName(k),Date.now())}
      // The transcript's own route decides; a refused open leaves no registration that a later send could use.
      const thread=await threads().fromNative(dir,next,nativeMessages(history,current.revert?.messageID),current.title,!['open','fork'].includes(request.operation)).catch((e:unknown)=>{
        if(e instanceof Error&&e.message===ROUTE_CHANGED&&['open','fork'].includes(request.operation)){refusedSessions.add(next);sessionKernel.delete(next);sessionProject.delete(next);if(addedRoute===next)forgetRoute(next)}
        throw e
      }).finally(()=>openingSessions.delete(next))
      // Opened on its own route now (e.g. after switching back): an earlier refusal no longer applies.
      if(['open','fork'].includes(request.operation))refusedSessions.delete(next)
      if(request.operation==='fork'){
        const catalog=await k.native(next,{operation:'catalog'}) as {selection:NativeSelection}
        threads().rememberSelection(next,catalog.selection)
        return threads().get(dir,thread.id)
      }
      if(request.operation==='open'&&thread.nativeSelection){
        try{await k.native(next,{operation:'select',input:thread.nativeSelection as Record<string,unknown>})}
        catch(error){thread.nativeSelectionWarning='Previous agent/model settings could not be restored: '+String(error)}
      }
      return thread
    }
    if(request.operation==='archive')threads().archiveSession(sid)
    if(request.operation==='rename'){
      const binding=await k.native(sid,{operation:'session'}) as {directory:string;title:string}
      const list=await threads().list(ownedPath(binding.directory))
      for(const t of list){const full=await threads().get(binding.directory,t.id);if(full.kernelSessionId===sid)await threads().rename(binding.directory,t.id,binding.title)}
    }
    return result
  })
  ipcMain.handle('kernel:abort', (_e, id: string, action?: unknown) => {
    telemetry.trackTurnAbort(id, actionRef(action))
    void closeRunRelay(id)
    return kernelFor(id).abort(id)
  })
  ipcMain.handle('kernel:reply', (_e, id: string, permissionId: string, response: 'once' | 'always' | 'reject', action?: unknown) => {
    if (shutdown.closing()) throw new Error('The app is saving before closing. Please wait.')
    if (response !== 'once' && response !== 'always' && response !== 'reject') throw new Error('bad permission response')
    telemetry.notePermission(id, permissionId, actionRef(action))
    return kernelFor(id).reply(id, permissionId, response)
  })
  ipcMain.handle('kernel:permissions', (_e, id: string) => kernelFor(id).permissions(id))
  ipcMain.handle('kernel:questions', async (_e, id: string) => {
    const pending = await kernelFor(id).questions(id)
    if (pending.length) activeTurns.add(id)
    return pending
  })
  ipcMain.handle('kernel:answerQuestion', (_e, id: string, questionId: string, answers: string[][], action?: unknown) => {
    if (shutdown.closing()) throw new Error('The app is saving before closing. Please wait.')
    telemetry.noteAnswer(id, questionId, actionRef(action))
    return kernelFor(id).answerQuestion(id, questionId, answers)
  })
  ipcMain.handle('kernel:rejectQuestion', (_e, id: string, questionId: string, action?: unknown) => {
    telemetry.noteAnswer(id, questionId, actionRef(action))
    return kernelFor(id).rejectQuestion(id, questionId)
  })
  ipcMain.handle('threads:list', (_e, dir: string) => threads().list(threadDir(dir)))
  ipcMain.handle('threads:get', (_e, dir: string, id: string) => threads().get(threadDir(dir), id))
  ipcMain.handle('threads:create', (_e, dir: string) => threads().create(threadDir(dir)))
  ipcMain.handle('threads:resume', (_e, dir: string, id: string) => threads().resume(threadDir(dir), id))
  ipcMain.handle('threads:rename', (_e, dir: string, id: string, title: string) =>
    threads().rename(threadDir(dir), id, title)
  )
  ipcMain.handle('threads:delete', (_e, dir: string, id: string) => threads().delete(threadDir(dir), id))
  telemetry.registerTelemetry()

  ipcMain.handle('kernel:installStatus', () => installStatus())
  ipcMain.handle('kernel:installRetry', async () => {
    await ensureAssistant().catch((err) => console.error('assistant install failed', err))
  })
  onInstallProgress((s) => broadcast('kernel:installProgress', s))
  onRuntimeProgress(s => { if (s.state === 'ready') previewPreparation.runtimeReady() })
  // First run: start the download in the background so it is usually done before the first message.
  if (process.env.HUMANSTUDY_KERNEL !== 'mock') void ensureAssistant().catch((err) => console.error('assistant install failed', err))
  ipcMain.handle('app:info', () => ({
    version: app.getVersion(),
    platform: process.platform,
    arch: process.arch,
    kernelPath: managedBinary() ?? kernelBinary() ?? undefined,
    home: app.getPath('home'),
    devKeys: process.env.HUMANSTUDY_DEV_KEYS === '1',
    // Own API keys are desktop-only: in the cloud workspace the assistant runs as the same user that holds the
    // key's encryption key, so the loopback proxy would not keep the key from it.
    ownKeys: !webRuntime && ownKeysPlatform(),
  }))

  ipcMain.handle('updates:status', () => updateStatus())
  ipcMain.handle('updates:check', () => checkForUpdates())
  // Ask about unsaved drafts before the update stops the agent and quits: Cancel must leave everything
  // running (on Windows the installer starts before the app quits, so asking later is too late).
  ipcMain.handle('updates:install', () => (confirmDiscardAll() ? installUpdate() : undefined))
  startUpdates((s) => broadcast('updates:changed', s), () => shutdown.prepare(true), () => { shutdown.reset() })

  setupMenu({ newWindow: createWindow, checkForUpdates: () => void checkForUpdates() })
  createWindow()
  app.on('activate', () => {
    if (BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

let webQuitReady = false
let webQuit: Promise<void> | undefined
app.on('before-quit', event => {
  // Ask about unsaved edits before the kernels are stopped, so Cancel leaves everything running.
  if (!confirmDiscardAll()) return event.preventDefault()
  if (!primaryInstance) return
  if (webRuntime) {
    if (webQuitReady) return
    event.preventDefault()
    // Leave time for delivery even if stopping the agent or saving its state stalls.
    webQuit ??= webQuitWithin({
      prepare: () => shutdown.prepare(false),
      research: () => telemetry.finishWebResearch(),
      sync: ms => projectSync?.flushAll(ms) ?? Promise.resolve(),
    }).finally(() => {
      webQuitReady = true
      if (telemetry.webEndReason() === 'crash') app.exit(1)
      else app.quit()
    })
    return
  }
  if (shutdown.ready()) return
  event.preventDefault()
  void shutdown.prepare(false).then(ready => {
    if (ready) app.quit()
    else if (app.isReady() && BrowserWindow.getAllWindows().length === 0) createWindow()
  })
})

// Native kernels already have a synchronous SIGKILL process-exit hook. Keep that
// hook/session alive during preparation; only cancel downloads once quit is committed.
app.on('will-quit', () => { cancelAssistantInstall(); stopUpdates() })

app.on('window-all-closed', () => {
  if (process.platform !== 'darwin') app.quit()
})
