import { ProtocolStudy } from './ProtocolStudy'
import { scholarlyProfile, scholarlyDeclarationProblems } from '../../shared/scholarly-program'
// The right pane: Study (the 12-section document) and Paper, plus any file the researcher or the agent
// opens as another tab, like an artifact panel. A Files sidebar (hidden by default, ⌘B) lists the folder.
import { useCallback, useEffect, useImperativeHandle, useLayoutEffect, useMemo, useRef, useState, type Ref } from 'react'
import StudyModel, { viewStudies, type QuoteStatus, type StudyModelProps } from '../program/StudyModel'
import { inspectHumanProgram, readHumanProgram, type HumanProgram } from '../../shared/human-program'
import { protocolProgram, PROTOCOL_STUDY_ID } from '../../shared/protocol-program'
import { patchProgramField } from '../../shared/program-patch'
import type { AccountStatus, ProjectEntry, ProjectSnapshot, WorkspaceContext } from '../../preload/types'
import { claimAction, lap, track } from '../telemetry'
import { FileView } from './FileView'
import { Explorer, flatten } from './Explorer'
import { SourceDrawer, type PassageSelection, type SourceRef } from './SourceDrawer'
import { getLang, t } from '../i18n'
import { BuildProgress } from './BuildProgress'
import { WEB_EDITION } from '../edition'
import { pdfAnnotationPath, resolveSource } from '../../shared/source-target'
import { simulationScope } from '../../shared/simulation-scope'
import { simulationPlan } from '../../shared/simulation-run'
import { SimulationPanel } from './SimulationPanel'
import { sourceFocus } from '../../shared/workspace-context'
import { passageSupport, type SourceRef as ProgramSourceRef } from '../../shared/program-view'
import { quoteKey } from '../../shared/source-anchor'
import { clearDraft, draftsIn } from '../drafts'
import { forget, remember } from '../nav'

/** Projects whose stopped build the web edition already continued in this page load. */
const resumedBuilds = new Set<string>()

export type MainTab = 'study' | 'paper' | 'simulation'
type TabId = MainTab | `file:${string}`
interface Layout {
  /** Open file tabs, as `file:<path>`. */
  tabs: `file:${string}`[]
  active: TabId
  files: boolean
  compare?: boolean
  ratio?: number
  study?: string
}
const DEFAULT: Layout = { tabs: [], active: 'study', files: false }
const DEFAULT_SOURCE: SourceRef = { page: 1 }

export interface WorkbenchHandle {
  showTab(tab: MainTab): void
  showParticipantPreview(): void
  compareSource(source: SourceRef): void
  /** Open a project file in a tab by its absolute path. */
  openFile(path: string): void
  toggleFiles(): void
  /** ⌘W: close the open file tab, or leave Compare. False when there is nothing to close. */
  closeTab(): boolean
  getContext(): WorkspaceSnapshot
}

// Where the reader was in a project, kept across tab switches and reopening the project.
type Position = { study: number; paper: { path: string; page: number } | null }
const posKey = (dir: string) => `hs.wbpos:${dir}`
function loadPosition(dir: string): Position {
  try {
    const raw = JSON.parse(localStorage.getItem(posKey(dir)) || '{}')
    const paper = raw.paper && typeof raw.paper.path === 'string' && Number.isInteger(raw.paper.page) && raw.paper.page > 0 ? { path: raw.paper.path, page: raw.paper.page } : null
    return { study: typeof raw.study === 'number' && raw.study > 0 ? raw.study : 0, paper }
  } catch {
    return { study: 0, paper: null }
  }
}

export interface WorkspaceSnapshot { projectDir: string; context: WorkspaceContext }

const sha = async (raw: string) => Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', new TextEncoder().encode(raw))), b => b.toString(16).padStart(2, '0')).join('')

/** The researcher's confirmation, sent as the agent message: the program's hash at the moment of the
 *  click, the study, the five section-12 fields and the plan the Simulation tab showed. */
async function approveSimulation(dir: string, program: HumanProgram, studyId: string, request: string, plan: { perCondition: number; model: string; route: 'protocol' | 'package'; conditions: string[]; tokenBudget?: number }, who?: { participantsSha256: string | null; programSha256: string | null; protocolSha256: string | null }): Promise<string> {
  const scope = simulationScope(program, studyId)
  if (plan.route === 'protocol') {
    // The protocol route (v0.8): the approval names protocol.json by the hash of its bytes; the engine runs it.
    const raw = await window.humanstudy.project.readText(`${dir}/protocol.json`)
    // Who takes part is approved as the tab showed it: the hashes of simulation/participants.json (null: none, so
    // sample-matched), program.json and protocol.json that its summary was read from. The app refuses to start if
    // any of them changed; a protocol.json changed since the summary was read is refused here already.
    if (!who) throw new Error(t('simulation.changed'))
    const current = await sha(raw)
    if (who.protocolSha256 !== null && who.protocolSha256 !== current) throw new Error(t('simulation.changed'))
    return `[Simulation scope approved]\n${JSON.stringify({ route: 'protocol', protocolHash: who.protocolSha256 ?? current, hashFormat: 'protocol.json UTF-8 file bytes', participantsSha256: who.participantsSha256, programSha256: who.programSha256, lang: getLang(), programId: program.id, studyId, scope: scope.fields, plan: { perCondition: plan.perCondition, conditions: plan.conditions, model: plan.model, tokenBudget: plan.tokenBudget } })}\n${request}`
  }
  const raw = await window.humanstudy.project.readText(`${dir}/program.json`)
  if (JSON.stringify(JSON.parse(raw)) !== JSON.stringify(program)) throw new Error(t('simulation.changed'))
  const hash = await sha(raw)
  const conditions = simulationPlan(program, studyId).conditions.map(c => c.id)
  return `[Simulation scope approved]\n${JSON.stringify({ route: 'package', programId: program.id, programHash: hash, hashFormat: 'program.json UTF-8 file bytes', studyId, scope: scope.fields, plan: { perCondition: plan.perCondition, conditions, model: plan.model } })}\n${request}`
}

