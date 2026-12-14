// Provider API keys, encrypted with Electron safeStorage (OS keychain) and stored as base64
// ciphertext in userData/credentials.json. Keys are never logged or sent to the renderer.
// The assistant reaches them only through the loopback proxy in kernel/own-keys.ts; they are put into
// process.env (where the agent's shell could read them) only on the developer path (HUMANSTUDY_DEV_KEYS=1).
import { app, safeStorage } from 'electron'
import { readFileSync, writeFileSync, mkdirSync } from 'node:fs'
import { join } from 'node:path'
import type { ProviderStatus } from '../preload/types'
import { setOwnKeyResolver } from './kernel/own-keys'

type ProviderId = ProviderStatus['id']
const PROVIDERS: Array<{ id: ProviderId; label: string; env: string }> = [
  { id: 'anthropic', label: 'Anthropic', env: 'ANTHROPIC_API_KEY' },
  { id: 'openai', label: 'OpenAI', env: 'OPENAI_API_KEY' },
  { id: 'google', label: 'Google Gemini', env: 'GOOGLE_GENERATIVE_AI_API_KEY' },
  { id: 'openrouter', label: 'OpenRouter', env: 'OPENROUTER_API_KEY' },
]
const devKeys = (): boolean => process.env.HUMANSTUDY_DEV_KEYS === '1'

const file = (): string => join(app.getPath('userData'), 'credentials.json')
// Values inherited from the launching shell, restored when a stored key is removed.
const inherited: Partial<Record<string, string>> = {}
for (const p of PROVIDERS) if (process.env[p.env]) inherited[p.env] = process.env[p.env]

/** The stored ciphertexts; null when the file exists but cannot be read (then every key fails closed). */
function readStore(): Partial<Record<ProviderId, string>> | null {
  let text: string
  try { text = readFileSync(file(), 'utf8') } catch (e) { return (e as NodeJS.ErrnoException).code === 'ENOENT' ? {} : null }
  try {
    const v = JSON.parse(text) as unknown
    return v && typeof v === 'object' && !Array.isArray(v) ? v as Partial<Record<ProviderId, string>> : null
  } catch {
    return null
  }
}

function decrypt(b64: string): string | null {
  try {
    return safeStorage.decryptString(Buffer.from(b64, 'base64'))
  } catch {
    return null
  }
}

/** The stored key for one provider (or one inherited from the launching shell), decrypted on demand. */
export function storedKey(id: ProviderId): string | undefined {
  const p = PROVIDERS.find((x) => x.id === id)
  if (!p) return undefined
  const store = readStore()
  if (!store) return undefined
  const enc = store[id]
  // A saved key that cannot be read fails closed (the proxy asks to replace it); never a different credential.
  if (enc) return (safeStorage.isEncryptionAvailable() ? decrypt(enc) : null) || undefined
  return inherited[p.env] || undefined
}
setOwnKeyResolver((id) => storedKey(id))

/** Developer path only: puts stored keys into process.env so kernels spawned afterwards pick them up.
 *  Otherwise a stored key never enters the environment the assistant's shell inherits. */
export function applyCredentials(): void {
  for (const p of PROVIDERS) {
    // The developer path has only ever used OpenRouter from the environment; researchers' other keys stay out of it.
    const key = devKeys() && p.id === 'openrouter' ? storedKey(p.id) : undefined
    if (key) process.env[p.env] = key
    else delete process.env[p.env]
  }
}

export function providers(): ProviderStatus[] {
  const store = readStore()
  return PROVIDERS.map((p) => ({
    id: p.id,
    label: p.label,
    configured: store ? Boolean(store[p.id]) || Boolean(inherited[p.env]) : false,
  }))
}

export function setKey(id: ProviderId, key: string): ProviderStatus[] {
  if (!PROVIDERS.some((p) => p.id === id)) throw new Error(`unknown provider ${String(id)}`)
  // An unreadable file is replaced only by a new key (its other keys are lost; they could not be read anyway).
  const store = readStore() ?? {}
  const trimmed = (key ?? '').trim()
  if (trimmed) {
    if (!safeStorage.isEncryptionAvailable()) throw new Error('OS encryption is not available')
    store[id] = safeStorage.encryptString(trimmed).toString('base64')
  } else {
    delete store[id]
  }
  mkdirSync(app.getPath('userData'), { recursive: true })
  writeFileSync(file(), JSON.stringify(store, null, 2), { mode: 0o600 })
  applyCredentials()
  return providers()
}

/** Own API keys stay out of the assistant's reach only where safeStorage binds its key to this app: macOS (Keychain,
 *  access-controlled per app). Windows DPAPI and Linux's basic_text let any same-user process, including the
 *  assistant's shell, decrypt them, so own keys are offered on macOS only (the developer path excepted). */
export function ownKeysPlatform(): boolean {
  return process.platform === 'darwin' || process.env.HUMANSTUDY_DEV_KEYS === '1'
}
