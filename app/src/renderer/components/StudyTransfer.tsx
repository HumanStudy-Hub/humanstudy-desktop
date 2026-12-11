// "Download this study" (a small dialog: what goes in, how large) and the notice shown while a downloaded study opens
// or when it cannot. The work happens in the main process (src/main/study-transfer.ts); on the web edition the save
// becomes a browser download and the picked or dropped file is uploaded first (web/browser-electron.ts).
import { useEffect, useMemo, useRef, useState } from 'react'
import type { PublishPrepared, PublishProfile, PublishResult, ShareLayer, ShareLayerState, SharePreview, ShareResult, StudyExportPreview, StudyTransferFailure } from '../../preload/types'
import { t } from '../i18n'
import { WEB_EDITION } from '../edition'
import { errorText } from './SettingsDialog'
/** Pictures cannot be checked for private content automatically; the confirmation says so. */
const IMAGE_FILE = /\.(?:png|jpe?g|gif|webp|bmp|tiff?)$/i

/** "830 bytes", "12.4 MB" (decimal units, as Finder and Explorer show file sizes). */
export function formatBytes(n: number): string {
  if (n < 1000) return `${n} B`
  const units = ['KB', 'MB', 'GB']
  let v = n / 1000
  let i = 0
  while (v >= 1000 && i < units.length - 1) { v /= 1000; i++ }
  return `${v >= 100 ? Math.round(v) : v.toFixed(1).replace(/\.0$/, '')} ${units[i]}`
}

/** The plain sentence for a failure; never shows the internal reason (file lists, checksums, zip details). */
export function transferErrorText(r: StudyTransferFailure, kind: 'import' | 'export'): string {
  const file = r.file ?? ''
  const key = kind === 'export' && (r.code === 'too-large' || r.code === 'unsafe') ? `transfer.err_export_${r.code}` : `transfer.err_${r.code}`
  const text = t(key, { file, detail: r.detail ?? '' })
  // A reason about one file without a file name reads better without the empty brackets.
  return file ? text : text.replace(/\s*[（(]\s*[）)]/, '')
}

/** True for a file that looks like a downloaded study (the dropped file's own name; online it is uploaded later). */
export const isStudyFile = (name: string): boolean => /\.zip$/i.test(name)

/** Why the runnable experiment (layer 2) cannot be shared, in plain words; the exporter's own sentence otherwise. */
export function layerReason(state: ShareLayerState): string {
  if (state.code && state.code !== 'blocked') return t(`share.why_${state.code}`)
  return state.reason || t('share.why_blocked')
}

export function shareErrorText(r: Extract<ShareResult, { ok: false }>): string {
  if (r.code === 'runtime') return t('share.why_runtime')
  if (r.code === 'not-project') return t('transfer.err_not-project')
  return r.detail ? t('share.err_detail', { detail: r.detail }) : t('share.err')
}

/** A failed publish in plain words. The Hub's own sentence is shown verbatim when it sent one. */
export function publishErrorText(r: Extract<PublishResult, { ok: false }>): string {
  if (r.message) return r.message
  if (r.code === 'runtime') return t('share.why_runtime')
  if (r.code === 'not-project') return t('transfer.err_not-project')
  if (r.code === 'refused-files') return t('share.publish_refused', { files: (r.files ?? []).join(', ') })
  if (r.code === 'private-content') return t('share.publish_err_private-content', { file: (r.files ?? [])[0] ?? 'CONTRIBUTION.json' })
  if ((r.code === 'failed' || r.code === 'invalid') && r.detail) return t('share.publish_err_detail', { detail: r.detail })
  const text = t(`share.publish_err_${r.code}`)
  return r.detail && (r.code === 'upload' || r.code === 'hub') ? `${text} (${r.detail})` : text
}

/** Why the chosen layer cannot go to the community library, before anything is built; '' when it can. The Hub takes
 *  a runnable experiment only as a draft whose sources all ship openly. (AI-trial pages are left on this computer.) */