interface Props extends Pick<StudyModelProps, 'selectedIds' | 'onPick' | 'onSource' | 'onAsk' | 'onPrefill'> {
  ref?: Ref<WorkbenchHandle>
  project: ProjectSnapshot
  source: SourceRef | null
  /** Back to an earlier paper place: sets the source without counting it as a citation click. */
  onRestoreSource?(ref: SourceRef | null): void
  onClearSelection(): void
  /** Focus the composer with the current selection attached. */
  onAskSelection(): void
  /** Send the agent a message about a program.json that needs fixing. */
  onFixProgram?(text: string): void
  /** Attach files to the next chat message and draft it (an open question's upload). */
  onAttachToChat?(files: File[], draft: string, action?: import('../../preload/types').ActionRef): void
  onFold(): void
  onRunSimulation?(approval: string): void
  /** Model access (signed in): the Simulation tab's Run is disabled without it. */
  canRun?: boolean
  modelAccess?: AccountStatus['modelAccess']
  /** Send the agent a message right away (the Simulation tab's "Build the study first"). */
  onSendAgent?(text: string): void
  onStopAgent?(): void
  /** The model selected in the app, whether the agent is working, and what it is doing. */
  assistantModel?: string
  model?: string
  agentBusy?: boolean
  /** The agent stopped to ask the researcher (a question or a permission). */
  agentWaiting?: boolean
  agentThreadId?: string
  agentTurnKey?: string | null
  agentActivity?: string
  onWorkspaceChange?(snapshot: WorkspaceSnapshot): void
  /** Re-read the project from disk (tab switches), in case the folder watcher missed a change. */
  onRecheck?(): void
}

const key = (dir: string) => `hs.wb2:${dir}`
function loadLayout(dir: string): Layout {
  try {
    const raw = JSON.parse(localStorage.getItem(key(dir)) || 'null')
    if (raw && typeof raw === 'object')
      return {
        tabs: Array.isArray(raw.tabs) ? raw.tabs.filter((x: unknown) => typeof x === 'string' && x.startsWith('file:')) : [],
        active: typeof raw.active === 'string' ? raw.active : 'study',
        files: Boolean(raw.files),
        compare: Boolean(raw.compare),
        ratio: typeof raw.ratio === 'number' ? Math.min(75, Math.max(25, raw.ratio)) : 50,
        study: typeof raw.study === 'string' ? raw.study : undefined,
      }
  } catch {
    /* ignore */
  }
  return DEFAULT
}

