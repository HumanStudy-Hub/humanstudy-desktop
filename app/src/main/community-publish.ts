// "Publish to community": the share ZIP that Save would write (share-layers.ts shareExport, the same exporter and
// privacy checks) is uploaded to the HumanStudy Hub and submitted for review, the same way the website's
// /contribute page does it (humanstudy-hub-web components/ContributeUploadForm.tsx):
//   1 POST {hub}/api/community/upload-url   Vercel Blob client-token handshake, pathname community/<user id>/…
//   2 PUT  https://vercel.com/api/blob/?pathname=…   the ZIP itself (a function body caps out at 4.5 MB)
//   3 POST {hub}/api/community/publish      { blobPathname, publicReviewed, contributor, paperMeta, … }
// Paper metadata is never typed by the user: it is the exporter's own CONTRIBUTION.json `paper`, which is exactly
// what the Hub compares the request against. Hub messages are shown verbatim. No electron imports (tests run it
// from plain Node with a stubbed fetch); tokens are never logged or returned.
import { createHash } from 'node:crypto'
import { strFromU8, unzipSync } from 'fflate'
import type { RestAuth } from './account-core'
import { COMMUNITY_MAX_ZIP_BYTES, COMMUNITY_METADATA, COMMUNITY_PROTOCOL, communityRefusedFiles } from '../shared/community-publish'
import type { PublishFailureCode, PublishProfile, PublishResult } from '../preload/types'

export interface PublishDeps {
  /** The Hub origin (account-core's server), e.g. https://humanstudy-hub.com. */
  server: string
  fetch: typeof fetch
  /** The signed-in account's fresh Supabase access token and user id; null when signed out. */
  auth(): Promise<RestAuth | null>
  /** Vercel Blob API base; only tests change it. */
  blobApi?: string
}

export interface PublishInput {
  zip: Uint8Array
  contributor: { name: string; affiliation?: string }
  publicReviewed: boolean
}

/** The `paper` block and identity fields of the exporter's CONTRIBUTION.json. */
interface ContributionMeta {
  paper: { title: string; firstAuthor: string; year: number; authors?: string[]; doi?: string }
  includesPdf: boolean
  baseRevision?: string
  paperId?: string
}

const BLOB_API = 'https://vercel.com/api/blob'
/** The Blob API version the Hub's own @vercel/blob (2.7.0) client sends. */
const BLOB_API_VERSION = '12'
const SLUG = 'research-contribution' // the website's /contribute sends the same; the Hub names the folder itself

const fail = (code: PublishFailureCode, extra: { message?: string; files?: string[] } = {}): PublishResult => ({ ok: false, code, ...extra })
const sha256 = (b: Uint8Array): string => createHash('sha256').update(b).digest('hex')
const text = (v: unknown, max: number): string => (typeof v === 'string' && v.trim() && v.length <= max ? v.trim() : '')

/** Reads the ZIP the exporter wrote and checks it against the Hub's contract before anything leaves the computer:
 *  CONTRIBUTION.json lists exactly the other files (bytes and SHA-256), the paper is named, every path is one the
 *  Hub accepts, and a runnable experiment is a strict public draft. */
export function readContribution(zip: Uint8Array): { meta: ContributionMeta; files: string[] } | PublishResult {
  if (zip.byteLength > COMMUNITY_MAX_ZIP_BYTES) return fail('too-large')
  let entries: Record<string, Uint8Array>
  try {
    entries = unzipSync(zip)
  } catch {
    return fail('failed')
  }
  const names = Object.keys(entries).filter((n) => !n.endsWith('/'))
  const raw = entries[COMMUNITY_METADATA]
  if (!raw || !entries['program.json']) return fail('failed')
  let meta: Record<string, unknown>
  try {
    meta = JSON.parse(strFromU8(raw))
  } catch {
    return fail('failed')
  }
  const listed = Array.isArray(meta.files) ? (meta.files as { path?: unknown; bytes?: unknown; sha256?: unknown }[]) : null
  const payload = names.filter((n) => n !== COMMUNITY_METADATA)
  if (!listed || listed.length !== payload.length || !listed.every((f) => typeof f?.path === 'string' && entries[f.path]
    && f.bytes === entries[f.path].byteLength && f.sha256 === sha256(entries[f.path]))) return fail('failed')
  const refused = communityRefusedFiles(names)
  if (refused.length) return fail('refused-files', { files: refused })
  const paired = names.includes(COMMUNITY_PROTOCOL)
  if (paired !== (meta.kind === 'protocol')) return fail('failed')
  if (paired) {
    try {
      const protocol = JSON.parse(strFromU8(entries[COMMUNITY_PROTOCOL]))
      const study = JSON.parse(strFromU8(entries['study.json'] ?? new Uint8Array()))
      // The Hub takes a runnable experiment only as a draft whose every source ships openly.
      if (study?.quality !== 'draft') return fail('experiment-library')
      const held = protocol?.distribution?.held
      if (held && typeof held === 'object' && Object.keys(held).length) return fail('experiment-held')
    } catch {
      return fail('failed')
    }
  }
  const p = (meta.paper && typeof meta.paper === 'object' ? meta.paper : {}) as Record<string, unknown>
  const title = text(p.title, 500), firstAuthor = text(p.firstAuthor, 200), year = Number(p.year)
  if (!title || !firstAuthor || !Number.isInteger(year) || year < 1800 || year > 2200) return fail('no-paper')
  const authors = Array.isArray(p.authors) ? p.authors.filter((a): a is string => typeof a === 'string' && Boolean(a.trim())) : []
  return {
    files: names,
    meta: {
      paper: { title, firstAuthor, year, ...(authors.length ? { authors } : {}), ...(text(p.doi, 300) ? { doi: text(p.doi, 300) } : {}) },
      includesPdf: meta.includesPdf === true,
      ...(typeof meta.baseRevision === 'string' && /^[a-f0-9]{64}$/.test(meta.baseRevision) ? { baseRevision: meta.baseRevision } : {}),
      ...(typeof meta.paperId === 'string' && /^paper_[a-f0-9]{24}$/.test(meta.paperId) ? { paperId: meta.paperId } : {}),
    },
  }
}

