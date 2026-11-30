// "Publish to community": the share ZIP built by the community exporter (share-layers.ts shareExport, the same
// exporter and privacy checks as Save, with --community so AI-trial pages stay on this computer) is uploaded to the
// HumanStudy Hub, which opens a public pull request right away. Same steps as the website's /contribute page
// (humanstudy-hub-web components/ContributeUploadForm.tsx):
//   1 POST {hub}/api/community/upload-url   Vercel Blob client-token handshake, pathname community/<user id>/…
//   2 PUT  https://vercel.com/api/blob/?pathname=…   the ZIP itself (a function body caps out at 4.5 MB)
//   3 POST {hub}/api/community/publish      { blobPathname, publicReviewed, contributor, paperMeta, … }
// The user confirms one built ZIP; exactly those bytes (pinned SHA-256) are uploaded. Paper metadata is the
// exporter's own CONTRIBUTION.json `paper`, which is what the Hub compares the request against. Only the Hub's own
// `message` sentences are shown; Blob or gateway bodies never are. When the publish request may have reached the Hub
// but no answer came back, /api/community/mine is checked before a retry is offered, so a lost response does not
// open a second public pull request. No electron imports (tests run it from plain Node with a stubbed fetch); tokens
// are never logged or returned.
import { createHash, randomBytes, randomUUID } from 'node:crypto'
import { mkdir, readFile, rm } from 'node:fs/promises'
import { join } from 'node:path'
import { strFromU8, unzipSync } from 'fflate'
import type { RestAuth } from './account-core'
import { COMMUNITY_MAX_ZIP_BYTES, COMMUNITY_METADATA, COMMUNITY_PROTOCOL, communityRefusedFiles } from '../shared/community-publish'
import type { PublishFailureCode, PublishPrepared, PublishProfile, PublishResult, PublishSubmitOptions, ShareOptions } from '../preload/types'

export interface PublishDeps {
  /** The Hub origin (account-core's server), e.g. https://humanstudy-hub.com. */
  server: string
  fetch: typeof fetch
  /** The signed-in account's fresh Supabase access token and user id; null when signed out. */
  auth(): Promise<RestAuth | null>
  /** Vercel Blob API base; only tests change it. */
  blobApi?: string
  now?(): number
}

export interface PublishInput {
  zip: Uint8Array
  /** SHA-256 of the ZIP the user confirmed; anything else is refused ('changed'). */
  sha256: string
  contributor: { name: string; affiliation?: string }
  publicReviewed: unknown
  /** newSlug() of this confirmation; without it a lost answer is never reported as a success. */
  slug?: string
}

type Paper = { title: string; firstAuthor: string; year: number; authors?: string[]; doi?: string }
interface ContributionMeta { paper: Paper; includesPdf: boolean; baseRevision?: string; paperId?: string }
export interface Contribution {
  meta: ContributionMeta
  /** Every file in the ZIP, CONTRIBUTION.json included. */
  files: string[]
  /** SHA-256 over the sorted (path, sha256) manifest: equal for two builds with the same public content. */
  contentDigest: string
}

const BLOB_API = 'https://vercel.com/api/blob'
/** The Blob API version the Hub's own @vercel/blob (2.7.0) client sends. */
const BLOB_API_VERSION = '12'
/** The Hub stores `slug` with the submission and lists it in /api/community/mine (the folder name is the Hub's own
 *  id). The website sends 'research-contribution'; the app adds a random suffix per confirmation so a lost answer can
 *  be matched to exactly this submission. */
export const newSlug = (): string => `research-contribution-${randomBytes(8).toString('hex')}`
const SLUG_RE = /^research-contribution-[a-f0-9]{16}$/
/** How far before our request a Hub row's createdAt may be and still be ours (clock skew). */
const LOOKUP_SKEW_MS = 2 * 60_000

const fail = (code: PublishFailureCode, extra: { message?: string; detail?: string; files?: string[] } = {}): PublishResult => ({ ok: false, code, ...extra })
export const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')
const text = (v: unknown, max: number): string => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : '')
const isRecord = (v: unknown): v is Record<string, unknown> => Boolean(v) && typeof v === 'object' && !Array.isArray(v)

