/** Small rules of the protocol (docs/CONNECT.md), apart from the socket so
 *  they can be tested on plain Node. */

const BACKOFF_SEC = [1, 2, 4, 8, 16, 30]

/** Wait before reconnect attempt `attempt` (0 = the first one after a close). */
export function backoffMs(attempt: number, rand: number = Math.random()): number {
  const step = BACKOFF_SEC[Math.max(0, Math.min(attempt, BACKOFF_SEC.length - 1))]
  return Math.round(step * 1000 * (1 + 0.2 * Math.min(1, Math.max(0, rand))))
}

export type Anchor = {
  position: number
  at: number
  playing: boolean
  buffering: boolean
  track: { duration_sec: number | null } | null
}

/** Where a device that sent `s` is now: its position goes on from the anchor
 *  while it plays, and stops at the end of the song. */
export function shownPosition(s: Anchor, serverNow: number): number {
  const base = Number.isFinite(s.position) ? Math.max(0, s.position) : 0
  if (!s.playing || s.buffering || !Number.isFinite(s.at)) return base
  const pos = base + Math.max(0, serverNow - s.at) / 1000
  const dur = s.track?.duration_sec
  return dur != null && Number.isFinite(dur) && dur > 0 ? Math.min(pos, dur) : pos
}

/** Drops a state that isn't newer than the last one from the same connection. */
export class SeqFilter {
  private last = new Map<string, number>()

  accept(device: string, conn: string, seq: unknown): boolean {
    if (typeof seq !== 'number' || !Number.isFinite(seq)) return true
    const key = `${device}\u0000${conn}`
    const prev = this.last.get(key)
    if (prev !== undefined && seq <= prev) return false
    this.last.set(key, seq)
    return true
  }

  reset(): void {
    this.last.clear()
  }
}

/** What a device that isn't the active one does on a `welcome`: it yields to
 *  another active device, unless it owes a claim for something done on it that
 *  the server never heard of (the car with the app frozen in the background);
 *  otherwise it claims, if it plays. */
export function afterWelcome(otherActive: boolean, claimOwed: boolean): 'yield' | 'claim' {
  return otherActive && !claimOwed ? 'yield' : 'claim'
}

export type RepeatMode = 'off' | 'all' | 'one'

export function nextRepeat(r: RepeatMode): RepeatMode {
  return r === 'off' ? 'all' : r === 'all' ? 'one' : 'off'
}

export function isRepeat(x: unknown): x is RepeatMode {
  return x === 'off' || x === 'all' || x === 'one'
}
