import { simulationModel } from '../shared/simulation-run'
import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { guidePrompts } from './sample-guide-flow'
import type { AccountStatus, ProjectEntry, ProjectSnapshot, Settings, TelemetryStatus, WorkspaceContext } from '../preload/types'
import { Chat, type ChatHandle } from './components/Chat'
import { Workbench, type WorkbenchHandle, type WorkspaceSnapshot } from './components/Workbench'
import { labelItems } from './program/labels'
import type { SourceRef } from './components/SourceDrawer'
import { Home, type HomeHandle } from './components/Home'
import { SettingsDialog, type SettingsSection } from './components/SettingsDialog'
import { useSession } from './useSession'
import { useKernelInstall } from './useKernelInstall'
import { ThreadMenu } from './components/Threads'
import { UpdateNotice, useUpdateStatus } from './components/Updates'
import { SessionDeadline } from './components/SessionDeadline'
import { AgreementDialog } from './components/ResearchData'
import { beginMenuCommand, claimAction, lap, setTelemetryProject, track } from './telemetry'
import { t, useLang } from './i18n'
import { classifyTool, researchActivity, toolSentence } from './toolSentence'
import { onAsk as onArtifactAsk, onOpenSource as onArtifactOpenSource } from './bridge'
import { artifactSourceRef } from './artifact-source'
import { SampleOnboarding, walkthroughSample, type SampleGuideAction } from './components/SampleOnboarding'
import { forget, goBack, remember } from './nav'
import { clearDraftsIn, draftCount, draftsIn, onDraftsChange } from './drafts'
import { WEB_EDITION } from './edition'
import { readPaperHandoff } from '../shared/paper-handoff'
import { browserProject, rememberBrowserProject } from './browser-project'
import { ExportStudyDialog, TransferNotice, transferErrorText } from './components/StudyTransfer'
import { errorText } from './components/SettingsDialog'

const PANES_KEY = 'hs.panes'
type Pane = 'agent' | 'program'
const paneLabel = (p: Pane) => t(p === 'agent' ? 'app.agent' : 'app.workspace')

/** Commands both the keyboard shortcuts and (later) the native menu run. */
export type AppCommand = 'pane.toggle' | 'tab.show' | 'files.toggle' | 'settings.open' | 'project.fromPaper' | 'project.new' | 'project.open' | 'project.close' | 'selection.clear' | 'thread.new' | 'nav.back' | 'tab.close' | 'study.download' | 'study.publish' | 'study.open'
let commandHandler: ((command: AppCommand, arg?: string) => void) | null = null
export function runCommand(command: AppCommand, arg?: string): void {
  commandHandler?.(command, arg)
}

/** Files in sources/ (not the private copies of a published study), for the build request. */
function suppliedFiles(tree: ProjectEntry[]): string[] {
  const out: string[] = []
  const walk = (entries: ProjectEntry[] | undefined) => {
    for (const e of entries ?? []) {
      if (e.kind === 'dir') { if (e.rel !== 'sources/private') walk(e.children) }
      else if (e.rel.startsWith('sources/')) out.push(e.rel)
    }
  }
  walk(tree.find(e => e.rel === 'sources')?.children)
  return out.sort()
}

