// What a running paper build has extracted so far, by the Study document's own sections, for the chat's
// progress card (the chat shows this instead of the build's instructions, reasoning and tool calls).
import type { HumanProgram, ProgramNode } from './human-program'
import policy from './build-coverage.json'

export type BuildSectionState = 'done' | 'current' | 'todo'
export type BuildSection = { id: string; title: string; state: BuildSectionState; detail?: { done: number; total: number } }
export type BuildStage = { status: 'pending' | 'running' | 'complete' | 'error'; phase: 'reading' | 'writing' | 'checking' | 'packaging' }

const OVERVIEW: { id: string; title: string; kinds: string[] }[] = [
  { id: 'question', title: 'Research question', kinds: ['background', 'question', 'research-question', 'motivation', 'overview'] },
  { id: 'hypotheses', title: 'Hypotheses', kinds: ['hypothesis'] },
  { id: 'findings', title: 'Main findings', kinds: ['finding'] },
]

const meaningful = (v: unknown): boolean => typeof v === 'string' ? v.trim().length > 0 : Array.isArray(v) ? v.length > 0 : v !== null && v !== undefined && (typeof v !== 'object' || Object.keys(v).length > 0)
/** A node counts once it says something, or marks a field missing (a recorded gap is extracted too). */
const list = <T>(v: unknown): T[] => Array.isArray(v) ? v.filter(x => x && typeof x === 'object') as T[] : []
const said = (n: ProgramNode) => meaningful(n.summary) || meaningful(n.description) || list<ProgramNode['fields'][number]>(n.fields).some(f => f.state === 'missing' || meaningful(f.value))
const studyIdsOf = (n: { studyIds?: unknown }): string[] => Array.isArray(n.studyIds) ? n.studyIds.filter((id): id is string => typeof id === 'string') : []

/** The project's program as loaded (untyped), when it has the shape these sections read. */
export function programForProgress(value: unknown): HumanProgram | null {
  const p = value as Partial<HumanProgram> | null
  return p && typeof p === 'object' && !Array.isArray(p) ? p as HumanProgram : null
}

export function buildSections(program: HumanProgram | null | undefined, stage: BuildStage): BuildSection[] {
  const out: { id: string; title: string; done: boolean; detail?: { done: number; total: number } }[] = []
  // A checkpoint saved mid-build may be partial or malformed: read only what has the expected shape.
  const studies = list<HumanProgram['studies'][number]>(program?.studies).filter(s => typeof s.id === 'string')
  const steps = list<HumanProgram['steps'][number]>(program?.steps)
  out.push({ id: 'reading', title: 'Reading the paper', done: studies.length > 0 || stage.phase !== 'reading' })
  const nodes = list<ProgramNode>(program?.nodes).filter(n => typeof n.kind === 'string')
  for (const group of OVERVIEW) out.push({ id: group.id, title: group.title, done: nodes.some(n => group.kinds.includes(n.kind) && said(n)) })
  for (const study of studies) {
    const areas = Object.entries(study.type === 'analysis' ? policy.analysis : policy.empirical)
    const mine = nodes.filter(n => { const ids = studyIdsOf(n); return !ids.length || ids.includes(study.id) })
    const covered = areas.filter(([area, kinds]) => (area === 'procedure' && steps.some(s => s.studyId === study.id)) ||
      mine.some(n => kinds.includes(n.kind) && said(n))).length
    out.push({ id: `study:${study.id}`, title: typeof study.title === 'string' && study.title ? study.title : study.id, done: covered === areas.length, detail: { done: covered, total: areas.length } })
  }
  const finished = stage.status === 'complete'
  out.push({ id: 'checking', title: 'Checking the study', done: finished })
  // While it runs, the first section not yet done is the one being worked on; checking waits for its phase.
  // `packaging` covers both a protocol checkpoint and its validation (paper-build.ts): it counts as checking only once
  // every extraction section is done; before that it is a checkpoint of the extraction.
  const checkingPhase = stage.phase === 'checking' || (stage.phase === 'packaging' && out.slice(0, -1).every(s => s.done))
  let current = stage.status !== 'running' ? -1 : checkingPhase ? out.length - 1 : out.findIndex(s => !s.done)
  if (current === out.length - 1 && !checkingPhase) current = -1
  return out.map((s, i) => ({ id: s.id, title: s.title, state: finished || s.done ? 'done' : i === current ? 'current' : 'todo', ...(s.detail ? { detail: s.detail } : {}) }))
}

/** The automatic build request, in either language and in earlier versions' wording (all start the same). */
export function isBuildRequest(text: string): boolean {
  return text.startsWith('Build the study from paper.pdf now') || text.startsWith('现在用 build 技能从 paper.pdf 构建研究')
}
