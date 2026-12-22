import type { ProtocolBudget } from './run-limits'
// Is the replay package under package/<slug>/ complete enough to run? The static part of
// pack/skills/build/check_package.py (the agent's full check): the required files exist, every
// required JSON file parses, task/adapter.py defines run_sessions() and evaluation/evaluation.py defines
// evaluate(). The bindings and the adapter smoke test stay with the agent's check; this only decides
// whether the app may offer a run at all. The renderer (Simulation tab) and the main process (refusing
// a run approval) both use it, so they cannot disagree.

/** Same list and order as REQUIRED in pack/skills/build/check_package.py (a test keeps them equal). */
/** Inside a project the package is slim: study.json refers to ../../program.json (programRef), and the
 *  evidence and missing-information lists are read from program.json itself (issue #45). */
export const PACKAGE_FILES = [
  'study.json',
  'source/paper_metadata.json',
  'materials/materials.json',
  'task/task.json',
  'task/adapter.py',
  'evaluation/evaluation.py',
] as const
export type PackageFile = (typeof PACKAGE_FILES)[number]

/** The functions the simulate skill calls (build skill section 3). */
export const PACKAGE_ENTRY_POINTS: Partial<Record<PackageFile, string>> = {
  'task/adapter.py': 'run_sessions',
  'evaluation/evaluation.py': 'evaluate',
}

/** Why some screens of a published study still lack their original wording (main/original-text.ts). */
export type OriginalTextReason = 'download' | 'file' | 'wrong-file' | 'changed-online' | 'pdf-reader' | 'app-version' | 'reading' | 'picture' | 'held-changed' | 'checks-failed'
/** One source of a published study whose wording is not filled in yet: what is needed, the source as the
 *  researcher knows it, its file format and how many screens wait for it. The app words it in the UI language. */
export interface OriginalTextNeed { need: OriginalTextReason; title: string; format: string; screens: number }

/** A participant group that protocol.json marks as not runnable, with the reason it gives. */
export interface BlockedArm { id: string; why: string; /** The arm's label in protocol.json (what researchers read). */ label?: string }
/** One participant group of protocol.json, as researchers read it: its label, and why it cannot run when it cannot. */
export interface ProtocolArm { id: string; label: string; runnable: boolean; why?: string }

export type PackageProblem =
  | { file: 'study.json' | 'protocol.json'; kind: 'scientific'; check: string; reason: string; text?: OriginalTextNeed; arms?: BlockedArm[] }
  | { file: PackageFile; kind: 'missing' }
  | { file: PackageFile; kind: 'invalid-json' }
  | { file: PackageFile; kind: 'unvalidated' | 'wrong-study' | 'stale-program' | 'bindings' }
  | { file: PackageFile; kind: 'no-entry'; entry: string }

export interface ScientificReport {
  problems: { check: string; reason: string }[]
  warnings: { check: string; reason: string }[]
  checks: Record<string, string>
}

export interface PackageReadiness {
  /** Community revisions currently have no authenticated maintainer-review attestation. */
  runNotice?: string
  /** How a simulation reaches the model on this computer, decided by the main process:
   *  'relay' (macOS sandbox + per-run relay; package code never holds the key) or 'key' (Linux,
   *  Windows: the pre-relay path, package code can read the key). Absent counts as 'key'. */
  modelAccess?: 'relay' | 'key'
  /** At least one folder under package/. */
  exists: boolean
  /** The protocol route, reported separately when protocol.json exists (v0.8): protocol.json against the
   *  bundled engine's checks, its runnable arms (the conditions of a protocol run) and the measured model
   *  budget a run is sized with (shared/run-limits protocolRunLimits). It never makes the
   *  package ready; `ready` above is the package route alone. */
  protocol?: { ready: boolean; problems: PackageProblem[]; arms?: string[]; armList?: ProtocolArm[]; /** Arms past armList's bound, by kind. */ runnableMore?: number; blockedMore?: number; budget?: ProtocolBudget }
  ready: boolean
  /** The package checked (the ready one, else the most complete one). */
  slug: string | null
  problems: PackageProblem[]
  scientificReport?: ScientificReport
}

/** File text, `null` when the file does not exist, `undefined` when it exists but was not read
 *  (unvalidated files cannot enable Run). */
export type ReadPackageFile = (file: PackageFile) => Promise<string | null | undefined>

const defines = (source: string, name: string) =>
  new RegExp(`^(?:async[ \\t]+)?def[ \\t]+${name}[ \\t]*\\(`, 'm').test(source)

/** Problems of one package folder, in PACKAGE_FILES order. */
export async function packageProblems(read: ReadPackageFile): Promise<PackageProblem[]> {
  const texts = await Promise.all(PACKAGE_FILES.map((f) => read(f).catch(() => null)))
  const problems: PackageProblem[] = []
  PACKAGE_FILES.forEach((file, i) => {
    const text = texts[i]
    if (text === null) return void problems.push({ file, kind: 'missing' })
    if (text === undefined) return void problems.push({ file, kind: 'unvalidated' })
    if (file.endsWith('.json')) {
      try { JSON.parse(text) } catch { problems.push({ file, kind: 'invalid-json' }) }
      return
    }
    const entry = PACKAGE_ENTRY_POINTS[file]
    if (entry && !defines(text, entry)) problems.push({ file, kind: 'no-entry', entry })
  })
  return problems
}