export function publishBlock(chosen: ShareLayerState, experiment: boolean): string {
  if (experiment && chosen.validated === 'library') return t('share.publish_err_experiment-library')
  if (experiment && (chosen.getFromSource ?? 0) > 0) return t('share.publish_err_experiment-held')
  return ''
}

/** Stops the agent can fix: missing paper title / first author / year, and source wording copied into program.json
 *  outside the fields the exporter withholds by itself (the exporter names where). The button hands it over. */
const PAPER_META = /paper title, first author and (publication )?year|论文标题、第一作者和年份/i
const COPIED_WORDING = /(Restricted|Held) source wording appears in program\.json(?: at (.+?))?\. Keep the material/
export const PAPER_META_PROMPT = 'Publishing needs the paper\'s title, first author and publication year. Take them from the paper in this project and put them in program.json "source": "title" as printed, "authors" as one string ("First Author, Second Author, …"), "venue" ending with the year in parentheses, e.g. "Journal, 12(3), 45-67 (1981)", and "doi" only if the paper prints one. Keep the other source fields as they are. Do not guess: if the paper is not in the project, ask me. Tell me when it is ready to publish again.'
export function copiedWordingPrompt(where: string | undefined): string {
  return 'Publishing stopped: program.json repeats wording from a source that cannot be redistributed' + (where ? ` (at ${where.trim()}; "#n" is the n-th entry counted from 0, "(key)" means the key itself)` : '') +
    '. Rewrite those strings in your own words, or shorten them, so they no longer repeat any phrase or sentence of the source; keep their meaning, the evidence links and the rest of program.json unchanged. If the copied text is an id or a key, rename it and update every reference to it. Fields marked "Get from source" are already handled: leave them. Do not move the wording to another field. If the list ends with "and N more", the next publish attempt lists the rest. Tell me when it is ready to publish again.'
}
export function agentFix(text: string | undefined | null): { label: string; prompt: string } | null {
  if (!text) return null
  const copied = COPIED_WORDING.exec(text)
  if (copied) return { label: t('share.fix_wording'), prompt: copiedWordingPrompt(copied[2]) }
  if (PAPER_META.test(text)) return { label: t('share.fix_paper'), prompt: PAPER_META_PROMPT }
  return null
}
function PaperMetaFix({ text, onAskAgent }: { text: string | undefined | null; onAskAgent?(text: string): void }) {
  const fix = onAskAgent ? agentFix(text) : null
  if (!fix || !onAskAgent) return null
  return <p><button className="primary" onClick={() => onAskAgent(fix.prompt)}>{fix.label}</button></p>
}

const NAME_KEY = 'humanstudy.publish.name'
const rememberedName = (): string => { try { return localStorage.getItem(NAME_KEY) ?? '' } catch { return '' } }
const rememberName = (name: string): void => { try { localStorage.setItem(NAME_KEY, name) } catch { /* a convenience only */ } }

/** Publish to community. The ZIP is built when this opens; the user reviews its exact files, the name and the
 *  affiliation, and only those bytes are uploaded. Submitting opens a public pull request right away. */
