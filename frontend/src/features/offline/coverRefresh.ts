/**
 * Brings the covers saved with offline downloads up to the biggest frame the
 * video has, without touching the audio.
 *
 * A download keeps the cover it was given: YT Music's square art, or else the
 * track's stored frame. Until the server kept the big one, that frame was
 * often hqdefault (480×360, the picture between black bars) or the 336×188
 * copy YouTube cuts for lists, so the first downloads look blurry next to the
 * newer ones. The server has fixed its rows, but a file on the phone doesn't
 * change with them.
 *
 * So every saved cover is looked at once, on disk: square art and full frames
 * stay as they are, and a smaller frame is replaced by maxresdefault, else
 * sddefault, else hqdefault, the first the video has (the order the server's
 * repair goes through). Only i.ytimg.com, which serves static files, and never
 * the resizer on googleusercontent.com that answers 429 after a burst. One
 * request at a time, a second apart, and not on mobile data. Whatever stops it
 * (no connection, a refusal, the app closing) leaves the rest for the next
 * start.
 *
 * The rules and the loop live here, apart from the filesystem and React, so
 * they can be tested on plain Node.
 */
import { squareSide } from '../player/coverCrop.ts'
import { notFound, refreshedCoverRel, trackKey, type Manifest } from './manifest.ts'

export type Size = { w: number; h: number }

// Best first. hqdefault and sddefault are 4:3 with the 16:9 picture between
// bars, so they give less of a square than their size says (see squareSide).
const FRAMES = [
  { name: 'maxresdefault', w: 1280, h: 720 },
  { name: 'sddefault', w: 640, h: 480 },
  { name: 'hqdefault', w: 480, h: 360 },
]

// What YouTube sends for a maxres frame a video doesn't have: a 120×90 grey
// image, as a 404 body or now and then as a 200. The same rule as
// thumbnailFallback in shared/lib/thumbnail.ts, which can't be imported here
// (it needs the DOM).
const PLACEHOLDER_WIDTH = 120

const side = (s: Size) => squareSide(s.w, s.h)

/** YT Music's art is square; YouTube's frames are 16:9 or 4:3. */
function isSquare({ w, h }: Size): boolean {
  return Math.abs(w - h) <= Math.max(w, h) / 50
}

/** The frames that would beat a saved cover of this size, best first. None
 *  for square art, which is the album's and which no frame replaces, nor for a
 *  frame as big as the biggest. */
export function framesToTry(videoId: string, size: Size): string[] {
  if (isSquare(size)) return []
  const have = side(size)
  return FRAMES.filter((f) => squareSide(f.w, f.h) > have).map(
    (f) => `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/${f.name}.jpg`,
  )
}

/** A saved cover file and the downloads (see trackKey) that use it. */
export type CoverToCheck = { videoId: string; file: string; keys: string[] }

/** The cover files a download still has to have looked at. The copies of a
 *  video share one file, which is looked at once for all of them. */
export function coversToCheck(m: Manifest): CoverToCheck[] {
  const byFile = new Map<string, CoverToCheck>()
  const due = new Set<string>()
  for (const e of m.tracks) {
    if (!e.coverFile) continue
    let c = byFile.get(e.coverFile)
    if (!c) byFile.set(e.coverFile, (c = { videoId: e.video_id, file: e.coverFile, keys: [] }))
    c.keys.push(trackKey(e.video_id, e.codec, e.bitrate))
    if (!e.coverChecked) due.add(e.coverFile)
  }
  return [...byFile.values()].filter((c) => due.has(c.file))
}

/** What looking at one file came to: `to` is the bigger cover saved to take
 *  its place, null when it stays. */
export type CoverResult = CoverToCheck & { to: string | null }

/** Record results in the manifest: the downloads in `keys` still using `file`
 *  move to `to` and count as looked at. Returns the files no download uses any
 *  more, to delete once the manifest is saved: a replaced cover, or a new one
 *  whose downloads were removed in the meantime. */
export function applyCoverResults(m: Manifest, results: CoverResult[]): string[] {
  for (const r of results) {
    const keys = new Set(r.keys)
    for (const e of m.tracks) {
      if (e.coverFile !== r.file || !keys.has(trackKey(e.video_id, e.codec, e.bitrate))) continue
      if (r.to) e.coverFile = r.to
      e.coverChecked = true
    }
  }
  const used = new Set(m.tracks.flatMap((e) => (e.coverFile ? [e.coverFile] : [])))
  const touched = new Set(results.flatMap((r) => (r.to ? [r.file, r.to] : [])))
  return [...touched].filter((f) => !used.has(f))
}

