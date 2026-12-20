/**
 * Double tap to seek, on a touch screen: a double tap on the left third goes
 * back, on the right third forward, and the taps that follow quickly on the
 * same side add a step each. The middle third is a plain tap. Apart from the
 * player so it can be tested on plain Node.
 */

export type TapSide = 'back' | 'fwd'

export function tapSide(x: number, width: number): TapSide | null {
  if (width <= 0) return null
  const r = x / width
  return r < 1 / 3 ? 'back' : r > 2 / 3 ? 'fwd' : null
}

export type TapState = {
  /** The last tap that might become a double tap. */
  last: { at: number; side: TapSide } | null
  /** A run of seeks under way: where taps keep adding up. */
  streak: { side: TapSide; total: number; until: number } | null
}

export const NO_TAPS: TapState = { last: null, streak: null }

export type TapOutcome =
  /** Seek by `step` (signed); `total` is the run so far. */
  | { kind: 'seek'; side: TapSide; step: number; total: number }
  /** Maybe the first of two: the plain tap waits to see. */
  | { kind: 'wait' }
  /** A plain tap. */
  | { kind: 'tap' }

export function tap(
  state: TapState,
  side: TapSide | null,
  now: number,
  { step = 10, doubleMs = 280, streakMs = 750 }: { step?: number; doubleMs?: number; streakMs?: number } = {},
): [TapState, TapOutcome] {
  if (!side) return [NO_TAPS, { kind: 'tap' }]
  const delta = side === 'back' ? -step : step
  const s = state.streak
  if (s && s.side === side && now <= s.until) {
    const total = s.total + delta
    return [{ last: null, streak: { side, total, until: now + streakMs } }, { kind: 'seek', side, step: delta, total }]
  }
  const l = state.last
  if (l && l.side === side && now - l.at <= doubleMs) {
    return [{ last: null, streak: { side, total: delta, until: now + streakMs } }, { kind: 'seek', side, step: delta, total: delta }]
  }
  return [{ last: { at: now, side }, streak: null }, { kind: 'wait' }]
}