/** Check every package folder; ready when one of them passes. */
export async function packageReadiness(slugs: string[], read: (slug: string, file: PackageFile) => Promise<string | null | undefined>, context?: { studyId: string; program: unknown }): Promise<PackageReadiness> {
  if (!slugs.length) return { exists: false, ready: false, slug: null, problems: [] }
  const checked = await Promise.all([...slugs].sort().map(async (slug) => {
    const cache = new Map<PackageFile, Promise<string | null | undefined>>()
    const once = (file: PackageFile) => {
      if (!cache.has(file)) cache.set(file, read(slug, file).catch(() => null))
      return cache.get(file)!
    }
    const problems = await packageProblems(once)
    if (context) {
      try {
        const study = JSON.parse((await once('study.json')) ?? '')
        const program = context.program as { id: string; studies?: { id: string }[]; steps: { id: string }[]; nodes: { id: string; kind: string }[] }
        if (study.program !== undefined) { // standalone layout: a full copy of the program
          if (!study.program?.studies?.some((s: { id: string }) => s.id === context.studyId))
            problems.push({ file: 'study.json', kind: 'wrong-study' })
          if (canonical(study.program) !== canonical(context.program)) problems.push({ file: 'study.json', kind: 'stale-program' })
        } else if (study.programRef?.path !== '../../program.json' || study.programRef?.id !== program.id) {
          problems.push({ file: 'study.json', kind: 'stale-program' })
        } else if (!program.studies?.some((s) => s.id === context.studyId)) {
          problems.push({ file: 'study.json', kind: 'wrong-study' })
        }
        const expected = {
          programId: program.id,
          stepIds: program.steps.map(s => s.id),
          recordNodeIds: program.nodes.filter(n => ['record', 'variable'].includes(n.kind)).map(n => n.id),
          analysisNodeIds: program.nodes.filter(n => n.kind === 'analysis').map(n => n.id),
        }
        const task = JSON.parse((await once('task/task.json')) ?? '')
        if (canonical(task?.programBindings) !== canonical(expected)) problems.push({ file: 'task/task.json', kind: 'bindings' })
      } catch {
        if (!problems.length) problems.push({ file: 'study.json', kind: 'unvalidated' })
      }
    }
    return { slug, problems }
  }))
  const best = checked.reduce((a, b) => (b.problems.length < a.problems.length ? b : a))
  return { exists: true, ready: best.problems.length === 0, slug: best.slug, problems: best.problems }
}

function canonical(value: unknown): string {
  const sorted = (v: unknown): unknown => Array.isArray(v) ? v.map(sorted)
    : v && typeof v === 'object' ? Object.fromEntries(Object.entries(v).sort(([a], [b]) => a.localeCompare(b)).map(([k, x]) => [k, sorted(x)])) : v
  return JSON.stringify(sorted(value)) ?? 'null'
}

/** A one-line fingerprint of the package files (names, sizes, times), to recheck when they change. */
export function packageStamp(entries: { rel: string; size?: number; mtime?: number }[]): string {
  return entries.filter((e) => e.rel === 'package' || e.rel.startsWith('package/')).map((e) => `${e.rel}:${e.size ?? ''}:${e.mtime ?? ''}`).sort().join('|')
}

/** The same for everything else the build checks read (check_readiness.py, and hsenv.checks for the protocol
 *  route), except program.json, which callers compare by content: sources/, human-data/, the files beside
 *  program.json, root-level PDFs, protocol.json, study.json, sourcetext/ and assets/. */
export function readinessStamp(entries: { rel: string; size?: number; mtime?: number }[]): string {
  const under = (rel: string, dir: string) => rel === dir || rel.startsWith(dir + '/')
  const read = (rel: string) => ['package', 'sources', 'human-data', 'sourcetext', 'assets'].some((dir) => under(rel, dir)) ||
    ['effects.json', 'capabilities.json', 'README.md', 'protocol.json', 'study.json'].includes(rel) || /^[^/]+[.]pdf$/i.test(rel)
  return entries.filter((e) => read(e.rel)).map((e) => `${e.rel}:${e.size ?? ''}:${e.mtime ?? ''}`).sort().join('|')
}

/** The i18n keys of the run confirmation text shown next to Run simulation. Without the relay the
 *  confirmation always says that the study's code can read the key; anything but an explicit
 *  'relay' from the main process gets that wording. */
export function runConfirmation(r: Pick<PackageReadiness, 'modelAccess' | 'runNotice'> | null | undefined): { note: 'sim.note' | 'sim.note_key'; notice: 'sim.run_notice' | 'sim.run_notice_relay' | null; detail: 'sim.relay_detail' | null } {
  // With the relay the visible text states only the time limit; `detail` (the relay and its token cap) sits in a
  // disclosure for readers who want it. The Linux/Windows key notice is never folded away.
  const relay = r?.modelAccess === 'relay'
  return { note: relay ? 'sim.note' : 'sim.note_key', notice: r?.runNotice ? (relay ? 'sim.run_notice_relay' : 'sim.run_notice') : null, detail: relay ? 'sim.relay_detail' : null }
}

/** A study kept only in the earlier package format that cannot run: patching the package never catches up with the
 *  current checks, so the way forward is to prepare protocol.json from the paper (the package is kept). Checks that
 *  have not run, could not start, or were overtaken by an edit say nothing about the study itself: run them again. */
export const RECHECK = ['unchecked', 'runtime', 'changed']
export function needsProtocolPreparation(r: PackageReadiness): boolean {
  return !r.protocol && !r.ready && r.problems.some((p) => p.kind !== 'scientific' || !RECHECK.includes(p.check))
}
