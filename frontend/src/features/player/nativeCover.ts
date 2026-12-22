import { Capacitor } from '@capacitor/core'
import { offlineIndex } from '@/features/offline/offlineIndex'
import { readCoverDataUrl } from '@/features/offline/storage'
import { squareSide } from './coverCrop'

/**
 * The media-session plugin's native artwork loader can't fetch a remote or
 * capacitor_file URL — it does a blocking, unguarded HttpURLConnection that
 * crashes the app on any failure (see mediaSession.ts). So on native we hand it
 * the cover as an inline `data:` URL instead, which the plugin renders directly.
 * This also gives the native MediaSession real artwork independent of whether
 * Chromium can load the URL (offline, WiFi-without-internet), and prepares the
 * ground for surfaces that read the native session (e.g. Android Auto later).
 *
 * Android keeps up to 320dp of a session's artwork (~900 px on a 1080p phone)
 * and the media card draws it at about that size, so a 512 px copy came out
 * blurry. Square covers up to 1080 go through as they came; the rest are
 * cropped to their centre (Android Auto shows a YouTube frame whole, bars and
 * all) and scaled down to that.
 */
const MAX_SHORT_SIDE = 1080

// Google resizes a cover on request (any size but the 544 one its own apps use)
// and answers 429 for a while to an address that asks for too many at once.
const LIMIT_MS = 10 * 60_000
let limitedUntil = 0

/** Google won't resize covers for us right now. */
export function resizeLimited(): boolean {
  return Date.now() < limitedUntil
}

/** Google answered a cover with a 429 somewhere else (a download's). */
export function limitResize(): void {
  limitedUntil = Date.now() + LIMIT_MS
}

/** A downloaded cover as a `data:` URL for the native media session (works
 *  offline). null outside Android or when the track has no local cover. */
export async function localCoverDataUrl(videoId: string): Promise<string | null> {
  if (Capacitor.getPlatform() !== 'android') return null
  const file = offlineIndex.getCoverFile(videoId)
  const local = file ? await readCoverDataUrl(file) : null
  return local ? fit(local) : null
}

/** A remote cover as a `data:` URL for the native media session. Native
 *  `fetch` goes through CapacitorHttp, so no CORS. null outside Android or on any
 *  failure — callers fall back to the plain URL, which the WebView session can
 *  still load when it's reachable. */
export async function remoteCoverDataUrl(url: string | null): Promise<string | null> {
  if (Capacitor.getPlatform() !== 'android' || !url) return null
  return fetchFit(url)
}

/** A remote cover's centre as a square `data:` URL, on either phone; null on
 *  the web or on any failure. */
export async function squareCoverDataUrl(url: string): Promise<string | null> {
  if (!Capacitor.isNativePlatform()) return null
  return fetchFit(url)
}

async function fetchFit(url: string): Promise<string | null> {
  if (url.startsWith('data:')) return fit(url)
  try {
    const resp = await fetch(url)
    if (resp.status === 429) limitResize()
    if (!resp.ok) return null
    return fit(await blobToDataUrl(await resp.blob()))
  } catch {
    return null
  }
}

function blobToDataUrl(blob: Blob): Promise<string> {
  return new Promise((resolve, reject) => {
    const r = new FileReader()
    r.onload = () => resolve(r.result as string)
    r.onerror = () => reject(r.error)
    r.readAsDataURL(blob)
  })
}

/** `src` as a square of at most MAX_SHORT_SIDE: as is when it already is one,
 *  else its centre re-encoded as JPEG. null when it doesn't decode. A data: URL
 *  never taints the canvas. */
function fit(src: string): Promise<string | null> {
  return new Promise((resolve) => {
    const img = new Image()
    img.onload = () => {
      const w = img.naturalWidth
      const h = img.naturalHeight
      if (!w || !h) return resolve(null)
      const side = squareSide(w, h)
      if (w === h && side <= MAX_SHORT_SIDE) return resolve(src)
      const out = Math.min(side, MAX_SHORT_SIDE)
      const canvas = document.createElement('canvas')
      canvas.width = out
      canvas.height = out
      const ctx = canvas.getContext('2d')
      if (!ctx) return resolve(null)
      ctx.drawImage(img, (w - side) / 2, (h - side) / 2, side, side, 0, 0, out, out)
      try {
        resolve(canvas.toDataURL('image/jpeg', 0.9))
      } catch {
        resolve(null)
      }
    }
    img.onerror = () => resolve(null)
    img.src = src
  })
}