export function Workbench({ ref, project, source, onRestoreSource, onClearSelection, onAskSelection, onFixProgram, onAttachToChat, onFold, onRunSimulation, canRun = true, modelAccess, onSendAgent, onStopAgent, model = '', assistantModel, agentBusy = false, agentWaiting = false, agentThreadId, agentTurnKey, agentActivity, onWorkspaceChange, onRecheck, ...docProps }: Props) {
  // Tolerant: one slip by the agent sets that detail aside and the document still renders.
  const { program, error, problems } = useMemo(() => {
    if (!project.program) return { program: null, error: project.programError, problems: [] as string[] }
    try {
      const read = flatten(project.tree).some(f => f.rel === 'protocol.json')
        ? inspectHumanProgram(project.program) : readHumanProgram(project.program)
      const declaration = scholarlyDeclarationProblems(read.program)
      if (!declaration.length && scholarlyProfile(read.program) && !flatten(project.tree).some(f => f.rel === 'protocol.json'))
        declaration.push('This scholarly view requires its protocol.json. Restore the actual paired protocol, or omit extensions.scholarly for Program-only conversion; do not invent a protocol.')
      return { ...read, problems: [...read.problems, ...declaration], error: undefined }
    } catch (e) {
      return { program: null, error: t('study.invalid', { error: String(e) }), problems: [] as string[] }
    }
  }, [project.program, project.programError, project.tree])
  const fixProgram = () => onFixProgram?.(fixProgramMessage(problems, error))
  // The automatic build after a paper import: one status line while it runs, one retry when it stops.
  const build = project.build
  const building = build?.status === 'pending' || build?.status === 'running'
  const buildFailed = build?.status === 'error' ? `${t(`build.error.${build.error ?? 'failed'}`)} ${t('build.kept')}` : ''
  // A project from before automatic builds: a paper, no study, never built. Offer it; never start it unasked.
  const paperOnly = !build && Boolean(project.pdf) && !project.program && !flatten(project.tree).some(f => f.rel === 'protocol.json') && !error
  const retryBuild = () => void window.humanstudy.project.retryBuild(project.dir, claimAction('build.retry')).catch((e: unknown) => setEditError(String(e)))
  // Web edition: an online session that ended (its time limit) or was cut off stopped the build, not the
  // researcher, so opening the project again continues it once. On desktop a stopped build waits for Retry.
  useEffect(() => {
    if (!WEB_EDITION || build?.status !== 'error' || (build.error !== 'closed' && build.error !== 'interrupted')) return
    if (resumedBuilds.has(project.dir)) return // once per project per page load; after that, Retry
    resumedBuilds.add(project.dir)
    void window.humanstudy.project.retryBuild(project.dir, claimAction('build.resume')).catch(() => undefined)
  }, [build?.status, build?.error, project.dir])
  const studies = useMemo(() => (program ? viewStudies(program) : []), [program])
  const files = useMemo(() => flatten(project.tree), [project.tree])
  // Protocol is canonical whenever present; legacy program-only projects keep their renderer.
  const protocolEntry = files.find((f) => f.rel === 'protocol.json')
  const protocolKey = protocolEntry ? `${protocolEntry.path}:${protocolEntry.version ?? `${protocolEntry.mtime}:${protocolEntry.size}`}` : ''
  const [loadedProtocol, setLoadedProtocol] = useState<{ key: string; text?: string; revision?: string; error?: string } | null>(null)
  const protocolText = loadedProtocol?.key === protocolKey ? loadedProtocol.text ?? null : null
  useEffect(() => {
    if (!protocolEntry) { setLoadedProtocol(null); return }
    let live = true
    void window.humanstudy.project.readText(protocolEntry.path).then(async text => {
      const revision = await sha(text).catch(() => undefined)
      if (live) setLoadedProtocol({ key: protocolKey, text, revision })
    }, (error: unknown) => { if (live) setLoadedProtocol({ key: protocolKey, error: String(error) }) })
    return () => { live = false }
  }, [protocolKey]) // eslint-disable-line react-hooks/exhaustive-deps
  const hasProtocol = Boolean(protocolEntry)
  const researchProgram = program // Reading does not require the optional protocol-bound profile.
  const showResearchDespiteReadError = Boolean(researchProgram && loadedProtocol?.key === protocolKey && loadedProtocol.error)
  const simProgram = useMemo(() => hasProtocol ? protocolProgram(protocolText) : program, [program, protocolText, hasProtocol])
  const fileByPath = useMemo(() => new Map(files.map((f) => [f.path, f])), [files])

  const [layout, setLayout] = useState<Layout>(() => loadLayout(project.dir))
  const [dirty, setDirty] = useState<Set<string>>(() => new Set(draftsIn(project.dir).map((d) => d.path)))
  const [editError, setEditError] = useState('')
  const [changed, setChanged] = useState<Set<string>>(() => new Set())
  const [paperSeen, setPaperSeen] = useState(false)
  const [previewRequest, setPreviewRequest] = useState<{dir: string; token: number} | null>(null)
  const sourceResolution = useMemo(() => source ? resolveSource(project, source) : null, [project, source])
  const drawerSource = useMemo(() => source ? { ...source, pending: sourceResolution?.pending } : null, [source, sourceResolution?.pending])
  const sourceFile = sourceResolution ? sourceResolution.file : project.pdf
  const sourcePdf = sourceFile?.ext === 'pdf' && sourceFile.url ? sourceFile as import('../../preload/types').ProjectFile : null
  const notesPath = useMemo(() => sourcePdf ? pdfAnnotationPath(project, sourcePdf, source) : undefined, [project, sourcePdf, source])
  const [sourcePage, setSourcePage] = useState<{ path: string; page: number } | null>(null)
  // The Study scroll and the paper page, saved per project so a tab switch or a reopen keeps them.
  const position = useRef<Position>(loadPosition(project.dir))
  const positionDir = useRef(project.dir)
  if (positionDir.current !== project.dir) {
    // Read before anything restores from it (the Study scroll is restored in a layout effect).
    positionDir.current = project.dir
    position.current = loadPosition(project.dir)
  }
  const savePosition = useRef<ReturnType<typeof setTimeout> | undefined>(undefined)
  const storePosition = useCallback((patch: Partial<Position>) => {
    position.current = { ...position.current, ...patch }
    clearTimeout(savePosition.current)
    const dir = project.dir, value = position.current
    savePosition.current = setTimeout(() => {
      try { localStorage.setItem(posKey(dir), JSON.stringify(value)) } catch { /* ignore */ }
    }, 300)
  }, [project.dir])
  // With no citation open, the paper reopens on the page the reader left it at.
  const startSource = useMemo<SourceRef>(() => {
    const paper = loadPosition(project.dir).paper
    return paper && paper.path === project.pdf?.path ? { page: paper.page } : DEFAULT_SOURCE
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [project.dir])
  // What the paper found for each citation it opened, and the passage the reader selected there.
  const [quoteStatus, setQuoteStatus] = useState<ReadonlyMap<string, QuoteStatus>>(() => new Map())
  const citationKey = (ref: Pick<ProgramSourceRef, 'file' | 'sourceId' | 'sourceSha256' | 'page'> & { quote?: string },
    file: Pick<ProjectEntry, 'path' | 'sha256' | 'version'> | null) =>
    quoteKey(ref.page, ref.quote, JSON.stringify([ref.file, ref.sourceId, ref.sourceSha256, file?.path, file?.sha256 ?? file?.version]))
  const reviewSource = (ref: ProgramSourceRef) => {
    const { file, pending } = resolveSource(project, ref)
    return { pending, key: citationKey(ref, file) }
  }
  const [passage, setPassage] = useState<PassageSelection | null>(null)
  // Items citing the selected passage: those citing this file first; the same words cited from another
  // file are listed apart, with that file's name, never as support for this one.
  const sourceLabel = sourceFile ? ('rel' in sourceFile ? sourceFile.rel : sourceFile.name) : undefined
  const support = useMemo(() => {
    if (!passage || !program) return null
    const found = passageSupport(program, { ...passage, source: sourceFile?.path ?? null }, (ref) => {
      const resolved = resolveSource(project, ref)
      return resolved.changed ? null : resolved.file?.path ?? null
    })
    return { page: passage.page, file: sourceLabel, ids: found.same, other: found.other }
  }, [passage, program, project, sourceFile?.path, sourceLabel])

  // A source file replaced on disk: what was located in the old version says nothing about the new one.
  const sourceVersions = useMemo(() => [project.pdf, ...files].filter(f => f && f.ext === 'pdf').map(f => `${f!.path}\n${f!.version ?? ''}`).sort().join('\n'), [project.pdf, files])
  const seenVersions = useRef(sourceVersions)
  useEffect(() => {
    if (seenVersions.current === sourceVersions) return
    seenVersions.current = sourceVersions
    setQuoteStatus(new Map())
  }, [sourceVersions])

  // Project switch: restore its tabs.
  useEffect(() => {
    setLayout(loadLayout(project.dir))
    setDirty(new Set(draftsIn(project.dir).map((d) => d.path)))
    setChanged(new Set())
    setEditError('')
    setQuoteStatus(new Map())
    setPassage(null)
  }, [project.dir])

  const update = useCallback(
    (fn: (l: Layout) => Layout) =>
      setLayout((prev) => {
        const next = fn(prev)
        try {
          localStorage.setItem(key(project.dir), JSON.stringify(next))
        } catch {
          /* ignore */
        }
        return next
      }),
    [project.dir],
  )

  // Keep the tabs honest: a file tab needs its file.
  useEffect(() => {
    update((l) => {
      const tabs = l.tabs.filter((tb) => fileByPath.has(tb.slice(5)) || dirty.has(tb.slice(5)))
      const active = l.active.startsWith('file:') && !tabs.includes(l.active as `file:${string}`) ? 'study' : l.active
      if (tabs.length === l.tabs.length && active === l.active) return l
      return { ...l, tabs, active }
    })
  }, [fileByPath, dirty, update])

  // Tab dwell.
  const prevTab = useRef<TabId | null>(null)
  useEffect(() => {
    const was = prevTab.current
    const now = layout.active
    if (was === now) return
    const dwell = lap('tab')
    track('tab.switch', {
      target: tabKind(now, fileByPath),
      durationMs: was ? dwell : undefined,
      metadata: { from: was ? tabKind(was, fileByPath) : null },
    })
    prevTab.current = now
  }, [layout.active, fileByPath])
  useEffect(() => {
    if (layout.active === 'paper' || layout.compare) setPaperSeen(true)
  }, [layout.active, layout.compare])

  // Back (nav.ts) returns to the tab, Compare and paper page the reader was on before a move.
  const sourceNow = useRef(source)
  sourceNow.current = source
  const layoutNow = useRef(layout)
  layoutNow.current = layout
  // Places belong to this workbench; once it is gone (pane folded, project closed) they lead nowhere.
  useEffect(() => () => forget('project'), [])
  const rememberHere = () => {
    const was = { active: layout.active, compare: Boolean(layout.compare), source, path: sourceFile?.path ?? null, page: sourcePage }
    remember('project', () => {
      const now = layoutNow.current
      // A file tab closed since then is not a place to return to.
      if (was.active.startsWith('file:') && !now.tabs.includes(was.active as `file:${string}`)) return false
      // Already there (e.g. Compare was left with Esc): try the place before it.
      if (was.active === now.active && was.compare === Boolean(now.compare) && was.source === sourceNow.current) return false
      if (was.source !== sourceNow.current) {
        // Return to the page the reader was reading, not to the citation that brought them there.
        const page = was.page && was.page.path === was.path ? was.page.page : null
        onRestoreSource?.(page ? { ...(was.source ?? {}), page, quote: undefined, nodeId: undefined, verified: true } : was.source)
      }
      update((l) => ({ ...l, active: was.active, compare: was.compare }))
    })
  }
  const activate = (id: TabId) => {
    if (id !== layout.active) {
      onRecheck?.()
      rememberHere()
    }
    update((l) => (l.active === id ? l : { ...l, active: id }))
  }
  const open = (id: `file:${string}`) => {
    track('tab.open', { target: `file.${fileByPath.get(id.slice(5))?.ext ?? ''}` })
    if (id !== layout.active) rememberHere()
    update((l) => ({ ...l, tabs: l.tabs.includes(id) ? l.tabs : [...l.tabs, id], active: id }))
  }
  const toggleFiles = useCallback(() => {
    update((l) => {
      track('files.toggle', { metadata: { open: !l.files }, durationMs: lap('files') })
      return { ...l, files: !l.files }
    })
  }, [update])
  useImperativeHandle(ref, () => ({
    showTab: (tab) => activate(tab),
    showParticipantPreview() { activate('study'); update(value => ({ ...value, compare: false })); setPreviewRequest(value => ({dir: project.dir, token: (value?.token ?? 0) + 1})) },
    compareSource(source) { rememberHere(); docProps.onSource('protocol', { ...source, page: source.page ?? 1, quote: source.quote ?? '', verified: source.verified ?? false }); update(value => ({ ...value, active: 'study', compare: true })) },
    openFile(path) {
      if (fileByPath.has(path)) open(`file:${path}`)
    },
    toggleFiles,
    closeTab() {
      if (layout.active.startsWith('file:')) {
        close(layout.active as `file:${string}`)
        return true
      }
      if (compare) {
        update((l) => ({ ...l, compare: false }))
        return true
      }
      return false
    },
    getContext: () => workspaceSnapshot,
  }))
  const close = (id: `file:${string}`) => {
    track('tab.close', { target: tabKind(id, fileByPath), metadata: { dirty: dirty.has(id.slice(5)) } })
    if (dirty.has(id.slice(5)) && !window.confirm(t('wb.discard'))) return
    clearDraft(id.slice(5))
    setDirty((d) => {
      if (!d.has(id.slice(5))) return d
      const n = new Set(d)
      n.delete(id.slice(5))
      return n
    })
    update((l) => {
      const tabs = l.tabs.filter((x) => x !== id)
      const at = l.tabs.indexOf(id)
      const active = l.active === id ? (tabs[Math.min(at, tabs.length - 1)] ?? 'study') : l.active
      return { ...l, tabs, active }
    })
  }
  const markDirty = useCallback((path: string, isDirty: boolean) => {
    setDirty((d) => {
      if (d.has(path) === isDirty) return d
      const n = new Set(d)
      if (isDirty) n.add(path)
      else n.delete(path)
      return n
    })
  }, [])

  const openEntry = (e: ProjectEntry) => {
    if (e.kind === 'dir') return
    if (e.ext === 'pdf' && e.rel === 'paper.pdf') {
      docProps.onSource(`file:${e.rel}`, { page: 1, quote: '', verified: true })
      activate('paper')
      return
    }
    track('file.open', { target: e.rel, metadata: { ext: e.ext, size: e.size ?? null } })
    open(`file:${e.path}`)
  }
  // Human edit of a study field: the researcher's decision, patched into program.json as it is on disk.
  // Only that field's bytes change; entries the tolerant reader set aside are never rewritten.
  const onEdit = async (id: string, fieldId: string, text: string): Promise<boolean> => {
    if (!program) return false
    const action = claimAction('program.edit')
    const path = `${project.dir}/program.json`
    // Read, patch, write only if unchanged since the read: an agent checkpoint (program_io.py) landing in
    // between is patched again rather than overwritten.
    const save = async (): Promise<void> => {
      const raw = await window.humanstudy.project.readText(path)
      let next: string
      try {
        next = patchProgramField(raw, { id, fieldId, value: text })
      } catch (e) {
        if (/is not in program\.json$/.test(e instanceof Error ? e.message : '')) throw new Error(t('study.field_missing', { id, field: fieldId }))
        throw e
      }
      await window.humanstudy.project.writeText(path, next, raw, action)
    }
    try {
      for (let attempt = 0; ; attempt++) {
        try { await save(); break } catch (e) {
          if (attempt < 2 && /changed on disk/.test(e instanceof Error ? e.message : '')) continue
          throw e
        }
      }
      setEditError('')
      setChanged((c) => new Set(c).add(id))
      track('program.edited', { target: id, metadata: { field: fieldId } }, action)
      return true
    } catch (e) {
      setEditError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, '') : String(e))
      return false
    }
  }

  const compare = Boolean(layout.compare && layout.active === 'study')
  const editors = useRef<HTMLDivElement>(null)
  const ratio = layout.ratio ?? 50
  const active = layout.active
  const activeFile = active.startsWith('file:') ? (fileByPath.get(active.slice(5)) ?? null) : null
  const studyId = studies.find((s) => s.id === layout.study)?.id ?? studies[0]?.id ?? ''
  const simStudies = protocolEntry ? simProgram ? [{ id: PROTOCOL_STUDY_ID, title: simProgram.title }] : [] : studies
  const artifactStudy = { id: (protocolEntry ? simProgram?.id : studyId) || undefined,
    revision: (loadedProtocol?.key === protocolKey ? loadedProtocol.revision : undefined) ??
      protocolEntry?.version ?? files.find(f => f.rel === 'program.json')?.version }
  const simStudyId = program ? studyId : PROTOCOL_STUDY_ID
  const workspaceSnapshot = useMemo<WorkspaceSnapshot>(() => {
    const st = studies.find(s => s.id === studyId)
    return { projectDir: project.dir, context: {
      project: project.name,
      programId: program?.id,
      uiLanguage: getLang(),
      ...(st ? { study: { id: st.id, title: st.title, type: st.type } } : {}),
      activeTab: active.startsWith('file:') ? 'file' : active as MainTab,
      visibleViews: compare ? ['study', 'paper'] : [active.startsWith('file:') ? 'file' : active],
      openTabs: ['study', 'paper', ...(simProgram ? ['simulation'] : []), ...layout.tabs.map(tab => fileByPath.get(tab.slice(5))?.rel).filter((p): p is string => Boolean(p))],
      ...(activeFile ? { file: { path: activeFile.rel, ext: activeFile.ext, unsaved: dirty.has(activeFile.path) } } : {}),
      ...(active === 'paper' || compare ? { source: sourceFocus(sourceFile, source, sourcePage) } : {}),
    } }
  }, [project.dir, project.name, program?.id, simProgram, studies, studyId, active, activeFile, layout.tabs, fileByPath, dirty, source, sourceFile, sourcePage, compare])
  useEffect(() => { onWorkspaceChange?.(workspaceSnapshot) }, [workspaceSnapshot, onWorkspaceChange])
  // The Study document is rebuilt when its tab is shown again; put the reader back where they were.
  const studyHost = useRef<HTMLDivElement>(null)
  const showingStudy = active === 'study' && Boolean(program)
  useLayoutEffect(() => {
    if (!showingStudy) return
    const el = studyHost.current?.querySelector<HTMLElement>('[data-study-scroll]')
    const top = position.current.study
    if (el && top) el.scrollTop = top
  }, [showingStudy, project.dir])
  // Esc leaves Compare, as its "Back to the study" does, unless a field, menu or dialog has it.
  useEffect(() => {
    if (!compare) return
    const keys = (e: KeyboardEvent) => {
      if (e.key !== 'Escape' || e.defaultPrevented || e.isComposing) return
      const target = e.target as HTMLElement | null
      if (target?.closest('input, textarea, select, [contenteditable="true"], [role="dialog"], [role="menu"]')) return
      // A dialog, menu, list or expanded citation closes first; Compare waits for the next Esc.
      if (document.querySelector('[role="dialog"], [role="menu"], [role="listbox"], [aria-expanded="true"]')) return
      update((l) => ({ ...l, compare: false }))
    }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  }, [compare, update])
  const label = (tb: `file:${string}`) => tb.split(/[\\/]/).pop()!
  const tabBtn = (id: MainTab, text: string) => (
    <div role="tab" aria-selected={active === id} className={`wb-tab main ${active === id ? 'active' : ''}`}>
      <button className="wb-tab-label" onClick={() => {
        if (id === 'paper' && (source?.file || source?.sourceId) && sourceFile?.path !== project.pdf?.path) {
          // Back to the paper itself, on the page it was left at; not a citation click.
          const saved = position.current.paper
          rememberHere()
          onRestoreSource?.({ page: saved && saved.path === project.pdf?.path ? saved.page : 1, verified: true })
        }
        activate(id)
      }}>

        {text}
      </button>
    </div>
  )

  return (
    <section className="wb">
      <nav className="wb-tabs" aria-label={t('wb.tabs_aria')}>
        <button className={`wb-explorer-toggle ${layout.files ? 'on' : ''}`} aria-pressed={layout.files} aria-label={t('wb.files')} title={t('wb.files_hint')} onClick={toggleFiles}>
          <svg viewBox="0 0 16 16" width="13" height="13" aria-hidden>
            <path d="M2 4.5c0-.8.7-1.5 1.5-1.5h3l1.5 1.5h4.5c.8 0 1.5.7 1.5 1.5v5.5c0 .8-.7 1.5-1.5 1.5h-9c-.8 0-1.5-.7-1.5-1.5z" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinejoin="round" />
          </svg>
        </button>
        <div className="wb-tablist" role="tablist">
          {tabBtn('study', t('wb.study'))}
          {tabBtn('paper', t('wb.paper'))}
          {simProgram && tabBtn('simulation', t('sec.simulation'))}
          {layout.tabs.map((tb) => {
            const isDirty = dirty.has(tb.slice(5))
            return (
              <div key={tb} role="tab" aria-selected={active === tb} className={`wb-tab ${active === tb ? 'active' : ''}`} title={tb.slice(5)}>
                <button className="wb-tab-label" onClick={() => activate(tb)} onAuxClick={(e) => e.button === 1 && close(tb)}>
                  {label(tb)}
                </button>
                {isDirty ? (
                  <button className="wb-tab-close dirty" aria-label={t('wb.unsaved_close')} onClick={() => close(tb)}>
                    ●
                  </button>
                ) : (
                  <button className="wb-tab-close" aria-label={t('wb.close_named', { name: label(tb) })} onClick={() => close(tb)}>
                    ×
                  </button>
                )}
              </div>
            )
          })}
        </div>
        <button className="wb-compare" aria-pressed={compare} disabled={!program && !protocolEntry} onClick={() => {
          track('source.compare', { metadata: { open: !compare } })
          if (!compare) rememberHere()
          update(l => ({ ...l, active: 'study', compare: !compare }))
        }}>{t('wb.compare')}</button>
        <button className="ghost fold" aria-label={t('wb.fold')} title={t('wb.fold')} onClick={onFold}>
          ‹
        </button>
      </nav>
      <div className="wb-body">
        {layout.files && <Explorer tree={project.tree} name={project.name} activePath={activeFile?.path ?? null} dirty={dirty} onOpen={openEntry} />}
        <div className={`wb-editors${compare ? " comparing" : ""}`} ref={editors}>
        <div className="wb-content" hidden={active === "paper"} style={compare ? { flex: `0 0 ${ratio}%` } : undefined}>
          {active === 'simulation' && simProgram && (
            <SimulationPanel
              project={project}
              program={simProgram}
              studyId={simStudyId}
              artifactStudy={artifactStudy}
              studies={simStudies.map(st => ({ id: st.id, title: st.title }))}
              onStudy={(id) => update((l) => ({ ...l, study: id }))}
              model={model}
              assistantModel={assistantModel}
              agentBusy={agentBusy}
              agentThreadId={agentThreadId}
              agentTurnKey={agentTurnKey}
              agentActivity={agentActivity}
              canRun={canRun}
              modelAccess={modelAccess}
              onRun={async (perCondition, route, conditions, tokenBudget, who) => {
                if (!canRun) return   // signed out: the tab says "Sign in to run"; nothing is sent
                const study = simStudies.find(st => st.id === simStudyId)?.title ?? simStudyId
                const request = t('sim.request', { study, n: perCondition, model: model || 'selected in the app' })
                try {
                  onRunSimulation?.(await approveSimulation(project.dir, simProgram, simStudyId, request, { perCondition, model, route, conditions, tokenBudget }, who))
                } catch (e) {
                  setEditError(e instanceof Error ? e.message : String(e))
                  throw e
                }
              }}
              onBuild={() => onSendAgent?.(t('sim.build_prompt', { studyId: simStudyId }))}
              onStop={(runs, ownTurn) => {
                if (ownTurn) onStopAgent?.()
                // The run itself is a background process; simkit ends it after the participants in flight.
                const live = runs.length ? runs : [project.tree.length ? findRunning(project.tree) : null].filter((p): p is string => Boolean(p))
                const action = claimAction('simulation.stop')
                for (const dir of live) void window.humanstudy.project.writeText(`${dir}/STOP`, 'Stopped by the researcher\n', undefined, action).catch(() => undefined)
              }}
              onAsk={(draft) => docProps.onPrefill?.(draft)}
              onOpenFile={(path) => { const e = fileByPath.get(path); if (e) openEntry(e) }}
            />
          )}
          {active === 'simulation' && simProgram && editError && <div className="part error edit-error">{editError}</div>}
          {active === 'study' &&
            (protocolEntry ? (
              <div className="wb-protocol-host">
                {building && build && <BuildProgress build={build} waiting={agentWaiting} />}
                {buildFailed && <div className="part error edit-error" role="alert">{buildFailed} <button className="link" onClick={retryBuild}>{t('build.retry')}</button></div>}
                {error && <p className="part error" role="alert">Research notes cannot be displayed: {error}. Showing the experiment file below.</p>}
                {!building && problems.length > 0 && <p className="muted small program-notice" role="status" title={problems.join('\n')}>
                  {t('study.problems', { n: problems.length })} · <button className="link" onClick={fixProgram}>{t('study.fix')}</button>
                </p>}
                {project.previewPreparation && <p className="muted small program-notice" role="status">
                  {t(project.previewPreparation === 'preparing' ? 'protocol.preview_preparing' : 'protocol.preview_failed')}
                </p>}
                {protocolText || showResearchDespiteReadError ? <ProtocolStudy key={project.dir} previewRequest={previewRequest?.dir === project.dir ? previewRequest.token : 0} text={protocolText ?? ''} program={researchProgram} problems={problems} preview={project.previewPreparation === 'preparing' ? undefined : files.find(f => f.rel === 'artifacts/preview.html')}
                  preparingPreview={project.previewPreparation === 'preparing'}
                  onAsk={docProps.onPrefill}
                  onAttach={onAttachToChat}
                  onSource={ref => { rememberHere(); docProps.onSource('protocol', ref); update(l => ({ ...l, active: 'study', compare: true })) }} />
                  : <div className="empty-state">{loadedProtocol?.key === protocolKey && loadedProtocol.error ? loadedProtocol.error : t('protocol.loading')}</div>}
              </div>
            ) : program ? (
              <div className="wb-study-host" ref={studyHost} onScrollCapture={(e) => {
                const el = e.target as HTMLElement
                if (el.dataset?.studyScroll !== undefined) storePosition({ study: el.scrollTop })
              }}>
                {building && build && <BuildProgress build={build} waiting={agentWaiting} />}
                {buildFailed && <div className="part error edit-error" role="alert">{buildFailed} <button className="link" onClick={retryBuild}>{t('build.retry')}</button></div>}
                <StudyView
                  view="study"
                  program={program}
                  studyId={studyId}
                  onStudy={(id) => update((l) => ({ ...l, study: id }))}
                  support={compare ? support : null}
                  onClearSupport={() => { window.getSelection()?.removeAllRanges(); setPassage(null) }}
                  quoteStatus={quoteStatus}
                  reviewSource={reviewSource}
                  onClearSelection={onClearSelection}
                  onAskSelection={onAskSelection}
                  editError={editError}
                  problems={building ? [] : problems}
                  onFix={fixProgram}
                  changedIds={changed}
                  onEdit={onEdit}
                  {...docProps}
                  onSource={(id, ref) => {
                    rememberHere()
                    docProps.onSource(id, ref)
                    update(l => ({ ...l, active: 'study', compare: true }))
                  }}
                />
              </div>
            ) : (
              building && build ? (
                <div className="empty-state">
                  <h2>{t('build.title')}</h2>
                  <BuildProgress build={build} full waiting={agentWaiting} />
                </div>
              )
              : buildFailed ? (
                <Empty title={t('build.failed_title')} body={buildFailed}>
                  <button className="link" onClick={retryBuild}>{t('build.retry')}</button>
                </Empty>
              ) : (
                <Empty title={error ? t('study.unreadable') : t('study.empty_title')} body={error ?? (paperOnly ? t('study.paper_no_study') : t('study.empty_body'))}>
                  {paperOnly && <button className="link" onClick={retryBuild}>{t('study.build_from_paper')}</button>}
                  {error && onFixProgram && <button className="link" onClick={fixProgram}>{t('study.fix')}</button>}
                </Empty>
              )
            ))}
          {activeFile?.ext === 'pdf' && activeFile.url ? (
            <SourceDrawer key={activeFile.path} pdf={activeFile as import('../../preload/types').ProjectFile} source={DEFAULT_SOURCE}
              onClose={() => close(`file:${activeFile.path}`)}
              onAskPassage={sel => docProps.onPrefill?.(`${activeFile.rel}\n${t('paper.passage_draft', { n: sel.page, q: sel.text })}`)} />
          ) : activeFile && (
            <FileView
              key={activeFile.path}
              file={activeFile}
              study={artifactStudy}
              dir={project.dir}
              version={project}
              onDirty={markDirty}
            />
          )}
          {active.startsWith('file:') && !activeFile && <Empty title={t('wb.removed_title')} body={t('wb.removed_body')} />}
        </div>
        {compare && <div className="wb-separator" role="separator" tabIndex={0} aria-label={t('wb.resize_compare')}
          aria-orientation="vertical" aria-valuemin={25} aria-valuemax={75} aria-valuenow={Math.round(ratio)}
          onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId) }}
          onPointerMove={e => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId) || !editors.current) return
            const rect = editors.current.getBoundingClientRect()
            const value = Math.min(75, Math.max(25, 100 * (e.clientX - rect.left) / rect.width))
            setLayout(l => ({ ...l, ratio: value }))
          }}
          onPointerUp={e => { e.currentTarget.releasePointerCapture(e.pointerId); update(l => ({ ...l })); track('source.compare_resized', { metadata: { ratio } }) }}
          onDoubleClick={() => update(l => ({ ...l, ratio: 50 }))}
          onKeyDown={e => {
            const value = e.key === 'ArrowLeft' ? ratio - 5 : e.key === 'ArrowRight' ? ratio + 5 : e.key === 'Home' ? 25 : e.key === 'End' ? 75 : null
            if (value === null) return
            e.preventDefault(); update(l => ({ ...l, ratio: Math.min(75, Math.max(25, value)) }))
          }} />}
          {paperSeen && (
            <div className="wb-paper" hidden={active !== 'paper' && !compare}>
              {sourceFile && sourceFile.ext !== 'pdf' && 'rel' in sourceFile
                ? <FileView key={sourceFile.path} file={sourceFile} study={artifactStudy} active={active === 'paper' || compare} dir={project.dir} version={project.tree} onDirty={markDirty} />
                : <SourceDrawer key={sourcePdf?.path ?? 'no-source'} pdf={sourcePdf} notesPath={notesPath} source={drawerSource ?? startSource} active={active === 'paper' || compare} closeLabel={compare ? t('wb.close_source') : undefined}
                    onClose={() => update(l => ({ ...l, active: 'study', compare: false }))}
                    onPageChange={page => {
                      if (!sourceFile) return
                      setSourcePage({ path: sourceFile.path, page })
                      storePosition({ paper: { path: sourceFile.path, page } })
                    }}
                    onQuote={(ref, result, file) => setQuoteStatus(m => new Map(m).set(citationKey(ref, file), result))}
                    onSelect={setPassage}
                    supportCount={program && passage ? support?.ids.length ?? 0 : null}
                    onAskPassage={sel => docProps.onPrefill?.(`${sourceFile && 'rel' in sourceFile ? sourceFile.rel : sourceFile?.path ?? ''}\n${t('paper.passage_draft', { n: sel.page, q: sel.text })}`)} />}
            </div>
          )}
        </div>

      </div>
    </section>
  )
}

