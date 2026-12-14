// HumanStudy Hub account: Supabase email/password auth over its REST API, plus the desktop key that
// unlocks hosted models. Electron-free (storage, encryption and fetch are injected) so it can be
// tested against a stubbed fetch; src/main/account.ts wires it to safeStorage and userData.
// Tokens and keys are never logged and never returned to the renderer.
import type { AccountStatus, Allowance } from '../preload/types'

export const DEFAULT_SERVER = 'https://humanstudy-hub.com'

export interface DesktopConfig {
  supabaseUrl: string
  supabaseKey: string
  defaultModel: string
  models: string[]
  /** Models the gateway serves in Anthropic's native Messages format (PDFs, pictures, caching). Empty: not offered. */
  nativeMessages?: string[]
  authOrigin?: string
}

interface Session {
  accessToken: string
  refreshToken: string
  /** Epoch ms when the access token expires. */
  expiresAt: number
  email: string
}

interface DesktopKey {
  key: string
  /** ISO time. */
  expiresAt: string
}

/** On-disk shape: secrets are ciphertext (base64) produced by `encrypt`. */
export interface AccountStore {
  session?: string
  desktopKey?: string
  /** Last config fetched from the server (public values), used when offline. */
  config?: DesktopConfig
}

export interface AccountDeps {
  server: string
  /** Trusted build-time email callback origin; model access still uses server. */
  authOrigin?: string
  fetch: typeof fetch
  readStore(): AccountStore
  writeStore(s: AccountStore): void
  encrypt(plain: string): string
  decrypt(cipher: string): string | null
  /** Developer path (HUMANSTUDY_DEV_KEYS=1): an OpenRouter key replaces hosted access entirely. */
  hasOwnKey(): boolean
  /** The researcher's own API key chosen for the assistant in Settings, if its key is saved. Hosted access
   *  stays available alongside it (simulations use it). */
  ownChoice?(): { provider: 'openai' | 'anthropic' | 'google' | 'openrouter'; model?: string } | null
  now?(): number
}

export class AccountError extends Error {
  constructor(
    message: string,
    readonly code?: string
  ) {
    super(message)
  }
}

const REFRESH_MARGIN_MS = 60_000
const ALLOWANCE_TTL_MS = 60_000
const ALLOWANCE_TIMEOUT_MS = 5_000

/** Validates GET /api/desktop/allowance; anything malformed is treated as unknown (null). */
export function parseAllowance(v: unknown): Allowance | null {
  if (!v || typeof v !== 'object') return null
  const o = v as Record<string, unknown>
  if (typeof o.available !== 'boolean' || typeof o.percentLeft !== 'number' || !Number.isFinite(o.percentLeft)) return null
  const requestsLeft = typeof o.requestsLeft === 'number' && Number.isFinite(o.requestsLeft) ? Math.max(0, o.requestsLeft) : 0
  return {
    available: o.available,
    percentLeft: Math.min(100, Math.max(0, Math.round(o.percentLeft))),
    requestsLeft,
    revoked: o.revoked === true,
    expired: o.expired === true,
  }
}

