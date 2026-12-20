/** What the row that opens a video already knows, passed in the navigation
 *  state so the player has a title and a poster while the server looks up the
 *  stream (seconds, the first time). Opened from the history, it also knows
 *  where the user was. */
export type VideoHint = {
  title: string
  channel: string | null
  thumbnail: string | null
  duration_sec: number | null
  progress?: HintProgress
}

export type HintProgress = { position_sec: number; finished: boolean; watched_at: string }

export function hintOf(state: unknown): VideoHint | null {
  const h = (state as { video?: Partial<VideoHint> } | null)?.video
  if (!h || typeof h.title !== 'string') return null
  const p = h.progress
  return {
    title: h.title,
    channel: typeof h.channel === 'string' ? h.channel : null,
    thumbnail: typeof h.thumbnail === 'string' ? h.thumbnail : null,
    duration_sec: typeof h.duration_sec === 'number' ? h.duration_sec : null,
    progress:
      p && typeof p.position_sec === 'number' && typeof p.finished === 'boolean' && typeof p.watched_at === 'string'
        ? { position_sec: p.position_sec, finished: p.finished, watched_at: p.watched_at }
        : undefined,
  }
}