type StudyViewProps = StudyModelProps & {
  editError: string
  problems: string[]
  onFix(): void
}

/** The study model, with the notices about program.json that sit above it. */
function StudyView({ editError, problems, onFix, ...modelProps }: StudyViewProps) {
  const exported = modelProps.program.extensions?.communityExport
  const scope = exported && typeof exported === 'object' && !Array.isArray(exported) ? exported.scope : null
  const programOnly = scope === 'program-only'
  // A shared runnable experiment carries the same withheld-excerpt record as a shared overview.
  const quotes = (programOnly || scope === 'experiment') && exported && typeof exported === 'object' && !Array.isArray(exported) ? exported.withheldEvidenceQuotes : null
  const quoteIds = quotes && typeof quotes === 'object' && !Array.isArray(quotes) && Array.isArray(quotes.ids) ? quotes.ids : []
  return (
    <>
      {(programOnly || quoteIds.length > 0) && <p className="muted small program-notice" role="status">
        {programOnly && t('study.program_only')} {quoteIds.length > 0 && t('study.withheld_quotes', { n: quoteIds.length })}
      </p>}
      {problems.length > 0 && (
        <p className="muted small program-notice" role="status" title={problems.join('\n')}>
          {t('study.problems', { n: problems.length })} · <button className="link" onClick={onFix}>{t('study.fix')}</button>
        </p>
      )}
      {editError && <div className="part error edit-error">{editError}</div>}
      <StudyModel {...modelProps} />
    </>
  )
}

