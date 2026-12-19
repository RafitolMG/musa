/**
 * The quality menu: which qualities a video has, which rendition each one
 * picks, and how WebKit's own player is told to stay under one.
 */

/** What the menu offers besides Auto. */
export const QUALITIES = [1080, 720, 480, 360] as const
export type Quality = (typeof QUALITIES)[number]

const CLASSES = [144, 240, 360, 480, 720, 1080, 1440, 2160]

export type Level = { width: number; height: number; bitrate: number }

/** The "p" a rendition goes by: the smallest 16:9 frame it fits in. A
 *  1920×800 film is 1080p, as YouTube calls it, though it's 800 tall. */
export function qualityOf(width: number, height: number): number {
  for (const p of CLASSES) {
    if (height <= p && width <= Math.ceil((p * 16) / 9)) return p
  }
  return CLASSES[CLASSES.length - 1]
}

/** The menu's qualities that some rendition has, best first. */
export function qualityChoices(levels: readonly Level[]): Quality[] {
  const have = new Set(levels.map((l) => qualityOf(l.width, l.height)))
  return QUALITIES.filter((q) => have.has(q))
}

/** The rendition (its index) for a quality: the best one of that quality,
 *  or below it, or the smallest one when they are all above. -1 is Auto. */
export function levelFor(levels: readonly Level[], quality: number | null): number {
  if (quality === null || levels.length === 0) return -1
  let best = -1
  let bestQ = -1
  levels.forEach((l, i) => {
    const q = qualityOf(l.width, l.height)
    if (q > quality) return
    if (q > bestQ || (q === bestQ && l.bitrate > levels[best].bitrate)) {
      best = i
      bestQ = q
    }
  })
  if (best !== -1) return best
  return levels.reduce((lo, l, i) => (l.bitrate < levels[lo].bitrate ? i : lo), 0)
}

/** The renditions a master playlist lists. WebKit's own player doesn't say
 *  which it has, so the menu reads them here. */
export function masterLevels(text: string): Level[] {
  const out: Level[] = []
  for (const line of text.split(/\r?\n/)) {
    if (!line.startsWith('#EXT-X-STREAM-INF:')) continue
    const res = /[:,]RESOLUTION=(\d+)x(\d+)/.exec(line)
    const bw = /[:,]BANDWIDTH=(\d+)/.exec(line)
    if (res) out.push({ width: Number(res[1]), height: Number(res[2]), bitrate: bw ? Number(bw[1]) : 0 })
  }
  return out
}

/** The master playlist cut down to a quality, for WebKit's player: the
 *  server drops what's taller (see docs/VIDEO.md, `max_height`). */
export function withMaxHeight(url: string, quality: number | null): string {
  if (quality === null) return url
  return `${url}${url.includes('?') ? '&' : '?'}max_height=${quality}`
}

/** The quality kept from last time; anything else is Auto. */
export function parseQuality(raw: string | null): Quality | null {
  const n = Number(raw)
  return (QUALITIES as readonly number[]).includes(n) ? (n as Quality) : null
}
