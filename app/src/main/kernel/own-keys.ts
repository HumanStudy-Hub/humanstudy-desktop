// A researcher's own provider API key (OpenAI, Anthropic, Google Gemini, OpenRouter) used by the assistant.
//
// The key never enters the kernel's environment or its config: the agent's shell inherits that environment,
// so a hostile paper could ask it to print the key. Instead opencode talks to a loopback proxy with a random
// per-server token, and the proxy swaps that token for the real key on the way to the provider.
import { createServer, type IncomingMessage, type ServerResponse } from 'node:http'
import { randomBytes } from 'node:crypto'
import { Readable } from 'node:stream'

export type OwnProviderId = 'openai' | 'anthropic' | 'google' | 'openrouter'

/** opencode's provider ids, the SDK's default base URL and the header that carries the key. */
export const OWN_PROVIDERS: Record<OwnProviderId, { label: string; upstream: string; auth: (key: string) => Record<string, string> }> = {
  openai: { label: 'OpenAI', upstream: 'https://api.openai.com/v1', auth: (key) => ({ authorization: `Bearer ${key}` }) },
  anthropic: { label: 'Anthropic', upstream: 'https://api.anthropic.com/v1', auth: (key) => ({ 'x-api-key': key }) },
  google: { label: 'Google Gemini', upstream: 'https://generativelanguage.googleapis.com/v1beta', auth: (key) => ({ 'x-goog-api-key': key }) },
  openrouter: { label: 'OpenRouter', upstream: 'https://openrouter.ai/api/v1', auth: (key) => ({ authorization: `Bearer ${key}` }) },
}
export const OWN_PROVIDER_IDS = Object.keys(OWN_PROVIDERS) as OwnProviderId[]
export const isOwnProvider = (id: unknown): id is OwnProviderId => typeof id === 'string' && id in OWN_PROVIDERS

/** Set once by the main process (credentials.ts); the kernel module never imports Electron. */
let resolver: (id: OwnProviderId) => string | undefined = () => undefined
export function setOwnKeyResolver(fn: (id: OwnProviderId) => string | undefined): void {
  resolver = fn
}
export function ownKey(id: OwnProviderId): string | undefined {
  try {
    const key = resolver(id)
    return typeof key === 'string' && key.trim() ? key.trim() : undefined
  } catch {
    return undefined
  }
}

const MAX_REQUEST_BYTES = 64 * 1024 * 1024
// Headers the SDK may use to carry the placeholder token; all are removed before the real one is added.
const AUTH_HEADERS = ['authorization', 'x-api-key', 'x-goog-api-key', 'api-key']
const HOP_HEADERS = new Set(['host', 'connection', 'content-length', 'transfer-encoding', 'keep-alive', 'upgrade', 'proxy-connection', 'te', 'trailer', 'accept-encoding'])

function presented(req: IncomingMessage): string | undefined {
  const auth = req.headers.authorization
  if (typeof auth === 'string' && auth.startsWith('Bearer ')) return auth.slice(7)
  for (const name of ['x-api-key', 'x-goog-api-key']) {
    const v = req.headers[name]
    if (typeof v === 'string') return v
  }
  return undefined
}

function readBody(req: IncomingMessage): Promise<Buffer | null> {
  return new Promise((resolve, reject) => {
    const chunks: Buffer[] = []
    let size = 0
    req.on('data', (c: Buffer) => {
      size += c.length
      if (size > MAX_REQUEST_BYTES) { resolve(null); req.destroy(); return }
      chunks.push(c)
    })
    req.on('end', () => resolve(Buffer.concat(chunks)))
    req.on('error', reject)
  })
}

export interface OwnKeyProxy { baseURL: string; token: string; close(): void }

/** Loopback proxy for one provider. Requests must carry the token; the key is read when each request is sent,
 *  so removing the key in Settings stops the assistant at its next call. */
export async function startOwnKeyProxy(provider: OwnProviderId, fetchImpl: typeof fetch = fetch): Promise<OwnKeyProxy> {
  const spec = OWN_PROVIDERS[provider]
  const token = randomBytes(24).toString('base64url')
  const server = createServer((req: IncomingMessage, res: ServerResponse) => {
    void (async () => {
      const abort = new AbortController()
      res.on('close', () => { if (!res.writableFinished) abort.abort() })
      try {
        if (presented(req) !== token) { res.writeHead(401, { 'content-type': 'application/json' }).end('{"error":"unauthorized"}'); return }
        if (req.method !== 'GET' && req.method !== 'POST') { res.writeHead(405).end(); return }
        const key = ownKey(provider)
        if (!key) {
          res.writeHead(401, { 'content-type': 'application/json' })
          res.end(JSON.stringify({ error: { message: `No ${spec.label} API key is saved. Add it in Settings > Models.` } }))
          return
        }
        const url = new URL(req.url ?? '/', 'http://127.0.0.1')
        // Only paths under the provider's API; never an absolute URL or a climb out of it.
        if (url.pathname.includes('..')) { res.writeHead(400).end(); return }
        const target = spec.upstream + url.pathname + url.search
        const headers: Record<string, string> = {}
        for (const [name, value] of Object.entries(req.headers)) {
          if (typeof value !== 'string' || HOP_HEADERS.has(name) || AUTH_HEADERS.includes(name)) continue
          headers[name] = value
        }
        Object.assign(headers, spec.auth(key))
        let body: Uint8Array | undefined
        if (req.method === 'POST') {
          const read = await readBody(req)
          if (read === null) { res.writeHead(413).end(); return }
          body = new Uint8Array(read.buffer, read.byteOffset, read.byteLength)
        }
        const response = await fetchImpl(target, { method: req.method, headers, body: body as BodyInit | undefined, redirect: 'error', signal: abort.signal })
        const out: Record<string, string> = {}
        response.headers.forEach((value, name) => { if (!HOP_HEADERS.has(name) && name !== 'content-encoding') out[name] = value })
        res.writeHead(response.status, out)
        if (!response.body) { res.end(); return }
        Readable.fromWeb(response.body as import('node:stream/web').ReadableStream).on('error', () => res.destroy()).pipe(res)
      } catch {
        if (res.headersSent) res.destroy()
        else res.writeHead(502, { 'content-type': 'application/json' }).end(JSON.stringify({ error: { message: `${spec.label} could not be reached.` } }))
      }
    })()
  })
  await new Promise<void>((resolve, reject) => { server.once('error', reject); server.listen(0, '127.0.0.1', () => resolve()) })
  const address = server.address()
  if (!address || typeof address === 'string') { server.close(); throw new Error('own-key proxy did not start') }
  return { baseURL: `http://127.0.0.1:${address.port}`, token, close: () => { server.closeAllConnections?.(); server.close() } }
}
