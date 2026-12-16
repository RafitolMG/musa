/** What a failed request means to the user, from its status. The server's
 *  own detail is English and meant for logs, not for the screen. */
export type Failure = 'notFound' | 'tooMany' | 'unavailable' | 'other'

export function failureOf(status: number | undefined): Failure {
  if (status === 400 || status === 404) return 'notFound'
  if (status === 429) return 'tooMany'
  if (status === 502 || status === 503 || status === 504) return 'unavailable'
  return 'other'
}
