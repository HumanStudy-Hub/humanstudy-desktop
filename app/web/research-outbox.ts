// Only submitted chat and semantic telemetry enter this store, after the sandbox confirms consent.
interface Entry {
  workspace: string
  visit: string
  scope: string
  id: string
  occurredAt: string
  order: number
  channel: string
  args: unknown[]
}

const STORE = 'events'
export function createResearchOutbox(workspace: string, visit: string, initialScope: string | null,
  send: (entry: Entry) => Promise<unknown>, getScope: () => Promise<unknown>) {
  let database: Promise<IDBDatabase> | undefined
  function open() {
    database ??= new Promise<IDBDatabase>((resolve, reject) => {
      const request = indexedDB.open('humanstudy-research-outbox', 1)
      request.onupgradeneeded = () => {
        request.result.createObjectStore(STORE, { keyPath: ['workspace', 'id'] }).createIndex('workspace', 'workspace')
      }
      request.onsuccess = () => resolve(request.result)
      request.onerror = () => reject(request.error)
    }).catch(error => { database = undefined; throw error })
    return database
  }
  async function transaction<T>(mode: IDBTransactionMode, operation: (store: IDBObjectStore) => IDBRequest<T>): Promise<T> {
    const db = await open()
    return new Promise<T>((resolve, reject) => {
      const tx = mode === 'readwrite'
        ? db.transaction(STORE, mode, { durability: 'strict' })
        : db.transaction(STORE, mode)
      const request = operation(tx.objectStore(STORE))
      tx.oncomplete = () => resolve(request.result)
      tx.onabort = () => reject(tx.error ?? request.error)
      if (mode === 'readwrite') tx.commit?.()
    })
  }
  const entries = () => transaction<Entry[]>('readonly', store => store.index('workspace').getAll(workspace))
  const everything = () => transaction<Entry[]>('readonly', store => store.getAll())
  const remove = (entry: Entry) => transaction('readwrite', store => store.delete([entry.workspace, entry.id]))
  let scope = initialScope
  let verifying: Promise<void> | undefined
  let scopeRevision = 0
  let verifyAgain = false
  let flushing = false
  let wake = false
  let timer: ReturnType<typeof setTimeout> | undefined
  let delay = 1000

  /** Every ended scope is cleaned, whatever the current scope is by then (rapid changes never skip one). */
  const endedScopes = new Set<string>()
  function setScope(next: string | null) {
    const previous = scope
    scopeRevision++
    scope = next
    // When a scope ends (withdrawal, sign-out, another account/agreement), that scope's rows go everywhere in this
    // browser origin, including other workspaces of the same scope. Rows of any other scope (other accounts or
    // earlier agreements) are not this page's to remove; delivery never sends a row whose scope is not current.
    if (previous !== null && previous !== next) endedScopes.add(previous)
    void cleanEnded()
  }

  /** Removes the rows of every ended scope (but never the current one: A -> B -> A keeps A's rows). */
  async function cleanEnded(): Promise<void> {
    if (!endedScopes.size) return
    const ended = new Set(endedScopes)
    try {
      const rows = await everything()
      await Promise.all(rows.filter(row => ended.has(row.scope) && row.scope !== scope).map(remove))
      for (const s of ended) if (s !== scope) endedScopes.delete(s)
    } catch { /* retried on the next scope change */ }
  }

  function refresh() {
    if (verifying) { verifyAgain = true; return verifying }
    const revision = scopeRevision
    verifying = getScope().then(next => {
      if (revision === scopeRevision) {
        const confirmed = typeof next === 'string' ? next : null
        // A denied/revoked answer ends this page's scope (its rows go); other scopes' rows are left alone.
        setScope(confirmed)
      }
    }).catch(() => undefined).finally(() => {
      verifying = undefined
      if (verifyAgain) { verifyAgain = false; void refresh() }
      else replay()
    })
    return verifying
  }

  function replay() {
    clearTimeout(timer)
    if (!scope) return
    if (flushing) { wake = true; return }
    flushing = true
    const current = scope
    let retry = false
    void entries().then(async rows => {
      for (const entry of rows.sort((a, b) => a.order - b.order)) {
        if (scope !== current) break
        if (entry.scope !== current) continue
        try {
          const reply = await send(entry) as { status?: string; id?: string } | null
          if ((reply?.status === 'ack' && reply.id === entry.id) || reply?.status === 'ignored') await remove(entry)
          else if (reply?.status === 'scope_changed') { void refresh(); break }
          else retry = true
        } catch { retry = true }
      }
    }).catch(() => { retry = true }).finally(() => {
      flushing = false
      if (wake) { wake = false; replay() }
      else if (retry && scope) {
        timer = setTimeout(replay, delay)
        delay = Math.min(delay * 2, 15_000)
      } else delay = 1000
    })
  }

  async function append(channel: string, args: unknown[]) {
    if (!scope) return
    const entry = { workspace, visit, scope, id: crypto.randomUUID(), occurredAt: new Date().toISOString(), order: performance.timeOrigin + performance.now(), channel, args }
    try {
      await transaction('readwrite', store => store.add(entry))
      if (scope !== entry.scope) await remove(entry)
      else replay()
    } catch {
      // When storage is unavailable, still try to deliver while the page is open.
      if (scope === entry.scope) await send(entry).catch(() => undefined)
    }
  }
  function deferredAppend(channel: string, args: unknown[]) {
    const originalScope = scope
    return () => originalScope === scope ? append(channel, args) : undefined
  }
  return { append, deferredAppend, refresh, replay, suspend: () => setScope(null) }
}
