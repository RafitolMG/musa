/** One of HomeAuth's pages, for this user. The browser that opens it may be
 *  signed in to HomeAuth as someone else; told who MUSA sent (MUSA's user id
 *  is HomeAuth's), the page says so and offers to switch instead of showing
 *  that other account. Older HomeAuth builds ignore it. */
export function forUser(url: string, userId: string): string {
  let u: URL
  try {
    u = new URL(url)
  } catch {
    return url
  }
  u.searchParams.set('user', userId)
  return u.toString()
}
