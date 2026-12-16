// Open questions of the study (program.json `issues`), reviewed where they belong: a summary at the top of
// the Study document, and each question in its experiment's section. Every action drafts a message for the
// assistant, which updates the program; the researcher sends it, and a settled question then disappears.
import { useRef, type ReactNode } from 'react'
import type { HumanProgram } from '../../shared/human-program'
import type { ActionRef } from '../../preload/types'
import { claimAction } from '../telemetry'

export type ProgramIssue = HumanProgram['issues'][number]
export type IssueKind = 'supply' | 'check' | 'decide'

export const ISSUE_KINDS: { kind: IssueKind; title: string; hint: string }[] = [
  { kind: 'supply', title: 'To supply', hint: 'Fill in the missing information or upload the file. The assistant checks it and keeps only what still needs work.' },
  { kind: 'check', title: 'To check', hint: 'Compare with the source, then confirm or correct it.' },
  { kind: 'decide', title: 'To decide', hint: 'The sources cannot settle these. Approve the proposed handling or say how to handle it; undecided questions stay on this list.' },
]

export const issueKind = (issue: ProgramIssue): IssueKind => issue.severity === 'blocking' ? 'supply' : issue.severity === 'check' ? 'check' : 'decide'

/** The issue's place in the document, for the reader: experiment, section and field titles. */
export function issuePlace(program: HumanProgram, issue: ProgramIssue): string {
  const node = issue.nodeId ? program.nodes.find(n => n.id === issue.nodeId) : undefined
  const field = node && issue.fieldId ? node.fields.find(f => f.id === issue.fieldId) : undefined
  const step = issue.stepId ? program.steps.find(s => s.id === issue.stepId) : undefined
  return [node?.title, field && field.label !== node?.title ? field.label : undefined, step?.title].filter(Boolean).join(' · ')
}

const quote = (issue: ProgramIssue) => `"${issue.title}" (${issue.id})`

export const issueDrafts = {
  supply: (i: ProgramIssue) => `Here is what was missing for ${quote(i)}: `,
  supplyFile: (i: ProgramIssue) => `The attached file is the material for ${quote(i)}. Check it against this question and the conditions it affects, and update what remains.`,
  confirm: (i: ProgramIssue) => `I checked ${quote(i)} against the source and it is correct. Please mark it confirmed.`,
  correct: (i: ProgramIssue) => `Correction for ${quote(i)} after checking the source: `,
  discuss: (i: ProgramIssue) => `About ${quote(i)}: `,
  approve: (i: ProgramIssue) => `For ${quote(i)}, I approve the handling you proposed${i.suggestedAction ? `: ${i.suggestedAction}` : ''}.`,
  instruct: (i: ProgramIssue) => `For ${quote(i)}, handle it this way instead: `,
}

type Actions = { onAsk?(draft: string): void; onAttach?(files: File[], draft: string, action?: ActionRef): void }

export function IssueCard({ issue, program, id, sources, onAsk, onAttach }: { issue: ProgramIssue; program: HumanProgram; id: string; sources: ReactNode } & Actions) {
  const file = useRef<HTMLInputElement>(null)
  // The click that opened the picker is the import's cause, as with the chat's own attach button.
  const picking = useRef<ActionRef | undefined>(undefined)
  const kind = issueKind(issue)
  const place = issuePlace(program, issue)
  return <details className={`research-issue ${kind}`} id={id}>
    <summary><span className="research-issue-kind">{ISSUE_KINDS.find(k => k.kind === kind)!.title}</span> {issue.title}</summary>
    {place && <p className="muted">In {place}</p>}
    {issue.reason && <p>{issue.reason}</p>}
    {issue.impact && <p><strong>Affects</strong> · {issue.impact}</p>}
    {issue.suggestedAction && <p><strong>{kind === 'decide' ? 'Proposed handling' : 'Suggested'}</strong> · {issue.suggestedAction}</p>}
    {sources}
    {onAsk && <div className="research-issue-actions">
      {kind === 'supply' && <>
        <button className="ghost small" onClick={() => onAsk(issueDrafts.supply(issue))}>Fill in</button>
        {onAttach && <>
          <button className="ghost small" onClick={() => { picking.current = claimAction('source.import', true); file.current?.click() }}>Upload a file</button>
          <input ref={file} type="file" multiple hidden onChange={e => {
            const files = [...(e.currentTarget.files ?? [])]
            e.currentTarget.value = ''
            if (files.length) onAttach(files, issueDrafts.supplyFile(issue), picking.current)
            picking.current = undefined
          }} />
        </>}
      </>}
      {kind === 'check' && <>
        <button className="ghost small" onClick={() => onAsk(issueDrafts.confirm(issue))}>Confirm</button>
        <button className="ghost small" onClick={() => onAsk(issueDrafts.correct(issue))}>Correct</button>
      </>}
      {kind === 'decide' && <>
        {issue.suggestedAction && <button className="ghost small" onClick={() => onAsk(issueDrafts.approve(issue))}>Approve</button>}
        <button className="ghost small" onClick={() => onAsk(issueDrafts.instruct(issue))}>Say how to handle it</button>
      </>}
      <button className="link small" onClick={() => onAsk(issueDrafts.discuss(issue))}>Discuss in chat</button>
    </div>}
  </details>
}

/** The list at the top: how many questions of each kind, each title a link to its card. */
export function IssueSummary({ issues, anchor, onJump }: { issues: { issue: ProgramIssue; id: string }[]; anchor: string; onJump(id: string): void }) {
  if (!issues.length) return null
  return <section className="research-issues" aria-labelledby={`${anchor}-issues`}>
    <h2 id={`${anchor}-issues`}>Open questions ({issues.length})</h2>
    {ISSUE_KINDS.map(({ kind, title, hint }) => {
      const mine = issues.filter(entry => issueKind(entry.issue) === kind)
      return mine.length > 0 && <div key={kind} className={`research-issues-group ${kind}`}>
        <h3>{title} ({mine.length})</h3>
        <p className="muted small">{hint}</p>
        <ul>{mine.map(({ issue, id }) => <li key={id}><a href={`#${id}`} onClick={e => { e.preventDefault(); onJump(id) }}>{issue.title}</a></li>)}</ul>
      </div>
    })}
  </section>
}

/** Open the card and every disclosure around it, then bring it into view. */
export function jumpToIssue(id: string): void {
  const card = document.getElementById(id)
  if (!(card instanceof HTMLDetailsElement)) return
  for (let el: HTMLElement | null = card; el; el = el.parentElement) if (el instanceof HTMLDetailsElement) el.open = true
  card.querySelector('summary')?.focus({ preventScroll: true })
  card.scrollIntoView({ block: 'start' })
}
