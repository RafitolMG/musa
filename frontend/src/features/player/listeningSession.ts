import type { ListenOutcome } from '../../shared/api/types.ts'

const SESSION_GAP_MS = 30 * 60_000
const MAX_HISTORY = 50

export type SessionEntry = { video_id: string; skipped: boolean }

/** How a track ended. A skip is leaving early on purpose: before 30s, or
 * before half of a short track. Stopping later than that is a partial listen,
 * not a dislike. `interrupted`: cut short by something else (the app closed,
 * the song failed to load), never a skip. */
export function classifyListen(
  listenedSec: number,
  durationSec: number | null,
  endedNaturally: boolean,
  interrupted = false,
): ListenOutcome {
  if (endedNaturally) return 'complete'
  const dur = durationSec && Number.isFinite(durationSec) ? durationSec : null
  if (dur && listenedSec >= dur * 0.9) return 'complete'
  if (interrupted) return 'partial'
  const skipBefore = dur ? Math.min(30, dur * 0.5) : 30
  return listenedSec < skipBefore ? 'skip' : 'partial'
}

/** The current listening session: what played and what was skipped, in order.
 * The engine continues the queue from this, so it spans queue replacements. */
export class ListeningSession {
  id = newId()
  private lastActivity = Date.now()
  private history: SessionEntry[] = []

  record(videoId: string, outcome: ListenOutcome): void {
    const now = Date.now()
    if (now - this.lastActivity > SESSION_GAP_MS) {
      this.id = newId()
      this.history = []
    }
    this.lastActivity = now
    this.history.push({ video_id: videoId, skipped: outcome === 'skip' })
    if (this.history.length > MAX_HISTORY) this.history.shift()
  }

  /** Recent entries, oldest first, with the playing track appended. */
  context(current: string | null, n = 12): SessionEntry[] {
    const recent = this.history.slice(-n)
    if (current && recent[recent.length - 1]?.video_id !== current) {
      recent.push({ video_id: current, skipped: false })
    }
    return recent
  }

  playedIds(): string[] {
    return this.history.map((e) => e.video_id)
  }
}

function newId(): string {
  return typeof crypto !== 'undefined' && 'randomUUID' in crypto
    ? crypto.randomUUID()
    : `${Date.now().toString(36)}-${Math.random().toString(36).slice(2, 10)}`
}
