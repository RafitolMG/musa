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
 * the resizer on googleusercontent.com that answers 429 after a burst. A song
 * saved with no cover at all (Google said no then, or the connection went)
 * gets another try, through the same list a download goes through
 * (coverCandidates). One request at a time, a second apart, and only on a
 * connection the user allows for it. Whatever stops it (no connection, a
 * refusal, the app closing) leaves the rest for the next start.
 *
 * The rules and the loop live here, apart from the filesystem and React, so
 * they can be tested on plain Node.
 */
import { squareSide } from '../player/coverCrop.ts'
import { httpStatus, notFound, refreshedCoverRel, trackKey, type Manifest } from './manifest.ts'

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

/** A saved cover file and the downloads (see trackKey) that use it. `file`
 *  null: they were saved without one. */
export type CoverToCheck = { videoId: string; file: string | null; keys: string[] }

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
  return [...byFile.values()].filter((c) => due.has(c.file!))
}

/** The downloads saved without a cover, because none came then, and that
 *  nobody looked for one since: one entry per video. */
export function coversMissing(m: Manifest): (CoverToCheck & { thumbnail: string | null })[] {
  const byVideo = new Map<string, CoverToCheck & { thumbnail: string | null }>()
  for (const e of m.tracks) {
    if (e.coverFile || e.coverChecked) continue
    let c = byVideo.get(e.video_id)
    if (!c) byVideo.set(e.video_id, (c = { videoId: e.video_id, file: null, keys: [], thumbnail: e.thumbnail_url }))
    c.keys.push(trackKey(e.video_id, e.codec, e.bitrate))
    c.thumbnail ??= e.thumbnail_url
  }
  return [...byVideo.values()]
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
  return [...touched].filter((f): f is string => !!f && !used.has(f))
}

// ── What a download saves ────────────────────────────────────────────────────

const isGoogle = (url: string) => url.includes('googleusercontent.com/')
const isFrame = (url: string) => url.includes('i.ytimg.com/')
const frameOf = (videoId: string, name: string) => `https://i.ytimg.com/vi/${encodeURIComponent(videoId)}/${name}.jpg`

/** YT Music's art at 544 px, the size Google keeps ready: any other is made on
 *  request, and a burst of those is answered with a 429. Other URLs as they
 *  are. */
export function smallArt(url: string): string {
  return isGoogle(url) ? url.replace(/=w\d+-h\d+/, '=w544-h544') : url
}

/** What to save as a song's cover, best first, the same list as the desktop
 *  (offline/cover.rs): YT Music's square art at 544 px (`ytm`, from the
 *  server's lookup, or the song's own thumbnail when it is that art), then the
 *  video's frames, then its thumbnail as it is. */
export function coverCandidates(videoId: string, ytm: string | null | undefined, thumbnail: string | null | undefined): string[] {
  const out: string[] = []
  const push = (u: string | null | undefined) => {
    if (u && !out.includes(u)) out.push(u)
  }
  for (const u of [ytm, thumbnail]) if (u && isGoogle(u)) push(smallArt(u))
  if (/^[\w-]{6,}$/.test(videoId)) for (const f of FRAMES) push(frameOf(videoId, f.name))
  push(thumbnail && smallArt(thumbnail))
  return out
}

export type CoverIO = {
  /** Save the image at `url` as `file`. Throws what the transfer throws. */
  download: (url: string, file: string) => Promise<void>
  remove: (files: string[]) => Promise<void>
  /** Width and height of an image in the offline directory, null when it
   *  can't be read. */
  measure: (file: string) => Promise<Size | null>
  /** Whether Google's art may be asked for now (see resizeLimited). */
  googleOk: () => boolean
  /** Google said no: leave it alone for a while. */
  restGoogle: () => void
}

/** `saved`: the first of the candidates that came as a picture is in the
 *  file. `none`: none of them exists. `later`: Google is resting and the rest
 *  don't exist, so another day may give its art. `stop`: the connection went,
 *  or a server refused. */
export type SaveOutcome = 'saved' | 'none' | 'later' | 'stop'

/** Save the first of `urls` that comes as a picture, as `file`: past a size a
 *  video doesn't have (a 404, or i.ytimg's grey still) and past Google when it
 *  is resting or says no. */
export async function saveFirstCover(io: CoverIO, urls: string[], file: string): Promise<SaveOutcome> {
  let later = false
  for (const url of urls) {
    if (isGoogle(url) && !io.googleOk()) {
      later = true
      continue
    }
    try {
      await io.download(url, file)
    } catch (e) {
      await io.remove([file])
      if (isGoogle(url) && httpStatus(e) === 429) {
        io.restGoogle()
        later = true
        continue
      }
      if (notFound(e)) continue
      return 'stop'
    }
    if (!isFrame(url)) return 'saved'
    const size = await io.measure(file)
    if (size && size.w > PLACEHOLDER_WIDTH) return 'saved'
    await io.remove([file])
    if (!size) return 'stop'
  }
  return later ? 'later' : 'none'
}

export type RefreshIO = CoverIO & {
  /** The manifest as it is now: downloads and removals change it meanwhile. */
  manifest: () => Manifest
  /** YT Music's square art for a song, from the server; null when it has
   *  none or can't be asked. */
  squareArt: (videoId: string) => Promise<string | null>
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

  const due = async (): Promise<boolean> => {
    const fresh = pending.filter((r) => r.to).length
    return !(fresh >= BATCH || (pending.length > 0 && io.now() - since >= BATCH_MS)) || commit()
  }

  // The same pace for the songs saved with no cover at all: the next request
  // waits its turn whatever it is.
  const spaced: CoverIO = {
    ...io,
    download: async (url, file) => {
      if (io.cancelled() || !io.mayFetch()) throw new Error('stopped')
      const wait = lastFetch === null ? 0 : lastFetch + FETCH_GAP_MS - io.now()
      if (wait > 0) await io.sleep(wait)
      lastFetch = io.now()
      out.requests++
      return io.download(url, file)
    },
  }

  // First the songs saved with no cover at all: a second chance, as worth it as
  // any bigger frame.
  for (const c of coversMissing(io.manifest())) {
    if (io.cancelled()) return { ...out, stopped: true }
    if (!fetching || !io.mayFetch()) {
      fetching = false
      break
    }
    const ytm = await io.squareArt(c.videoId).catch(() => null)
    const file = refreshedCoverRel(c.videoId, io.now())
    const got = await saveFirstCover(spaced, coverCandidates(c.videoId, ytm, c.thumbnail), file)
    if (got === 'stop') fetching = false
    if (got === 'saved' || got === 'none') {
      pending.push({ videoId: c.videoId, file: null, keys: c.keys, to: got === 'saved' ? file : null })
      out.checked++
      if (got === 'saved') out.replaced++
    }
    if (!(await due())) return { ...out, stopped: true }
  }

  for (const c of coversToCheck(io.manifest())) {
    if (io.cancelled()) return { ...out, stopped: true }
    const size = await io.measure(c.file!)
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
    if (!(await due())) return { ...out, stopped: true }
  }
  // What wasn't saved is a leftover the next start deletes, and the old covers
  // are still there for the manifest on disk.
  if (io.cancelled() || !(await commit())) return { ...out, stopped: true }
  return { ...out, stopped: !fetching }
}
