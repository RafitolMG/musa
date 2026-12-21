/**
 * Which of YouTube's frames a cover slot shows, and when that frame turns out
 * missing. Kept apart from the DOM (thumbnail.ts, Cover.tsx) so the rules can
 * be tested on plain Node.
 */

/** The video id when `url` is one of YouTube's frames on i.ytimg.com. */
export function youtubeFrameId(url: string | null | undefined): string | undefined {
  return url?.match(/i\.ytimg\.com\/vi\/([^/]+)\//)?.[1]
}

export const frameUrl = (id: string, name: string) => `https://i.ytimg.com/vi/${id}/${name}.jpg`

// The width of the grey image YouTube sends for a frame a video doesn't have.
const PLACEHOLDER_WIDTH = 120

/** The image never came, or came as YouTube's 120×90 "no such frame"
 *  placeholder. Meant for a loaded or failed <img>. */
export function frameMissing(img: { naturalWidth: number }): boolean {
  return img.naturalWidth <= PLACEHOLDER_WIDTH
}

/** What a cover slot shows. `zoom`: hqdefault's 16:9 picture sits between
 *  black bars, so `.cover-zoom` has to take them out of the square. `fallback`:
 *  what to show instead when `src` turns out missing (see frameMissing), with
 *  its own zoom. */
export type CoverSource = { src?: string; zoom: boolean; fallback?: CoverSource }

export type CoverSize = 'sm' | 'md' | 'lg'

// Every video has these two.
const mq = (id: string): CoverSource => ({ src: frameUrl(id, 'mqdefault'), zoom: false })
const hq = (id: string): CoverSource => ({ src: frameUrl(id, 'hqdefault'), zoom: true })

/** Square art for a slot from whatever thumbnail a track carries. Square
 *  pixels of picture each frame gives: mqdefault 180, hqdefault 270 (480×360
 *  less the bars), maxresdefault 720 (the middle of 1280×720, no bars).
 *  sm rows take mq; md cards hq, or maxres when `sharp` (see sharpCards); lg
 *  headers always maxres. Not every video has maxres, hence its hq fallback.
 *  Anything that isn't a YouTube frame (YT Music's square art, a downloaded
 *  cover) goes through as it came: never another size from googleusercontent,
 *  which answers 429 after a burst of resized ones. */
export function coverSource(url: string | null | undefined, size: CoverSize, sharp = false): CoverSource {
  if (!url) return { zoom: false }
  const id = youtubeFrameId(url)
  if (!id) return { src: url, zoom: false }
  if (size === 'sm') return mq(id)
  if (size === 'md' && !sharp) return hq(id)
  return { src: frameUrl(id, 'maxresdefault'), zoom: false, fallback: hq(id) }
}

/** A file saved on the device (what Capacitor's convertFileSrc gives), not a
 *  remote picture. */
export function isSavedFile(url: string | null | undefined): boolean {
  return !!url && url.includes('/_capacitor_file_/')
}

/** 4:3 with the 16:9 picture between black bars, as hqdefault and sddefault
 *  are. A saved cover can be one, and its name doesn't say so: what decides
 *  is the image once loaded. */
export function letterboxed(width: number, height: number): boolean {
  return width > 0 && Math.abs(width * 3 - height * 4) <= width / 40
}

/** What shows once `missing`, a src that didn't come, is known: its fallback,
 *  zoom and all, in its place. */
export function shownCover(picked: CoverSource, missing: string | undefined): CoverSource {
  return picked.fallback && missing === picked.src ? picked.fallback : picked
}

/** One quarter of a CoverCollage: half the slot across, so one step down from
 *  a single cover of that size, and nothing that can be missing. */
export function collageTileSource(url: string | null | undefined, size: CoverSize, sharp = false): CoverSource {
  if (!url) return { zoom: false }
  const id = youtubeFrameId(url)
  if (!id) return { src: url, zoom: false }
  return size === 'lg' || (size === 'md' && sharp) ? hq(id) : mq(id)
}

// md cards are 150–215 CSS px across wherever they show: 2 to 6 grid columns
// inside the 82rem page, 9.5–12rem on shelves.
const CARD_CSS_PX = 200
// hqdefault's 270 px stretched by up to ~10% still looks sharp.
const HQ_ENOUGH_PX = 300

/** Whether md cards are worth the maxres frame: on a dense screen hqdefault's
 *  270 px get stretched (×1.8 on a phone at DPR 3: ~475 device px). Not on
 *  mobile data or with data saver on, where a grid of maxres frames (100–350 KB
 *  each against ~25) adds up fast. */
export function sharpCards(devicePixelRatio: number, metered: boolean): boolean {
  return !metered && devicePixelRatio * CARD_CSS_PX > HQ_ENOUGH_PX
}
