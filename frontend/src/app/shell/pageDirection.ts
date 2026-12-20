// The bottom bar's tabs, left to right, and the pages each one keeps lit.
const TABS: ((path: string) => boolean)[] = [
  (p) => p === '/',
  (p) => p === '/search' || p.startsWith('/artists') || p.startsWith('/explore'),
  (p) => p === '/library' || p.startsWith('/playlists') || p.startsWith('/albums') || p === '/downloads',
  (p) => p === '/videos' || p.startsWith('/video/'),
]
const ROOTS = ['/', '/search', '/library', '/videos']

/** Which way a page change goes. Back: through history, to a tab left of the
 *  one you're in, or up from a page to its own tab. Forward otherwise. */
export function pageDirection(from: string, to: string, pop: boolean): 'forward' | 'back' {
  if (pop) return 'back'
  const tab = ROOTS.indexOf(to)
  if (tab === -1) return 'forward'
  const was = TABS.findIndex((owns) => owns(from))
  return was !== -1 && tab <= was ? 'back' : 'forward'
}
