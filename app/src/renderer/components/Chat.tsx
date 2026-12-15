import { appendChatDraft } from '../chat-draft'
import { useNativeControls } from './NativeControls'
import { NativeValue } from './NativePanel'
import { parseSlash } from '../native-commands'
import { QuestionCard } from './Question'
import { memo, useCallback, useEffect, useImperativeHandle, useMemo, useRef, useState, type Ref } from 'react'
import type { Part, Session } from '../useSession'
import type { AccountStatus, Allowance, PaperBuildState, PermissionReply, ProjectEntry } from '../../preload/types'
import { buildSections, isBuildRequest, programForProgress } from '../../shared/build-sections'
import { selectionContext, type SelectedItem } from '../program/labels'
import type { SettingsSection } from './SettingsDialog'
import { Markdown, copyText } from './Markdown'
import { ModelPicker, shortModelName } from './ModelPicker'
import { PermissionCard } from './Permission'
import { ToolGroup } from './ToolView'
import { t } from '../i18n'
const OWN_LABELS: Record<NonNullable<AccountStatus['ownKey']>['provider'], string> = { anthropic: 'Anthropic', openai: 'OpenAI', google: 'Gemini', openrouter: 'OpenRouter' }
import { allowanceMessage } from '../allowance'
import { ArtifactCard } from './ArtifactCard'
import { classifyTool, researchActivity } from '../toolSentence'
import { approvalRequest } from '../../shared/simulation-scope'
import { beginActivation, claimAction, track } from '../telemetry'
import type { ActionRef } from '../../preload/types'
import { KernelBar } from './KernelBar'
import { compact, money } from '../format'
import type { KernelInstallStatus } from '../../preload/types'

export interface ChatHandle {
  ask(id: string, fieldId?: string, draft?: string): void
  /** Replace the draft and focus the composer. */
  prefill(text: string, append?: boolean): void
  focus(): void
  /** Append @-mentions of project files (relative paths) to the draft and focus the composer. */
  mention(rels: string[]): void
  /** Import files as attachments of the next message, then draft it (an open question's "Upload a file"). */
  attach(files: File[], draft: string, action?: ActionRef): void
}

interface Props {
  ref?: Ref<ChatHandle>
  /** Developer path only (own keys): the model can be chosen. Researchers see the fixed model. */
  devModels?: boolean
  /** The researcher's own API key drives the assistant: they choose the model (opencode's model list for that provider). */
  ownKey?: AccountStatus['ownKey']
  session: Session
  selected: SelectedItem[]
  onClearSelection(): void
  account: AccountStatus | null
  onSettings(section: SettingsSection): void
  /** 'needed': signed in but the research data agreement is not accepted, so the agent is locked. */
  agreement: 'accepted' | 'needed'
  onReview(): void
  projectDir: string
  tree: ProjectEntry[]
  model: string
  busyEnter: 'queue' | 'interrupt'
  onModel(model: string): void
  kernel: { status: KernelInstallStatus | null; retry(): void }
  /** Open program.json's Study tab in the workbench. */
  onOpenStudy(): void
  /** Open a project file (absolute path) in the right pane. */
  onOpenFile(path: string): void
  /** The project's paper build and its program as saved so far: the chat shows the build as progress. */
  build?: PaperBuildState
  program?: unknown
}

/** Subsequence match on the path; names score higher than folders, prefixes higher still. */
export function fuzzyScore(query: string, rel: string): number {
  const q = query.toLowerCase()
  const path = rel.toLowerCase()
  if (!q) return 1
  const name = path.slice(path.lastIndexOf('/') + 1)
  if (name.startsWith(q)) return 1000 - name.length
  if (name.includes(q)) return 800 - name.length
  if (path.includes(q)) return 500 - path.length
  let at = 0
  for (const ch of q) {
    at = path.indexOf(ch, at)
    if (at < 0) return 0
    at++
  }
  return 100 - path.length
}
const flatFiles = (tree: ProjectEntry[]): ProjectEntry[] =>
  tree.flatMap((e) => (e.kind === 'dir' ? flatFiles(e.children ?? []) : [e]))

const MENTION = /(^|\s)@([^\s@]*)$/

