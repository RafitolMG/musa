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

/** `?youtube=linked` or `?youtube=error`, where Google's consent sends the
 *  web app back, and the query without it. */
export function readReturn(search: string): { result: LinkReturn; rest: string } | null {
  const q = new URLSearchParams(search)
  const v = q.get('youtube')
  if (v === null) return null
  q.delete('youtube')
  const rest = q.toString()
  return { result: v === 'linked' ? 'linked' : 'error', rest: rest ? `?${rest}` : '' }
}
