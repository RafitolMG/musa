import { ApiError, api } from '@/shared/api/client'
import { createOutbox, type Sent } from '@/shared/lib/outbox'

type PlayBody = { video_id: string; codec: string; bitrate: string }
type ListenBody = Omit<Parameters<typeof api.recordListen>[0], 'ago_sec'>

// The server takes them up to 30 days late; a day less leaves room.
const MAX_AGE_MS = 29 * 86_400_000
/** Plays and listens that didn't reach the server, for when they can. */
export const keptPlays = createOutbox<PlayBody>({ name: 'plays', max: 500, maxAgeMs: MAX_AGE_MS })
export const keptListens = createOutbox<ListenBody>({ name: 'listens', max: 1000, maxAgeMs: MAX_AGE_MS })

/** Worth sending again later: no network, the server down or busy, or the
 *  session gone for now. Anything else the server refused for good. */
export function sendLater(e: unknown): boolean {
  if (!(e instanceof ApiError)) return true
  return e.status >= 500 || e.status === 408 || e.status === 429 || e.status === 401
}

const outcome = (p: Promise<unknown>): Promise<Sent> =>
  p.then(
    () => 'sent' as const,
    (e: unknown) => (sendLater(e) ? 'retry' : 'drop'),
  )

/** Send what was kept for `user`, dated when it was heard. Resolves to how
 *  many plays went through. */
export async function sendKeptStats(user: string): Promise<number> {
  const plays = await keptPlays.flush(user, (b, ago) => outcome(api.recordPlay({ ...b, ago_sec: ago || undefined })))
  await keptListens.flush(user, (b, ago) => outcome(api.recordListen({ ...b, ago_sec: ago || undefined })))
  return plays
}