export function Chat({ ref, session, selected, onClearSelection, account, onSettings, agreement, onReview, projectDir, tree, model, busyEnter, onModel, kernel, onOpenStudy, onOpenFile, devModels, ownKey, build, program }: Props) {
  const [draft, setDraft] = useState('')
  const native = useNativeControls(session,()=>onSettings('general'),devModels || Boolean(ownKey))
  const [commandPick,setCommandPick] = useState(0)
  const slash = /^\/[^\s]*$/.test(draft) ? draft.slice(1).toLowerCase() : null
  const commands = slash===null ? [] : native.items.filter(c=>(c.name+' '+c.label+' '+c.description).toLowerCase().includes(slash))
  const [home, setHome] = useState<string>()
  useEffect(() => {
    window.humanstudy.app.info().then((i) => setHome(i.home)).catch(() => undefined)
  }, [])
  const [attached, setAttached] = useState<{ rel: string; name: string }[]>([])
  const [attachError, setAttachError] = useState('')
  // Files being copied in (for a published study the app also prepares the copy before it can be sent)
  const [importing, setImporting] = useState<string[]>([])
  // An open question's reply that arrived while a command was in the composer.
  // An open question's reply text whose files are attached, waiting while a command typed meanwhile is in the composer.
  const pendingReply = useRef<string | null>(null)
  const draftRef = useRef('')
  draftRef.current = draft
  useEffect(() => {
    if (pendingReply.current === null || /^[!/]/.test(draft.trim())) return
    const text = pendingReply.current
    pendingReply.current = null
    setDraft(current => current.trim() ? appendChatDraft(current, text) : text)
  }, [draft])
  const [dragging, setDragging] = useState(false)
  const [caret, setCaret] = useState(0)
  const [pick, setPick] = useState(0)
  const [mentionOff, setMentionOff] = useState(false)
  const fileInput = useRef<HTMLInputElement>(null)
  const input = useRef<HTMLTextAreaElement>(null)
  const scroller = useRef<HTMLDivElement>(null)
  const focus = () => requestAnimationFrame(() => input.current?.focus())

  useImperativeHandle(ref, () => ({
    ask(id, fieldId, text) {
      const target = fieldId ? `${id} › ${fieldId}` : id
      setDraft(`About ${target}: ${text ?? ''}`)
      focus()
    },
    prefill(text, append = false) {
      if (append && /^[!/]/.test(draft.trim())) {
        setAttachError('Finish or clear the current command draft before adding the sample request.')
        focus()
        return
      }
      setDraft(current => append ? appendChatDraft(current, text) : text)
      focus()
    },
    focus,
    mention(rels) {
      const refs = rels.map((r) => '@' + r).join(' ')
      setDraft((d) => (d.trim() ? d.replace(/\s*$/, ' ') : '') + refs + ' ')
      focus()
    },
    attach(files, text, action) {
      // The draft says the file is attached: it appears only once the import has succeeded.
      // A command draft (/… or !…) is the researcher's: say so instead of mixing a reply into it.
      if (/^[!/]/.test(draftRef.current.trim())) {
        setAttachError('Finish or clear the command in the chat, then upload the file for this question again.')
        focus()
        return
      }
      void replyWithFiles(files, text, action ?? claimAction('source.import', false, 'pointer'))
    },
  }))

  // Hosted allowance: read on mount and fresh after each finished agent turn (no polling).
  const [allowance, setAllowance] = useState<Allowance | null>(null)
  const hosted = account?.modelAccess === 'hosted'
  const wasBusy = useRef(session.busy)
  useEffect(() => {
    const turnEnded = wasBusy.current && !session.busy
    wasBusy.current = session.busy
    if (!hosted) return setAllowance(null)
    if (session.busy) return
    let live = true
    void Promise.resolve(window.humanstudy.account?.allowance?.(turnEnded) ?? null).then((a) => { if (live) setAllowance(a) }, () => undefined)
    return () => { live = false }
  }, [hosted, session.busy])

  const follow = useRef(true)
  useEffect(() => {
    if(!follow.current)return
    const frame=requestAnimationFrame(()=>{const el=scroller.current;if(el)el.scrollTop=el.scrollHeight})
    return()=>cancelAnimationFrame(frame)
  }, [session.messages,session.busy])
  useEffect(()=>{
    const command=(e:KeyboardEvent)=>{if((e.metaKey||e.ctrlKey)&&e.shiftKey&&e.key.toLowerCase()==='p'){e.preventDefault();setDraft('/');focus()}}
    window.addEventListener('keydown',command);return()=>window.removeEventListener('keydown',command)
  },[])

  const files = useMemo(() => flatFiles(tree), [tree])
  const mention = useMemo(() => {
    if (mentionOff) return null
    const m = MENTION.exec(draft.slice(0, caret))
    if (!m) return null
    const query = m[2]
    const hits = files
      .map((f) => ({ f, score: fuzzyScore(query, f.rel) }))
      .filter((h) => h.score > 0)
      .sort((a, b) => b.score - a.score || a.f.rel.localeCompare(b.f.rel))
      .slice(0, 8)
      .map((h) => h.f)
    return { start: caret - query.length - 1, query, hits }
  }, [draft, caret, files, mentionOff])
  const insertMention = (f: ProjectEntry) => {
    if (!mention) return
    const next = draft.slice(0, mention.start) + '@' + f.rel + ' ' + draft.slice(caret)
    const pos = mention.start + f.rel.length + 2
    setDraft(next)
    setCaret(pos)
    setPick(0)
    requestAnimationFrame(() => {
      input.current?.focus()
      input.current?.setSelectionRange(pos, pos)
    })
  }

  /** An open question's reply: its files are imported first, then its text joins the draft. */
  const replyWithFiles = async (files: File[], text: string, action: ActionRef) => {
    if (!(await attach(files, action))) return
    if (/^[!/]/.test(draftRef.current.trim())) {
      // A command was typed during the import: the reply joins the draft once the command is sent or cleared.
      pendingReply.current = pendingReply.current ? `${pendingReply.current}\n\n${text}` : text
      setAttachError('The file is attached. The reply text is added after you send or clear the command.')
      return
    }
    setDraft(current => current.trim() ? appendChatDraft(current, text) : text)
  }
  const picking = useRef<ActionRef | null>(null)
  const attach = async (list: File[], action?: ActionRef): Promise<boolean> => {
    if (!list.length) return false
    setAttachError('')
    // Each batch adds and removes only its own entries, so a second import keeps Send closed until it is done too.
    const batch = list.map((f) => f.name + '\u0000' + crypto.randomUUID())
    setImporting((now) => [...now, ...batch])
    try {
      const paths = list.map((f) => window.humanstudy.files.pathOf(f)).filter(Boolean)
      const copies = await window.humanstudy.project.importFiles(projectDir, paths, action ?? claimAction('source.import', false, 'pointer'))
      const base = projectDir.replace(/\\/g, '/').replace(/\/$/, '') + '/'
      setAttached((a) => [
        ...a,
        ...copies.map((c) => {
          const full = c.path.replace(/\\/g, '/')
          return { name: c.name, rel: full.startsWith(base) ? full.slice(base.length) : c.name }
        }),
      ])
      focus()
      return copies.length > 0
    } catch (e) {
      setAttachError(e instanceof Error ? e.message.replace(/^Error invoking remote method '[^']+': (?:\w*Error: )?/, '') : t('chat.attach_failed'))
      return false
    } finally {
      setImporting((now) => now.filter((entry) => !batch.includes(entry)))
    }
  }

  const compose = () => {
    const text = draft.trim()
    if (!text && !attached.length) return null
    // A copy dropped into a published study lands in sources/private/; the main process tells the agent, in the
    // prompt only, that it was received to fill in the wording and must not be opened (withPrivateCopyNote).
    const prefix = attached.length ? `[Attached: ${attached.map((a) => a.rel).join(', ')}]\n` : ''
    return selectionContext(selected) + prefix + text
  }
  const submit = () => {
    if (session.stopping || importing.length) return // a file still being copied in would miss this message
    if(draft.trim().startsWith('!')&&draft.trim().length>1){void session.native({operation:'shell',input:{command:draft.trim().slice(1)}}).catch(()=>undefined);setDraft('');return}
    if(parseSlash(draft)){void native.execute(draft);setDraft('');return}
    const full = compose()
    if (!full || !session.id) return
    follow.current=true
    if (session.busy) {
      if (busyEnter === 'interrupt') session.interruptAndSend(full)
      else session.enqueue(full)
    } else session.send(full)
    setDraft('')
    setAttached([])
  }
  const editTurn=useCallback(async(message:Session['messages'][number])=>{
    if(!message.nativeId)return
    try{await session.native({operation:'undo',input:{messageID:message.nativeId}});setDraft(message.parts.filter(p=>p.kind==='text').map(p=>p.text).join('\n'));requestAnimationFrame(()=>input.current?.focus())}catch(error){setAttachError(String(error))}
  },[session.native])
  const canSend = !session.stopping && !importing.length && (draft.trim().length > 0 || attached.length > 0) && Boolean(session.id)
  const settingUp = kernel.status != null && kernel.status.state !== 'ready'
  const tools = useMemo(()=>session.messages.filter(m => m.role === 'assistant').at(-1)?.parts.filter((p): p is Extract<Part, { kind: 'tool' }> => p.kind === 'tool') ?? [],[session.messages])
  const activity = useMemo(()=>researchActivity(tools,projectDir),[tools,projectDir])
  const runningTool = tools.some(p => p.state === 'pending' || p.state === 'running')
  // The automatic paper build: its request and replies show as a progress card, not as instructions and steps.
  const buildTurns = useMemo(() => {
    const roles = new Map<number, 'request' | 'reply'>()
    let inBuild = false
    for (const m of session.messages) {
      if (m.role === 'user') {
        inBuild = m.parts.some(p => p.kind === 'text' && isBuildRequest(p.text))
        if (inBuild) roles.set(m.id, 'request')
      } else if (inBuild) roles.set(m.id, 'reply')
    }
    return roles
  }, [session.messages])
  const lastMessage = session.messages.at(-1)
  // The card stays while the app still checks the saved study after the agent's turn has ended.
  const buildActive = build?.status === 'running' && Boolean(session.id) && build.sessionId === session.id
  const buildLive = lastMessage !== undefined && buildTurns.has(lastMessage.id) && (session.busy || buildActive)
  const statusLine = buildLive ? (session.stopping ? t('chat.stopping') : session.status === 'compacting' ? 'Organizing conversation context…' : session.waitingForQuestion ? t('question.waiting') : session.waitingForPermission ? t('chat.waiting_perm') : session.status === 'stalled' ? t('activity.stalled') : session.status === 'recovering' ? t('activity.recovery') : session.status === 'reconnecting' ? t('activity.reconnecting') : '') : session.stopping ? t('chat.stopping') : session.status==='compacting'?'Organizing conversation context…':session.waitingForQuestion ? t('question.waiting') : session.waitingForPermission ? t('chat.waiting_perm') : session.busy ? (session.status === 'stalled' ? t('activity.stalled') : session.status === 'recovering' ? t('activity.recovery') : session.status === 'reconnecting' ? t('activity.reconnecting') : runningTool ? '' : t(activity.key, activity.vars)) : session.status === 'aborted' ? '' : session.status
  const u = session.usage
  const allowanceMsg = allowanceMessage(allowance, 'chat')
  const lastAssistant = session.messages.length ? session.messages[session.messages.length - 1].id : -1

  return (
    <section
      className={`chat${dragging ? ' dragging' : ''}`}
      onDragOver={(e) => {
        if (!e.dataTransfer.types.includes('Files')) return
        e.preventDefault()
        if (!dragging) setDragging(true)
      }}
      onDragLeave={(e) => {
        if (!e.currentTarget.contains(e.relatedTarget as Node | null)) setDragging(false)
      }}
      onDrop={(e) => {
        if (!e.dataTransfer.files.length) return
        e.preventDefault()
        setDragging(false)
        void attach(Array.from(e.dataTransfer.files))
      }}
    >
      {dragging && <div className="drop-hint">{t('chat.drop')}</div>}
      <KernelBar kernel={kernel} />
      {native.panel}
      <div className="messages" ref={scroller} onScroll={()=>{const el=scroller.current;if(el)follow.current=el.scrollHeight-el.scrollTop-el.clientHeight<100}}>
        {session.resumedWithContext && session.messages.length > 0 && (
          <p className="resumed-note small muted">{t('chat.resumed')}</p>
        )}
        {session.messages.map((m,i)=>{
          const role=buildTurns.get(m.id)
          if(role==='request')return <div key={m.id} className="msg user build-request">{t('build.chat_request')}{m.nativeId&&<button className="link native-edit" disabled={session.busy} title="Edit from this turn; later tracked changes are undone" onClick={()=>void editTurn(m)}>Edit / retry</button>}</div>
          if(role==='reply'){
            const next=session.messages[i+1]
            const lastOfTurn=!next||next.role==='user'
            return <BuildReply key={m.id} message={m} live={session.busy&&m.id===lastAssistant} lastOfTurn={lastOfTurn} files={files} projectDir={projectDir} home={home} onOpenStudy={onOpenStudy} onOpenFile={onOpenFile} onReply={session.reply} onAnswer={session.answerQuestion} onReject={session.rejectQuestion}/>
          }
          return <MessageRow key={m.id} message={m} live={session.busy&&m.id===lastAssistant} files={files} projectDir={projectDir} home={home} onOpenStudy={onOpenStudy} onOpenFile={onOpenFile} onReply={session.reply} onAnswer={session.answerQuestion} onReject={session.rejectQuestion} timestamps={native.timestamps} editable={!session.busy} onEdit={editTurn}/>
        })}
        {buildLive && <BuildChatProgress build={build} program={program} waiting={session.waitingForQuestion || session.waitingForPermission}/>}
        {session.error && <div className="part error">{t('chat.unavailable', { error: session.error })}</div>}
        {statusLine && (
          <div className="status">
            <span className="pulse" /> {statusLine}
          </div>
        )}
      </div>

      {session.pendingPermissions.length > 0 && (
        <div className="permission-requests">
          {session.pendingPermissions.map(part => <PermissionCard key={part.id} part={part} onReply={session.reply} />)}
        </div>
      )}

      {account?.modelAccess === 'none' && !ownKey && (
        <div className="signin-card" role="note">
          <strong>{t(account.signedIn ? 'chat.need_code' : 'chat.need_signin')}</strong>
          <p className="muted small">
            {t(account.signedIn ? 'chat.code_hint' : 'chat.signin_hint')}
          </p>
          <div className="signin-actions">
            <button className="primary" onClick={() => onSettings('account')}>
              {t(account.signedIn ? 'chat.enter_code' : 'chat.signin')}
            </button>
          </div>
        </div>
      )}
      {(account?.modelAccess !== 'none' || ownKey) && agreement === 'needed' && (
        <div className="agreement-lock" role="note">
          <span>{t('chat.agree_lock')}</span>
          <span aria-hidden> · </span>
          <button className="link" onClick={onReview}>{t('chat.review')}</button>
        </div>
      )}
      {(account?.modelAccess === 'none' && !ownKey) || agreement === 'needed' ? null : (
      <div className="composer">
        {native.notice&&<p className="native-notice" role="status">{native.notice}</p>}
        {slash!==null&&<div className="command-menu" role="listbox" aria-label="OpenCode commands">{commands.map((c,i)=><button type="button" role="option" aria-selected={i===commandPick} key={c.name} onMouseDown={e=>e.preventDefault()} onClick={()=>{if(c.name==='help'){setDraft('/');focus();return}void native.execute('/'+c.name);setDraft('')}}><strong>/{c.name}</strong><span>{c.label}</span><small>{c.description}</small></button>)}{!commands.length&&<p>No matching command</p>}</div>}
        {selected.length > 0 && (
          <div className="chips">
            {selected.map((s) => (
              <span key={s.id} className="chip" title={s.id}>
                {s.title}
              </span>
            ))}
            <button className="link" onClick={onClearSelection}>{t('chat.clear')}</button>
          </div>
        )}
        {(attached.length > 0 || importing.length > 0) && (
          <div className="chips attachments">
            {importing.map((name, i) => (
              <span key={'importing:' + name + i} className="chip file busy" aria-busy="true" title={t('chat.attach_preparing')}>
                {t('chat.attach_preparing_named', { name: name.split('\u0000')[0] })}
              </span>
            ))}
            {attached.map((a, i) => (
              <span key={a.rel + i} className="chip file" title={a.rel}>
                <svg viewBox="0 0 12 12" width="11" height="11" aria-hidden>
                  <path d="M3 1.5h4l2 2v7H3z" fill="none" stroke="currentColor" strokeWidth="1.1" strokeLinejoin="round" />
                </svg>
                {a.rel}
                <button type="button" aria-label={t('chat.remove_named', { name: a.name })} onClick={() => setAttached((l) => l.filter((_, j) => j !== i))}>
                  ×
                </button>
              </span>
            ))}
          </div>
        )}
        {attachError && <p className="attach-error small">{attachError}</p>}
        {mention && mention.hits.length > 0 && (
          <div className="mention-menu" role="listbox" aria-label={t('chat.project_files')}>
            {mention.hits.map((f, i) => (
              <button
                key={f.rel}
                type="button"
                role="option"
                aria-selected={i === pick}
                className={i === pick ? 'on' : ''}
                onMouseDown={(e) => {
                  e.preventDefault()
                  insertMention(f)
                }}
              >
                <span className="mention-name">{f.name}</span>
                <span className="mention-path muted">{f.rel}</span>
              </button>
            ))}
          </div>
        )}
        <textarea
          ref={input}
          rows={3}
          value={draft}
          placeholder={session.id ? t('chat.placeholder') : settingUp ? t('chat.setting_up') : t('chat.starting')}
          onChange={(e) => {
            setDraft(e.target.value)
            setCommandPick(0)
            setCaret(e.target.selectionStart)
            setPick(0)
            setMentionOff(false)
          }}
          onSelect={(e) => setCaret(e.currentTarget.selectionStart)}
          onPaste={(e) => {
            const pasted = Array.from(e.clipboardData.files)
            if (pasted.length) {
              e.preventDefault()
              void attach(pasted)
            }
          }}
          onKeyDown={(e) => {
            if (e.nativeEvent.isComposing) return
            if(slash!==null&&commands.length){
              if(e.key==='ArrowDown'||e.key==='ArrowUp'){e.preventDefault();setCommandPick(p=>(p+(e.key==='ArrowDown'?1:commands.length-1))%commands.length);return}
              if(e.key==='Escape'){e.preventDefault();e.stopPropagation();setDraft('');return}
              if(e.key==='Tab'){e.preventDefault();setDraft('/'+commands[Math.min(commandPick,commands.length-1)].name+' ');return}
              if(e.key==='Enter'&&!e.shiftKey){e.preventDefault();beginActivation('composer.command','keyboard');const name=commands[Math.min(commandPick,commands.length-1)].name;if(name==='help'){setDraft('/');return}void native.execute('/'+name);setDraft('');return}
            }
            if (mention && mention.hits.length > 0) {
              if (e.key === 'ArrowDown' || e.key === 'ArrowUp') {
                e.preventDefault()
                const n = mention.hits.length
                setPick((p) => (p + (e.key === 'ArrowDown' ? 1 : n - 1)) % n)
                return
              }
              if (e.key === 'Enter' || e.key === 'Tab') {
                e.preventDefault()
                insertMention(mention.hits[Math.min(pick, mention.hits.length - 1)])
                return
              }
              if (e.key === 'Escape') {
                e.preventDefault()
                e.stopPropagation()
                setMentionOff(true)
                return
              }
            }
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              beginActivation('composer.send', 'keyboard')
              submit()
            }
          }}
        />
        <div className="composer-row">
          <div className="composer-tools">
            {/* The assistant's model is fixed; it is shown, not chosen. The developer path keeps the picker. */}
            {ownKey ? <button className="model-btn" disabled={session.busy} onClick={()=>void native.execute('/models')} title={t('chat.model_own', { provider: OWN_LABELS[ownKey.provider] })}>{shortModelName(native.selection?.model?.modelID ?? ownKey.model ?? OWN_LABELS[ownKey.provider])}</button>
              : devModels ? <ModelPicker model={model} account={account} onChange={onModel} onOther={() => onSettings('models')} /> : <span className="model-btn model-fixed muted small" title={t('chat.model_fixed')}>{shortModelName(native.selection?.model?.modelID??model)}</span>}
            <button type="button" className="ghost icon attach-btn" aria-label={t('chat.attach')} title={t('chat.attach')} disabled={!session.id} onClick={() => { picking.current = claimAction('source.import', true); fileInput.current?.click() }}>
              <svg viewBox="0 0 16 16" width="15" height="15" aria-hidden>
                <path d="M11.5 5.5l-5 5a1.4 1.4 0 002 2l5-5a2.8 2.8 0 00-4-4l-5 5a4.2 4.2 0 006 6l4-4" fill="none" stroke="currentColor" strokeWidth="1.3" strokeLinecap="round" />
              </svg>
            </button>
            <input
              ref={fileInput}
              type="file"
              multiple
              hidden
              onChange={(e) => {
                void attach(Array.from(e.target.files ?? []), picking.current ?? undefined)
                picking.current = null
                e.target.value = ''
              }}
            />
          </div>
          <span className="muted small composer-hint">
            {session.busy ? t(busyEnter === 'queue' ? 'chat.enter_queues' : 'chat.enter_interrupts') : t('chat.enter_send')}
          </span>
          {session.busy && !canSend ? (
            <button className="stop" onClick={session.abort}>{t('chat.stop')}</button>
          ) : (
            <button className="primary" disabled={!canSend} onClick={submit}>
              {session.busy ? t(busyEnter === 'queue' ? 'chat.queue' : 'chat.interrupt') : t('chat.send')}
            </button>
          )}
        </div>
      </div>
      )}
      {hosted && allowanceMsg && <div className="usage-line small muted allowance-low">{t(allowanceMsg.key, allowanceMsg.vars)}</div>}
      {u.input + u.output > 0 && (
        <div
          className="usage-line small muted"
          title={`Input ${u.input.toLocaleString()} tokens\nOutput ${u.output.toLocaleString()} tokens\nReasoning ${u.reasoning.toLocaleString()} tokens${u.cost > 0 ? `\nCost ${money(u.cost)}` : ''}`}
        >
          {native.selection?.agent&&<>{native.selection.agent} · </>}{shortModelName(native.selection?.model?.modelID??model)} · {compact(u.input)} in · {compact(u.output)} out{u.cost > 0 ? ` · ${money(u.cost)} this thread` : ''}
        </div>
      )}
      {session.queue.length > 0 && (
        <div className="queue" aria-label={t('chat.queued_aria')}>
          <div className="queue-head small muted">
            {t('chat.queued')}
            {session.busy && (
              <button className="link" onClick={session.abort}>
                {t('chat.stop_lower')}
              </button>
            )}
          </div>
          {session.queue.map((q) => (
            <QueuedItem key={q.id} text={q.text} onEdit={(t) => session.editQueued(q.id, t)} onRemove={() => session.removeQueued(q.id)} />
          ))}
        </div>
      )}
    </section>
  )
}