function PublishConfirm({ dir, layer, results, busy, setBusy, onBack, onDone, onAskAgent }: { dir: string; layer: ShareLayer; results: string[]; busy: boolean; setBusy(b: boolean): void; onBack(): void; onDone(): void; onAskAgent?(text: string): void }) {
  const [profile, setProfile] = useState<PublishProfile | null>(null)
  const [built, setBuilt] = useState<Extract<PublishPrepared, { ok: true }> | null>(null)
  const [name, setName] = useState('')
  const [affiliation, setAffiliation] = useState('')
  const [reviewed, setReviewed] = useState(false)
  const [error, setError] = useState('')
  const [notice, setNotice] = useState('')
  const [uncertain, setUncertain] = useState(false)
  const [prUrl, setPrUrl] = useState('')
  const [round, setRound] = useState(0)
  const token = useRef('')
  useEffect(() => {
    let live = true
    window.humanstudy.projects.publishProfile().then(
      (p) => { if (live) { setProfile(p); setName((n) => n || p.name || rememberedName()); setAffiliation((a) => a || p.affiliation) } },
      () => { if (live) setProfile({ signedIn: false, name: '', affiliation: '' }) },
    )
    return () => { live = false }
  }, [])
  useEffect(() => {
    let live = true
    setBuilt(null)
    setReviewed(false)
    setBusy(true)
    window.humanstudy.projects.publishPrepare(dir, { layer, results }).then(
      (r) => {
        if (!live) { if (r.ok) void window.humanstudy.projects.publishDiscard(r.token); return }
        if (r.ok) { token.current = r.token; setBuilt(r) } else setError(publishErrorText(r))
      },
      (e: unknown) => { if (live) setError(errorText(e, t('share.publish_err_failed'))) },
    ).finally(() => { if (live) setBusy(false) })
    return () => { live = false }
  }, [dir, layer, results, round])
  // A prepared ZIP that is not submitted is removed when the confirmation closes.
  useEffect(() => () => { if (token.current) void window.humanstudy.projects.publishDiscard(token.current) }, [])
  const finish = (url: string) => { token.current = ''; setPrUrl(url) }
  const submit = async () => {
    if (busy || !built || !reviewed || !name.trim() || !profile?.signedIn) return
    setBusy(true)
    setError('')
    setNotice('')
    try {
      const r = await window.humanstudy.projects.publishSubmit(built.token, {
        publicReviewed: true, again: uncertain,
        contributor: { name: name.trim(), ...(affiliation.trim() ? { affiliation: affiliation.trim() } : {}) },
      })
      if (r.ok) { rememberName(name.trim()); return finish(r.prUrl) }
      if (r.code === 'changed') { token.current = ''; setNotice(t('share.publish_changed')); setRound((n) => n + 1); return }
      if (r.code === 'maybe-submitted') setUncertain(true)
      setError(publishErrorText(r))
    } catch (e) {
      setError(errorText(e, t('share.publish_err_failed')))
    } finally {
      setBusy(false)
    }
  }
  const lookup = async () => {
    if (busy || !built) return
    setBusy(true)
    try {
      const r = await window.humanstudy.projects.publishLookup(built.token)
      if (r.ok) return finish(r.prUrl)
      setError(publishErrorText(r))
    } catch (e) {
      setError(errorText(e, t('share.publish_err_failed')))
    } finally {
      setBusy(false)
    }
  }
  if (prUrl) return (
    <>
      <p className="transfer-text">{t('share.published')}</p>
      <p className="small muted transfer-file">{prUrl}</p>
      <div className="row-end">
        <button className="ghost" onClick={() => void window.humanstudy.community.openExternal(prUrl)}>{t('share.published_open')}</button>
        <button className="primary" autoFocus onClick={onDone}>{t('transfer.done')}</button>
      </div>
    </>
  )
  return (
    <>
      <h3 className="transfer-label">{t('share.publish')}</h3>
      <p className="small transfer-hint">{t('share.publish_hint')}</p>
      {notice && <p className="small">{notice}</p>}
      {!built && !error && <p className="muted small">{t('transfer.preparing')}</p>}
      {built && (
        <details className="small transfer-size" open>
          <summary>{t('share.file_list', { n: built.files.length })}</summary>
          <ul className="transfer-list">
            {built.files.map((f) => <li key={f}><span className="transfer-file">{f}</span>{IMAGE_FILE.test(f) && <span className="muted small">{t('share.publish_image_unchecked')}</span>}</li>)}
            {built.keptLocal.map((f) => <li key={f}><span className="transfer-file muted">{f}</span><span className="muted small">{t('share.publish_kept_local')}</span></li>)}
          </ul>
        </details>
      )}
      {built && built.files.some((f) => IMAGE_FILE.test(f)) && <p className="small">{t('share.publish_images_hint')}</p>}
      {profile && !profile.signedIn && <p className="home-error">{t('share.publish_err_not-signed-in')}</p>}
      {profile?.signedIn && built && (
        <>
          <label className="small">
            {t('share.publish_name')}
            <input type="text" value={name} maxLength={200} disabled={busy} onChange={(e) => setName(e.target.value)} autoFocus={!name} />
          </label>
          <label className="small">
            {t('share.publish_affiliation')}
            <input type="text" value={affiliation} maxLength={300} disabled={busy} onChange={(e) => setAffiliation(e.target.value)} />
          </label>
          <label className="small">
            <input type="checkbox" checked={reviewed} disabled={busy} onChange={(e) => setReviewed(e.target.checked)} />
            {' '}{t('share.publish_reviewed')}
          </label>
        </>
      )}
      {error && <p className="home-error">{error}</p>}
      <PaperMetaFix text={error} onAskAgent={onAskAgent} />
      <div className="row-end">
        <button className="ghost" onClick={onBack} disabled={busy}>{t('share.publish_back')}</button>
        {uncertain && <button className="ghost" onClick={() => void lookup()} disabled={busy}>{t('share.publish_check')}</button>}
        <button className="primary" onClick={() => void submit()} disabled={busy || !built || !profile?.signedIn || !reviewed || !name.trim()}>
          {busy && built ? t('share.publishing') : t(uncertain ? 'share.publish_again' : 'share.publish_submit')}
        </button>
      </div>
    </>
  )
}

