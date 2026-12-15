import type { NativeRequest, NativeSelection } from '../shared/native'
import type { ActionRef } from '../shared/research-operations'
export type { ActionRef }
import type { KernelQuestion, QuestionPart } from '../shared/question'
// Types shared between preload and renderer (the window.humanstudy bridge).
export type KernelEventType = 'identity' | 'text' | 'tool' | 'status' | 'done' | 'error' | 'permission' | 'usage' | 'title' | 'question'

export type PermissionReply = 'once' | 'always' | 'reject'

/** A tool permission the agent is waiting on (opencode `permission.asked`). */
export interface KernelPermission {
  automatic?: boolean
  /** Pass to `kernel.reply`. */
  id: string
  /** What is being asked for: bash | edit | write | webfetch | external_directory | ... */
  type: string
  /** Short human-readable description (command, file path, URL). */
  title?: string
  patterns?: string[]
  metadata?: Record<string, unknown>
  /** Set on the follow-up event once the request was answered (by the user, auto-approval or elsewhere). */
  resolved?: PermissionReply
}

/** Tokens and cost of one finished assistant message. */
export interface KernelUsage {
  input: number
  output: number
  reasoning?: number
  cost?: number
}
export interface KernelEvent {
  sessionId: string
  /** Native ids, when reported by the kernel. */
  toolCallId?: string
  messageId?: string
  type: KernelEventType
  text?: string
  tool?: string
  detail?: string
  /** type 'permission' */
  permission?: KernelPermission
  question?: KernelQuestion
  /** type 'usage' */
  usage?: KernelUsage
  /** type 'tool': the complete tool input, without size-based clipping. */
  input?: unknown
  /** type 'tool', once finished: the complete tool output (or error text). */
  output?: string
}

/** One piece of a thread message; the same shape the agent pane renders. */
export type ThreadPart =
  | QuestionPart
  | { kind: 'text'; text: string }
  | { kind: 'reasoning'; text: string }
  | { kind: 'native'; type: string; data: unknown }
  | { kind: 'tool'; tool: string; detail?: string; state?: string; input?: unknown; output?: string }
  | { kind: 'error'; text: string }
  | {
      automatic?: boolean
      kind: 'permission'
      id: string
      type: string
      title?: string
      patterns?: string[]
      /** Absent while the agent is still waiting for an answer. */
      resolved?: PermissionReply
    }

export interface ThreadMessage {
  nativeId?: string
  id: string
  role: 'user' | 'assistant'
  parts: ThreadPart[]
  /** ISO time the message started. */
  at: string
  workspace?: WorkspaceContext
}

/** UI focus attached to a user turn; it is not a scientific claim or authorization. */
export interface WorkspaceContext {
  project: string
  programId?: string
  study?: { id: string; title: string; type: string }
  visibleViews?: string[]
  activeTab: 'study' | 'paper' | 'simulation' | 'file'
  openTabs: string[]
  file?: { path: string; ext: string; unsaved: boolean }
  source?: { file?: string; sourceId?: string; page?: number; quote?: string; nodeId?: string; unavailable?: boolean; citation?: { page?: number; quote?: string; nodeId?: string } }
  panels?: { agent: boolean; workspace: boolean }
  /** The app's UI language ('en', 'zh-CN'): tools that write pages for the researcher use it (make_preview --lang). */
  uiLanguage?: string
}

export interface ThreadUsage {
  input: number
  output: number
  cost: number
}

/** A conversation with the agent, stored in <project>/.humanstudy/threads/<id>.json. */
export interface Thread {
  archived?: boolean
  nativeSelection?: NativeSelection
  nativeSelectionWarning?: string
  id: string
  title: string
  createdAt: string
  updatedAt: string
  /** Kernel implementation that holds the session ("opencode" | "mock"). */
  kernel: string
  /** The model route this conversation started on ("humanstudy", "own:anthropic", ...); it never changes. */
  route?: string
  /** Live kernel session; send/abort/reply on it with window.humanstudy.kernel. Empty until started. */
  kernelSessionId: string
  messages: ThreadMessage[]
  usage: ThreadUsage
  /** Set when the kernel session was lost and a new one was started; the stored transcript is sent as
   *  context with the next prompt. */
  resumedWithContext?: boolean
  /** Who set the title: the first user message, the kernel, or the user. */
  titleSource?: 'auto' | 'kernel' | 'user'
}

