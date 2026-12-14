// Electron wiring for the HumanStudy Hub account (logic in account-core.ts). Secrets are encrypted
// with safeStorage (OS keychain) in userData/account.json, the same approach as credentials.ts.
import { app, safeStorage } from 'electron'
import { createHash } from 'node:crypto'
import { mkdirSync, readFileSync, writeFileSync } from 'node:fs'
import { join } from 'node:path'
import { ownKeysPlatform, providers } from './credentials'
import type { OwnProviderId } from './kernel/own-keys'
import { getSettings } from './settings'
import { execFileSync } from 'node:child_process'
import { createAccount, DEFAULT_SERVER, type Account, type AccountStore } from './account-core'

/** A dogfood build targets a preview server chosen at build time (MAIN_VITE_HUMANSTUDY_SERVER).
 * A preview is protected by Vercel, so its bypass secret is read from the macOS Keychain item
 * `humanstudy-dev-bypass` at runtime; nothing secret is bundled. Env vars still take precedence. */
function configureServer(): void {
  const built = import.meta.env.MAIN_VITE_HUMANSTUDY_SERVER?.trim()
  if (!process.env.HUMANSTUDY_SERVER?.trim() && built) process.env.HUMANSTUDY_SERVER = built
  const server = process.env.HUMANSTUDY_SERVER?.trim()
  if (process.env.HUMANSTUDY_SERVER_BYPASS || !server || process.platform !== 'darwin') return
  if (!/\.vercel\.app$/.test(new URL(server).hostname)) return
  try {
    process.env.HUMANSTUDY_SERVER_BYPASS = execFileSync('security', ['find-generic-password', '-s', 'humanstudy-dev-bypass', '-a', 'vercel', '-w'], { encoding: 'utf8', timeout: 5000 }).trim()
  } catch {
    /* no Keychain item: requests to the preview will be refused until it is added */
  }
}
configureServer()

/** Dogfooding against a protected Vercel preview: requests to our own server carry the
 * deployment-protection bypass header (HUMANSTUDY_SERVER_BYPASS); Supabase requests do not. */
function withBypass(input: Parameters<typeof fetch>[0], init?: RequestInit): RequestInit | undefined {
  const secret = process.env.HUMANSTUDY_SERVER_BYPASS?.trim()
  const server = process.env.HUMANSTUDY_SERVER?.trim()
  const url = typeof input === 'string' ? input : input instanceof URL ? input.href : input.url
  if (!secret || !server || !url.startsWith(server)) return init
  const headers = new Headers(init?.headers)
  headers.set('x-vercel-protection-bypass', secret)
  return { ...init, headers }
}

/** The Hub origin this build talks to (the account's server), and fetch with the dogfood bypass for it. */
export const hubServer = (): string => process.env.HUMANSTUDY_SERVER?.trim() || DEFAULT_SERVER
export const hubFetch: typeof fetch = (input, init) => fetch(input, withBypass(input, init))

const file = (): string => join(app.getPath('userData'), 'account.json')

let account: Account | null = null

export function getAccount(): Account {
  if (account) return account
  account = createAccount({
    server: hubServer(),
    authOrigin: import.meta.env.MAIN_VITE_HUMANSTUDY_AUTH_ORIGIN?.trim() || undefined,
    fetch: hubFetch,
    readStore: (): AccountStore => {
      try {
        return JSON.parse(readFileSync(file(), 'utf8')) as AccountStore
      } catch {
        return {}
      }
    },
    writeStore: (s) => {
      mkdirSync(app.getPath('userData'), { recursive: true })
      writeFileSync(file(), JSON.stringify(s, null, 2), { mode: 0o600 })
    },
    encrypt: (plain) => {
      if (!safeStorage.isEncryptionAvailable()) throw new Error('OS encryption is not available')
      return safeStorage.encryptString(plain).toString('base64')
    },
    decrypt: (b64) => {
      try {
        return safeStorage.isEncryptionAvailable() ? safeStorage.decryptString(Buffer.from(b64, 'base64')) : null
      } catch {
        return null
      }
    },
    hasOwnKey: () => process.env.HUMANSTUDY_DEV_KEYS === '1' && providers().some((p) => p.id === 'openrouter' && p.configured),
    ownChoice,
  })
  return account
}

