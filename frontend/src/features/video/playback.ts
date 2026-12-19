/**
 * How the video player gets a stream to play, and when its URLs need renewing.
 * Apart from the player so it can be tested on plain Node.
 */

/** native: the <video> plays the HLS URL itself. hlsjs: hls.js feeds it
 *  through Media Source Extensions. progressive: the 360p MP4. */
export type Engine = 'native' | 'hlsjs' | 'progressive'

export type EngineEnv = {
  /** WebKit: Safari, or anything on iOS. */
  apple: boolean
  /** What the <video> answers to HLS. Chromium says "maybe" these days, but
   *  only WebKit's own HLS player is worth preferring to hls.js. */
  nativeHls: boolean
  /** Media Source Extensions with H.264, which hls.js needs. */
  mse: boolean
}

/** The engine to try first, skipping the ones that already failed; null
 *  when nothing is left. */
export function pickEngine(
  env: EngineEnv,
  has: { hls: boolean; progressive: boolean },
  failed: ReadonlySet<Engine> = new Set(),
): Engine | null {
  const order: Engine[] = []
  if (has.hls) {
    if (env.apple && env.nativeHls) order.push('native')
    if (env.mse) order.push('hlsjs')
    else if (!env.apple && env.nativeHls) order.push('native')
  }
  if (has.progressive) order.push('progressive')
  return order.find((e) => !failed.has(e)) ?? null
}

/** When to ask for fresh URLs: a while before the playback token runs out.
 *  It lasts hours, so this only matters for a video left open a long time. */
export function refreshAt(fetchedAt: number, expiresInSec: number): number {
  const life = Math.max(0, expiresInSec) * 1000
  const margin = Math.min(10 * 60_000, Math.max(30_000, life * 0.1))
  return fetchedAt + Math.max(0, life - margin)
}

/** A 401 that comes back this soon after new URLs isn't an expired token:
 *  asking again would loop. */
export const REFRESH_MIN_GAP_MS = 30_000

export function mayRefresh(lastRefresh: number | null, now: number): boolean {
  return lastRefresh === null || now - lastRefresh >= REFRESH_MIN_GAP_MS
}

/** The end of the buffered stretch that holds `t`, 0 when it isn't buffered. */
export function bufferedEnd(ranges: { length: number; start(i: number): number; end(i: number): number }, t: number): number {
  for (let i = 0; i < ranges.length; i++) {
    // A little slack: right after a seek the position can sit a hair before
    // the range it landed in.
    if (ranges.start(i) <= t + 0.5 && t <= ranges.end(i)) return ranges.end(i)
  }
  return 0
}