/** Thread without its messages, for the list. */
export interface ThreadSummary {
  id: string
  title: string
  createdAt: string
  updatedAt: string
  messageCount: number
  usage: ThreadUsage
}

export interface ProjectFile {
  name: string
  /** Absolute path on disk. */
  path: string
  /** hsfile:// URL the renderer can load (iframe, img, fetch). */
  url: string
  ext: string
  size?: number
  /** Last modified, ms since the epoch. */
  mtime?: number
  /** Changes whenever the file is rewritten or replaced (shared/file-version.ts). */
  version?: string
  sha256?: string
}

/** One entry of the project file tree (the Program tab). Folders carry children; files carry a url. */
export interface ProjectEntry {
  name: string
  /** Absolute path on disk. */
  path: string
  /** Path relative to the project folder, with forward slashes. */
  rel: string
  kind: 'file' | 'dir'
  ext: string
  url?: string
  size?: number
  /** Last modified, ms since the epoch. */
  mtime?: number
  /** Changes whenever the file is rewritten or replaced (shared/file-version.ts). */
  version?: string
  sha256?: string
  children?: ProjectEntry[]
}

/** One saved version of a file the agent wrote. */
export interface FileVersion {
  id: string
  /** ms since the epoch */
  at: number
  size: number
}

/** Why an automatic paper build stopped; the renderer words it (i18n), the chat has the details. */
export type PaperBuildError = 'closed' | 'interrupted' | 'incomplete' | 'too_large' | 'failed'

/** The automatic first build after a paper import (main/paper-build.ts). */
export interface PaperBuildState {
  status: 'pending' | 'running' | 'complete' | 'error'
  phase: 'reading' | 'writing' | 'checking' | 'packaging'
  error?: PaperBuildError
  /** Fresh paper imports require the research document, protocol and current preview. */
  requiresPairedDelivery?: boolean
  /** The conversation that runs (or ran) the build. */
  sessionId?: string
  /** The program check printed PASS after the last write to program.json. */
  checked?: boolean
  /** SHA-256 of the independently validated program bytes; any later write invalidates it. */
  validationHash?: string
  /** Paired scholarly document and preview bytes; independent of the execution protocol hash. */
  deliveryHash?: string
  /** Draft structure was independently checked; never grants simulation permission. */
  validationRoute?: 'program' | 'protocol'
  /** When the build started (epoch ms), so the Study view can say how long it has run. */
  startedAt?: number
  /** Supplementary files imported with the paper (project-relative, under sources/), read in the same build. */
  materials?: string[]
}

export interface ProjectSnapshot {
  dir: string
  name: string
  program: unknown | null
  programError?: string
  build?: PaperBuildState
  previewPreparation?: 'preparing' | 'failed'
  artifacts: ProjectFile[]
  exports: ProjectFile[]
  pdf: ProjectFile | null
  sourceDigests?: Record<string, string>
  /** Everything in the project folder except app/kernel internals (.humanstudy, .opencode, caches). */
  tree: ProjectEntry[]
}

export interface ProjectSummary {
  dir: string
  /** The folder name, verbatim (renaming changes it). */
  name: string
  /** The paper's title from program.json, when the project has one. */
  title?: string
  /** ISO time of the most recent change to the project folder. */
  updatedAt: string
  hasPaper: boolean
  hasProgram: boolean
  artifactCount: number
}

