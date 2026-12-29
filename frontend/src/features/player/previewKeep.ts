import { useMemo, useSyncExternalStore } from 'react'
import { api, wsUrl } from '@/shared/api/client'
import type { CatalogItem, LibraryItem, WsEvent } from '@/shared/api/types'
import { catalogToLibrary } from '@/shared/lib/libraryItem'

/**
 * A preview heard for as long as a play takes to count is kept: the server
 * downloads the song into the catalog (in nobody's library) and counts the
 * play once it's there. This asks for it, follows the download on its job's
 * progress socket like any other, and tells the player when the song has
 * landed so the queue plays it from the catalog. From then on it is a
 * downloaded song wherever it shows, without waiting for its list to be asked
 * for again: rows, cards and menus look it up here. So is one downloaded by
 * hand (downloads.ts). A refusal or a failure just leaves the song a preview.
 */

type Landed = (videoId: string, track: LibraryItem) => void

const listeners = new Set<Landed>()
// The download followed for each song.
const following = new Map<string, string>()
// The songs that landed in this session, as the catalog has them. Nothing here
// is the account's (the catalog is everyone's), so it outlives a change of it.
const kept = new Map<string, LibraryItem>()
const keptListeners = new Set<() => void>()
let version = 0

const RETRIES = 5
const RETRY_MS = 3_000

/** `fn` gets the catalog track of every kept preview that lands. */
export function onPreviewKept(fn: Landed): () => void {
  listeners.add(fn)
  return () => {
    listeners.delete(fn)
  }
}

/** The song is in the catalog, as `track`. */
export function landed(videoId: string, track: CatalogItem) {
  const item = catalogToLibrary(track)
  kept.set(videoId, item)
  keptChanged()
  for (const fn of listeners) fn(videoId, item)
}

/** Deleted from the catalog: a song on YouTube Music again. */
export function forgetKept(videoId: string) {
  if (kept.delete(videoId)) keptChanged()
}

function keptChanged() {
  version++
  for (const fn of keptListeners) fn()
}

function subscribeKept(fn: () => void): () => void {
  keptListeners.add(fn)
  return () => {
    keptListeners.delete(fn)
  }
}

/** The catalog's track for a song listed as not downloaded, if it has landed
 *  in this session. */
export function keptTrack(videoId: string): LibraryItem | undefined {
  return kept.get(videoId)
}

export function useKeptTrack(videoId: string | undefined): LibraryItem | undefined {
  return useSyncExternalStore(subscribeKept, () => (videoId === undefined ? undefined : kept.get(videoId)))
}

/** `items` with the previews that have landed as what they are now. The same
 *  array when none has. */
export function withKept(items: LibraryItem[]): LibraryItem[] {
  if (!items.some((i) => i.codec === 'preview' && kept.has(i.video_id))) return items
  return items.map((i) => (i.codec === 'preview' ? (kept.get(i.video_id) ?? i) : i))
}

/** Changes whenever a song lands. */
export function useKeptVersion(): number {
  return useSyncExternalStore(subscribeKept, () => version)
}

export function useWithKept(items: LibraryItem[]): LibraryItem[] {
  const v = useKeptVersion()
  // eslint-disable-next-line react-hooks/exhaustive-deps
  return useMemo(() => withKept(items), [items, v])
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
