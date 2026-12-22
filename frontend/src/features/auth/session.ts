type Account = { user_id: string }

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
