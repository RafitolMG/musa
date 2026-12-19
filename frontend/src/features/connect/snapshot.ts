/**
 * Queues that travel between devices: a transfer's snapshot and a `load`
 * command. What comes in is checked and given the app's track shape; what goes
 * out is cut to fit the frame. Apart from the socket so it can be tested on
 * plain Node.
 */
import type { LibraryItem } from '../../shared/api/types.ts'
import type { SessionEntry } from '../player/listeningSession.ts'
import { isRepeat, type RepeatMode } from './logic.ts'

export type ListenCarry = {
  /** Seconds actually heard so far. */
  sec: number
  /** The 20 s play has been recorded already. */
  played: boolean
  session: { id: string; history: SessionEntry[] } | null
}

export type Snapshot = {
  queue: LibraryItem[]
  order: number[]
  pos: number
  position: number
  at: number
  playing: boolean
  shuffle: boolean
  repeat: RepeatMode
  label: string | null
  listen: ListenCarry | null
}

// A frame with a snapshot may be 2 MiB; this leaves room for the rest of it.
export const SNAPSHOT_BUDGET = 2 * 1024 * 1024 - 16 * 1024

const str = (v: unknown): string | null => (typeof v === 'string' ? v : null)
const num = (v: unknown): number | null => (typeof v === 'number' && Number.isFinite(v) ? v : null)

/** A track from another client, in the app's shape; null if it isn't one. */
export function toTrack(x: unknown): LibraryItem | null {
  if (!x || typeof x !== 'object') return null
  const o = x as Record<string, unknown>
  const { video_id, codec, bitrate } = o
  if (typeof video_id !== 'string' || !video_id || typeof codec !== 'string' || !codec || typeof bitrate !== 'string') {
    return null
  }
  return {
    video_id,
    codec,
    bitrate,
    title: str(o.title),
    artist: str(o.artist),
    album: str(o.album),
    album_artist: str(o.album_artist),
    release_year: num(o.release_year),
    duration_sec: num(o.duration_sec),
    thumbnail_url: str(o.thumbnail_url),
    source_url: str(o.source_url) ?? `https://www.youtube.com/watch?v=${video_id}`,
    file_size: num(o.file_size),
    added_at: str(o.added_at) ?? '',
    source_playlist_title: str(o.source_playlist_title),
    ...(o.no_keep === true ? { no_keep: true } : {}),
  }
}

/** Every entry a track, and at least one; null otherwise. */
export function toTracks(x: unknown): LibraryItem[] | null {
  if (!Array.isArray(x) || x.length === 0) return null
  const out: LibraryItem[] = []
  for (const t of x) {
    const track = toTrack(t)
    if (!track) return null
    out.push(track)
  }
  return out
}

/** A permutation of 0..n-1. */
export function isOrder(order: unknown, n: number): order is number[] {
  if (!Array.isArray(order) || order.length !== n) return false
  const seen = new Set<number>()
  for (const i of order) {
    if (!Number.isInteger(i) || i < 0 || i >= n || seen.has(i)) return false
    seen.add(i)
  }
  return true
}

function toListen(x: unknown): ListenCarry | null {
  if (!x || typeof x !== 'object') return null
  const o = x as Record<string, unknown>
  const sec = num(o.sec)
  if (sec == null || sec < 0) return null
  let session: ListenCarry['session'] = null
  const s = o.session as Record<string, unknown> | null | undefined
  if (s && typeof s === 'object' && typeof s.id === 'string' && s.id && Array.isArray(s.history)) {
    const history = s.history
      .filter((e): e is { video_id: string; skipped?: unknown } => !!e && typeof e === 'object' && typeof e.video_id === 'string')
      .map((e) => ({ video_id: e.video_id, skipped: e.skipped === true }))
    session = { id: s.id, history }
  }
  return { sec, played: o.played === true, session }
}

/** A snapshot from the wire; null when its queue, order or pos are wrong. */
export function parseSnapshot(x: unknown): Snapshot | null {
  if (!x || typeof x !== 'object') return null
  const o = x as Record<string, unknown>
  const queue = toTracks(o.queue)
  if (!queue || !isOrder(o.order, queue.length)) return null
  const pos = o.pos
  if (typeof pos !== 'number' || !Number.isInteger(pos) || pos < 0 || pos >= queue.length) return null
  const position = num(o.position)
  const at = num(o.at)
  return {
    queue,
    order: o.order,
    pos,
    position: position != null && position > 0 ? position : 0,
    at: at ?? 0,
    playing: o.playing === true,
    shuffle: o.shuffle === true,
    repeat: isRepeat(o.repeat) ? o.repeat : 'off',
    label: str(o.label),
    listen: toListen(o.listen),
  }
}

function bytes(v: unknown): number {
  return new TextEncoder().encode(JSON.stringify(v)).length
}

/** The snapshot as it is, or, if it's too big for a frame, only the current
 *  song and what plays after it, as many as fit. */
export function fitSnapshot(s: Snapshot, budget: number = SNAPSHOT_BUDGET): Snapshot {
  if (bytes(s) <= budget) return s
  let k = s.order.length - s.pos
  for (;;) {
    k = Math.max(1, Math.floor(k / 2))
    const queue = s.order.slice(s.pos, s.pos + k).map((i) => s.queue[i])
    const cut = { ...s, queue, order: queue.map((_, i) => i), pos: 0 }
    if (k === 1 || bytes(cut) <= budget) return cut
  }
}

/** A queue to play from `start`, cut from there on if it's too big for a frame. */
export function fitQueue<T>(queue: T[], start: number, budget: number = SNAPSHOT_BUDGET): { queue: T[]; start: number } {
  if (bytes(queue) <= budget) return { queue, start }
  let k = queue.length - start
  for (;;) {
    k = Math.max(1, Math.floor(k / 2))
    const cut = queue.slice(start, start + k)
    if (k === 1 || bytes(cut) <= budget) return { queue: cut, start: 0 }
  }
}