export function createAccount(deps: AccountDeps) {
  const server = deps.server.replace(/\/+$/, '')
  const authOrigin = deps.authOrigin ? validAuthOrigin(deps.authOrigin) : undefined
  const now = (): number => (deps.now ? deps.now() : Date.now())
  let config: DesktopConfig | null = null
  // One silent key request per sign-in or app start; a success re-arms it for the next expiry.
  let autoUnlockTried = false

  // ---- storage ------------------------------------------------------------------------
  function readSecret<T>(field: 'session' | 'desktopKey'): T | null {
    const enc = deps.readStore()[field]
    if (!enc) return null
    const plain = deps.decrypt(enc)
    if (!plain) return null
    try {
      return JSON.parse(plain) as T
    } catch {
      return null
    }
  }
  function writeSecret(field: 'session' | 'desktopKey', value: unknown): void {
    const store = deps.readStore()
    if (value === null) delete store[field]
    else store[field] = deps.encrypt(JSON.stringify(value))
    deps.writeStore(store)
  }
  const getSession = (): Session | null => readSecret<Session>('session')
  const getKey = (): DesktopKey | null => readSecret<DesktopKey>('desktopKey')
  const keyValid = (k: DesktopKey | null): k is DesktopKey => {
    if (!k?.key) return false
    const t = Date.parse(k.expiresAt)
    return Number.isNaN(t) || t > now()
  }

  // ---- server config ------------------------------------------------------------------
  async function getConfig(force = false): Promise<DesktopConfig> {
    if (config && !force) return config
    try {
      const res = await deps.fetch(`${server}/api/desktop/config`, { signal: AbortSignal.timeout(10_000) })
      if (!res.ok) throw new Error(`config -> ${res.status}`)
      const c = (await res.json()) as Partial<DesktopConfig>
      if (typeof c.supabaseUrl !== 'string' || typeof c.supabaseKey !== 'string')
        throw new Error('config is missing Supabase values')
      config = {
        supabaseUrl: c.supabaseUrl.replace(/\/+$/, ''),
        supabaseKey: c.supabaseKey,
        defaultModel: typeof c.defaultModel === 'string' ? c.defaultModel : '',
        models: Array.isArray(c.models) ? c.models.filter((m): m is string => typeof m === 'string') : [],
        nativeMessages: Array.isArray(c.nativeMessages) ? c.nativeMessages.filter((m): m is string => typeof m === 'string') : [],
        ...(typeof c.authOrigin === 'string' ? { authOrigin: validAuthOrigin(c.authOrigin) } : {}),
      }
      const store = deps.readStore()
      store.config = config
      deps.writeStore(store)
      return config
    } catch (err) {
      const cached = deps.readStore().config
      if (cached) {
        config = cached
        return cached
      }
      throw new AccountError(`Could not reach HumanStudy Hub (${(err as Error).message}).`, 'offline')
    }
  }
  /** Config without network: the in-memory or on-disk copy. */
  const cachedConfig = (): DesktopConfig | null => config ?? deps.readStore().config ?? null

  // ---- Supabase REST ------------------------------------------------------------------
  async function supabase(path: string, body: unknown, bearer?: string, method = 'POST'): Promise<Record<string, unknown>> {
    const c = await getConfig()
    const res = await deps.fetch(`${c.supabaseUrl}/auth/v1/${path}`, {
      method,
      headers: {
        apikey: c.supabaseKey,
        'content-type': 'application/json',
        ...(bearer ? { authorization: `Bearer ${bearer}` } : {}),
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(15_000),
    })
    const text = await res.text()
    let json: Record<string, unknown> = {}
    try {
      json = text ? (JSON.parse(text) as Record<string, unknown>) : {}
    } catch {
      /* non-JSON error body */
    }
    if (!res.ok) {
      const msg = [json.error_description, json.msg, json.message, json.error].find((v) => typeof v === 'string')
      throw new AccountError(
        typeof msg === 'string' ? msg : `Sign-in service returned ${res.status}.`,
        typeof json.error_code === 'string' ? json.error_code : String(res.status)
      )
    }
    return json
  }

  function sessionFrom(json: Record<string, unknown>, fallbackEmail: string): Session | null {
    const access = json.access_token
    const refresh = json.refresh_token
    if (typeof access !== 'string' || typeof refresh !== 'string') return null
    const expiresAt =
      typeof json.expires_at === 'number'
        ? json.expires_at * 1000
        : now() + (typeof json.expires_in === 'number' ? json.expires_in : 3600) * 1000
    const user = json.user as { email?: unknown } | undefined
    const email = typeof user?.email === 'string' ? user.email : fallbackEmail
    return { accessToken: access, refreshToken: refresh, expiresAt, email }
  }

  /** A non-expired access token, refreshing it when needed; null when signed out. */
  async function accessToken(): Promise<string | null> {
    const s = getSession()
    if (!s) return null
    if (s.expiresAt - REFRESH_MARGIN_MS > now()) return s.accessToken
    // The launcher or another refresh may replace the stored session during this request.
    const replacementAccessToken = (): string | null | undefined => {
      const current = getSession()
      if (current?.refreshToken === s.refreshToken && current.accessToken === s.accessToken) return undefined
      const owner = jwtSub(s.accessToken)
      return current && owner && jwtSub(current.accessToken) === owner && current.expiresAt > now() ? current.accessToken : null
    }
    try {
      const json = await supabase('token?grant_type=refresh_token', { refresh_token: s.refreshToken })
      const next = sessionFrom(json, s.email)
      if (!next) throw new AccountError('Refresh returned no session.')
      const replacement = replacementAccessToken()
      if (replacement !== undefined) return replacement
      writeSecret('session', next)
      return next.accessToken
    } catch (err) {
      const replacement = replacementAccessToken()
      if (replacement !== undefined) return replacement
      // A rejected refresh token means the session is gone; a network error keeps it for later.
      if (err instanceof AccountError && err.code !== 'offline') writeSecret('session', null)
      return null
    }
  }

  function ownChoice(): { provider: 'openai' | 'anthropic' | 'google' | 'openrouter'; model?: string } | null {
    try { return deps.ownChoice?.() ?? null } catch { return null }
  }

  // ---- public -------------------------------------------------------------------------
  function status(): AccountStatus {
    const s = getSession()
    const k = s ? getKey() : null
    const unlocked = keyValid(k)
    return {
      signedIn: Boolean(s),
      email: s?.email,
      unlocked,
      keyExpiresAt: unlocked ? k.expiresAt : undefined,
      server,
      modelAccess: deps.hasOwnKey() ? 'own-key' : unlocked ? 'hosted' : 'none',
      // Signed in only: consent to the research data and the account the pilot attributes it to come first.
      ...(s && ownChoice() ? { ownKey: ownChoice()! } : {}),
      ...(cachedConfig()?.models.length ? { models: cachedConfig()?.models } : {}),
    }
  }

  async function signIn(email: string, password: string): Promise<AccountStatus> {
    const e = (email ?? '').trim()
    if (!e || !password) throw new AccountError('Enter your email and password.')
    const json = await supabase('token?grant_type=password', { email: e, password })
    const s = sessionFrom(json, e)
    if (!s) throw new AccountError('Sign-in returned no session.')
    const prev = getSession()
    // A different account must not inherit the previous account's desktop key.
    if (prev && prev.email.toLowerCase() !== s.email.toLowerCase()) writeSecret('desktopKey', null)
    writeSecret('session', s)
    autoUnlockTried = false // the caller runs autoUnlock in the background
    return status()
  }

  async function signUp(email: string, password: string, code: string): Promise<{ needsConfirmation: boolean }> {
    const e = (email ?? '').trim()
    const c = (code ?? '').trim()
    if (!e || !password) throw new AccountError('Enter your email and password.')
    if (!c) throw new AccountError('Enter your invitation code.', 'code_required')
    // The website confirms the address at /auth/confirm (allowed in Supabase Auth redirect URLs).
    const origin = authOrigin || (await getConfig()).authOrigin || server
    // The code is kept in user metadata; the server checks it when the account first asks for a key.
    const json = await supabase(`signup?redirect_to=${encodeURIComponent(`${origin}/auth/confirm`)}`, {
      email: e,
      password,
      data: { invitation_code: c },
    })
    // With email confirmation on, Supabase returns the user without a session.
    const s = sessionFrom(json, e)
    if (s) {
      writeSecret('session', s)
      autoUnlockTried = false // the caller runs autoUnlock in the background
      return { needsConfirmation: false }
    }
    return { needsConfirmation: true }
  }

  async function accountEmail(email: string, kind: 'recover' | 'resend'): Promise<void> {
    const e = (email ?? '').trim()
    if (e.length > 254 || !/^\S+@\S+\.\S+$/.test(e)) throw new AccountError('Enter a valid email address.', 'invalid_email')
    const origin = authOrigin || (await getConfig()).authOrigin || server
    const redirect = `${origin}/auth/${kind === 'recover' ? 'reset' : 'confirm'}`
    try {
      await supabase(`${kind}?redirect_to=${encodeURIComponent(redirect)}`, { email: e, ...(kind === 'resend' ? { type: 'signup' } : {}) })
    } catch (err) {
      // Same response for absent accounts and already-confirmed emails. Real delivery
      // failures and rate limits stay visible; never pretend a failed request was sent.
      if (err instanceof AccountError && ['user_not_found', 'email_already_confirmed'].includes(err.code || '')) return
      throw err
    }
  }
  const forgotPassword = (email: string): Promise<void> => accountEmail(email, 'recover')
  const resendConfirmation = (email: string): Promise<void> => accountEmail(email, 'resend')

  async function changePassword(currentPassword: string, newPassword: string): Promise<AccountStatus> {
    const initial = getSession()
    if (!initial) throw new AccountError('Sign in first.', 'not_signed_in')
    if (!currentPassword) throw new AccountError('Enter your current password.', 'invalid_current_password')
    if (typeof newPassword !== 'string' || newPassword.length < 8 || newPassword.length > 128)
      throw new AccountError('Use a password between 8 and 128 characters.', 'invalid_password')
    // Explicit reauthentication also works on Auth deployments predating current_password.
    let verified: Record<string, unknown>
    try { verified = await supabase('token?grant_type=password', { email: initial.email, password: currentPassword }) }
    catch (err) {
      if (err instanceof AccountError && ['invalid_credentials', 'invalid_grant', '400'].includes(err.code || ''))
        throw new AccountError('Your current password is incorrect.', 'invalid_current_password')
      throw err
    }
    const next = sessionFrom(verified, initial.email)
    if (!next || next.email.toLowerCase() !== initial.email.toLowerCase()) throw new AccountError('Could not verify your account.', 'authentication_failed')
    const current = getSession()
    if (!current || current.accessToken !== initial.accessToken) throw new AccountError('Your account changed. Please try again.', 'account_changed')
    await supabase('user', { password: newPassword }, next.accessToken, 'PUT')
    // A concurrent sign-out must never be undone by this asynchronous operation.
    if (getSession()?.accessToken === initial.accessToken) writeSecret('session', next)
    return status()
  }

  async function signOut(): Promise<AccountStatus> {
    const s = getSession()
    writeSecret('session', null)
    writeSecret('desktopKey', null)
    autoUnlockTried = false
    if (s && s.expiresAt > now()) {
      try {
        await supabase('logout?scope=local', undefined, s.accessToken)
      } catch {
        /* best effort after clearing the local session */
      }
    }
    return status()
  }

  async function unlock(code: string): Promise<AccountStatus> {
    const c = (code ?? '').trim()
    if (!c) throw new AccountError('Enter your invitation code.', 'code_required')
    return requestKey(c)
  }

  /**
   * Asks for a desktop key without a code: an invited account (code given at sign-up or redeemed
   * before) gets one; otherwise nothing changes and the invitation code field stays the fallback.
   * Never throws. At most one attempt per sign-in or app start until a key is obtained. Callers run
   * it in the background and publish the new status when it returns true.
   */
  async function autoUnlock(): Promise<boolean> {
    if (autoUnlockTried || !getSession() || keyValid(getKey())) return false
    autoUnlockTried = true
    try {
      await requestKey(undefined, true)
      autoUnlockTried = false
      return true
    } catch {
      return false
    }
  }

  async function requestKey(code?: string, silent = false): Promise<AccountStatus> {
    const token = await accessToken()
    if (!token) throw new AccountError('Sign in first, then enter your code.', 'not_signed_in')
    // The answer belongs to the account that asked: a sign-out or a different sign-in during the
    // request must neither receive its key nor be signed out by its 401.
    const owner = jwtSub(token)
    const ownerEmail = getSession()?.email.toLowerCase()
    const sameAccount = (): boolean => {
      const cur = getSession()
      if (!cur) return false
      return owner ? jwtSub(cur.accessToken) === owner : cur.email.toLowerCase() === ownerEmail
    }
    let res: Response
    try {
      res = await deps.fetch(`${server}/api/desktop/key`, {
        method: 'POST',
        headers: { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
        body: JSON.stringify(code ? { code } : {}),
        signal: AbortSignal.timeout(15_000),
      })
    } catch (err) {
      throw new AccountError(`Could not reach HumanStudy Hub (${(err as Error).message}).`, 'offline')
    }
    const json = (await res.json().catch(() => ({}))) as { key?: unknown; expiresAt?: unknown; error?: unknown }
    if (!res.ok) {
      const errCode = typeof json.error === 'string' ? json.error : String(res.status)
      if (res.status === 401) {
        // A silent attempt never signs the user out; an explicit unlock reports the ended session.
        if (!silent && sameAccount()) writeSecret('session', null)
        throw new AccountError('Your session has ended. Sign in again.', errCode)
      }
      if (res.status === 403)
        throw new AccountError(errCode === 'code_required' ? 'Enter your invitation code.' : 'That code is not valid.', errCode)
      if (res.status === 503) throw new AccountError('Hosted models are not available yet. Try again later.', errCode)
      throw new AccountError(`HumanStudy Hub returned ${res.status}.`, errCode)
    }
    if (typeof json.key !== 'string' || !json.key) throw new AccountError('HumanStudy Hub returned no key.')
    if (!sameAccount()) throw new AccountError('Your account changed. Please try again.', 'account_changed')
    writeSecret('desktopKey', {
      key: json.key,
      expiresAt: typeof json.expiresAt === 'string' ? json.expiresAt : '',
    } satisfies DesktopKey)
    return status()
  }

  /** What the kernel needs for hosted access, or null when hosted access is not in use. */
  function hostedAccess(preferredModel: string): { server: string; key: string; model: string; models: string[]; native: string[] } | null {
    const st = status()
    if (st.modelAccess !== 'hosted') return null
    const k = getKey()
    if (!keyValid(k)) return null
    const c = cachedConfig()
    const models = c?.models.length ? c.models : [c?.defaultModel || preferredModel]
    const model = models.includes(preferredModel) ? preferredModel : c?.defaultModel || models[0] || preferredModel
    if (!models.includes(model)) models.push(model)
    return { server, key: k.key, model, models, native: (c?.nativeMessages ?? []).filter(m => models.includes(m)) }
  }

  // Remaining hosted allowance. Never throws: any failure (offline, 401, 404 before the server
  // ships the endpoint, timeout, malformed body) is null, which the UI shows as nothing. Results,
  // null included, are cached per key for a minute; concurrent callers share one request.
  let allowanceCache: { keyId: string; at: number; value: Allowance | null } | null = null
  let allowanceInFlight: { keyId: string; promise: Promise<Allowance | null> } | null = null
  async function allowance(refresh = false): Promise<Allowance | null> {
    try {
      if (status().modelAccess !== 'hosted') return null
      const k = getKey()
      if (!keyValid(k)) return null
      const keyId = k.key
      if (allowanceInFlight?.keyId === keyId) return await allowanceInFlight.promise
      if (!refresh && allowanceCache?.keyId === keyId && now() - allowanceCache.at < ALLOWANCE_TTL_MS) return allowanceCache.value
      const promise = (async (): Promise<Allowance | null> => {
        try {
          const res = await deps.fetch(`${server}/api/desktop/allowance`, {
            headers: { authorization: `Bearer ${keyId}` },
            signal: AbortSignal.timeout(ALLOWANCE_TIMEOUT_MS),
          })
          if (!res.ok) return null
          return parseAllowance(await res.json())
        } catch {
          return null
        }
      })()
      allowanceInFlight = { keyId, promise }
      const value = await promise
      if (allowanceInFlight?.promise === promise) allowanceInFlight = null
      allowanceCache = { keyId, at: now(), value }
      return value
    } catch {
      return null
    }
  }

  /**
   * What a PostgREST call on the user's own rows needs (research data): a fresh access token, the
   * Supabase URL and publishable key, and the user id (the JWT `sub`). Null when signed out.
   */
  async function restAuth(): Promise<RestAuth | null> {
    const token = await accessToken()
    if (!token) return null
    const c = await getConfig()
    return { supabaseUrl: c.supabaseUrl, supabaseKey: c.supabaseKey, accessToken: token, userId: jwtSub(token) }
  }

  // Identifies local pending research data even when refresh is temporarily offline. The remote
  // uploader still verifies the current access token with Supabase before sending anything.
  function researchOwner(): string | null {
    const token = getSession()?.accessToken
    if (!token) return null
    try { return jwtSub(token) || null } catch { return null }
  }
  return { status, signIn, signUp, signOut, forgotPassword, resendConfirmation, changePassword, unlock, autoUnlock, getConfig, hostedAccess, allowance, restAuth, researchOwner }
}

function validAuthOrigin(raw: string): string {
  const url = new URL(raw)
  if ((url.protocol !== 'https:' && !(url.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(url.hostname))) || url.username || url.password || url.search || url.hash || url.pathname !== '/')
    throw new Error('Invalid auth origin')
  return url.origin
}

export type Account = ReturnType<typeof createAccount>

export interface RestAuth {
  supabaseUrl: string
  supabaseKey: string
  accessToken: string
  /** auth.uid() of the signed-in user, or '' when the token carries no subject. */
  userId: string
}

function jwtSub(token: string): string {
  try {
    const part = token.split('.')[1] ?? ''
    const json = JSON.parse(Buffer.from(part.replace(/-/g, '+').replace(/_/g, '/'), 'base64').toString('utf8')) as {
      sub?: unknown
    }
    return typeof json.sub === 'string' ? json.sub : ''
  } catch {
    return ''
  }
}