/** "Download this study": what the one-file copy would hold (study-transfer.ts). Sizes are before compression. */
export interface StudyExportPreview {
  name: string
  /** Study files that are always included (program, protocol, package, results, notes, the paper). */
  study: { files: number; bytes: number }
  hasPaper: boolean
  /** A released (Library) study: its private files are listed but stay on this computer, and the chat history is
   *  never included (it may quote original wording the researcher supplied). */
  released: boolean
  /** The chat history (.humanstudy/threads), included unless the researcher unticks it (a released study: never). */
  conversations: { count: number; files: number; bytes: number }
  /** Files the researcher supplied privately (sources/private/ and the like): included, like every project file,
   *  except in a released study (with every file the original-wording restore could read that the release did not
   *  ship). */
  privateFiles: { path: string; bytes: number }[]
  /** The limits a study file has to stay within (the same ones checked when it is opened). */
  limits: { maxFiles: number; maxTotalBytes: number; maxFileBytes: number }
}
export interface StudyExportOptions {
  /** False leaves the chat history out; everything else in the project is always included. */
  conversations: boolean
}
/** Plain reasons a study file could not be written or opened; the renderer words them (i18n `transfer.err_*`). */
export type StudyTransferErrorCode = 'not-package' | 'newer' | 'damaged' | 'unsafe' | 'too-large' | 'not-project' | 'failed'
export interface StudyTransferFailure { ok: false; code: StudyTransferErrorCode; file?: string; detail?: string }
/** `chatLeftOut`: a released (Library) study, whose chat history never goes in. */
export type StudyExportResult = { ok: true; savedPath: string; bytes: number; files: number; chatLeftOut?: boolean } | StudyTransferFailure
export type StudyImportResult =
  | { ok: true; dir: string; name: string; renamed: boolean; conversations: number; privateFiles: number }
  | StudyTransferFailure

/** Sharing a study (main/share-layers.ts): three layers, unlike "Download this study" (the researcher's own full
 *  copy) and private project sync, which include everything and are not sharing. */
export type ShareLayer = 'overview' | 'experiment'
export interface ShareLayerState {
  available: boolean
  /** Why it is unavailable: no protocol, not Validated and checks not passed, changed after download from the
   *  library, the research runtime is missing, or the exporter's own plain reason (`blocked`, see `reason`). */
  code?: 'not-validated' | 'no-protocol' | 'changed-published' | 'blocked' | 'runtime'
  reason?: string
  /** The exact public file list of this layer (without results). */
  files: string[]
  /** Evidence excerpts withheld and marked "Get from source". */
  withheld?: number
  /** Sources the receiver gets restricted wording from (URL or DOI plus hash). */
  getFromSource?: number
  /** Layer 2: Validated in the library, or its checks passed on this computer. */
  validated?: 'library' | 'checks'
}
/** Layer 3: one of the researcher's own results or materials (artifacts/), shared only when ticked. */
export interface ShareResultItem { id: string; kind: 'trial' | 'material'; files: string[]; bytes: number; blocked?: string }
export interface SharePreview { overview: ShareLayerState; experiment: ShareLayerState; results: ShareResultItem[] }
export interface ShareOptions { layer: ShareLayer; results: string[] }
export type ShareResult = { ok: true; savedPath: string; bytes: number; files: number } | { ok: false; code: 'not-project' | 'runtime' | 'failed'; detail?: string }
/** "Publish to community" (main/community-publish.ts). The ZIP is built once when the confirmation opens; exactly
 *  those bytes are uploaded after the user confirms them. Submitting opens a public GitHub pull request. */
export type PublishFailureCode =
  | 'not-project' | 'runtime' | 'failed' | 'not-signed-in' | 'not-reviewed' | 'no-name' | 'no-paper' | 'too-large'
  | 'refused-files' | 'experiment-held' | 'experiment-library' | 'invalid' | 'private-content' | 'changed'
  | 'maybe-submitted' | 'unknown-token' | 'upload' | 'hub' | 'offline'
export type PublishResult =
  /** `recovered`: the answer was lost, and the pull request was found among the account's submissions. */
  | { ok: true; prUrl: string; id: string; recovered?: boolean }
  /** `message`: the Hub's own sentence, shown verbatim; `detail`: a plain reason or a short code; `files`: paths. */
  | { ok: false; code: PublishFailureCode; message?: string; detail?: string; files?: string[] }
/** The built ZIP awaiting confirmation: its exact file list, and ticked result files kept on this computer. */
export type PublishPrepared =
  | { ok: true; token: string; files: string[]; keptLocal: string[]; bytes: number }
  | Extract<PublishResult, { ok: false }>