// ---- Hub rules, copied ------------------------------------------------------------------------------------------
// Copied as closely as practical from humanstudy-hub-web (main):
//   lib/community-publish.ts  publicTextProblem         (credentials and absolute local paths)
//   lib/community.ts          validateContributionZip, readContributionZip, matchesContributionManifest (~139-205)
//   lib/community-paired.ts   checkPairedContribution   (~40-150)
//   lib/community-archive.ts  contributionPathProblem   (in ../shared/community-publish.ts)
// The Hub checks again; these copies refuse before anything leaves the computer. Files whose text cannot be fully
// scanned (notebooks, Office documents) are never uploaded (communityUnscannable). Change them together with the Hub.
const MAX_FILE_BYTES = 25 * 1024 * 1024
const MAX_EXPANDED_BYTES = 128 * 1024 * 1024
const MAX_FILES = 2000
const TEXT_FILE = /\.(?:json|jsonl|md|txt|html?|csv|tsv|py|[cm]?js|tsx?|ya?ml|toml|xml|svg|qsf)$/i
const JSON_FILE = /\.(?:json|qsf)$/i

export function publicTextProblem(value: unknown): string | null {
  if (typeof value === 'string') {
    if (/\b(?:sk-[A-Za-z0-9_-]{12,}|hsk_[A-Za-z0-9_-]{8,}|(?:ghp|gho|github_pat|xox[abp])_[A-Za-z0-9_]{12,}|eyJ[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,}\.[A-Za-z0-9_-]{8,})\b|\bAuthorization\s*:\s*Bearer\s+[^\s"'<>]{8,}/i.test(value)) return 'a credential-like value'
    // Also the formats the project audit knows (pack/skills/build/audit.py SECRETS); publish-only, Save is unchanged.
    if (/\bAIza[0-9A-Za-z_-]{35}\b|\bAKIA[0-9A-Z]{16}\b|-----BEGIN [A-Z ]*PRIVATE KEY-----|\bsk-ant-[A-Za-z0-9_-]{16,}|\b(?:ghs|ghu)_[A-Za-z0-9]{30,}/.test(value)) return 'a credential-like value'
    const withoutUrls = value.replace(/https?:\/\/[^\s<>"']+/gi, '')
    if (/(?<![\w:/])(?:file:\/\/[^\s]+|[A-Za-z]:[\\/](?![\\/])[^\s]+|\\\\[^\\\s]+\\[^\s]+|(?:~?\/Users\/|~?\/home\/|\/private\/|\/tmp\/|\/var\/folders\/|\/vercel\/sandbox\/)[^\s]+)/i.test(withoutUrls)) return 'an absolute local path'
    return null
  }
  const values = Array.isArray(value) ? value : isRecord(value) ? Object.entries(value).flat() : []
  for (const item of values) { const problem = publicTextProblem(item); if (problem) return problem }
  return null
}

const normText = (v: unknown): string => (typeof v === 'string' ? v.normalize('NFKC').trim().replace(/\s+/g, ' ').toLowerCase() : '')
const normDoi = (v: unknown): string => (typeof v === 'string' ? v.trim().replace(/^(?:https?:\/\/(?:dx\.)?doi\.org\/|doi:\s*)/i, '').trim().toLowerCase() : '')
const normAuthors = (v: unknown): string[] => (Array.isArray(v) ? v.map(normText) : [])
const authorText = (v: unknown): string => normText(v).replace(/\s+(?:and|&)\s+|[;,·]\s*/g, ', ')
const parse = (b?: Uint8Array): Record<string, unknown> | null => {
  if (!b) return null
  try { const v = JSON.parse(strFromU8(b)); return isRecord(v) ? v : null } catch { return null }
}
function hostedLicense(value: unknown): string | null {
  if (typeof value !== 'string') return null
  const n = value.normalize('NFKC').replace(/[\u200b-\u200d\u2060\ufeff\u00ad]/g, '').trim().toLowerCase()
    .replace(/[\s_\u2010-\u2015-]+/g, '-').replace(/-(?:international|universal|generic|unported)$/, '').replace(/^ccby/, 'cc-by')
  return /^(?:cc-by(?:-(?:1\.0|2\.0|2\.5|3\.0|4\.0|[1-4]))?|cc0(?:-1\.0)?|public-domain|pdm(?:-1\.0)?)$/.test(n) ? n : null
}
function matchesPaper(value: unknown, study: Record<string, unknown>): boolean {
  const input = isRecord(value) ? value : null
  const expected = normAuthors(study.authors)
  return Boolean(input && normText(study.title) && normText(input.title) === normText(study.title) &&
    Number.isInteger(study.year) && Number(input.year) === study.year &&
    expected.length && expected.every(Boolean) && normText(input.firstAuthor) === expected[0] &&
    JSON.stringify(normAuthors(input.authors)) === JSON.stringify(expected) && normDoi(input.doi) === normDoi(study.doi))
}

/** The Hub's paired-draft check (lib/community-paired.ts); a plain reason, or null when it would pass. */
export function pairedProblem(payload: Map<string, Uint8Array>, paper: unknown): string | null {
  const protocolBytes = payload.get(COMMUNITY_PROTOCOL)
  const protocol = parse(protocolBytes), program = parse(payload.get('program.json')), study = parse(payload.get('study.json'))
  const manifest = parse(payload.get('sources/SOURCE.json'))
  if (!protocolBytes || !protocol || !program || !study || manifest?.schemaVersion !== 1 || !Array.isArray(manifest.files))
    return 'The paired ZIP needs valid program.json, protocol.json, study.json and sources/SOURCE.json.'
  const projection = isRecord(protocol.distribution) ? protocol.distribution : null
  const held = projection && isRecord(projection.held) ? projection.held : null
  if (protocol.schema_version !== '1' || projection?.format !== 'hsenv-projection/1' || projection.strict !== true ||
      projection.placeholder !== '░' || !held || Object.keys(held).length > 0 ||
      Object.keys(projection).some((k) => !['format', 'hsenv', 'placeholder', 'held', 'strict', 'attribution'].includes(k)) ||
      Object.entries(protocol).some(([k, v]) => k !== 'distribution' && JSON.stringify(v).includes('░')) || protocol.release_hold ||
      !Array.isArray(protocol.arms) || protocol.arms.some((arm) => !isRecord(arm) || arm.release_hold))
    return 'Export a strict public protocol projection with open sources and no held or restored participant text.'
  const binding = isRecord(study.protocol) ? study.protocol : null
  const scholarly = isRecord(program.extensions) && isRecord(program.extensions.scholarly) ? program.extensions.scholarly : null
  const programBinding = scholarly && isRecord(scholarly.protocol) ? scholarly.protocol : null
  const id = protocol.id
  if (typeof id !== 'string' || !/^[a-z0-9][a-z0-9_-]{0,79}$/.test(id) || study.id !== id || study.schema_version !== '1' ||
      (study.slug !== undefined && study.slug !== id) || study.quality !== 'draft' || 'fidelity' in study || 'visibility' in study || study.release_hold ||
      (study.quality_evidence !== undefined && (!Array.isArray(study.quality_evidence) || study.quality_evidence.length > 0)) ||
      typeof study.version !== 'string' || !study.version.trim() || study.version.length > 100 ||
      binding?.path !== COMMUNITY_PROTOCOL || binding.schema_version !== '1' || typeof binding.sha256 !== 'string' || !/^[a-f0-9]{64}$/.test(binding.sha256) ||
      program.schemaVersion !== 2 || scholarly?.profile !== 'scholarly-v1' ||
      programBinding?.id !== id || programBinding.path !== COMMUNITY_PROTOCOL || programBinding.sha256 !== sha256(protocolBytes))
    return 'The program and draft study must identify the same exported protocol. Remove contributor-supplied review claims and export again.'
  const source = isRecord(program.source) ? program.source : null
  if (!matchesPaper(paper, study) || normText(source?.title) !== normText(study.title) ||
      authorText(source?.authors) !== authorText(normAuthors(study.authors).join(', ')) || (source?.doi != null && normDoi(source.doi) !== normDoi(study.doi)))
    return 'The paper title, authors, year or DOI differs between the study overview and the study card. Ask the agent to make them match.'
  const open = new Map<string, { license: string; digest: string }>()
  for (const item of manifest.files) {
    const s = isRecord(item) ? item : null
    const path = s?.path, license = hostedLicense(s?.license)
    const bytes = typeof path === 'string' ? payload.get(path) : undefined
    if (typeof path !== 'string' || !path.startsWith('sources/open/') || !bytes || !license || open.has(path) || s?.bytes !== bytes.byteLength || s.sha256 !== sha256(bytes))
      return 'Each included source needs an open redistribution license and the exact bytes and hash in sources/SOURCE.json.'
    open.set(path, { license, digest: s.sha256 as string })
  }
  if ([...payload.keys()].some((p) => p.startsWith('sources/open/') && !open.has(p))) return 'An included source is missing from sources/SOURCE.json.'
  const sources = isRecord(protocol.meta) && isRecord(protocol.meta.sources) ? protocol.meta.sources : null
  if (!sources || !Object.keys(sources).length) return 'The protocol needs a declared source list.'
  for (const entry of Object.values(sources)) {
    const e = isRecord(entry) ? entry : null
    const d = e && isRecord(e.distribution) ? e.distribution : null
    const hosted = typeof e?.file === 'string' ? open.get(e.file) : undefined
    if (d?.tier !== 'hosted' || !hosted || d.sha256 !== hosted.digest || hostedLicense(d.licence) !== hosted.license || typeof d.attribution !== 'string' || !d.attribution.trim())
      return 'Every declared protocol source must match an included, licensed source and its attribution.'
  }
  const safeUrl = (v: unknown): boolean => { try { const u = new URL(String(v ?? '')); return u.protocol === 'https:' && !u.username && !u.password } catch { return false } }
  if ((source?.filename && (typeof source.filename !== 'string' || !open.has(source.filename))) || !Array.isArray(program.evidence) ||
      program.evidence.some((item) => {
        const ev = isRecord(item) ? item : null
        if (!ev) return true
        if (ev.path !== undefined) return typeof ev.path !== 'string' || !open.has(ev.path)
        if (ev.url !== undefined) return !safeUrl(ev.url)
        return typeof ev.sourceId !== 'string' || !Object.hasOwn(sources, ev.sourceId)
      }))
    return 'Program evidence must point to an included licensed source or a public HTTPS reference.'
  return null
}

/** Reads the built ZIP and checks it against the Hub's contract before anything leaves the computer. */
export function readContribution(zip: Uint8Array): Contribution | PublishResult {
  if (zip.byteLength > COMMUNITY_MAX_ZIP_BYTES) return fail('too-large')
  let entries: Record<string, Uint8Array>
  try { entries = unzipSync(zip) } catch { return fail('failed') }
  const names = Object.keys(entries).filter((n) => !n.endsWith('/') && !n.startsWith('__MACOSX/') && n.split('/').pop() !== '.DS_Store')
  const keys = new Set<string>()
  for (const n of names) {
    const key = n.normalize('NFKC').toLowerCase()
    if (keys.has(key)) return fail('invalid', { detail: `The share contains the same file more than once: ${n}.` })
    keys.add(key)
  }
  let total = 0
  for (const n of names) {
    if (entries[n].byteLength > MAX_FILE_BYTES) return fail('too-large')
    total += entries[n].byteLength
  }
  if (names.length > MAX_FILES || total > MAX_EXPANDED_BYTES) return fail('too-large')
  const meta = parse(entries[COMMUNITY_METADATA])
  if (!meta || !entries['program.json']) return fail('failed')
  const refused = communityRefusedFiles(names)
  if (refused.length) return fail('refused-files', { files: refused })
  // The manifest lists every other file exactly once, with its bytes and SHA-256 (matchesContributionManifest).
  const payload = names.filter((n) => n !== COMMUNITY_METADATA)
  const listed = Array.isArray(meta.files) ? meta.files : null
  const seen = new Set<string>()
  if (!listed || listed.length !== payload.length || !listed.every((f) => {
    if (!isRecord(f) || typeof f.path !== 'string' || seen.has(f.path) || !entries[f.path] || f.path === COMMUNITY_METADATA) return false
    seen.add(f.path)
    return f.bytes === entries[f.path].byteLength && f.sha256 === sha256(entries[f.path])
  })) return fail('invalid', { detail: 'The file list in CONTRIBUTION.json does not match the share file.' })
  const paired = names.includes(COMMUNITY_PROTOCOL)
  if (paired !== (meta.kind === 'protocol') || (paired && meta.schemaVersion !== 2)) return fail('failed')
  const p = isRecord(meta.paper) ? meta.paper : {}
  const title = text(p.title, 500), firstAuthor = text(p.firstAuthor, 200), year = Number(p.year)
  if (!title || !firstAuthor || !Number.isInteger(year) || year < 1800 || year > 2200) return fail('no-paper')
  const authors = Array.isArray(p.authors) ? p.authors.filter((a): a is string => typeof a === 'string' && Boolean(a.trim())) : []
  const paper: Paper = { title, firstAuthor, year, ...(authors.length ? { authors } : {}), ...(text(p.doi, 300) ? { doi: text(p.doi, 300) } : {}) }
  if (paired) {
    const study = parse(entries['study.json'])
    if (study && study.quality !== 'draft') return fail('experiment-library')
    const protocol = parse(entries[COMMUNITY_PROTOCOL])
    const held = protocol && isRecord(protocol.distribution) ? protocol.distribution.held : null
    if (isRecord(held) && Object.keys(held).length) return fail('experiment-held')
    const problem = pairedProblem(new Map(payload.map((n) => [n, entries[n]])), paper)
    if (problem) return fail('invalid', { detail: problem })
  }
  // Credentials and local paths, in every text file (notebook cells and outputs included) and the metadata.
  for (const n of names) {
    if (!TEXT_FILE.test(n)) continue
    const raw = strFromU8(entries[n])
    let content: unknown = raw
    if (JSON_FILE.test(n)) { try { content = JSON.parse(raw) } catch { /* scanned as text */ } }
    const problem = publicTextProblem(content) ?? (content !== raw ? publicTextProblem(raw) : null)
    if (problem) return fail('private-content', { files: [n], detail: problem })
  }
  if (publicTextProblem(meta)) return fail('private-content', { files: [COMMUNITY_METADATA] })
  const manifest = payload.map((n) => `${n}\0${sha256(entries[n])}`).sort().join('\n')
  return {
    files: names,
    contentDigest: createHash('sha256').update(manifest).digest('hex'),
    meta: {
      paper,
      includesPdf: meta.includesPdf === true,
      ...(typeof meta.baseRevision === 'string' && /^[a-f0-9]{64}$/.test(meta.baseRevision) ? { baseRevision: meta.baseRevision } : {}),
      ...(typeof meta.paperId === 'string' && /^paper_[a-f0-9]{24}$/.test(meta.paperId) ? { paperId: meta.paperId } : {}),
    },
  }
}

/** The Hub's own `{ error, message }` sentence, or undefined. Anything not in the Hub's shape is never shown. */
async function hubMessage(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { message?: unknown; error?: unknown }
    if (typeof body?.error !== 'string' || typeof body.message !== 'string' || !body.message.trim()) return undefined
    return body.message.trim().slice(0, 600)
  } catch {
    return undefined
  }
}

const isNetwork = (err: unknown): boolean => err instanceof TypeError || (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))

/** Name and affiliation saved on the Hub account (Supabase user_metadata hub_name / hub_affiliation, the same fields
 *  the website prefills from), to prefill the dialog. Never throws; never writes. */
export async function publishProfile(deps: Pick<PublishDeps, 'fetch' | 'auth'>): Promise<PublishProfile> {
  let a: RestAuth | null = null
  try { a = await deps.auth() } catch { /* signed out or offline */ }
  if (!a?.accessToken || !a.userId) return { signedIn: false, name: '', affiliation: '' }
  try {
    const res = await deps.fetch(`${a.supabaseUrl}/auth/v1/user`, {
      headers: { apikey: a.supabaseKey, authorization: `Bearer ${a.accessToken}` },
      signal: AbortSignal.timeout(8_000),
    })
    const u = res.ok ? ((await res.json()) as { user_metadata?: { hub_name?: unknown; hub_affiliation?: unknown } }) : null
    return { signedIn: true, name: text(u?.user_metadata?.hub_name, 200), affiliation: text(u?.user_metadata?.hub_affiliation, 300) }
  } catch {
    return { signedIn: true, name: '', affiliation: '' }
  }
}

/** This confirmation's submission in GET /api/community/mine: the same unique slug, created after the request was
 *  sent (less clock skew). Anything less certain is not a match. null: not found; 'unknown': the list was unreadable. */
export async function findSubmission(deps: PublishDeps, since: number, slug: string | undefined): Promise<{ prUrl: string; id: string } | null | 'unknown'> {
  if (!slug || !SLUG_RE.test(slug)) return null
  try {
    const a = await deps.auth()
    if (!a?.accessToken) return 'unknown'
    const res = await deps.fetch(`${deps.server.replace(/\/+$/, '')}/api/community/mine`, {
      headers: { authorization: `Bearer ${a.accessToken}` }, signal: AbortSignal.timeout(20_000),
    })
    if (!res.ok) return 'unknown'
    const body = (await res.json()) as { contributions?: unknown }
    if (!Array.isArray(body?.contributions)) return 'unknown'
    for (const c of body.contributions) {
      if (!isRecord(c) || c.slug !== slug || typeof c.prUrl !== 'string' || !/^https:\/\/github\.com\//.test(c.prUrl)) continue
      const at = Date.parse(String(c.createdAt))
      if (Number.isFinite(at) && at >= since - LOOKUP_SKEW_MS) return { prUrl: c.prUrl, id: typeof c.id === 'string' ? c.id : '' }
    }
    return null
  } catch {
    return 'unknown'
  }
}

/** Uploads the confirmed ZIP and opens the review pull request. Every failure is a code (and the Hub's own message
 *  when it sent one); nothing throws. `maybe-submitted`: the publish request was sent but its answer was lost and the
 *  account's submissions do not show it (yet); do not retry without asking the user. */
export async function publishContribution(deps: PublishDeps, input: PublishInput): Promise<PublishResult> {
  if (input.publicReviewed !== true) return fail('not-reviewed')
  const name = text(input.contributor?.name, 200)
  if (!name) return fail('no-name')
  const affiliation = text(input.contributor?.affiliation, 300)
  if (sha256(input.zip) !== input.sha256) return fail('changed')
  const read = readContribution(input.zip)
  if ('ok' in read) return read
  if (publicTextProblem({ name, affiliation })) return fail('private-content')
  let a: RestAuth | null = null
  try { a = await deps.auth() } catch { /* treated as signed out */ }
  if (!a?.accessToken || !a.userId) return fail('not-signed-in')
  const server = deps.server.replace(/\/+$/, '')
  const pathname = `community/${a.userId}/contribution.zip`
  const bearer = { authorization: `Bearer ${a.accessToken}` }
  let blobPathname: string | null = null
  try {
    // 1 The client token for exactly this pathname (the route pins it to the caller's own prefix).
    const tokenRes = await deps.fetch(`${server}/api/community/upload-url`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({ type: 'blob.generate-client-token', payload: { pathname, clientPayload: null, multipart: false } }),
      signal: AbortSignal.timeout(30_000),
    })
    if (!tokenRes.ok) return fail(tokenRes.status === 401 ? 'not-signed-in' : 'upload', { message: await hubMessage(tokenRes) })
    const clientToken = ((await tokenRes.json().catch(() => null)) as { clientToken?: unknown } | null)?.clientToken
    if (typeof clientToken !== 'string' || !clientToken.startsWith('vercel_blob_client_')) return fail('upload')
    // 2 The ZIP to Blob storage, private, as @vercel/blob/client upload() sends it. Blob's own error text is not shown.
    const store = clientToken.split('_')[3] ?? ''
    const putRes = await deps.fetch(`${deps.blobApi ?? BLOB_API}/?${new URLSearchParams({ pathname })}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${clientToken}`,
        'x-api-version': BLOB_API_VERSION,
        'x-vercel-blob-store-id': store,
        'x-vercel-blob-access': 'private',
        'x-content-type': 'application/zip',
        'x-content-length': String(input.zip.byteLength),
        'x-api-blob-request-id': `${store}:${Date.now()}:${Math.random().toString(16).slice(2)}`,
        'x-api-blob-request-attempt': '0',
      },
      body: new Blob([new Uint8Array(input.zip)]),
      signal: AbortSignal.timeout(5 * 60_000),
    })
    if (!putRes.ok) return fail('upload', { detail: `storage ${putRes.status}` })
    const uploaded = ((await putRes.json().catch(() => null)) as { pathname?: unknown } | null)?.pathname
    blobPathname = typeof uploaded === 'string' && uploaded.startsWith(`community/${a.userId}/`) ? uploaded : null
    if (!blobPathname) return fail('upload')
  } catch (err) {
    return fail(isNetwork(err) ? 'offline' : 'failed')
  }
  // 3 Submit for review. From here the request may reach the Hub even when no answer comes back.
  const { meta } = read
  const sentAt = deps.now ? deps.now() : Date.now()
  const lost = async (): Promise<PublishResult> => {
    const found = await findSubmission(deps, sentAt, input.slug)
    return found && found !== 'unknown' ? { ok: true, prUrl: found.prUrl, id: found.id, recovered: true } : fail('maybe-submitted')
  }
  let res: Response
  try {
    res = await deps.fetch(`${server}/api/community/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({
        blobPathname,
        publicReviewed: true,
        contributor: { name, ...(affiliation ? { affiliation } : {}) },
        paperMeta: meta.paper,
        slug: input.slug && SLUG_RE.test(input.slug) ? input.slug : 'research-contribution',
        includesPdf: meta.includesPdf,
        ...(meta.baseRevision ? { baseRevision: meta.baseRevision } : {}),
        ...(meta.paperId ? { paperId: meta.paperId } : {}),
      }),
      signal: AbortSignal.timeout(150_000),
    })
  } catch {
    return lost()
  }
  if (!res.ok) {
    const message = await hubMessage(res)
    if (message) return fail(res.status === 401 ? 'not-signed-in' : 'hub', { message })
    // No Hub answer (a gateway timeout or crash): the pull request may exist.
    return res.status >= 500 ? lost() : fail('hub', { detail: `hub ${res.status}` })
  }
  const out = (await res.json().catch(() => null)) as { id?: unknown; prUrl?: unknown } | null
  const prUrl = typeof out?.prUrl === 'string' && /^https:\/\/github\.com\//.test(out.prUrl) ? out.prUrl : ''
  if (!prUrl) return lost()
  return { ok: true, prUrl, id: typeof out?.id === 'string' ? out.id : '' }
}

// ---- one confirmation = one built ZIP --------------------------------------------------------------------------
export interface SessionDeps extends PublishDeps {
  /** Private temp folder for prepared ZIPs; emptied at startup (cleanupPublishRoot). */
  root: string
  /** Writes the community share ZIP (share-layers.ts shareExport with community: true) to `target`. */
  build(dir: string, options: ShareOptions, target: string): Promise<{ keptLocal: string[] }>
  /** Usage events: codes and counts only. */
  track?(type: string, metadata: Record<string, unknown>, dir: string): void
}
interface Prepared { dir: string; options: ShareOptions; path: string; sha256: string; contentDigest: string; slug: string; sentAt?: number }

/** Leftover prepared ZIPs from an earlier run (a crash or a closed window). */
export const cleanupPublishRoot = (root: string): Promise<void> => rm(root, { recursive: true, force: true }).catch(() => undefined)

const failure = (r: PublishResult): Extract<PublishResult, { ok: false }> | null => (r.ok ? null : r)

export function publishSessions(deps: SessionDeps) {
  const prepared = new Map<string, Prepared>()
  async function buildChecked(dir: string, options: ShareOptions): Promise<{ path: string; zip: Uint8Array; read: Contribution; keptLocal: string[] } | Extract<PublishResult, { ok: false }>> {
    const folder = join(deps.root, randomUUID())
    await mkdir(folder, { recursive: true })
    const path = join(folder, 'contribution.zip')
    try {
      const { keptLocal } = await deps.build(dir, options, path)
      const zip = new Uint8Array(await readFile(path))
      const read = readContribution(zip)
      if ('ok' in read) { await rm(folder, { recursive: true, force: true }); return failure(read)! }
      return { path, zip, read, keptLocal }
    } catch (err) {
      await rm(folder, { recursive: true, force: true }).catch(() => undefined)
      throw err
    }
  }
  const drop = async (token: string): Promise<void> => {
    const p = prepared.get(token)
    prepared.delete(token)
    if (p) await rm(join(p.path, '..'), { recursive: true, force: true }).catch(() => undefined)
  }
  return {
    /** Builds the ZIP the user will review; its exact file list is what the dialog shows. */
    async prepare(dir: string, options: ShareOptions): Promise<PublishPrepared> {
      const built = await buildChecked(dir, options)
      if ('ok' in built) return built
      const token = randomUUID()
      prepared.set(token, { dir, options, path: built.path, sha256: sha256(built.zip), contentDigest: built.read.contentDigest, slug: newSlug() })
      return { ok: true, token, files: built.read.files.sort(), keptLocal: built.keptLocal, bytes: built.zip.byteLength }
    },
    /** Uploads exactly the confirmed bytes. The project is exported again first: if the public content differs, the
     *  user must confirm the new list ('changed'). */
    async submit(token: string, options: PublishSubmitOptions): Promise<PublishResult> {
      const p = prepared.get(token)
      if (!p) return fail('unknown-token')
      const meta = { layer: p.options.layer, results: p.options.results.length }
      const done = (r: PublishResult): PublishResult => {
        deps.track?.(r.ok ? 'project.published' : 'project.publish_failed', r.ok ? { ...meta, recovered: r.recovered === true } : { ...meta, code: r.code }, p.dir)
        return r
      }
      if (options?.publicReviewed !== true) return done(fail('not-reviewed'))
      if (p.sentAt !== undefined && options.again !== true) return done(fail('maybe-submitted'))
      deps.track?.('project.publish_started', meta, p.dir)
      const again = await buildChecked(p.dir, p.options).catch(() => null)
      if (again && !('ok' in again)) await rm(join(again.path, '..'), { recursive: true, force: true }).catch(() => undefined)
      if (!again || 'ok' in again || again.read.contentDigest !== p.contentDigest) {
        await drop(token)
        return done(fail('changed'))
      }
      const zip = new Uint8Array(await readFile(p.path))
      const sentAt = deps.now ? deps.now() : Date.now()
      const r = await publishContribution(deps, { zip, sha256: p.sha256, contributor: options.contributor, publicReviewed: options.publicReviewed, slug: p.slug })
      if (r.ok) await drop(token)
      else if (r.code === 'maybe-submitted') p.sentAt ??= sentAt // the first send: an earlier submission still matches
      else if (r.code === 'changed') await drop(token)
      return done(r)
    },
    /** After maybe-submitted: is the pull request among the account's submissions now? */
    async lookup(token: string): Promise<PublishResult> {
      const p = prepared.get(token)
      if (!p || p.sentAt === undefined) return fail('unknown-token')
      const found = await findSubmission(deps, p.sentAt, p.slug)
      if (!found || found === 'unknown') return fail('maybe-submitted')
      deps.track?.('project.published', { layer: p.options.layer, results: p.options.results.length, recovered: true }, p.dir)
      await drop(token)
      return { ok: true, prUrl: found.prUrl, id: found.id, recovered: true }
    },
    discard: drop,
  }
}
