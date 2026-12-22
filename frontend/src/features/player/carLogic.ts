/**
 * The parts of Android Auto's side (AndroidAuto.tsx) that don't touch React,
 * the query cache or the plugin, so they can be tested on their own. No app
 * imports here: the tests run on plain Node.
 */

/** Same as `CarFailure` in mediaSession.ts. */
export type Failure = 'auth' | 'network' | 'notFound' | 'endOfQueue' | 'other'

export class TimeoutError extends Error {
  constructor() {
    super('timeout')
  }
}

export function withTimeout<T>(p: Promise<T>, ms: number): Promise<T> {
  let timer: ReturnType<typeof setTimeout> | undefined
  const late = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new TimeoutError()), Math.max(0, ms))
  })
  return Promise.race([p, late]).finally(() => clearTimeout(timer))
}

/** A request from the car that can't be played; `key` is the i18n key of what
 *  the car shows. */
export class CarError extends Error {
  reason: Failure
  key?: string
  params?: Record<string, string | number>
  constructor(reason: Failure, key?: string, params?: Record<string, string | number>) {
    super(key ?? reason)
    this.reason = reason
    this.key = key
    this.params = params
  }
}

/** fetch() rejects with a TypeError when there's no connection; other
 *  TypeErrors are bugs. */
export function isNetworkError(e: unknown): boolean {
  return e instanceof TypeError && /fetch|network|load failed/i.test(e.message)
}

/** Why a request from the car failed. An ApiError carries the HTTP status. */
export function failureOf(e: unknown): Failure {
  if (e instanceof CarError) return e.reason
  const status = (e as { status?: unknown } | null)?.status
  if (typeof status === 'number' && status > 0) {
    if (status === 401) return 'auth'
    if (status === 404) return 'notFound'
    return status >= 500 ? 'network' : 'other'
  }
  return e instanceof TimeoutError || isNetworkError(e) ? 'network' : 'other'
}

/** The server says the list isn't there for us any more: deleted (404), or
 *  someone else's made private (403). Never a lost connection. */
export function isGone(e: unknown): boolean {
  if (e instanceof CarError) return e.reason === 'notFound'
  const status = (e as { status?: unknown } | null)?.status
  return status === 404 || status === 403
}

/** Each call starts a request and returns a check that stays true until the
 *  next call: whatever the car asked for last is what plays. */
export function latest(): () => () => boolean {
  let n = 0
  return () => {
    const mine = ++n
    return () => mine === n
  }
}

/** The car's requests, shared with the player. */
export const beginCarRequest = latest()

/** Paused or stopped from the session: what the car asked for and is still
 *  loading doesn't start afterwards. */
export function cancelCarRequest(): void {
  beginCarRequest()
}

export type CarTarget =
  | { kind: 'list'; list: string }
  | { kind: 'track'; list: string; index: number; videoId: string }

/** `list|<list>` or `track|<list>|<index>|<video_id>`. */
export function parseMediaId(id: string): CarTarget | null {
  const [kind, list, index, videoId] = id.split('|')
  if (!list) return null
  if (kind === 'list') return { kind, list }
  if (kind === 'track' && videoId) return { kind, list, index: Number(index) || 0, videoId }
  return null
}

/** Where the tapped song is in the list as it is now: at its old place, else
 *  the copy nearest to it, else -1. */
export function pickIndex(items: readonly { video_id: string }[], index: number, videoId: string): number {
  if (items[index]?.video_id === videoId) return index
  let best = -1
  items.forEach((it, i) => {
    if (it.video_id === videoId && (best < 0 || Math.abs(i - index) < Math.abs(best - index))) best = i
  })
  return best
}

/** The slot of a mix in a day's first lineup (`mix-<YYYYMMDD>-<slot>`), so
 *  yesterday's "Daily Mix 2" still opens. Rerolled lineups aren't dated. */
export function mixSlot(id: string): number | null {
  const m = /^mix-\d{8}-(\d+)$/.exec(id)
  return m ? Number(m[1]) : null
}

/** Enough of a song to play it. */
export type Song = {
  video_id: string
  codec: string
  bitrate: string
  title: string | null
  artist: string | null
  album?: string | null
  album_artist?: string | null
  release_year?: number | null
  duration_sec: number | null
  thumbnail_url: string | null
  source_url: string
  file_size: number | null
  added_at: string
  source_playlist_title: string | null
}

/** A song with this video id anywhere in `roots` (cached responses). A copy
 *  on the server (codec and bitrate) beats a preview. */
export function findTrack(roots: readonly unknown[], videoId: string): Song | null {
  const seen = new Set<object>()
  let preview: Record<string, unknown> | null = null
  const walk = (v: unknown, depth: number): Record<string, unknown> | null => {
    if (!v || typeof v !== 'object' || depth > 6 || seen.has(v)) return null
    seen.add(v)
    const o = v as Record<string, unknown>
    if (!Array.isArray(v) && o.video_id === videoId && typeof o.source_url === 'string') {
      if (typeof o.codec === 'string' && o.codec !== 'preview' && typeof o.bitrate === 'string') return o
      preview ??= o
    }
    for (const x of Array.isArray(v) ? v : Object.values(o)) {
      const hit = walk(x, depth + 1)
      if (hit) return hit
    }
    return null
  }
  for (const r of roots) {
    const hit = walk(r, 0)
    if (hit) return toSong(hit, true)
  }
  return preview ? toSong(preview, false) : null
}

function toSong(o: Record<string, unknown>, real: boolean): Song {
  const str = (k: string) => (typeof o[k] === 'string' ? (o[k] as string) : null)
  const num = (k: string) => (typeof o[k] === 'number' ? (o[k] as number) : null)
  const id = o.video_id as string
  return {
    video_id: id,
    codec: real ? (o.codec as string) : 'preview',
    bitrate: real ? (o.bitrate as string) : '0',
    title: str('title'),
    artist: str('artist'),
    album: str('album'),
    album_artist: str('album_artist'),
    release_year: num('release_year'),
    duration_sec: num('duration_sec'),
    thumbnail_url: str('thumbnail_url'),
    source_url: str('source_url') ?? `https://www.youtube.com/watch?v=${id}`,
    file_size: real ? num('file_size') : null,
    added_at: str('added_at') ?? str('downloaded_at') ?? '',
    source_playlist_title: null,
  }
}

/** Nothing known about it but the id: played as a preview from YouTube. */
export function previewOf(videoId: string): Song {
  return toSong({ video_id: videoId }, false)
}

/** The car lists built from a query, to refresh when its data changes. */
export function carListsFor(queryKey: readonly unknown[]): string[] | null {
  if (queryKey[0] === 'library') return ['home', 'playlists', 'albums', 'artists', 'list|liked', 'list|songs']
  if (queryKey[0] === 'playlists' && queryKey[1] === 'mine') return ['home', 'playlists']
  if (queryKey[0] === 'playlists' && queryKey[1] === 'all') return ['playlists']
  // A playlist opened or changed in the app (songs added, renamed, reordered).
  if (queryKey[0] === 'playlist' && typeof queryKey[1] === 'string') return [`list|pl:${encodeURIComponent(queryKey[1])}`]
  return null
}