const MessageRow = memo(function MessageRow({message:m,live,files,projectDir,home,onOpenStudy,onOpenFile,onReply,onAnswer,onReject,timestamps,editable,onEdit}:{editable:boolean;onEdit(message:Session['messages'][number]):void;message:Session['messages'][number];live:boolean;files:ProjectEntry[];projectDir:string;home?:string;onOpenStudy():void;onOpenFile(path:string):void;onReply(id:string,response:PermissionReply):void;onAnswer(id:string,answers:string[][]):Promise<void>;onReject(id:string):Promise<void>;timestamps:boolean}){
  return <div className={`msg ${m.role}`}>
    {timestamps&&m.at&&<time className="muted small">{new Date(m.at).toLocaleString()}</time>}
    {groupParts(m.parts).map((g,i,all)=>g.tools?<div key={i}><ToolGroup parts={g.tools} live={live&&i===all.length-1} onOpenStudy={onOpenStudy} projectDir={projectDir} home={home}/><WrittenCards parts={g.tools} files={files} projectDir={projectDir} onOpenStudy={onOpenStudy} onOpenFile={onOpenFile}/></div>:<PartView key={i} part={g.part!} role={m.role} onReply={onReply} onAnswer={onAnswer} onReject={onReject}/>)}
    {m.role==='assistant'&&!live&&<CopyMessage message={m.parts}/>}
    {m.role==='user'&&m.nativeId&&<button className="link native-edit" disabled={!editable} title="Edit from this turn; later tracked changes are undone" onClick={()=>onEdit(m)}>Edit / retry</button>}
  </div>
})

