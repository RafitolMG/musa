import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useAuth } from '@/features/auth/AuthProvider'
import { offlineIndex } from '@/features/offline/offlineIndex'
import { api } from '@/shared/api/client'
import type { LibraryItem, LibraryResponse } from '@/shared/api/types'
import { t } from '@/shared/i18n'
import { useToast } from '@/shared/ui/ToastProvider'

type Key = { video_id: string; codec: string; bitrate: string }

export const trackId = (k: Key) => `${k.video_id}/${k.codec}/${k.bitrate}`

// One Set per library payload, shared by every row that asks.
const sets = new WeakMap<LibraryResponse, Set<string>>()
function keySet(data: LibraryResponse): Set<string> {
  let s = sets.get(data)
  if (!s) {
    s = new Set(data.items.map(trackId))
    sets.set(data, s)
  }
  return s
}

export const libraryQuery = {
  queryKey: ['library'] as const,
  queryFn: () => api.library(),
  // Every like/unlike patches or invalidates this key; refetching the whole
  // library on each visit bought nothing.
  staleTime: Infinity,
}

export function useLibrary() {
  return useQuery(libraryQuery)
}

/** Liked = in the caller's library ("owned"). `fallback` is the row's own
 *  is_owned flag, used until the library has loaded; with no library at all
 *  (a start with no connection) the Liked Songs saved on the phone say too. */
export function useIsLiked(k: Key, fallback = false): boolean {
  const { data } = useQuery(libraryQuery)
  const saved = useSyncExternalStore(offlineIndex.subscribe, () => !data && offlineIndex.isLiked(k.video_id, k.codec, k.bitrate))
  return data ? keySet(data).has(trackId(k)) : fallback || saved
}

/** A song just downloaded into the library: its heart is on already, before
 *  the library is asked for again. */
export function noteOwned(qc: QueryClient, track: LibraryItem) {
  const cur = qc.getQueryData<LibraryResponse>(['library'])
  if (!cur || keySet(cur).has(trackId(track))) return
  qc.setQueryData<LibraryResponse>(['library'], { ...cur, items: [{ ...track, added_at: new Date().toISOString() }, ...cur.items] })
}

const LIKE_KEY = ['track-like']
let refetchOwed = false

/** Ask for the library again: what was liked or unliked on another device.
 *  Not under a like on its way, which it would undo on screen: the last one
 *  asks once it's done (onSettled). */
function refreshLibrary(qc: QueryClient) {
  if (qc.isMutating({ mutationKey: LIKE_KEY }) > 0) {
    refetchOwed = true
    return
  }
  void qc.invalidateQueries({ queryKey: ['library'] })
}

const REFRESH_EVERY_MS = 3 * 60_000
// Coming back to the window again and again asks once.
const REFRESH_GAP_MS = 30_000

/** The library, and with it the hearts, kept up with the other devices: on
 *  coming back to the app and every few minutes while it's in front. */
export function FreshLibrary() {
  const qc = useQueryClient()
  const signedIn = !!useAuth().user
  useEffect(() => {
    if (!signedIn) return
    let last = Date.now()
    const refresh = () => {
      if (document.visibilityState !== 'visible' || Date.now() - last < REFRESH_GAP_MS) return
      last = Date.now()
      refreshLibrary(qc)
    }
    document.addEventListener('visibilitychange', refresh)
    window.addEventListener('focus', refresh)
    const id = window.setInterval(refresh, REFRESH_EVERY_MS)
    return () => {
      document.removeEventListener('visibilitychange', refresh)
      window.removeEventListener('focus', refresh)
      window.clearInterval(id)
    }
  }, [qc, signedIn])
  return null
}

export function useToggleLike() {
  const qc = useQueryClient()
  const toast = useToast()
  const relike = useRef<(track: LibraryItem) => void>(() => {})
  const m = useMutation({
    networkMode: 'always',
    mutationKey: LIKE_KEY,
    // One request at a time, in the order tapped: a quick ♥ ♡ ends unliked.
    scope: { id: 'track-like' },
    mutationFn: async ({ track, like }: { track: LibraryItem; like: boolean }) => {
      if (like) await api.catalogAdopt(track.video_id, track.codec, track.bitrate)
      else await api.catalogUnown(track.video_id, track.codec, track.bitrate)
    },
    onMutate: async ({ track, like }) => {
      // Patching marks the library fresh, and it never goes stale by itself: a
      // refetch cancelled here, or one still due, has to be asked for again.
      const st = qc.getQueryState(['library'])
      if (st?.fetchStatus === 'fetching' || st?.isInvalidated) refetchOwed = true
      await qc.cancelQueries({ queryKey: ['library'] })
      const prev = qc.getQueryData<LibraryResponse>(['library'])
      const id = trackId(track)
      const at = prev ? prev.items.findIndex((i) => trackId(i) === id) : -1
      if (prev) {
        const items = like
          ? [{ ...track, added_at: new Date().toISOString() }, ...prev.items.filter((i) => trackId(i) !== id)]
          : prev.items.filter((i) => trackId(i) !== id)
        qc.setQueryData<LibraryResponse>(['library'], { ...prev, items })
      }
      return { had: at >= 0 ? { item: prev!.items[at], at } : null }
    },
    onError: (_e, { track }, ctx) => {
      // Undo this track only; whatever else was liked meanwhile stays.
      const id = trackId(track)
      qc.setQueryData<LibraryResponse>(['library'], (cur) => {
        if (!cur) return cur
        const items = cur.items.filter((i) => trackId(i) !== id)
        if (ctx?.had) items.splice(Math.min(ctx.had.at, items.length), 0, ctx.had.item)
        return { ...cur, items }
      })
      toast({ message: t('track.likeFailed'), variant: 'err' })
    },
    onSuccess: (_d, { track, like }) => {
      toast(
        like
          ? { message: t('track.liked'), variant: 'success', durationMs: 1800 }
          : { message: t('track.unliked'), variant: 'success', action: { label: t('playlist.undo'), onClick: () => relike.current(track) } },
      )
      // The hearts read the patched library. Lists on screen are only marked
      // old, not refetched under the finger: they'd spend the rate budget and
      // reshuffle ("popular" sorts by owner count).
      for (const key of ['catalog', 'discover', 'radio', 'explore', 'album']) {
        void qc.invalidateQueries({ queryKey: [key], refetchType: 'none' })
      }
      for (const key of ['playlists', 'my-stats']) void qc.invalidateQueries({ queryKey: [key] })
    },
    onSettled: () => {
      // After the last queued tap, or the refetch would miss the ones still to go.
      if (refetchOwed && qc.isMutating({ mutationKey: LIKE_KEY }) <= 1) {
        refetchOwed = false
        void qc.invalidateQueries({ queryKey: ['library'] })
      }
    },
  })
  const { mutate } = m
  relike.current = (track) => mutate({ track, like: true })
  return useCallback((track: LibraryItem, like: boolean) => mutate({ track, like }), [mutate])
}
