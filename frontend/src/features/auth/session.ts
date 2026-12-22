/** The account kept after its session ends (expired, refused): its downloads
 *  still play on this device. Signing out by hand forgets it. */
export type LastAccount = {
  user_id: string
  username: string
  name?: string | null
  surname?: string | null
}

type Account = { user_id: string }

export function lastAccountOf(u: LastAccount): LastAccount {
  return { user_id: u.user_id, username: u.username, name: u.name ?? null, surname: u.surname ?? null }
}

/** How the session moved from `before` to `after`, as another tab or the
 *  server tells it. */
export function sessionChange(before: Account | null, after: Account | null): 'same' | 'in' | 'out' | 'other' {
  if (!before) return after ? 'in' : 'same'
  if (!after) return 'out'
  return before.user_id === after.user_id ? 'same' : 'other'
}

/** Where the login goes once `uid` signs in: back to the page the session
 *  ended on, unless that page was another account's. */
export function returnTo(state: unknown, uid: string): string {
  if (!state || typeof state !== 'object') return '/'
  const { from, uid: owner } = state as { from?: unknown; uid?: unknown }
  if (typeof from !== 'string' || !from.startsWith('/') || from.startsWith('/login')) return '/'
  return typeof owner === 'string' && owner !== uid ? '/' : from
}

/** With no session, the pages that only show what's saved on the phone. */
export function opensWithoutSession(pathname: string, search: string, saved: (id: string) => boolean): boolean {
  if (pathname === '/library') return new URLSearchParams(search).get('tab') === 'offline'
  const m = pathname.match(/^\/playlists\/([^/]+)\/?$/)
  if (!m) return false
  try {
    return saved(decodeURIComponent(m[1]))
  } catch {
    return false
  }
}