/** One reply in the paper build: during the build only questions and errors show (the progress card says the
 *  rest); afterwards the final report shows, with the build's steps folded away underneath. */
const BuildReply = memo(function BuildReply({message:m,live,lastOfTurn,files,projectDir,home,onOpenStudy,onOpenFile,onReply,onAnswer,onReject}:{message:Session['messages'][number];live:boolean;lastOfTurn:boolean;files:ProjectEntry[];projectDir:string;home?:string;onOpenStudy():void;onOpenFile(path:string):void;onReply(id:string,response:PermissionReply):void;onAnswer(id:string,answers:string[][]):Promise<void>;onReject(id:string):Promise<void>}){
  // What the researcher may need during the build: questions with the text that explains them, errors, failed steps.
  const asks=new Set<Part>()
  m.parts.forEach((p,i)=>{if(p.kind==='question'){asks.add(p);const before=m.parts.slice(0,i).reverse().find(x=>x.kind==='text');if(before)asks.add(before)}})
  const needsYou=m.parts.filter(p=>asks.has(p)||p.kind==='error'||(p.kind==='permission'&&(p.resolved||p.expired))||(p.kind==='tool'&&p.state==='error'))
  const report=!live&&lastOfTurn?m.parts.filter((p):p is Extract<Part,{kind:'text'}>=>p.kind==='text'&&p.text.trim().length>0).at(-1):undefined
  const steps=m.parts.filter(p=>!needsYou.includes(p)&&p!==report)
  if(!needsYou.length&&!report&&(live||!steps.length))return null
  return <div className="msg assistant build-reply">
    {needsYou.map((p,i)=>p.kind==='tool'?<div key={i}><div className="part error">{t('build.chat_step_failed',{step:p.detail||p.tool})}</div><ToolGroup parts={[p]} live={false} onOpenStudy={onOpenStudy} projectDir={projectDir} home={home}/></div>:<PartView key={i} part={p} role="assistant" onReply={onReply} onAnswer={onAnswer} onReject={onReject}/>)}
    {report&&<div className="part text md-part"><Markdown text={report.text}/></div>}
    {!live&&steps.length>0&&<details className="build-steps-log"><summary className="muted small">{t('build.chat_steps')}</summary>
      {groupParts(steps).map((g,i)=>g.tools?<div key={i}><ToolGroup parts={g.tools} live={false} onOpenStudy={onOpenStudy} projectDir={projectDir} home={home}/><WrittenCards parts={g.tools} files={files} projectDir={projectDir} onOpenStudy={onOpenStudy} onOpenFile={onOpenFile}/></div>:<PartView key={i} part={g.part!} role="assistant" onReply={onReply} onAnswer={onAnswer} onReject={onReject}/>)}
    </details>}
    {report&&<CopyMessage message={[report]}/>}
  </div>
})