/** The newest run folder whose progress says it is still running (absolute path), for Stop. */
function findRunning(tree: ProjectEntry[]): string | null {
  const sims = tree.find(e => e.rel === 'artifacts')?.children?.find(e => e.rel === 'artifacts/simulations')?.children ?? []
  const runs = sims.filter(e => e.kind === 'dir').sort((a, b) => b.name.localeCompare(a.name))
  return runs.find(r => !r.children?.some(f => f.name === 'results.html' || f.name === 'STOP'))?.path ?? null
}

function fixProgramMessage(problems: string[], error?: string): string {
  const list = problems.length ? problems.slice(0, 30).map((x) => `- ${x}`).join('\n') : `- ${error ?? 'program.json could not be read'}`
  return `program.json has validation problems:\n${list}\n\nPlease fix program.json, then run \`python .opencode/skills/build/check_program.py program.json --complete\` until it prints PASS. Preserve scientific content and source gaps. If this is a paired delivery, also run the existing protocol and delivery checks; a Program check alone does not approve an experiment.`
}

function Empty({ title, body, children }: { title: string; body: string; children?: React.ReactNode }) {
  return (
    <div className="empty-state">
      <h2>{title}</h2>
      <p className="muted">{body}</p>
      {children}
    </div>
  )
}

/** Tab label for research events: the kind and extension, never the file name. */
function tabKind(id: TabId, files: Map<string, ProjectEntry>): string {
  return id.startsWith('file:') ? `file.${files.get(id.slice(5))?.ext ?? ''}` : id
}