export interface PublishSubmitOptions {
  /** "I reviewed these public files" (the Hub's `publicReviewed`); must be exactly true. */
  publicReviewed: boolean
  contributor: { name: string; affiliation?: string }
  /** After `maybe-submitted`: the user chose to submit again anyway. */
  again?: boolean
}
/** Prefill for the publish confirmation, from the Hub account. */
export interface PublishProfile { signedIn: boolean; name: string; affiliation: string }

/** Project sync (main/project-sync.ts): the status shown next to a project when signed in. */
export type ProjectSyncStatus = 'synced' | 'syncing' | 'not-synced' | 'conflict-copy' | 'behind' | 'deleted' | 'too-large' | 'other-account'
export interface ProjectSyncEntry {
  dir: string
  status: ProjectSyncStatus
  /** Why a project is not synced yet: retrying after a failure, a file too large for cloud storage, a file name
   *  another computer cannot store, or a second folder with the same project. */
  detail?: 'retrying' | 'file-too-large' | 'unsafe-name' | 'duplicate'
  file?: string
}
/** A project in the account's cloud storage. */
export interface CloudProject { projectId: string; name: string; updatedAt: string; device: string; bytes: number; deletedAt?: string }
export interface SyncListing {
  signedIn: boolean
  /** The cloud could not be reached: local statuses only. */
  offline: boolean
  local: ProjectSyncEntry[]
  /** In the account, not on this computer: opening one downloads it. */
  cloudOnly: CloudProject[]
  /** Deleted in the last 30 days: restorable. */
  deleted: CloudProject[]
  /** The largest project that syncs (bytes). */
  maxBytes: number
}
/** What opening a project did: the folder to open (renamed when the cloud name changed), and the copy made when both
 *  this copy and the cloud had changed. */
export interface SyncOpenResult { dir: string; copy?: { dir: string; name: string; device: string } }

export type Theme = 'light' | 'dark' | 'system'
export interface Settings {
  theme: Theme
  /** What Enter does while the agent is running. */
  busyEnter: 'queue' | 'interrupt'
  /** Retained for settings compatibility. Saved settings are normalized to 'project'. */
  permission: 'ask' | 'project'
  /** Model id used by the kernel, e.g. anthropic/claude-haiku-5.5. */
  model: string
  /** Folder that holds projects. */
  projectsRoot: string
  /** Notify (and bounce the Dock) when the agent finishes while the app is in the background. */
  notifications: boolean
  /** The assistant uses the researcher's own API key for this provider instead of the hosted model. */
  ownProvider?: ProviderStatus['id'] | ''
  /** Model id at that provider (its own naming, e.g. claude-sonnet-5); empty means the provider's default. */
  ownModel?: string
}
export interface ProviderStatus {
  id: 'openai' | 'anthropic' | 'google' | 'openrouter'
  label: string
  configured: boolean
}

export type CommunityPublication = { kind: 'user-submitted' | 'maintainer-reviewed-protocol'; revision: string }

/** A study in the community library (HumanStudy-Bench on GitHub). Only real fields; no invented metrics. */
export interface CommunityStudy {
  id: string
  title: string
  authors: string[]
  year: number | null
  description: string
  contributors: { name: string; github?: string; affiliation?: string; orcid?: string }[]
  aliases?: string[]
  legacyStudyId?: string
  searchText?: string
  conceptLabels?: string[]
  topics?: { id: string; label: string }[]
  searchAliases?: string[]
  currentRevision?: string | null
  assetRoot?: string
  publication?: CommunityPublication
  hasReviewedProtocol?: boolean
  assetFiles?: { path: string; sha256: string; bytes: number }[]
  capabilities?: Record<string, boolean>
  resources?: { id: string; kind: string; url?: string; access: string }[]
}
export interface CommunityStudyDetail extends CommunityStudy {
  /** Files in the study folder, e.g. source/materials/*.json, the paper PDF. */
  files: { path: string; size: number; url: string }[]
  /** Recent commits touching the study folder. */
  activity: { sha: string; message: string; author: string; avatarUrl?: string; date: string; url: string }[]
  repoUrl: string
  discussionsUrl: string
  sourceCommit?: string
}