/** The build's progress by the Study document's sections: done, being extracted, still to come. */
function BuildChatProgress({build,program,waiting}:{build?:PaperBuildState;program?:unknown;waiting:boolean}){
  let sections:ReturnType<typeof buildSections>
  try{sections=buildSections(programForProgress(program),{status:build?.status??'running',phase:build?.phase??'reading'})}
  catch{sections=buildSections(null,{status:'running',phase:build?.phase??'reading'})} // never let a checkpoint break the chat
  const label=(s:{id:string;title:string})=>s.id.startsWith('study:')?s.title:t(`build.section_${s.id}`)
  return <div className="build-chat-progress" role="status" aria-live="polite">
    <strong>{t('build.title')}</strong>
    <ol>{sections.map(s=><li key={s.id} className={s.state} aria-current={s.state==='current'?'step':undefined}>
      <span>{label(s)}</span>
      <span className="muted small">{s.state==='done'?t('build.section_done'):s.state==='current'?t('build.section_current'):''}{s.detail&&s.state!=='done'?` · ${s.detail.done}/${s.detail.total}`:''}</span>
    </li>)}</ol>
    {waiting&&<p className="small">{t('build.chat_waiting')}</p>}
  </div>
}

function QueuedItem({ text, onEdit, onRemove }: { text: string; onEdit(t: string): void; onRemove(): void }) {
  const [editing, setEditing] = useState(false)
  const [value, setValue] = useState(text)
  const done = () => {
    setEditing(false)
    if (value.trim()) onEdit(value.trim())
    else onRemove()
  }
  return (
    <div className="queue-item">
      {editing ? (
        <textarea
          autoFocus
          rows={2}
          value={value}
          onChange={(e) => setValue(e.target.value)}
          onBlur={done}
          onKeyDown={(e) => {
            if (e.key === 'Enter' && !e.shiftKey) {
              e.preventDefault()
              done()
            }
            if (e.key === 'Escape') {
              e.stopPropagation()
              setValue(text)
              setEditing(false)
            }
          }}
        />
      ) : (
        <span className="queue-text" title={text}>{text}</span>
      )}
      {!editing && (
        <>
          <button className="link" onClick={() => { setValue(text); setEditing(true) }}>{t('chat.edit')}</button>
          <button className="link" aria-label={t('chat.remove_queue')} onClick={onRemove}>{t('chat.remove')}</button>
        </>
      )}
    </div>
  )
}