/** Sharing in three layers: the study overview, the runnable experiment, and ticked results and materials. */
function ShareChoices({ dir, busy, setBusy, onSaved, onCancel, onAskAgent }: { dir: string; busy: boolean; setBusy(b: boolean): void; onSaved(name: string): void; onCancel(): void; onAskAgent?(text: string): void }) {
  const [plan, setPlan] = useState<SharePreview | null>(null)
  const [layer, setLayer] = useState<ShareLayer>('overview')
  const [ticked, setTicked] = useState<Set<string>>(() => new Set())
  const [error, setError] = useState('')
  const [publishing, setPublishing] = useState(false)
  useEffect(() => {
    let live = true
    window.humanstudy.projects.sharePreview(dir).then(
      (p) => { if (live) setPlan(p) },
      (e: unknown) => { if (live) setError(errorText(e, t('share.err'))) },
    )
    return () => { live = false }
  }, [dir])
  const chosen = plan ? (layer === 'experiment' && plan.experiment.available ? plan.experiment : plan.overview) : null
  const files = useMemo(() => {
    if (!plan || !chosen) return []
    const extra = plan.results.filter((r) => ticked.has(r.id)).flatMap((r) => r.files)
    return [...chosen.files, ...extra].sort()
  }, [plan, chosen, ticked])
  const toggle = (id: string, on: boolean) => setTicked((prev) => {
    const next = new Set(prev)
    if (on) next.add(id); else next.delete(id)
    return next
  })
  const save = async () => {
    if (!plan || !chosen?.available || busy) return
    setBusy(true)
    setError('')
    try {
      const r = await window.humanstudy.projects.shareStudy(dir, { layer: layer === 'experiment' && plan.experiment.available ? 'experiment' : 'overview', results: [...ticked] })
      if (!r) return
      if (!r.ok) return setError(shareErrorText(r))
      onSaved(r.savedPath.split(/[\\/]/).pop() || r.savedPath)
    } catch (e) {
      setError(errorText(e, t('share.err')))
    } finally {
      setBusy(false)
    }
  }
  const experiment = Boolean(plan && layer === 'experiment' && plan.experiment.available)
  const blocked = chosen?.available ? publishBlock(chosen, experiment) : ''
  const tickedIds = useMemo(() => [...ticked].sort(), [ticked])
  if (publishing && plan && chosen?.available) return (
    <>
      <PublishConfirm dir={dir} layer={experiment ? 'experiment' : 'overview'} results={tickedIds} busy={busy} setBusy={setBusy} onBack={() => setPublishing(false)} onDone={onCancel} onAskAgent={onAskAgent} />
    </>
  )
  const resultName = (id: string, kind: string) => kind === 'trial' ? t('share.trial', { name: id.split('/').pop() ?? id }) : id.replace(/^artifacts\//, '')
  return (
    <>
      <p className="transfer-text muted">{t('share.intro')}</p>
      {!plan && !error && <p className="muted small">{t('transfer.preparing')}</p>}
      {plan && (
        <>
          <div className="consent-choices" role="radiogroup" aria-label={t('share.layers')}>
            <label className="consent-choice">
              <input type="radio" name="share-layer" checked={layer === 'overview'} disabled={busy || !plan.overview.available} onChange={() => setLayer('overview')} />
              <span>
                <strong>{t('share.overview')}</strong>
                <span className="muted small">{t('share.overview_includes')}</span>
                {plan.overview.available && (plan.overview.withheld ?? 0) > 0 && <span className="muted small">{t('share.withheld', { n: plan.overview.withheld ?? 0 })}</span>}
                {!plan.overview.available && <span className="small home-error">{layerReason(plan.overview)}</span>}
                {!plan.overview.available && <PaperMetaFix text={layerReason(plan.overview)} onAskAgent={onAskAgent} />}
              </span>
            </label>
            <label className="consent-choice">
              <input type="radio" name="share-layer" checked={layer === 'experiment' && plan.experiment.available} disabled={busy || !plan.experiment.available} onChange={() => setLayer('experiment')} />
              <span>
                <strong>{t('share.experiment')}</strong>
                <span className="muted small">{t('share.experiment_includes')}</span>
                {plan.experiment.available
                  ? <span className="muted small">{t(plan.experiment.validated === 'library' ? 'share.validated' : 'share.checked')}</span>
                  : <span className="small">{layerReason(plan.experiment)}</span>}
              </span>
            </label>
          </div>
          <h3 className="transfer-label">{t('share.results')}</h3>
          <p className="muted small transfer-hint">{t('share.results_hint')}</p>
          {plan.results.length === 0 ? <p className="muted small">{t('share.results_none')}</p> : (
            <ul className="transfer-list private">
              {plan.results.map((r) => (
                <li key={r.id}>
                  <label>
                    <input type="checkbox" checked={ticked.has(r.id)} disabled={busy || Boolean(r.blocked)} onChange={(e) => toggle(r.id, e.target.checked)} />
                    <span>
                      <span className="transfer-file">{resultName(r.id, r.kind)}</span>
                      {r.blocked && <span className="muted small transfer-hint">{t('share.blocked', { why: r.blocked })}</span>}
                    </span>
                  </label>
                  <span className="muted small">{formatBytes(r.bytes)}</span>
                </li>
              ))}
            </ul>
          )}
          {chosen?.available && (
            <details className="small transfer-size">
              <summary>{t('share.file_list', { n: files.length })}</summary>
              <ul className="transfer-list">
                {files.map((f) => <li key={f}><span className="transfer-file">{f}</span></li>)}
              </ul>
            </details>
          )}
          <p className="small muted transfer-size">{t('share.never')}</p>
          {blocked && <p className="small muted">{blocked}</p>}
          <PaperMetaFix text={blocked} onAskAgent={onAskAgent} />
        </>
      )}
      {error && <p className="home-error">{error}</p>}
      <PaperMetaFix text={error} onAskAgent={onAskAgent} />
      <div className="row-end">
        <button className="ghost" onClick={onCancel} disabled={busy}>{t('home.cancel')}</button>
        <button className="ghost" onClick={() => setPublishing(true)} disabled={!chosen?.available || busy || Boolean(blocked)} title={blocked || undefined}>
          {t('share.publish')}
        </button>
        <button className="primary" onClick={() => void save()} disabled={!chosen?.available || busy}>
          {busy ? t('transfer.saving') : t('share.save')}
        </button>
      </div>
    </>
  )
}

export function ExportStudyDialog({ dir, onClose, initialMode = 'copy', onAskAgent }: { dir: string; onClose(): void; initialMode?: 'copy' | 'share'; onAskAgent?(text: string): void }) {
  const [mode, setMode] = useState<'copy' | 'share'>(initialMode)
  const [preview, setPreview] = useState<StudyExportPreview | null>(null)
  const [conversations, setConversations] = useState(true)
  const [busy, setBusy] = useState(false)
  const [error, setError] = useState('')
  const [saved, setSaved] = useState('')
  const [chatLeftOut, setChatLeftOut] = useState(false)
  const box = useRef<HTMLDivElement>(null)

  useEffect(() => {
    box.current?.focus()
    let live = true
    window.humanstudy.projects.exportPreview(dir).then(
      // a released study's chat history never goes in: it may quote original wording the researcher supplied
      (p) => { if (live) { setPreview(p); if (p.released) setConversations(false) } },
      (e: unknown) => { if (live) setError(errorText(e, t('transfer.err_not-project'))) },
    )
    return () => { live = false }
  }, [dir])
  useEffect(() => {
    const keys = (e: KeyboardEvent) => { if (e.key === 'Escape' && !busy) { e.preventDefault(); onClose() } }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  }, [busy, onClose])

  const size = useMemo(() => {
    if (!preview) return { bytes: 0, files: 0 }
    // Private files are included (the researcher's own copy), except in a released study; the chat history can be
    // left out.
    const priv = preview.released ? [] : preview.privateFiles
    return {
      bytes: preview.study.bytes + (conversations ? preview.conversations.bytes : 0) + priv.reduce((n, f) => n + f.bytes, 0),
      files: preview.study.files + (conversations ? preview.conversations.files : 0) + priv.length,
    }
  }, [preview, conversations])
  const tooBig = Boolean(preview && (size.bytes > preview.limits.maxTotalBytes || size.files > preview.limits.maxFiles))

  const save = async () => {
    if (!preview || busy) return
    setBusy(true)
    setError('')
    try {
      const r = await window.humanstudy.projects.exportStudy(dir, { conversations })
      if (!r) return // the save dialog was cancelled
      if (!r.ok) return setError(transferErrorText(r, 'export'))
      setChatLeftOut(r.chatLeftOut === true)
      setSaved(r.savedPath.split(/[\\/]/).pop() || r.savedPath)
    } catch (e) {
      setError(errorText(e, t('transfer.err_export_title')))
    } finally {
      setBusy(false)
    }
  }

  return (
    <div className="overlay" onClick={(e) => { if (e.target === e.currentTarget && !busy) onClose() }}>
      <div className="consent-dialog transfer-dialog" role="dialog" aria-modal="true" aria-label={t('transfer.download')} tabIndex={-1} ref={box}>
        <h2>{t('transfer.download')}</h2>
        {!saved && (
          <div className="consent-choices" role="radiogroup" aria-label={t('share.mode')}>
            <label className="consent-choice">
              <input type="radio" name="transfer-mode" checked={mode === 'copy'} disabled={busy} onChange={() => setMode('copy')} />
              <span><strong>{t('share.mode_copy')}</strong><span className="muted small">{t('share.mode_copy_hint')}</span></span>
            </label>
            <label className="consent-choice">
              <input type="radio" name="transfer-mode" checked={mode === 'share'} disabled={busy} onChange={() => setMode('share')} />
              <span><strong>{t('share.mode_share')}</strong><span className="muted small">{t('share.mode_share_hint')}</span></span>
            </label>
          </div>
        )}
        {saved ? (
          <>
            <p className="transfer-text">{mode === 'share' ? t(WEB_EDITION ? 'share.saved_web' : 'share.saved', { name: saved }) : t(WEB_EDITION ? 'transfer.saved_web' : 'transfer.saved', { name: saved }) + (chatLeftOut ? ' ' + t('transfer.chat_left_out') : '')}</p>
            <div className="row-end">
              <button className="primary" autoFocus onClick={onClose}>{t('transfer.done')}</button>
            </div>
          </>
        ) : mode === 'share' ? (
          <ShareChoices dir={dir} busy={busy} setBusy={setBusy} onSaved={setSaved} onCancel={onClose} onAskAgent={onAskAgent && ((text) => { onClose(); onAskAgent(text) })} />
        ) : (
          <>
            <p className="transfer-text muted">{t('transfer.intro')}</p>
            {!preview && !error && <p className="muted small">{t('transfer.preparing')}</p>}
            {preview && (
              <>
                <h3 className="transfer-label">{t('transfer.included')}</h3>
                <ul className="transfer-list">
                  <li>
                    <input type="checkbox" checked disabled aria-hidden />
                    <span>{t(preview.hasPaper ? 'transfer.study_files_paper' : 'transfer.study_files', { n: preview.study.files })}</span>
                    <span className="muted small">{formatBytes(preview.study.bytes)}</span>
                  </li>
                  {preview.privateFiles.length > 0 && (
                    <li>
                      <input type="checkbox" checked={!preview.released} disabled aria-hidden />
                      <span>
                        {preview.released
                          ? t(preview.privateFiles.length === 1 ? 'transfer.private_kept_one' : 'transfer.private_kept_n', { n: preview.privateFiles.length })
                          : t(preview.privateFiles.length === 1 ? 'transfer.private_one' : 'transfer.private_n', { n: preview.privateFiles.length })}
                        <span className="muted small transfer-hint">{t(preview.released ? 'transfer.private_kept_hint' : 'transfer.private_hint')}</span>
                      </span>
                      <span className="muted small">{formatBytes(preview.privateFiles.reduce((n, f) => n + f.bytes, 0))}</span>
                    </li>
                  )}
                  {preview.conversations.count > 0 && (
                    <li>
                      <label>
                        <input type="checkbox" checked={conversations} disabled={busy || preview.released} onChange={(e) => setConversations(e.target.checked)} />
                        <span>
                          {preview.conversations.count === 1 ? t('transfer.conversations_one') : t('transfer.conversations', { n: preview.conversations.count })}
                          <span className="muted small transfer-hint">{t(preview.released ? 'transfer.conversations_hint_released' : 'transfer.conversations_hint')}</span>
                        </span>
                      </label>
                      <span className="muted small">{formatBytes(preview.conversations.bytes)}</span>
                    </li>
                  )}
                </ul>
                <p className="small transfer-size">
                  {t('transfer.size', { size: formatBytes(size.bytes) })}
                  <span className="muted"> · {t('transfer.never')}</span>
                </p>
                {tooBig && <p className="home-error">{t('transfer.too_big', { limit: formatBytes(preview.limits.maxTotalBytes) })}</p>}
              </>
            )}
            {error && <p className="home-error">{error}</p>}
            <PaperMetaFix text={error} onAskAgent={onAskAgent && ((text) => { onClose(); onAskAgent(text) })} />
            <div className="row-end">
              <button className="ghost" onClick={onClose} disabled={busy}>{t('home.cancel')}</button>
              <button className="primary" onClick={() => void save()} disabled={!preview || busy || tooBig}>
                {busy ? t('transfer.saving') : t('transfer.save')}
              </button>
            </div>
          </>
        )}
      </div>
    </div>
  )
}

/** While a downloaded study opens, and when it cannot (or a menu action needs a project first). */
export function TransferNotice({ busy, title, message, onClose }: { busy: boolean; title?: string; message: string; onClose(): void }) {
  const box = useRef<HTMLDivElement>(null)
  useEffect(() => box.current?.focus(), [])
  useEffect(() => {
    if (busy) return
    const keys = (e: KeyboardEvent) => { if (e.key === 'Escape' || e.key === 'Enter') { e.preventDefault(); onClose() } }
    window.addEventListener('keydown', keys)
    return () => window.removeEventListener('keydown', keys)
  }, [busy, onClose])
  return (
    <div className="overlay">
      <div className="consent-dialog transfer-dialog" role={busy ? 'status' : 'alertdialog'} aria-modal="true" aria-label={title ?? message} tabIndex={-1} ref={box}>
        {title && <h2>{title}</h2>}
        <p className="transfer-text">{message}</p>
        {!busy && (
          <div className="row-end">
            <button className="primary" onClick={onClose}>{t('transfer.done')}</button>
          </div>
        )}
      </div>
    </div>
  )
}