/** The signed-in HumanStudy Hub account and access to hosted models (no API key needed). */
export interface AccountStatus {
  signedIn: boolean
  email?: string
  /** True once a invitation code has been redeemed and a desktop key is held. */
  unlocked: boolean
  keyExpiresAt?: string
  /** Base URL of the HumanStudy Hub server. */
  server: string
  /** Which model access new sessions use: hosted (via the Hub), none, or own-key (hidden developer path). */
  modelAccess: 'hosted' | 'own-key' | 'none'
  /** Set when the assistant uses the researcher's own API key (Settings > Models). Simulations still use hosted access. */
  ownKey?: { provider: ProviderStatus['id']; model?: string }
  /** Hosted model ids from the server config (cached), when known. */
  models?: string[]
}

/** Remaining hosted model allowance (GET /api/desktop/allowance). */
export interface Allowance {
  available: boolean
  /** 0-100. */
  percentLeft: number
  requestsLeft: number
  revoked: boolean
  expired: boolean
}

/** Auto-update state (electron-updater, GitHub Releases). Packaged builds only. */
export interface UpdateStatus {
  /** The running app version. */
  version: string
  state: 'idle' | 'checking' | 'available' | 'downloading' | 'ready' | 'none' | 'error'
  /** Download progress, 0-100. */
  progress?: number
  error?: string
  /** The version being downloaded or ready to install. */
  nextVersion?: string
}

/** First-run install state of the assistant: the managed kernel (opencode) plus the research runtime. */
export interface KernelInstallStatus {
  state: 'checking' | 'downloading' | 'ready' | 'error'
  /** Download progress, 0-100. */
  percent?: number
  /** The pinned opencode version. */
  version: string
  /** Absolute path to the binary once ready. */
  path?: string
  error?: string
  /** While downloading: which part is the slow one. `percent` always covers kernel + research runtime together. */
  phase?: 'kernel' | 'runtime'
  /** The pinned research runtime (Python + PDF tools) installed next to the kernel. */
  runtimeVersion?: string
}

/** A native menu action for the renderer. */
export interface MenuCommand {
  command: 'newProject' | 'openFolder' | 'pane' | 'settings' | 'back' | 'projects' | 'closeTab' | 'downloadStudy' | 'publishStudy' | 'openStudy'
  /** For 'pane': 'agent' | 'study' | 'paper' | 'files'. */
  arg?: string
  /** Chosen with the item's keyboard accelerator rather than the menu itself. */
  accelerator?: boolean
}

/** The localized close confirmation the main process shows while a window has unsaved edits. */
export interface UnsavedPrompt {
  message: string
  detail: string
  discard: string
  cancel: string
}

export interface AppInfo {
  version: string
  platform: string
  arch: string
  kernelPath?: string
  /** The user's home directory, for `~`-abbreviated paths. */
  home?: string
  /** HUMANSTUDY_DEV_KEYS=1: developer path with own provider keys and kernel details. Hidden by default. */
  devKeys?: boolean
  /** Own API keys can be used (desktop only). */
  ownKeys?: boolean
}

export interface SupportRequest {
  id: string
  kind: 'help' | 'problem' | 'suggestion'
  message: string
  replyEmail?: string
  includeDiagnostics: boolean
}
export interface SupportStatus { available: boolean; contactEmail?: string }