export type RefreshIO = {
  /** The manifest as it is now: downloads and removals change it meanwhile. */
  manifest: () => Manifest
  /** Width and height of an image in the offline directory, null when it
   *  can't be read. */
  measure: (file: string) => Promise<Size | null>
  /** Save the image at `url` as `file`. Throws what the transfer throws. */
  download: (url: string, file: string) => Promise<void>
  remove: (files: string[]) => Promise<void>
  /** Whether a request may go out now. */
  mayFetch: () => boolean
  /** Runs `fn` with nothing else changing the manifest. */
  exclusive: <T>(fn: () => Promise<T>) => Promise<T>
  save: () => Promise<void>
  /** The manifest changed: show what it says now. */
  changed: () => void
  sleep: (ms: number) => Promise<void>
  now: () => number
  /** The app is going away: stop where it is. */
  cancelled: () => boolean
}

/** Between two requests to i.ytimg.com. */
export const FETCH_GAP_MS = 1_000
/** Between two covers looked at on disk, so the first start after the update
 *  doesn't keep the WebView busy. */
const MEASURE_GAP_MS = 20
/** New files kept before saving the manifest, and how long results wait at
 *  most. A new file the manifest doesn't list yet is a leftover the next start
 *  deletes, and the whole manifest is written each time. */
export const BATCH = 10
export const BATCH_MS = 30_000

export type RefreshSummary = { checked: number; replaced: number; requests: number; stopped: boolean }

type Fetched = { to: string | null } | 'later' | 'stop'

export async function refreshCovers(io: RefreshIO): Promise<RefreshSummary> {
  const out: RefreshSummary = { checked: 0, replaced: 0, requests: 0, stopped: false }
  let pending: CoverResult[] = []
  let since = io.now()
  let lastFetch: number | null = null
  // After a refusal or a dropped connection no more requests go out this time,
  // but the covers on disk can still be looked at.
  let fetching = true

  const commit = async (): Promise<boolean> => {
    const batch = pending
    pending = []
    since = io.now()
    if (batch.length === 0) return true
    return io.exclusive(async () => {
      const unused = applyCoverResults(io.manifest(), batch)
      io.changed()
      try {
        await io.save()
      } catch {
        // Both files are still there, and the old one is what the manifest on
        // disk points at.
        return false
      }
      await io.remove(unused)
      return true
    })
  }

  /** The first of `frames` the video has that beats a cover `have` wide,
   *  saved under a name of its own. */
  const fetchBigger = async (videoId: string, frames: string[], have: number): Promise<Fetched> => {
    for (const url of frames) {
      if (io.cancelled() || !io.mayFetch()) return 'stop'
      const wait = lastFetch === null ? 0 : lastFetch + FETCH_GAP_MS - io.now()
      if (wait > 0) await io.sleep(wait)
      lastFetch = io.now()
      const file = refreshedCoverRel(videoId, lastFetch)
      out.requests++
      try {
        await io.download(url, file)
      } catch (e) {
        await io.remove([file])
        // A size the video doesn't have: the next one down.
        if (notFound(e)) continue
        return 'stop'
      }
      const size = await io.measure(file)
      if (!size) {
        await io.remove([file])
        return 'later'
      }
      if (size.w > PLACEHOLDER_WIDTH && side(size) > have) return { to: file }
      await io.remove([file])
    }
    return { to: null }
  }

  for (const c of coversToCheck(io.manifest())) {
    if (io.cancelled()) return { ...out, stopped: true }
    const size = await io.measure(c.file)
    await io.sleep(MEASURE_GAP_MS)
    // Unreadable now (removed meanwhile, most likely): the next start.
    if (!size) continue
    const frames = framesToTry(c.videoId, size)
    let result: Fetched = { to: null }
    if (frames.length > 0) {
      result = fetching ? await fetchBigger(c.videoId, frames, side(size)) : 'later'
      if (result === 'stop') fetching = false
    }
    if (typeof result === 'object') {
      pending.push({ ...c, to: result.to })
      out.checked++
      if (result.to) out.replaced++
    }
    const fresh = pending.filter((r) => r.to).length
    if (fresh >= BATCH || (pending.length > 0 && io.now() - since >= BATCH_MS)) {
      if (!(await commit())) return { ...out, stopped: true }
    }
  }
  // What wasn't saved is a leftover the next start deletes, and the old covers
  // are still there for the manifest on disk.
  if (io.cancelled() || !(await commit())) return { ...out, stopped: true }
  return { ...out, stopped: !fetching }
}