/** The Hub's `{ error, message }` body, or null. Only `message` (the Hub's own user-facing sentence) is kept. */
async function hubMessage(res: Response): Promise<string | undefined> {
  try {
    const body = (await res.json()) as { message?: unknown; error?: unknown }
    const m = typeof body?.message === 'string' ? body.message : typeof (body?.error as { message?: unknown })?.message === 'string' ? (body.error as { message: string }).message : ''
    return m.trim() ? m.trim().slice(0, 600) : undefined
  } catch {
    return undefined
  }
}

const isNetwork = (err: unknown): boolean => err instanceof TypeError || (err instanceof Error && (err.name === 'AbortError' || err.name === 'TimeoutError'))

/** Name and affiliation saved on the Hub account (Supabase user_metadata hub_name / hub_affiliation, the same fields
 *  the website prefills from), to prefill the dialog. Never throws. */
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

/** Uploads the share ZIP and opens the review pull request. Every failure is a code (and the Hub's own message when
 *  it sent one); nothing throws. */
export async function publishContribution(deps: PublishDeps, input: PublishInput): Promise<PublishResult> {
  if (input.publicReviewed !== true) return fail('not-reviewed')
  const name = text(input.contributor?.name, 200)
  if (!name) return fail('no-name')
  const affiliation = text(input.contributor?.affiliation, 300)
  const read = readContribution(input.zip)
  if ('ok' in read) return read
  let a: RestAuth | null = null
  try { a = await deps.auth() } catch { /* treated as signed out */ }
  if (!a?.accessToken || !a.userId) return fail('not-signed-in')
  const server = deps.server.replace(/\/+$/, '')
  const pathname = `community/${a.userId}/contribution.zip`
  const bearer = { authorization: `Bearer ${a.accessToken}` }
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
    // 2 The ZIP to Blob storage, private, as @vercel/blob/client upload() sends it.
    const blob = deps.blobApi ?? BLOB_API
    const putRes = await deps.fetch(`${blob}/?${new URLSearchParams({ pathname })}`, {
      method: 'PUT',
      headers: {
        authorization: `Bearer ${clientToken}`,
        'x-api-version': BLOB_API_VERSION,
        'x-vercel-blob-store-id': clientToken.split('_')[3] ?? '',
        'x-vercel-blob-access': 'private',
        'x-content-type': 'application/zip',
        'x-content-length': String(input.zip.byteLength),
        'x-api-blob-request-id': `${clientToken.split('_')[3] ?? ''}:${Date.now()}:${Math.random().toString(16).slice(2)}`,
        'x-api-blob-request-attempt': '0',
      },
      body: new Blob([new Uint8Array(input.zip)]),
      signal: AbortSignal.timeout(5 * 60_000),
    })
    if (!putRes.ok) return fail('upload', { message: await hubMessage(putRes) })
    const uploaded = ((await putRes.json().catch(() => null)) as { pathname?: unknown } | null)?.pathname
    const blobPathname = typeof uploaded === 'string' && uploaded.startsWith(`community/${a.userId}/`) ? uploaded : null
    if (!blobPathname) return fail('upload')
    // 3 Submit for review. The Hub re-reads and re-checks the uploaded ZIP.
    const { meta } = read
    const res = await deps.fetch(`${server}/api/community/publish`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', ...bearer },
      body: JSON.stringify({
        blobPathname,
        publicReviewed: true,
        contributor: { name, ...(affiliation ? { affiliation } : {}) },
        paperMeta: meta.paper,
        slug: SLUG,
        includesPdf: meta.includesPdf,
        ...(meta.baseRevision ? { baseRevision: meta.baseRevision } : {}),
        ...(meta.paperId ? { paperId: meta.paperId } : {}),
      }),
      signal: AbortSignal.timeout(150_000),
    })
    if (!res.ok) return fail(res.status === 401 ? 'not-signed-in' : 'hub', { message: await hubMessage(res) })
    const out = (await res.json().catch(() => null)) as { id?: unknown; prUrl?: unknown } | null
    const prUrl = typeof out?.prUrl === 'string' && /^https:\/\/github\.com\//.test(out.prUrl) ? out.prUrl : ''
    if (!prUrl) return fail('hub')
    return { ok: true, prUrl, id: typeof out?.id === 'string' ? out.id : '' }
  } catch (err) {
    return fail(isNetwork(err) ? 'offline' : 'failed')
  }
}