export interface HumanStudyApi {
  support: {
    status(): Promise<SupportStatus>
    submit(input: SupportRequest): Promise<{ id: string }>
  }
  projects: {
    list(): Promise<ProjectSummary[]>
    /** Creates a project folder (copying the PDF to paper.pdf when given) and returns its dir. */
    create(input: { name: string; pdfPath?: string; materials?: string[]; sample?: boolean }, action?: ActionRef): Promise<string>
    pickPdf(): Promise<string | null>
    /** The paper and any supplementary files, chosen together (several files allowed). */
    pickPapers(): Promise<string[]>
    rename(dir: string, name: string): Promise<string>
    /** Moves the project folder to the Trash. */
    trash(dir: string): Promise<void>
    /** What "Download this study" would include. */
    exportPreview(dir: string): Promise<StudyExportPreview>
    /** Asks where to save (online: the browser downloads it) and writes <name>.humanstudy.zip; null when cancelled. */
    exportStudy(dir: string, options: StudyExportOptions): Promise<StudyExportResult | null>
    /** What each share layer would contain (overview, runnable experiment, ticked results). */
    sharePreview(dir: string): Promise<SharePreview>
    /** Asks where to save (online: the browser downloads it) and writes the share ZIP; null when cancelled. */
    shareStudy(dir: string, options: ShareOptions): Promise<ShareResult | null>
    /** Whether the account is signed in, and its saved contributor name and affiliation. */
    publishProfile(): Promise<PublishProfile>
    /** Builds the community ZIP for this layer and results and holds it for confirmation. */
    publishPrepare(dir: string, options: ShareOptions): Promise<PublishPrepared>
    /** Uploads exactly the prepared ZIP (rebuilt first to check the project has not changed) and opens the review PR. */
    publishSubmit(token: string, options: PublishSubmitOptions): Promise<PublishResult>
    /** After `maybe-submitted`: looks for the submission among the account's contributions. */
    publishLookup(token: string): Promise<PublishResult>
    /** Removes a prepared ZIP that will not be submitted. */
    publishDiscard(token: string): Promise<void>
    /** Picks a downloaded study file (online: uploads it); null when cancelled. */
    pickStudy(): Promise<string | null>
    /** Opens a downloaded study as a new project; never changes an existing one. */
    importStudy(path: string): Promise<StudyImportResult>
  }
  sync: {
    /** Each project's sync status, plus the account's cloud-only and recently deleted projects (signed in only). */
    list(): Promise<SyncListing>
    /** Before opening a project: brings it up to date from the cloud when that is safe; never fails. */
    beforeOpen(dir: string): Promise<SyncOpenResult>
    /** Downloads a cloud-only project; returns its folder. */
    download(projectId: string): Promise<string>
    /** The open project was closed: push its changes now. */
    closed(dir: string): Promise<void>
    restore(projectId: string): Promise<void>
    onChanged(cb: () => void): () => void
  }
  community: {
    /** The library index; cached, refreshed when online. */
    studies(): Promise<CommunityStudy[]>
    /** An expected revision requires a fresh, pinned catalog read. */
    study(id: string, expectedRevision?: string, refresh?: boolean): Promise<CommunityStudyDetail>
    /** Creates a local project from the study (paper, materials, description) and returns its dir. */
    fork(id: string, expectedRevision?: string): Promise<string>
    openExternal(url: string): Promise<void>
  }
  account: {
    status(): Promise<AccountStatus>
    signIn(email: string, password: string): Promise<AccountStatus>
    /** Creates the account with its invitation code (entered once); the user confirms by email before signing in. */
    signUp(email: string, password: string, code: string): Promise<{ needsConfirmation: boolean }>
    forgotPassword(email: string): Promise<void>
    resendConfirmation(email: string): Promise<void>
    changePassword(currentPassword: string, newPassword: string): Promise<AccountStatus>
    signOut(): Promise<AccountStatus>
    /** Redeems an invitation code for a desktop key (fallback for accounts created without one). */
    unlock(code: string): Promise<AccountStatus>
    /** Remaining hosted allowance, or null when unknown (not hosted, offline, server without the endpoint). Cached ~60 s unless refresh. */
    allowance(refresh?: boolean): Promise<Allowance | null>
    /** The status changed in the background (a desktop key arrived without a code). */
    onChanged(cb: (a: AccountStatus) => void): () => void
  }
  settings: {
    get(): Promise<Settings>
    set(patch: Partial<Settings>): Promise<Settings>
    providers(): Promise<ProviderStatus[]>
    /** Stores the key encrypted with the OS keychain (Electron safeStorage); empty string removes it. */
    setKey(provider: ProviderStatus['id'], key: string): Promise<ProviderStatus[]>
    /** Folder picker; saves the choice as projectsRoot and returns the new settings (null if cancelled). */
    pickProjectsRoot(): Promise<Settings | null>
  }
  project: {
    /** Claim the project's pending paper build for this conversation; true means: send the build request now. */
    startBuild(dir: string, sid: string, action?: ActionRef): Promise<boolean>
    /** Undo startBuild when the request could not be sent. */
    releaseBuild(dir: string, sid: string): Promise<void>
    /** After a failed build, or in an older project with a paper and no study: mark the build pending so it
     *  starts in the open conversation. */
    retryBuild(dir: string, action?: ActionRef): Promise<boolean>
    open(): Promise<string | null>
    read(dir: string, background?: boolean): Promise<ProjectSnapshot>
    reveal(path: string): Promise<void>
    /** The saved versions of a file under artifacts/, exports/ or program.json, oldest first. */
    versions(path: string): Promise<FileVersion[]>
    readVersion(path: string, id: string): Promise<string>
    /** Save a copy of a file somewhere the researcher chooses; null when cancelled. */
    saveCopy(path: string): Promise<string | null>
    /** Text of a file inside an opened project (UTF-8, at most 4 MB). */
    readText(path: string): Promise<string>
    packageReadiness(dir: string, studyId: string, execute?: boolean): Promise<import('../shared/package-readiness').PackageReadiness>
    /** Who takes part in a protocol run (skills/run/participants.py check), with the hashes of the files it read; null
     *  when it cannot be checked (no runtime yet). */
    participants(dir: string): Promise<import('../shared/participants-summary').ParticipantsCheck | null>
    /** Writes a file inside an opened project, creating folders as needed. program.json must stay valid JSON.
     *  With `ifUnchanged`, the write happens only if the file still holds exactly that text (a patch read
     *  from disk is not written over a newer save, e.g. the agent's checkpoint); otherwise it rejects
     *  with an error whose message starts with "changed on disk". */
    writeText(path: string, text: string, ifUnchanged?: string | null, action?: ActionRef): Promise<void>
    /** Copies files into the project (sources/, or paper.pdf for a first PDF). Never overwrites; returns the copies. */
    importFiles(dir: string, paths: string[], action?: ActionRef): Promise<ProjectFile[]>
    onChanged(cb: (dir: string) => void): () => void
  }
  kernel: {
    native(sessionId: string, request: NativeRequest, action?: ActionRef): Promise<unknown>
    export(sessionId: string): Promise<string | null>
    startSession(projectDir: string): Promise<string>
    send(sessionId: string, text: string, workspace?: WorkspaceContext, action?: ActionRef): Promise<void>
    abort(sessionId: string, action?: ActionRef): Promise<void>
    /** Answer a `permission` event: once = Allow once, always = Allow for this project, reject = Deny. */
    reply(sessionId: string, permissionId: string, response: PermissionReply, action?: ActionRef): Promise<void>
    answerQuestion(sessionId: string, questionId: string, answers: string[][], action?: ActionRef): Promise<void>
    rejectQuestion(sessionId: string, questionId: string, action?: ActionRef): Promise<void>
    questions(sessionId: string): Promise<KernelQuestion[]>
    permissions(sessionId: string): Promise<KernelPermission[]>
    onEvent(cb: (e: KernelEvent) => void): () => void
    install: {
      status(): Promise<KernelInstallStatus>
      onProgress(cb: (s: KernelInstallStatus) => void): () => void
      /** Try the download again after an error. Progress arrives through onProgress. */
      retry(): Promise<void>
    }
  }
  app: {
    info(): Promise<AppInfo>
    /** Tells the window whether it holds unsaved edits; closing or quitting then asks first. null: none. */
    setUnsaved(prompt: UnsavedPrompt | null): void
  }
  menu: {
    onCommand(cb: (c: MenuCommand) => void): () => void
  }
  threads: {
    /** Newest first; threads without messages are not listed. */
    list(dir: string): Promise<ThreadSummary[]>
    get(dir: string, id: string): Promise<Thread>
    /** Starts a kernel session and returns the (still empty) thread; it is saved with its first message. */
    create(dir: string): Promise<Thread>
    /** Re-attaches to the thread's kernel session, or starts a new one (resumedWithContext). Returns the thread with a live kernelSessionId. */
    resume(dir: string, id: string): Promise<Thread>
    rename(dir: string, id: string, title: string): Promise<void>
    delete(dir: string, id: string): Promise<void>
    /** Fires when a thread is created, changes (new message, title, usage) or is deleted. */
    onChanged(cb: (e: { dir: string; id: string }) => void): () => void
  }
  files: {
    /** Absolute path of a File from a drop or file input (Electron webUtils.getPathForFile). */
    pathOf(file: File): string
  }
  updates: {
    status(): Promise<UpdateStatus>
    check(): Promise<void>
    /** Quits and installs a downloaded update, then relaunches. */
    install(): Promise<void>
    onChange(cb: (s: UpdateStatus) => void): () => void
  }
}

