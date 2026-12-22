import { Capacitor } from '@capacitor/core'
import { api } from '@/shared/api/client'
import { offlineIndex } from '@/features/offline/offlineIndex'
import { resolveArtworkUrl } from '@/shared/lib/thumbnail'
import { saveArt, savedArt } from './artStore'
import { isSquareCover } from './coverCrop'
import { localCoverDataUrl, remoteCoverDataUrl, resizeLimited, squareCoverDataUrl } from './nativeCover'

/** A track's cover: `url` for the app and the web session, `native` (a data:
 *  URL, native only) for the plugin's notification and lock screen, and on
 *  iOS for the lock screen when `url` isn't square. `partial`:
 *  the 544 px copy, standing in while Google won't resize the full one. */
export type TrackArt = { url: string | null; native: string | null; local?: boolean; partial?: boolean }
type Track = { video_id: string; thumbnail_url: string | null }
type Pending = { art: Promise<TrackArt>; preview?: TrackArt; listeners: ((a: TrackArt) => void)[] }

// The data: copies are for the Android media-session plugin; iOS loads the
// cover from its URL like the web, but needs it square.
const isAndroid = Capacitor.getPlatform() === 'android'
const isIos = Capacitor.getPlatform() === 'ios'
// From scratch a cover takes a server request plus the image download, one to
// three seconds on the phone. So covers are kept on disk (artStore) and the
// player asks for the neighbouring songs' while one plays.
const KEEP = 32
const done = new Map<string, TrackArt>()
const pending = new Map<string, Pending>()

/** Already resolved, so the session can show it together with the title. */
export function knownTrackArt(videoId: string): TrackArt | undefined {
  const hit = done.get(videoId)
  // The download it came from is gone or has a bigger cover now, or the full
  // size can be had again.
  if ((hit?.local && hit.url !== offlineIndex.getCover(videoId)) || (hit?.partial && !resizeLimited())) {
    done.delete(videoId)
    return undefined
  }
  return hit
}

/** The track's cover. `onPreview` gets a smaller copy first when that one
 *  arrives sooner. */
export function trackArt(t: Track, onPreview?: (a: TrackArt) => void): Promise<TrackArt> {
  const hit = knownTrackArt(t.video_id)
  if (hit) return Promise.resolve(hit)
  const p = pending.get(t.video_id) ?? start(t)
  if (onPreview) {
    if (p.preview) onPreview(p.preview)
    else p.listeners.push(onPreview)
  }
  return p.art
}

function start(t: Track): Pending {
  const listeners: Pending['listeners'] = []
  const entry: Pending = {
    listeners,
    art: resolve(t, (a) => {
      entry.preview = a
      for (const f of listeners) f(a)
    }).finally(() => pending.delete(t.video_id)),
  }
  pending.set(t.video_id, entry)
  return entry
}

async function resolve(t: Track, preview: (a: TrackArt) => void): Promise<TrackArt> {
  const vid = t.video_id
  // A cover saved with an offline download needs no network, and it's the same
  // square art the server would give.
  const local = offlineIndex.getCover(vid)
  if (local) {
    const native = await localCoverDataUrl(vid)
    if (native || !isAndroid) return remember(vid, { url: local, native, local: true })
  }
  if (isAndroid) {
    const saved = await savedArt(vid)
    if (saved) return remember(vid, saved)
  }

  let url: string | null | undefined
  let reached = true
  try {
    url = (await api.trackCover(vid)).cover_url
  } catch {
    reached = false
  }
  if (!url) url = await resolveArtworkUrl(t.thumbnail_url)
  url ??= null

  // The lock screen shows a YouTube frame whole, bars and all: its centre,
  // cut square, instead.
  if (isIos) {
    const art = { url, native: url && !isSquareCover(url) ? await squareCoverDataUrl(url) : null }
    return reached ? remember(vid, art) : art
  }

  // The smaller copy comes back in a fraction of the time, so it goes up first.
  let finished = false
  const small = smallCover(url)
  // While Google refuses to resize, the smaller copy will do.
  if (small && resizeLimited()) {
    return remember(vid, { url: small, native: await remoteCoverDataUrl(small), partial: true })
  }
  const quick = small ? remoteCoverDataUrl(small) : Promise.resolve(null)
  void quick.then((native) => {
    if (native && !finished) preview({ url, native })
  })
  const full = await remoteCoverDataUrl(url)
  finished = true
  if (!full && small) {
    return remember(vid, { url: small, native: await quick, partial: true })
  }
  const art = { url, native: full }
  // Without the server it may only be the video frame, and on the phone a
  // failed image fetch leaves the notification bare: ask again next time.
  if (!reached || (isAndroid && !full)) return art
  if (full) void saveArt(vid, { url, native: full })
  return remember(vid, art)
}

function remember(videoId: string, art: TrackArt): TrackArt {
  if (art.native || !isAndroid) {
    done.set(videoId, art)
    if (done.size > KEEP) done.delete(done.keys().next().value!)
  }
  return art
}

/** The same YT Music cover at 544 px, the size its own apps use: Google has it
 *  cached, while the 1080 one is resized on request (~0.5 s more). */
function smallCover(url: string | null): string | null {
  if (!isAndroid || !url || !url.includes('googleusercontent.com/')) return null
  const small = url.replace(/=w\d+-h\d+/, '=w544-h544')
  return small === url ? null : small
}
