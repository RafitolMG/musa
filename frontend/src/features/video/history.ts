/**
 * The watch history's rules as the client applies them (contract in
 * docs/VIDEO.md): where a video starts again, what "Seguir viendo" lists, how
 * far along a thumbnail's bar is, and which video comes next. Apart from the
 * React side so it can be tested on plain Node.
 */

/** Less than this far in and a video starts from the beginning. */
export const RESUME_MIN_SEC = 30
/** How often a playing video tells the server where it is. */
export const REPORT_EVERY_MS = 15_000

type Progress = { position_sec: number; finished: boolean }
type Card = { video_id: string }

/** Watched to the end: the server's own rule, for what this device knows
 *  before the server says. */
export function isFinished(position: number, duration: number | null): boolean {
  if (!duration || duration <= 0) return false
  return duration - position <= Math.max(duration * 0.05, 20)
}

export function canResume(e: Progress | null | undefined): boolean {
  return !!e && !e.finished && e.position_sec >= RESUME_MIN_SEC
}

/** Where to start a video: its place in the history, or the beginning. */
export function startAt(e: Progress | null | undefined): number {
  return e && canResume(e) ? e.position_sec : 0
}

/** "Seguir viendo": started, not finished. */
export function continueWatching<T extends Progress>(items: readonly T[]): T[] {
  return items.filter(canResume)
}

/** How much of the thumbnail's bar is lit, 0 to 1. */
export function watchedRatio(e: Progress & { duration_sec: number | null }): number {
  if (e.finished) return 1
  if (!e.duration_sec || e.duration_sec <= 0) return 0
  return Math.min(1, Math.max(0, e.position_sec / e.duration_sec))
}

/** The video that plays after `current`: the first suggestion not already
 *  watched to the end, or the first one at all. */
export function nextUp<T extends Card>(related: readonly T[], current: string, finished: (id: string) => boolean): T | null {
  const others = related.filter((v) => v.video_id !== current)
  return others.find((v) => !finished(v.video_id)) ?? others[0] ?? null
}

/** What this device last told the server about a video, kept for when the
 *  server can't be asked (a saved video, offline) or hasn't answered yet. */
export type LocalMark = { position_sec: number; finished: boolean; at: number }

export const LOCAL_MAX = 200

/** The newer of the server's entry and this device's mark. */
export function newer(
  server: (Progress & { watched_at: string }) | null | undefined,
  local: LocalMark | null | undefined,
): Progress | null {
  if (!server) return local ?? null
  if (!local) return server
  const t = Date.parse(server.watched_at)
  return Number.isFinite(t) && t >= local.at ? server : local
}

export function parseMarks(raw: string | null): Record<string, LocalMark> {
  if (!raw) return {}
  try {
    const data = JSON.parse(raw) as unknown
    if (!data || typeof data !== 'object' || Array.isArray(data)) return {}
    const out: Record<string, LocalMark> = {}
    for (const [id, v] of Object.entries(data as Record<string, unknown>)) {
      const m = v as Partial<LocalMark> | null
      if (m && typeof m.position_sec === 'number' && typeof m.finished === 'boolean' && typeof m.at === 'number') {
        out[id] = { position_sec: m.position_sec, finished: m.finished, at: m.at }
      }
    }
    return out
  } catch {
    return {}
  }
}

/** The marks with one more, the oldest going past `max`. */
export function addMark(marks: Readonly<Record<string, LocalMark>>, id: string, mark: LocalMark, max = LOCAL_MAX): Record<string, LocalMark> {
  const entries = Object.entries({ ...marks, [id]: mark }).sort((a, b) => b[1].at - a[1].at)
  return Object.fromEntries(entries.slice(0, max))
}
