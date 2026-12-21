/**
 * The rules of the YouTube link as the client applies them, apart from React
 * so plain Node can test them.
 */

type Link = {
  available: boolean
  linked: boolean
  state?: string
  synced_at?: string | null
  subscriptions?: number
  likes?: number
}

export type AgeUnit = 'now' | 'min' | 'h' | 'd' | 'wk' | 'mo' | 'yr'

const MIN = 60_000
const HOUR = 60 * MIN
const DAY = 24 * HOUR

/** How long ago a video went up, in the largest unit that fits: "3 h",
 *  "2 d", "5 wk". A time in the future (clocks apart) is "now". */
export function uploadAge(iso: string, now = Date.now()): { unit: AgeUnit; n: number } | null {
  const at = Date.parse(iso)
  if (!Number.isFinite(at)) return null
  const ms = now - at
  if (ms < MIN) return { unit: 'now', n: 0 }
  if (ms < HOUR) return { unit: 'min', n: Math.floor(ms / MIN) }
  if (ms < DAY) return { unit: 'h', n: Math.floor(ms / HOUR) }
  if (ms < 7 * DAY) return { unit: 'd', n: Math.floor(ms / DAY) }
  if (ms < 30 * DAY) return { unit: 'wk', n: Math.floor(ms / (7 * DAY)) }
  if (ms < 365 * DAY) return { unit: 'mo', n: Math.max(1, Math.floor(ms / (30 * DAY))) }
  return { unit: 'yr', n: Math.floor(ms / (365 * DAY)) }
}

/** Whether what the link brings (subscriptions, a personal "Para ti") may
 *  have changed between two answers, so those lists are asked again. */
export function linkMoved(before: Link | undefined, after: Link): boolean {
  if (!before) return false
  return (
    before.linked !== after.linked ||
    (before.state === 'syncing') !== (after.state === 'syncing') ||
    (before.synced_at ?? null) !== (after.synced_at ?? null)
  )
}

/** The server syncs at most once a minute; a tap sooner does nothing. */
export const SYNC_EVERY_MS = 60_000

export function syncedJustNow(syncedAt: string | null | undefined, now = Date.now()): boolean {
  if (!syncedAt) return false
  const at = Date.parse(syncedAt)
  return Number.isFinite(at) && now - at < SYNC_EVERY_MS && now >= at
}

export type LinkReturn = 'linked' | 'error'

/** `?google=connected`, `=denied` or `=error`, where HomeAuth sends the web
 *  app back once Google is done, and the query without it. */
export function readReturn(search: string): { result: LinkReturn; rest: string } | null {
  const q = new URLSearchParams(search)
  const v = q.get('google')
  if (v === null) return null
  q.delete('google')
  const rest = q.toString()
  return { result: v === 'connected' ? 'linked' : 'error', rest: rest ? `?${rest}` : '' }
}