// ---- research data (telemetry) ---------------------------------------------------------
/** The research data agreement is one choice: accepting sets both true, declining both false. */
export interface TelemetryConsent {
  /** Usage events: lifecycle, features and panes used, clicks (ids only), timings, agent turn metadata. */
  usage: boolean
  /** Conversation content: the text of messages to and from the agent. */
  content: boolean
}
export interface TelemetryStatus {
  consentVersion: number
  signedIn: boolean
  /** True once the signed-in account has answered the current consent version. */
  decided: boolean
  usage: boolean
  content: boolean
  decidedAt?: string
  /** Events uploaded from this computer since the last deletion. */
  sent: number
  /** Events waiting to be uploaded for the signed-in account. */
  pending: number
  lastSentAt?: string
  lastError?: string
  sourcePending?: number
  sourceError?: string
}
/** Exactly the row inserted into public.desktop_events (owner_id is set by the server). */
export interface TelemetryRow {
  id: string
  install_id: string
  session_id: string
  project_id: string | null
  event_type: string
  occurred_at: string
  target: string | null
  duration_ms: number | null
  metadata: Record<string, unknown>
  app_version: string
  platform: 'darwin' | 'win32' | 'linux'
  consent_version: number
}
export interface TelemetryRecent {
  row: TelemetryRow
  status: 'pending' | 'sent' | 'dropped'
}
export interface TelemetryTrackOptions {
  /** An artifact viewer's opened project, preserved across a view switch. Never stored as data. */
  artifactProjectDir?: string
  target?: string
  durationMs?: number
  metadata?: Record<string, unknown>
  /** Random project id from .humanstudy/project.json (see telemetry.projectId). */
  projectId?: string
  /** The user operation this event belongs to (one action.invoke per operation). */
  action?: ActionRef
  /** Research-v1 only; the legacy stream records the operation under its own name. */
  v1Only?: boolean
}
export interface TelemetryApi {
  status(): Promise<TelemetryStatus>
  setConsent(consent: TelemetryConsent): Promise<TelemetryStatus>
  /** Queued only when consent allows; conversation.* and consent.* are main-process only. */
  chatSubmission?(sessionId: string | undefined, text: string, outcome: 'queued' | 'failed', action: ActionRef): Promise<void>
  track(type: string, opts?: TelemetryTrackOptions): Promise<void>
  /**
   * Marks `dir` as the open project (null: none) and returns its random research id, created in
   * .humanstudy/project.json when missing; null while usage events are off.
   */
  projectId(dir: string | null): Promise<string | null>
  /** The last 100 events built for upload, newest first, exactly as sent. */
  recent(): Promise<TelemetryRecent[]>
  /** Deletes every desktop_events row owned by the signed-in user and clears the local queue. */
  flush(): Promise<TelemetryStatus>
  /** The one id of this app run: every event's session_id and the replay chunk rows' session_id. */
  sessionId(): Promise<string>
  /** Retired compatibility method. Always false; no DOM or mouse recording is accepted. */
  replayChunk(chunk: TelemetryReplayChunk): Promise<boolean>
  /** Save dialog, then a zip of events, threads and replay chunks. Resolves with the path, null when cancelled. */
  exportMyData(): Promise<string | null>
  /** Save dialog (default ~/Downloads/humanstudy-research-data-<date>.json), then writes `json`. Resolves with the path, null when cancelled. */
  saveExport(json: string): Promise<string | null>
}
export interface TelemetryReplayChunk {
  sessionId: string
  seq: number
  startedAt: number
  endedAt: number
  /** gzip of the JSON array of rrweb events */
  bytes: Uint8Array
}
export interface HumanStudyApi {
  telemetry: TelemetryApi
}
