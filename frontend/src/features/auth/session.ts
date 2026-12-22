/** Where the login goes once `uid` signs in: back to the page the session
 *  ended on, unless that page was another account's. */
export function returnTo(state: unknown, uid: string): string {
  if (!state || typeof state !== 'object') return '/'
  const { from, uid: owner } = state as { from?: unknown; uid?: unknown }
  if (typeof from !== 'string' || !from.startsWith('/') || from.startsWith('/login')) return '/'
  return typeof owner === 'string' && owner !== uid ? '/' : from
}
