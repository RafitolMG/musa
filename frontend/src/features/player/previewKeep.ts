import { useSyncExternalStore } from 'react'
import { api, wsUrl } from '@/shared/api/client'
import type { CatalogItem, LibraryItem, WsEvent } from '@/shared/api/types'
import { catalogToLibrary } from '@/shared/lib/libraryItem'

/**
 * A preview heard for as long as a play takes to count is kept: the server
 * downloads the song into the catalog (in nobody's library) and counts the
 * play once it's there. This asks for it, follows the download on its job's
 * progress socket like any other, and tells the player when the song has
 * landed so the queue plays it from the catalog. All that shows of it is
 * the song's tag turning (PreviewTag): a refusal or a failure just leaves the
 * song a preview.
 */

type Landed = (videoId: string, track: LibraryItem) => void

const listeners = new Set<Landed>()
// The download followed for each song.
const following = new Map<string, string>()
// When each song kept in this session landed.
const keptAt = new Map<string, number>()
const keptListeners = new Set<() => void>()

const RETRIES = 5
const RETRY_MS = 3_000

/** `fn` gets the catalog track of every kept preview that lands. */
export function onPreviewKept(fn: Landed): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

function landed(videoId: string, track: CatalogItem) {
  if (!keptAt.has(videoId)) {
    keptAt.set(videoId, Date.now())
    for (const fn of keptListeners) fn()
  }
  const item = catalogToLibrary(track)
  for (const fn of listeners) fn(videoId, item)
}

function subscribeKept(fn: () => void): () => void {
  keptListeners.add(fn)
  return () => {
    keptListeners.delete(fn)
  }
}

/** When the server kept this song, if it did in this session (ms), or 0. */
export function useKeptAt(videoId: string): number {
  return useSyncExternalStore(subscribeKept, () => keptAt.get(videoId) ?? 0)
}

/** Ask for this play of the preview to be kept. Resolves to whether the song
 *  is in the catalog or on its way: only then does the play count, and its
 *  listen is worth sending. */
export async function keepPreview(videoId: string): Promise<boolean> {
  try {
    const r = await api.keepPreview(videoId)
    if (r.status === 'ready') landed(videoId, r.track)
    else if (r.status === 'pending') follow(videoId, r.job_id)
    return r.status === 'ready' || r.status === 'pending'
  } catch {
    return false
  }
}

function follow(videoId: string, jobId: string, attempt = 0) {
  if (following.get(videoId) === jobId) return
  following.set(videoId, jobId)
  let over = false
  const ws = new WebSocket(wsUrl(`/ws/progress/${jobId}`))
  ws.onmessage = (ev) => {
    if (over) return
    const data = JSON.parse(ev.data) as WsEvent
    const status = data.type === 'snapshot' ? data.job.status : data.type
    if (status === 'done') {
      over = true
      void api.previewKeep(videoId).then((r) => {
        if (r.status === 'ready') landed(videoId, r.track)
      }, () => {})
    } else if (status === 'error' || status === 'cancelled' || status === 'interrupted') {
      over = true
    }
  }
  ws.onclose = () => {
    if (following.get(videoId) === jobId) following.delete(videoId)
    if (over) return
    // Closed without saying how it ended (the connection dropped, or it was
    // over before the socket opened): ask.
    void api.previewKeep(videoId).then((r) => {
      if (r.status === 'ready') landed(videoId, r.track)
      else if (r.status === 'pending' && attempt < RETRIES) {
        window.setTimeout(() => follow(videoId, r.job_id, attempt + 1), RETRY_MS)
      }
    }, () => {})
  }
}