export default function App() {
  useLang() // re-render the whole tree when the language changes
  const [project, setProject] = useState<ProjectSnapshot | null>(null)
  const [restoreDir, setRestoreDir] = useState(() =>
    WEB_EDITION && !readPaperHandoff(window.location.search) ? browserProject() : null)
  const restoring = useRef(false)
  const [showSampleOnboarding, setShowSampleOnboarding] = useState(false)
  const [selected, setSelected] = useState<string[]>([])
  const [source, setSource] = useState<SourceRef | null>(null)
  const [settings, setSettings] = useState<Settings | null>(null)
  const [settingsOpen, setSettingsOpen] = useState<SettingsSection | null>(null)
  const [account, setAccount] = useState<AccountStatus | null>(null)
  // Three panes, each foldable to a rail; at least one stays open.
  const [open, setOpen] = useState<Record<Pane, boolean>>(() => {
    try {
      const saved = JSON.parse(localStorage.getItem(PANES_KEY) || 'null')
      if (saved && typeof saved.agent === 'boolean') return { agent: saved.agent, program: saved.program !== false }
    } catch {
      /* ignore */
    }
    return { agent: true, program: true }
  })
  const setPane = (pane: Pane, value: boolean) => {
    // durationMs: how long the pane stayed in the state it just left.
    if (open[pane] !== value) track(value ? 'pane.unfold' : 'pane.fold', { target: pane, durationMs: lap(`pane:${pane}`) })
    setOpen((prev) => {
      const next = { ...prev, [pane]: value }
      if (!Object.values(next).some(Boolean)) return prev
      try {
        localStorage.setItem(PANES_KEY, JSON.stringify(next))
      } catch {
        /* ignore */
      }
      return next
    })
  }
  const showSource = (ref: SourceRef) => {
    setSource(ref)
    setPane('program', true)
  }
  const chat = useRef<ChatHandle>(null)
  // The chat pane's width: drag the line between the panes (double-click resets), kept across sessions.
  const workspaceEl = useRef<HTMLElement>(null)
  const [agentWidth, setAgentWidth] = useState(() => {
    const saved = Number(localStorage.getItem(AGENT_WIDTH_KEY))
    return Number.isFinite(saved) && saved >= AGENT_MIN ? saved : AGENT_DEFAULT
  })
  const agentWidthNow = useRef(agentWidth)
  agentWidthNow.current = agentWidth
  // Re-clamp when the window changes size, so a wide saved width never covers the study pane.
  const [, setWorkspaceSize] = useState(0)
  useEffect(() => {
    const el = workspaceEl.current
    if (!el) return
    const observer = new ResizeObserver(() => setWorkspaceSize(el.clientWidth))
    observer.observe(el)
    return () => observer.disconnect()
  }, [project?.dir])
  const clampAgent = (w: number) => Math.round(Math.max(AGENT_MIN, Math.min(w, (workspaceEl.current?.clientWidth ?? 1200) - (open.program ? PROGRAM_MIN : RAIL_WIDTH))))
  const saveAgentWidth = (w: number) => { agentWidthNow.current = w; setAgentWidth(w); localStorage.setItem(AGENT_WIDTH_KEY, String(w)) }
  const home = useRef<HomeHandle>(null)
  const update = useUpdateStatus()
  const workbench = useRef<WorkbenchHandle>(null)
  const workspaceCache = useRef<WorkspaceSnapshot | null>(null)
  const cacheWorkspace = useCallback((snapshot: WorkspaceSnapshot) => { workspaceCache.current = snapshot }, [])
  const sendInWorkspace = (text: string, send: (text: string, workspace?: WorkspaceContext) => void) => {
    const snapshot = workbench.current?.getContext() ?? workspaceCache.current
    const context = snapshot && project && snapshot.projectDir === project.dir ? { ...snapshot.context, panels: { agent: open.agent, workspace: open.program } } : undefined
    send(text, context)
  }
  // Research data agreement: asked the moment the account is signed in (also over Settings, where sign-in
  // happens), per account and agreement version. The agent
  // only starts with hosted access (or the hidden developer key path) and an accepted agreement.
  const [research, setResearch] = useState<TelemetryStatus | null>(null)
  const [reviewing, setReviewing] = useState(false)
  const [devKeys, setDevKeys] = useState(false)
  const [ownKeys, setOwnKeys] = useState(false)
  useEffect(() => {
    window.humanstudy.app.info().then((i) => { setDevKeys(Boolean(i.devKeys)); setOwnKeys(Boolean(i.ownKeys)) }).catch(() => undefined)
  }, [])
  const agreed = Boolean(research?.decided && research.usage && research.content)
  const hasAccess = account?.modelAccess === 'hosted' || (devKeys && account?.modelAccess === 'own-key') || Boolean(account?.ownKey)
  const agentReady = Boolean(hasAccess && agreed)
  const session = useSession(project?.dir ?? null, agentReady)
  // A change of model source (own key <-> hosted, or another provider) applies to new conversations; an empty one
  // is replaced at once, so "start a new conversation" is never a dead end.
  const route = account?.ownKey ? `own:${account.ownKey.provider}` : account?.modelAccess ?? 'none'
  const lastRoute = useRef(route)
  useEffect(() => {
    if (lastRoute.current === route) return
    lastRoute.current = route
    if (session.id && !session.messages.length && !session.busy) session.newThread(true)
  }, [route, session])
  const lastUser = session.messages.filter(m => m.role === 'user').at(-1)
  const agentTurnKey = lastUser ? `${session.threadId ?? session.id ?? ''}:${lastUser.id}` : null
  // Importing a paper authorizes building its study: start as soon as the agent is ready and idle (issue #15).
  const buildPending = Boolean(project?.pdf && project.build?.status === 'pending')
  const { startPaperBuild } = session
  useEffect(() => {
    if (!agentReady || !session.id || session.busy || !buildPending) return
    // Supplied files are read from the project itself, so a retry or another device names them too.
    const materials = suppliedFiles(project?.tree ?? [])
    const prompt = materials.length ? `${t('build.prompt')}\n\n${t('build.prompt_materials', { files: JSON.stringify(materials) })}` : t('build.prompt')
    void startPaperBuild(prompt).catch(() => undefined)
  }, [agentReady, session.id, session.busy, buildPending, startPaperBuild, project?.tree])
  useEffect(() => { setSource(null) }, [project?.dir])
  // What the agent is doing, in the chat's own words, for the Simulation tab's live line.
  const agentActivity = useMemo(() => {
    if (!session.busy) return ''
    if (session.status === 'stalled') return t('activity.stalled')
    const tools = (session.messages.filter(m => m.role === 'assistant').at(-1)?.parts ?? []).filter(p => p.kind === 'tool') as Parameters<typeof researchActivity>[0]
    const last = tools[tools.length - 1]
    const s = last && (last.state === 'pending' || last.state === 'running') ? toolSentence(classifyTool(last, project?.dir)) : researchActivity(tools, project?.dir)
    return t(s.key, s.vars)
  }, [session.busy, session.status, session.messages, project?.dir])
  useEffect(() => {
    if (!account?.signedIn) return setResearch(null)
    window.humanstudy.telemetry
      ?.status()
      .then(setResearch)
      .catch(() => undefined)
  }, [account?.signedIn, account?.email, settingsOpen])
  const consent = account?.signedIn && research && (reviewing || !research.decided) && (
    <AgreementDialog
      onDone={(s) => {
        setResearch(s)
        setReviewing(false)
      }}
    />
  )

  const kernel = useKernelInstall()
  const showTab = (tab: 'study' | 'paper' | 'simulation') => {
    setPane('program', true)
    requestAnimationFrame(() => workbench.current?.showTab(tab))
  }
  const openStudy = () => showTab('study')
  const openFile = (path: string) => {
    setPane('program', true)
    requestAnimationFrame(() => workbench.current?.openFile(path))
  }
  const newThreadRef = useRef(session.newThread)
  newThreadRef.current = session.newThread
  // The native menu's File > New project comes from anywhere; it lands on Home's "From a paper".
  const [wantNew, setWantNew] = useState(false)
  useEffect(() => {
    if (project || !wantNew) return
    setWantNew(false)
    requestAnimationFrame(() => home.current?.fromPaper())
  }, [project, wantNew])

  // Project sync: while a project is brought up to date from the cloud, and when both copies had changed.
  const [syncNotice, setSyncNotice] = useState<{ busy: boolean; title?: string; message: string } | null>(null)
  const load = useCallback(async (dir: string) => {
    const snap = await window.humanstudy.project.read(dir)
    // Only a different project clears the selection. A re-read of the same one (the agent saved a
    // checkpoint, a field was saved) must not close the open item and the field being edited in it.
    const sameProject = state.current.project?.dir === snap.dir
    setProject(snap)
    if (!sameProject) setSelected([])
  }, [])
  const openProject = useCallback(
    async (dir: string) => {
      const started = performance.now()
      const action = claimAction('project.open', true)
      if (state.current.project?.dir !== dir) {
        const previous = state.current.project?.dir
        if (previous) void window.humanstudy.sync?.closed(previous)?.catch(() => undefined)
        // Signed in: a newer cloud revision comes in first when this copy has no unsynced changes; when both changed,
        // the cloud version is kept as a new project. Never fails; offline, the local copy opens.
        const slow = setTimeout(() => setSyncNotice({ busy: true, message: t('sync.updating') }), 700)
        try {
          const r = await window.humanstudy.sync.beforeOpen(dir)
          dir = r.dir
          setSyncNotice(r.copy ? { busy: false, title: t('sync.copy_title'), message: t('sync.copy_made', { device: r.copy.device, name: r.copy.name }) } : null)
        } catch {
          setSyncNotice(null)
        } finally {
          clearTimeout(slow)
        }
      }
      const switched = state.current.project?.dir !== dir
      await load(dir)
      if (WEB_EDITION) rememberBrowserProject(dir)
      await setTelemetryProject(dir)
      track('project.opened', { durationMs: performance.now() - started }, action)
      // Back from a project, once its own places are used up, leads to the project list.
      if (switched) {
        forget('project')
        forget('app')
        forget('library')
        remember('app', () => {
          if (state.current.project?.dir !== dir) return false
          // Kept unsaved edits: this place is still there for the next Back.
          if (!closeProjectRef.current()) return 'keep'
        })
      }
    },
    [load]
  )
  useEffect(() => {
    if (!restoreDir || restoring.current) return
    restoring.current = true
    void window.humanstudy.projects.list().then(projects => {
      if (!projects.some(project => project.dir === restoreDir)) throw new Error()
      return openProject(restoreDir)
    }).catch(() => {
      rememberBrowserProject(null)
    }).finally(() => setRestoreDir(null))
  }, [openProject, restoreDir])
  // Unsaved file edits survive tab switches; leaving the project asks before they are dropped.
  const confirmLeave = (): boolean => {
    const dir = state.current.project?.dir
    if (!dir) return true
    const n = draftsIn(dir).length
    if (n && !window.confirm(t('app.leave_unsaved', { n }))) return false
    clearDraftsIn(dir)
    return true
  }
  const [guideReplay, setGuideReplay] = useState(0)
  const startSampleGuide = () => {
    setSettingsOpen(null)
    openStudy()
    setGuideReplay(value => value + 1)
    setShowSampleOnboarding(true)
  }
  const sampleProgram = useMemo(() => walkthroughSample(project?.program), [project?.program])
  const sampleProject = Boolean(sampleProgram)
  const closeOnboarding = useCallback(() => {
    try { localStorage.setItem('hs.sampleWalkthrough.v2', 'done') } catch { /* ignore */ }
    setShowSampleOnboarding(false)
  }, [])
  useEffect(() => {
    let seen = false
    try { seen = localStorage.getItem('hs.sampleWalkthrough.v2') === 'done' } catch { /* storage may be unavailable */ }
    setShowSampleOnboarding(Boolean(sampleProject && !seen))
  }, [project?.dir, sampleProject])
  const guideAction = (action: SampleGuideAction) => {
    if (action === 'overview') openStudy()
    else if (action === 'source') {
      const evidence = sampleProgram?.evidence.find(item => typeof item.locator.page === 'number' && item.quote)
      if (evidence) {
        setPane('program', true)
        requestAnimationFrame(() => workbench.current?.compareSource({ page: evidence.locator.page ?? 1, quote: evidence.quote, file: evidence.path, sourceId: evidence.sourceId, sourceSha256: evidence.sourceSha256, verified: false }))
      }
      else showTab('paper')
    } else if (action === 'participant') {
      setPane('program', true)
      requestAnimationFrame(() => workbench.current?.showParticipantPreview())
    } else if (action === 'setup' || !agentReady) setPane('agent', true)
    else prefill(guidePrompts[action], true)
  }
  const closeProjectRef = useRef<() => boolean>(() => false)
  const closeProject = (): boolean => {
    if (!confirmLeave()) return false
    track('project.closed')
    const closing = state.current.project?.dir
    if (closing) void window.humanstudy.sync?.closed(closing)?.catch(() => undefined)
    void setTelemetryProject(null)
    setProject(null)
    if (WEB_EDITION) rememberBrowserProject(null)
    forget('project')
    forget('app')
    return true
  }
  closeProjectRef.current = closeProject

  // "Download this study" / "Open a downloaded study" (StudyTransfer.tsx; the work is in main/study-transfer.ts).
  const [exportDir, setExportDir] = useState<string | null>(null)
  const [exportMode, setExportMode] = useState<'copy' | 'share'>('copy')
  const openExport = (dir: string, mode: 'copy' | 'share') => { setExportMode(mode); setExportDir(dir) }
  const [transfer, setTransfer] = useState<{ busy: boolean; title?: string; message: string } | null>(null)
  const openDownloaded = async (path?: string) => {
    let file = path
    try {
      file = file ?? (await window.humanstudy.projects.pickStudy()) ?? undefined
    } catch (e) {
      return setTransfer({ busy: false, title: t('transfer.err_title'), message: errorText(e, t('transfer.err_title')) })
    }
    if (!file) return
    // The study opens as a new project in place of the one open now: unsaved edits there are asked about first.
    if (state.current.project && !confirmLeave()) return
    setTransfer({ busy: true, message: t('transfer.opening') })
    try {
      const r = await window.humanstudy.projects.importStudy(file)
      if (!r.ok) return setTransfer({ busy: false, title: t('transfer.err_title'), message: transferErrorText(r, 'import') })
      setTransfer(null)
      await openProject(r.dir)
    } catch (e) {
      setTransfer({ busy: false, title: t('transfer.err_title'), message: errorText(e, t('transfer.err_title')) })
    }
  }
  const openDownloadedRef = useRef(openDownloaded)
  openDownloadedRef.current = openDownloaded
  // Closing the window or quitting asks while any draft exists (main/index.ts shows the dialog).
  useEffect(() => {
    const sync = () => window.humanstudy.app.setUnsaved(draftCount() ? { message: t('app.quit_unsaved'), detail: t('app.quit_unsaved_detail'), discard: t('app.discard_close'), cancel: t('app.cancel') } : null)
    sync()
    return onDraftsChange(sync)
  }, [])

  useEffect(() => {
    window.humanstudy.settings.get().then(setSettings).catch(() => undefined)
  }, [])
  const refreshAccount = useCallback(() => {
    window.humanstudy.account.status().then(setAccount).catch(() => undefined)
  }, [])
  useEffect(refreshAccount, [refreshAccount])
  useEffect(() => window.humanstudy.account.onChanged(setAccount), [])

  // The explicit theme choice wins over the OS preference; 'system' defers to prefers-color-scheme.
  useEffect(() => {
    if (settings) document.documentElement.dataset.theme = settings.theme
  }, [settings])

  const updateSettings = useCallback((patch: Partial<Settings>) => {
    track('settings.changed', { metadata: { names: Object.keys(patch) } })
    if (typeof patch.model === 'string') track('model.change', { target: patch.model })
    setSettings((prev) => (prev ? { ...prev, ...patch } : prev))
    window.humanstudy.settings
      .set(patch)
      .then(setSettings)
      .catch(() => undefined)
  }, [])
  const closeSettings = useCallback(() => {
    setSettingsOpen(null)
    refreshAccount() // a saved or removed own key changes model access too
  }, [refreshAccount])

  const watchedProject = project?.dir
  const preparingPreview = project?.previewPreparation === 'preparing'
  const refreshProject = useCallback((dir: string, background = true) => {
    void window.humanstudy.project.read(dir, background)
      .then(snap => setProject(prev => prev?.dir === snap.dir && JSON.stringify(prev) !== JSON.stringify(snap) ? snap : prev))
      .catch(() => undefined)
  }, [])
  useEffect(() => {
    if (!watchedProject) return
    const off = window.humanstudy.project.onChanged((dir) => {
      if (dir === watchedProject) refreshProject(dir)
    })
    // The job may finish before the first snapshot has reached the renderer.
    if (preparingPreview) refreshProject(watchedProject)
    return off
  }, [watchedProject, preparingPreview, refreshProject])
  // The folder watcher can miss a replaced file (on Windows a rename-replace or an editor's temporary
  // file may report only the other name). Re-read when the window regains focus or a tab is switched:
  // a changed version stamp reloads the source; an unchanged project keeps its state and selection.
  const lastCheck = useRef(0)
  const recheck = useCallback(() => {
    const dir = project?.dir
    if (!dir || Date.now() - lastCheck.current < 800) return
    lastCheck.current = Date.now()
    refreshProject(dir, false)
  }, [project?.dir, refreshProject])
  useEffect(() => {
    const visible = () => {
      if (document.visibilityState === 'visible') recheck()
    }
    window.addEventListener('focus', recheck)
    document.addEventListener('visibilitychange', visible)
    return () => {
      window.removeEventListener('focus', recheck)
      document.removeEventListener('visibilitychange', visible)
    }
  }, [recheck])

  const openSettings = (section: SettingsSection) => {
    track('settings.opened', { target: section })
    setSettingsOpen(section)
  }
  // A click selects one item (and opens its details); Shift-click adds or removes it, so several
  // items can be picked and asked about together (web build-preview study model).
  const pick = (id: string, extend: boolean) => {
    track('program.item_pick', { target: id, metadata: { extend } })
    setSelected((s) => (extend ? (s.includes(id) ? s.filter((x) => x !== id) : [...s, id]) : [id]))
  }
  const firstSelection = useRef(true)
  useEffect(() => {
    if (firstSelection.current) {
      firstSelection.current = false
      return
    }
    track('selection.change', { metadata: { ids: selected.slice(0, 50), count: selected.length } })
  }, [selected])
  const selectedItems = useMemo(() => labelItems(project?.program, selected), [project?.program, selected])
  const askSelection = () => {
    track('program.ask_selection', { metadata: { count: selected.length } })
    setPane('agent', true)
    chat.current?.focus()
  }
  const prefill = (text: string, append = false) => {
    setPane('agent', true)
    requestAnimationFrame(() => chat.current?.prefill(text, append))
  }

  // Artifact views (bridge.ts): a click on a cited mark opens the paper there; "ask" prefills the chat.
  const bridgeState = useRef({ program: project?.program as unknown, showSource, prefill })
  bridgeState.current = { program: project?.program, showSource, prefill }
  useEffect(() => {
    const offOpen = onArtifactOpenSource((req) => {
      const st = bridgeState.current
      track('artifact.source_click', { target: req.programId ?? '', metadata: { page: req.page ?? null } })
      st.showSource(artifactSourceRef(st.program, req))
      // The split view belongs to the Study tab; from an artifact tab the paper opens as its own tab.
      workbench.current?.showTab('paper')
    })
    const offAsk = onArtifactAsk(({ text }) => {
      track('artifact.ask')
      bridgeState.current.prefill(text)
    })
    return () => {
      offOpen()
      offAsk()
    }
  }, [])

  // Commands: shortcuts below and the native menu both go through runCommand.
  const state = useRef({ project, open, settingsOpen })
  state.current = { project, open, settingsOpen }
  useEffect(() => {
    commandHandler = (command, arg) => {
      const st = state.current
      if (command === 'settings.open') return openSettings((arg as SettingsSection) || 'general')
      if (command === 'project.fromPaper') return st.project ? undefined : home.current?.fromPaper()
      if (command === 'project.new') {
        if (st.project && !closeProject()) return
        return setWantNew(true)
      }
      if (command === 'project.open') return void window.humanstudy.project.open().then((dir) => { if (dir && (dir === state.current.project?.dir || confirmLeave())) void openProject(dir) })
      if (command === 'thread.new') return st.project ? newThreadRef.current() : undefined
      if (command === 'selection.clear') return setSelected((s) => (s.length ? [] : s))
      // Back never acts behind a dialog (Settings or consent).
      if (command === 'nav.back') return void (st.settingsOpen || document.querySelector('[aria-modal="true"]') ? undefined : goBack())
      if (command === 'project.close') return void (st.project && closeProject())
      if (command === 'tab.close') return void (st.project && workbench.current?.closeTab() ? undefined : window.close())
      if (command === 'pane.toggle' && st.project && (arg === 'agent' || arg === 'program')) setPane(arg, !st.open[arg])
      if (command === 'tab.show' && st.project && (arg === 'study' || arg === 'paper')) showTab(arg)
      if (command === 'files.toggle' && st.project) workbench.current?.toggleFiles()
      if (command === 'study.open') return void openDownloadedRef.current()
      if (command === 'study.download' || command === 'study.publish')
        return st.project ? openExport(st.project.dir, command === 'study.publish' ? 'share' : 'copy') : setTransfer({ busy: false, message: t('transfer.pick_project') })
    }
    return () => {
      commandHandler = null
    }
  })
  useEffect(
    () =>
      window.humanstudy.menu.onCommand((c) => {
        beginMenuCommand(`menu:${c.command}${c.arg ? '.' + c.arg : ''}`, Boolean(c.accelerator))
        if (c.command === 'newProject') runCommand('project.new')
        else if (c.command === 'openFolder') runCommand('project.open')
        else if (c.command === 'pane') {
          if (c.arg === 'agent') runCommand('pane.toggle', 'agent')
          else if (c.arg === 'files') runCommand('files.toggle')
          else runCommand('tab.show', c.arg)
        }
        else if (c.command === 'settings') runCommand('settings.open', c.arg === 'help' ? 'help' : 'general')
        else if (c.command === 'back') runCommand('nav.back')
        else if (c.command === 'projects') runCommand('project.close')
        else if (c.command === 'closeTab') runCommand('tab.close')
        else if (c.command === 'downloadStudy') runCommand('study.download')
        else if (c.command === 'publishStudy') runCommand('study.publish')
        else if (c.command === 'openStudy') runCommand('study.open')
      }),
    [],
  )
  useEffect(() => {
    const keys = (e: KeyboardEvent) => {
      if((e.target as HTMLElement)?.closest?.('.native-terminal'))return
      if (e.isComposing) return
      if ((e.metaKey || e.ctrlKey) && e.shiftKey && !e.altKey && e.key.toLowerCase() === 't') {
        e.preventDefault()
        return runCommand('thread.new')
      }
      if (e.key === 'Escape') {
        if (!state.current.settingsOpen) runCommand('selection.clear')
        return
      }
      if (!(e.metaKey || e.ctrlKey) || e.altKey || e.shiftKey) return
      if (e.key === '[') {
        e.preventDefault()
        return runCommand('nav.back')
      }
      const tabs: Record<string, string> = { '2': 'study', '3': 'paper' }
      if (e.key === '1') {
        e.preventDefault()
        runCommand('pane.toggle', 'agent')
      } else if (tabs[e.key]) {
        e.preventDefault()
        runCommand('tab.show', tabs[e.key])
      } else if (e.key.toLowerCase() === 'b') {
        e.preventDefault()
        runCommand('files.toggle')
      } else if (e.key === ',') {
        e.preventDefault()
        runCommand('settings.open', 'general')
      } else if (e.key.toLowerCase() === 'n' && !state.current.project) {
        e.preventDefault()
        runCommand('project.fromPaper')
      }
    }
    // The mouse back button (Chromium reports it as button 3 on every platform).
    const mouse = (e: MouseEvent) => {
      if (e.button !== 3) return
      e.preventDefault()
      runCommand('nav.back')
    }
    window.addEventListener('keydown', keys)
    window.addEventListener('mouseup', mouse)
    return () => {
      window.removeEventListener('keydown', keys)
      window.removeEventListener('mouseup', mouse)
    }
  }, [])

  const dialog = settingsOpen && (
    <SettingsDialog
      initialSection={settingsOpen}
      settings={settings}
      onChange={updateSettings}
      account={account}
      onAccount={setAccount}
      onClose={closeSettings}
      devKeys={devKeys}
      ownKeys={ownKeys}
      onReviewAgreement={() => {
        setSettingsOpen(null)
        setReviewing(true)
      }}
    />
  )

  // Hand a request to the agent: sent when a conversation can take it, otherwise left in the composer to send.
  const askAgent = (text: string) => {
    if (session.id && agentReady && !session.stopping) {
      setPane('agent', true)
      sendInWorkspace(text, session.busy ? session.enqueue : session.send)
    } else prefill(text, true)
  }

  const transferDialogs = (
    <>
      {exportDir && <ExportStudyDialog key={exportDir + exportMode} dir={exportDir} initialMode={exportMode} onClose={() => setExportDir(null)}
        onAskAgent={project && project.dir === exportDir ? askAgent : undefined} />}
      {transfer && <TransferNotice {...transfer} onClose={() => setTransfer(null)} />}
      {syncNotice && <TransferNotice {...syncNotice} onClose={() => setSyncNotice(null)} />}
    </>
  )

  if (restoreDir && !project) return <div className="empty-state" role="status">{t('app.loading_project')}</div>

  if (!project)
    return (
      <div className="app">
        <Home
          ref={home}
          onOpen={(dir) => { void openProject(dir) }}
          onSettings={() => openSettings('general')}
          account={account}
          onAccount={() => openSettings('account')}
          kernel={kernel}
          onDownload={(dir) => openExport(dir, 'copy')}
          onOpenDownloaded={(path) => void openDownloaded(path)}
        />
        {dialog}
        {transferDialogs}
        {consent}
        <UpdateNotice />
        <SessionDeadline />
      </div>
    )

  return (
    <div className="app">
      <header className="titlebar">
        <div className="brand" title={update ? `v${update.version}` : undefined}>
          <span className="brand-mark" aria-hidden />
          <button className="brand-home" onClick={closeProject} title={t('app.back_hint')}>HumanStudy Hub</button>
          <span className="crumb">/ {project.name}</span>
        </div>
        <div className="titlebar-actions">
          {sampleProject && <button className="ghost" onClick={startSampleGuide}>Sample guide</button>}
          <button className="ghost" onClick={() => openExport(project.dir, 'share')} title={t('app.publish_hint')}>{t('app.publish')}</button>
          <button className="ghost" onClick={closeProject} title={t('app.back_hint')}>
            {t('app.projects')}
          </button>
          <button className="ghost icon" onClick={() => openSettings('general')} aria-label={t('app.settings')} title={t('app.settings')}>
            <svg viewBox="0 0 20 20" width="16" height="16" aria-hidden>
              <path
                d="M8.4 2.5h3.2l.5 2.1 1.4.8 2-.7 1.6 2.8-1.5 1.5v1.6l1.5 1.5-1.6 2.8-2-.7-1.4.8-.5 2.1H8.4l-.5-2.1-1.4-.8-2 .7-1.6-2.8L4.4 11V9.4L2.9 7.9l1.6-2.8 2 .7 1.4-.8z"
                fill="none"
                stroke="currentColor"
                strokeWidth="1.3"
                strokeLinejoin="round"
              />
              <circle cx="10" cy="10.2" r="2.3" fill="none" stroke="currentColor" strokeWidth="1.3" />
            </svg>
          </button>
        </div>
      </header>

      {sampleProject && showSampleOnboarding && <SampleOnboarding suspended={Boolean(consent || settingsOpen)} key={project.dir + ':' + guideReplay} conversation={{ messages: session.messages, threadId: session.threadId ?? session.id, stopping: session.stopping, busy: session.busy || session.stopping || session.waitingForPermission || session.waitingForQuestion, error: session.error }} agentReady={agentReady} onClose={closeOnboarding} onAction={guideAction} />}
      <main className="workspace" ref={workspaceEl}>
        <section className={`pane agent ${open.agent ? '' : 'folded'}`} aria-label={paneLabel('agent')}
          style={open.agent ? { flex: `0 0 ${clampAgent(agentWidth)}px` } : undefined}>
          {open.agent ? (
            <>
              <PaneHead title={paneLabel('agent')} onFold={() => setPane('agent', false)}>
                <ThreadMenu session={session} />
              </PaneHead>
              <Chat
                ref={chat}
                devModels={devKeys}
                ownKey={account?.ownKey}
                session={{ ...session, send: text => sendInWorkspace(text, session.send), enqueue: text => sendInWorkspace(text, session.enqueue), interruptAndSend: text => sendInWorkspace(text, session.interruptAndSend) }}
                selected={selectedItems}
                onClearSelection={() => setSelected([])}
                account={account}
                onSettings={openSettings}
                agreement={account?.signedIn && research ? (agreed ? 'accepted' : 'needed') : 'accepted'}
                onReview={() => setReviewing(true)}
                projectDir={project.dir}
                tree={project.tree}
                model={settings?.model ?? ''}
                busyEnter={settings?.busyEnter ?? 'queue'}
                onModel={(model) => updateSettings({ model })}
                kernel={kernel}
                onOpenStudy={openStudy}
                onOpenFile={openFile}
                build={project.build}
                program={project.program}
              />
            </>
          ) : (
            <Rail label={paneLabel('agent')} onOpen={() => setPane('agent', true)} />
          )}
        </section>
        {open.agent && open.program && <div className="wb-separator pane-separator" role="separator" tabIndex={0} aria-label={t('app.resize_agent')}
          aria-orientation="vertical" aria-valuemin={AGENT_MIN} aria-valuenow={clampAgent(agentWidth)}
          onPointerDown={e => { e.preventDefault(); e.currentTarget.setPointerCapture(e.pointerId) }}
          onPointerMove={e => {
            if (!e.currentTarget.hasPointerCapture(e.pointerId) || !workspaceEl.current) return
            const w = clampAgent(e.clientX - workspaceEl.current.getBoundingClientRect().left)
            agentWidthNow.current = w
            setAgentWidth(w)
          }}
          onPointerUp={e => { e.currentTarget.releasePointerCapture(e.pointerId); const w = clampAgent(agentWidthNow.current); saveAgentWidth(w); track('pane.agent_resized', { metadata: { width: w } }) }}
          onDoubleClick={() => saveAgentWidth(AGENT_DEFAULT)}
          onKeyDown={e => {
            const w = clampAgent(agentWidth)
            const next = e.key === 'ArrowLeft' ? w - 40 : e.key === 'ArrowRight' ? w + 40 : e.key === 'Home' ? AGENT_MIN : null
            if (next === null) return
            e.preventDefault(); saveAgentWidth(clampAgent(next))
          }} />}
        <section className={`pane program ${open.program ? '' : 'folded'}`} aria-label={paneLabel('program')}>
          {open.program ? (
            <Workbench
              modelAccess={account?.modelAccess}
              ref={workbench}
              onRestoreSource={setSource}
              project={project}
              source={source}
              onWorkspaceChange={cacheWorkspace}
              onRecheck={recheck}
              onRunSimulation={approval => sendInWorkspace(approval, session.busy ? session.enqueue : session.send)}
              // Simulations use hosted access (or the developer key), never the researcher's own assistant key.
              canRun={Boolean(hasAccess && (account?.modelAccess === 'hosted' || (devKeys && account?.modelAccess === 'own-key')))}
              onSendAgent={text => sendInWorkspace(text, session.busy ? session.enqueue : session.send)}
              onStopAgent={() => void session.abort()}
              assistantModel={settings?.model ?? ''}
              model={simulationModel(settings?.model ?? '', account?.modelAccess === 'hosted' ? account.models : undefined)}
              agentBusy={session.busy}
              // Only the conversation that runs the build can make it wait (another open thread may have its own question).
              agentWaiting={Boolean(session.id && session.id === project?.build?.sessionId && (session.waitingForQuestion || session.waitingForPermission))}
              agentThreadId={session.threadId ?? session.id ?? ''}
              agentTurnKey={agentTurnKey}
              agentActivity={agentActivity}
              selectedIds={selected}
              onClearSelection={() => setSelected([])}
              onAskSelection={askSelection}
              onPrefill={prefill}
              onAttachToChat={(files, draft, action) => { setPane('agent', true); requestAnimationFrame(() => chat.current?.attach(files, draft, action)) }}
              onFixProgram={text => { track('program.fix_requested'); prefill(text) }}
              onPick={pick}
              onFold={() => setPane('program', false)}
              onSource={(id, ref) => {
                track('citation.click', { target: id, metadata: { page: ref.page ?? null } })
                showSource({ ...ref, page: ref.page ?? 1, nodeId: id })
              }}
              onAsk={(id, fieldId, draft) => {
                track('program.ask', { target: id, metadata: { field: fieldId ?? null } })
                setPane('agent', true)
                requestAnimationFrame(() => chat.current?.ask(id, fieldId, draft))
              }}
            />
          ) : (
            <Rail label={paneLabel('program')} onOpen={() => setPane('program', true)} />
          )}
        </section>
      </main>
      {dialog}
      {transferDialogs}
      {consent}
      <UpdateNotice />
      <SessionDeadline />
    </div>
  )
}

const AGENT_WIDTH_KEY = 'humanstudy.agentWidth'
const AGENT_DEFAULT = 380
const AGENT_MIN = 300
const PROGRAM_MIN = 420
const RAIL_WIDTH = 36

function PaneHead({ title, onFold, children }: { title: string; onFold(): void; children?: ReactNode }) {
  return (
    <header className="pane-head">
      <strong title={title}>{title}</strong>
      {children}
      <button className="ghost fold" aria-label={t('app.fold', { title })} title={t('app.fold_short')} onClick={onFold}>
        ‹
      </button>
    </header>
  )
}

function Rail({ label, onOpen }: { label: string; onOpen(): void }) {
  return (
    <button className="rail" onClick={onOpen} title={t('app.open_pane', { label })}>
      <span>{label}</span>
    </button>
  )
}