/**
 * Puts what the kernel needs into process.env (it reads env when it is created) and returns a
 * signature of that state, so callers can tell when it changed. The HumanStudy edition of opencode
 * bakes in the provider and its models; the app exports only the key, the account's server, the
 * dogfood bypass and the user's chosen model. HUMANSTUDY_HOSTED_MODELS feeds the model picker.
 */
/** The provider and model the researcher chose for their own API key, when that key is saved. */
export function ownChoice(): { provider: OwnProviderId; model?: string } | null {
  const s = getSettings()
  // Desktop only: in the cloud workspace the assistant could read the key's encryption key (see index.ts ownKeys).
  if (process.env.HUMANSTUDY_RESEARCH_SURFACE === 'web' && process.env.HUMANSTUDY_DEV_KEYS !== '1') return null
  if (!ownKeysPlatform()) return null
  // The choice alone decides, not whether its key is readable: an unreadable key fails closed (the proxy asks to
  // replace it) instead of moving the assistant to hosted access. Removing the key in Settings clears the choice.
  if (!s.ownProvider) return null
  return { provider: s.ownProvider, ...(s.ownModel ? { model: s.ownModel } : {}) }
}

export function applyAccount(): string {
  const settings = getSettings()
  const own = getAccount().status().ownKey ?? null
  const hosted = getAccount().hostedAccess(settings.model)
  const devKey = process.env.HUMANSTUDY_DEV_KEYS === '1' && Boolean(process.env.OPENROUTER_API_KEY)
  if (hosted) {
    process.env.HUMANSTUDY_PROVIDER = 'humanstudy'
    process.env.HUMANSTUDY_MODEL = hosted.model
    process.env.HUMANSTUDY_HOSTED_BASEURL = `${hosted.server}/api/desktop/v1`
    process.env.HUMANSTUDY_HOSTED_MODELS = JSON.stringify(hosted.models)
    process.env.HUMANSTUDY_HOSTED_NATIVE = JSON.stringify(hosted.native)
    process.env.HUMANSTUDY_DESKTOP_KEY = hosted.key
    // HUMANSTUDY_SERVER_BYPASS (dogfood against a protected preview) is already in the env, see configureServer().
  } else {
    // No hosted access: no provider is forced. Only a developer with HUMANSTUDY_DEV_KEYS=1 and an
    // OpenRouter key reaches a model without an account.
    process.env.HUMANSTUDY_PROVIDER = devKey ? 'openrouter' : ''
    delete process.env.HUMANSTUDY_HOSTED_BASEURL
    delete process.env.HUMANSTUDY_HOSTED_MODELS
    delete process.env.HUMANSTUDY_HOSTED_NATIVE
    delete process.env.HUMANSTUDY_DESKTOP_KEY
    process.env.HUMANSTUDY_MODEL = settings.model
  }
  // The researcher's own key, chosen explicitly in Settings, drives the assistant. Hosted access (when signed in)
  // stays in the environment for simulations; the key itself is never exported (kernel/own-keys.ts proxies it).
  if (own) {
    process.env.HUMANSTUDY_OWN_PROVIDER = own.provider
    if (own.model) process.env.HUMANSTUDY_OWN_MODEL = own.model
    else delete process.env.HUMANSTUDY_OWN_MODEL
  } else {
    delete process.env.HUMANSTUDY_OWN_PROVIDER
    delete process.env.HUMANSTUDY_OWN_MODEL
  }
  const ownSig = own ? `|own:${own.provider}:${own.model ?? ''}` : ''
  const keyId = hosted ? createHash('sha256').update(hosted.key).digest('hex').slice(0, 12) : ''
  return ownSig + (hosted ? `hosted|${hosted.model}|${hosted.models.join(',')}|native:${[...hosted.native].sort().join(',')}|${keyId}` : `${process.env.HUMANSTUDY_PROVIDER || 'none'}|${settings.model}`)
}
