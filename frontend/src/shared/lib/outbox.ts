/**
 * What couldn't be sent to the server (no network, the server down), kept on
 * this device per account with when it happened, to go out once it can. Apart
 * from the API so it can be tested on plain Node.
 */

export type Kept<T> = { id: string; at: number; body: T; key?: string }

type Store = { getItem(key: string): string | null; setItem(key: string, value: string): void }
// The Web Locks API, as far as it's used here.
type Locks = { request<R>(name: string, opts: { ifAvailable: boolean }, cb: (lock: unknown) => Promise<R> | R): Promise<R> }

/** What `send` made of one: gone through, to try again later, or refused for good. */
export type Sent = 'sent' | 'retry' | 'drop'

export type Outbox<T> = {
  /** Keep `body`, from `at`. With a `key`, it takes the place of the one kept under it. */
  add(user: string, body: T, at?: number, key?: string): void
  /** Forget the one kept under `key`: a later one went through. */
  drop(user: string, key: string): void
  list(user: string): Kept<T>[]
  /** Send what's kept, oldest first, until one has to wait; `ago` is in
   *  seconds. Resolves to how many went through. */
  flush(user: string, send: (body: T, ago: number) => Promise<Sent>): Promise<number>
}

export function createOutbox<T>(opts: {
  name: string
  /** The most kept; past it the oldest go. */
  max: number
  /** Older than this they go: the server wouldn't take them. */
  maxAgeMs: number
  store?: () => Store | undefined
  now?: () => number
}): Outbox<T> {
  const store = opts.store ?? (() => (typeof localStorage === 'undefined' ? undefined : localStorage))
  const now = opts.now ?? Date.now
  const keyOf = (user: string) => `musa.outbox.${opts.name}.${user}`
  const flushing = new Map<string, Promise<number>>()

  function read(user: string): Kept<T>[] {
    try {
      const v: unknown = JSON.parse(store()?.getItem(keyOf(user)) ?? '[]')
      if (!Array.isArray(v)) return []
      const fresh = now() - opts.maxAgeMs
      return v.filter((e): e is Kept<T> => !!e && typeof e === 'object' && typeof e.id === 'string' && typeof e.at === 'number' && e.at >= fresh)
    } catch {
      return []
    }
  }

  function write(user: string, list: Kept<T>[]) {
    try {
      store()?.setItem(keyOf(user), JSON.stringify(list.slice(-opts.max)))
    } catch {
      /* quota / private mode: it isn't kept */
    }
  }

  function remove(user: string, id: string) {
    write(
      user,
      read(user).filter((e) => e.id !== id),
    )
  }

  async function run(user: string, send: (body: T, ago: number) => Promise<Sent>): Promise<number> {
    let sent = 0
    const tried = new Set<string>()
    for (;;) {
      // Read again each time: more may have been kept meanwhile.
      const next = read(user).find((e) => !tried.has(e.id))
      if (!next) return sent
      tried.add(next.id)
      let r: Sent
      try {
        r = await send(next.body, Math.max(0, Math.round((now() - next.at) / 1000)))
      } catch {
        r = 'retry'
      }
      if (r === 'retry') return sent
      remove(user, next.id)
      if (r === 'sent') sent++
    }
  }

  return {
    add(user, body, at = now(), key) {
      const list = read(user).filter((e) => key === undefined || e.key !== key)
      const id = `${at.toString(36)}-${Math.random().toString(36).slice(2, 10)}`
      list.push({ id, at, body, ...(key === undefined ? {} : { key }) })
      list.sort((a, b) => a.at - b.at)
      write(user, list)
    },
    drop(user, key) {
      const list = read(user)
      if (list.some((e) => e.key === key)) write(user, list.filter((e) => e.key !== key))
    },
    list: read,
    flush(user, send) {
      const busy = flushing.get(user)
      if (busy) return busy
      // One tab at a time sends them, or two would send each twice.
      const locks = (globalThis as { navigator?: { locks?: Locks } }).navigator?.locks
      const p = (
        locks
          ? locks.request(keyOf(user), { ifAvailable: true }, (lock: unknown) => (lock ? run(user, send) : 0))
          : run(user, send)
      ).finally(() => flushing.delete(user))
      flushing.set(user, p)
      return p
    },
  }
}