function CopyMessage({ message }: { message: Part[] }) {
  const [done, setDone] = useState(false)
  const text = message.flatMap((p) => (p.kind === 'text' ? [p.text] : [])).join('\n\n').trim()
  if (!text) return null
  return (
    <button
      className="copy-msg"
      onClick={() => {
        void copyText(text)
        setDone(true)
        window.setTimeout(() => setDone(false), 1400)
      }}
    >
      {t(done ? 'chat.copied' : 'chat.copy')}
    </button>
  )
}

/** Consecutive tool calls form one group; everything else stands alone. */
function groupParts(parts: Part[]): { tools?: Extract<Part, { kind: 'tool' }>[]; part?: Part }[] {
  const out: { tools?: Extract<Part, { kind: 'tool' }>[]; part?: Part }[] = []
  for (const p of parts) {
    if (p.kind === 'tool' && p.tool === 'question' && parts.some(x => x.kind === 'question')) continue
    if (p.kind === 'tool') {
      const last = out[out.length - 1]
      if (last?.tools) last.tools.push(p)
      else out.push({ tools: [p] })
    } else out.push({ part: p })
  }
  return out
}

function PartView({ part, role, onReply, onAnswer, onReject }: { part: Part; role: 'user' | 'assistant'; onReply(id: string, response: PermissionReply): void; onAnswer(id: string, answers: string[][]): Promise<void>; onReject(id: string): Promise<void> }) {
  if (part.kind === 'text') {
    return role === 'assistant' ? (
      <div className="part text md-part">
        <Markdown text={part.text} />
      </div>
    ) : approvalRequest(part.text) !== null ? (
      <div className="part text"><strong className="sim-confirmed">{t('sim.confirmed')}</strong>{approvalRequest(part.text) ? <> {approvalRequest(part.text)}</> : null}</div>
    ) : (
      <div className="part text">{part.text}</div>
    )
  }
  if (part.kind === 'reasoning') return <details><summary>Reasoning</summary><Markdown text={part.text}/></details>
  if (part.kind === 'native') return <NativeValue value={part.data} label={part.type}/>
  if (part.kind === 'error') return <div className="part error">{part.text}</div>
  if (part.kind === 'question') return <QuestionCard part={part} onAnswer={onAnswer} onReject={onReject} />
  if (part.kind === 'permission' && (part.resolved || part.expired)) return <PermissionCard part={part} onReply={onReply} />
  return null
}

