import { useCallback, useEffect, useRef, useSyncExternalStore } from 'react'
import { useMutation, useQuery, useQueryClient, type QueryClient } from '@tanstack/react-query'
import { useAuth } from '@/features/auth/AuthProvider'
import { offlineIndex } from '@/features/offline/offlineIndex'
import { keyOf, type SongKey } from '@/features/select/pick'
import { api } from '@/shared/api/client'
import { errorText } from '@/shared/api/errorText'
import type { LibraryItem, LibraryResponse } from '@/shared/api/types'
import { t } from '@/shared/i18n'
import { useToast } from '@/shared/ui/ToastProvider'

// One Set per library payload, shared by every row that asks.
const sets = new WeakMap<LibraryResponse, Set<string>>()
function keySet(data: LibraryResponse): Set<string> {
  let s = sets.get(data)
  if (!s) {
    s = new Set(data.items.map(keyOf))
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
export function useIsLiked(k: SongKey, fallback = false): boolean {
  const { data } = useQuery(libraryQuery)
  const saved = useSyncExternalStore(offlineIndex.subscribe, () => !data && offlineIndex.isLiked(k.video_id, k.codec, k.bitrate))
  return data ? keySet(data).has(keyOf(k)) : fallback || saved
}

/** A song just downloaded into the library: its heart is on already, before
 *  the library is asked for again. */
export function noteOwned(qc: QueryClient, track: LibraryItem) {
  const cur = qc.getQueryData<LibraryResponse>(['library'])
  if (!cur || keySet(cur).has(keyOf(track))) return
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

type Likes = {
  tracks: LibraryItem[]
  like: boolean
  /** The ♥ of one song: the others are counted in what's said of them. */
  one?: boolean
  /** Whoever asked says what went wrong. */
  quiet?: boolean
}

function useLikeMutation() {
  const qc = useQueryClient()
  const toast = useToast()
  const relike = useRef<(v: Likes) => void>(() => {})
  const m = useMutation({
    networkMode: 'always',
    mutationKey: LIKE_KEY,
    // One request at a time, in the order tapped: a quick ♥ ♡ ends unliked.
    scope: { id: 'track-like' },
    mutationFn: async ({ tracks, like, one }: Likes) => {
      if (!one) return (like ? await api.catalogAdoptMany(tracks) : await api.catalogUnownMany(tracks)).changed
      const [{ video_id, codec, bitrate }] = tracks
      if (like) await api.catalogAdopt(video_id, codec, bitrate)
      else await api.catalogUnown(video_id, codec, bitrate)
      return 1
    },
    onMutate: async ({ tracks, like }) => {
      // Patching marks the library fresh, and it never goes stale by itself: a
      // refetch cancelled here, or one still due, has to be asked for again.
      const st = qc.getQueryState(['library'])
      if (st?.fetchStatus === 'fetching' || st?.isInvalidated) refetchOwed = true
      await qc.cancelQueries({ queryKey: ['library'] })
      const prev = qc.getQueryData<LibraryResponse>(['library'])
      const ids = new Set(tracks.map(keyOf))
      const had = (prev?.items ?? []).flatMap((item, at) => (ids.has(keyOf(item)) ? [{ item, at }] : []))
      if (prev) {
        const rest = prev.items.filter((i) => !ids.has(keyOf(i)))
        const added_at = new Date().toISOString()
        const items = like ? [...tracks.map((x) => ({ ...x, added_at })), ...rest] : rest
        qc.setQueryData<LibraryResponse>(['library'], { ...prev, items })
      }
      return { had }
    },
    onError: (e, { tracks, one, quiet }, ctx) => {
      // Undo these tracks only; whatever else was liked meanwhile stays.
      const ids = new Set(tracks.map(keyOf))
      qc.setQueryData<LibraryResponse>(['library'], (cur) => {
        if (!cur) return cur
        const items = cur.items.filter((i) => !ids.has(keyOf(i)))
        for (const { item, at } of ctx?.had ?? []) items.splice(Math.min(at, items.length), 0, item)
        return { ...cur, items }
      })
      if (!quiet) toast({ message: one ? t('track.likeFailed') : errorText(e), variant: 'err' })
    },
    onSuccess: (n, { tracks, like, one }) => {
      const message = one ? t(like ? 'track.liked' : 'track.unliked') : t(like ? 'select.liked' : 'select.unliked', { n })
      toast(
        like
          ? { message, variant: 'success', durationMs: 1800 }
          : { message, variant: 'success', action: { label: t('playlist.undo'), onClick: () => relike.current({ tracks, like: true, one }) } },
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
  relike.current = m.mutate
  return m
}

export function useToggleLike() {
  const { mutate } = useLikeMutation()
  return useCallback((track: LibraryItem, like: boolean) => mutate({ tracks: [track], like, one: true }), [mutate])
}

/** Like or unlike many at once. Throws, with the hearts back as they were, if
 *  it couldn't. */
export function useLikeMany() {
  const { mutateAsync } = useLikeMutation()
  return useCallback((tracks: LibraryItem[], like: boolean) => mutateAsync({ tracks, like, quiet: true }), [mutateAsync])
}
