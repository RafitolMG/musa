/**
 * The parts of Android Auto's side (AndroidAuto.tsx) that don't touch React,
 * the query cache or the plugin, so they can be tested on their own. No app
 * imports here: the tests run on plain Node.
 */

/** Same as `CarFailure` in mediaSession.ts. */
export type Failure = 'auth' | 'network' | 'notFound' | 'endOfQueue' | 'other'

export class TimeoutError extends Error {
  constructor() {
    super('timeout')
  }
}

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError()), Math.max(0, ms))
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

/** A request from the car that can't be played; `key` is the i18n key of what
 *  the car shows. */
export class CarError extends Error {
  reason: Failure
  key?: string
  params?: Record<string, string | number>
  constructor(reason: Failure, key?: string, params?: Record<string, string | number>) {
    super(key ?? reason)
    this.reason = reason
    this.key = key
    this.params = params
  }
}

/** fetch() rejects with a TypeError when there's no connection; other
 *  TypeErrors are bugs. */
export function isNetworkError(e: unknown): boolean {
  return e instanceof TypeError && /fetch|network|load failed/i.test(e.message)
}

/** Why a request from the car failed. An ApiError carries the HTTP status. */
export function failureOf(e: unknown): Failure {
  if (e instanceof CarError) return e.reason
  const status = (e as { status?: unknown } | null)?.status
  if (typeof status === 'number' && status > 0) {
    if (status === 401) return 'auth'
    if (status === 404) return 'notFound'
    return status >= 500 ? 'network' : 'other'
  }
  return e instanceof TimeoutError || isNetworkError(e) ? 'network' : 'other'
}

/** Each call starts a request and returns a check that stays true until the
 *  next call: whatever the car asked for last is what plays. */
export function latest(): () => () => boolean {
  let n = 0
  return () => {
    const mine = ++n
    return () => mine === n
  }
}