/** Inline cards for what the agent wrote in this run of steps: results, exports, the study document. */
function WrittenCards({ parts, files, projectDir, onOpenStudy, onOpenFile }: { parts: Extract<Part, { kind: 'tool' }>[]; files: ProjectEntry[]; projectDir: string; onOpenStudy(): void; onOpenFile(path: string): void }) {
  const seen = new Set<string>()
  const cards: { entry: ProjectEntry; study: boolean }[] = []
  for (const p of parts) {
    const a = classifyTool(p, projectDir)
    const rel = a.type === 'write-result' ? a.rel : a.type === 'write-study' ? 'program.json' : null
    if (!rel || seen.has(rel)) continue
    seen.add(rel)
    const entry = files.find((f) => f.rel === rel)
    if (entry) cards.push({ entry, study: rel === 'program.json' })
  }
  if (!cards.length) return null
  return (
    <div className="acards">
      {cards.map(({ entry, study }) => (
        <ArtifactCard
          key={entry.path}
          entry={entry}
          title={study ? t('artifact.study_title') : undefined}
          kindLabel={study ? t('kind.study') : undefined}
          onOpen={(e) => {
            track('artifact.open_from_chat', { target: e.ext })
            if (study) onOpenStudy()
            else onOpenFile(e.path)
          }}
        />
      ))}
    </div>
  )
}
