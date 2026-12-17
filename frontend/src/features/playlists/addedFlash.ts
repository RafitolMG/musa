import { useSyncExternalStore } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import type { PlaylistsResponse } from '@/shared/api/types'

// The playlist a song last went into; `n` tells one add from the next.
let lit: { id: string; n: number } | null = null
const listeners = new Set<() => void>()

/** Songs went into a playlist of yours: count them at once (the refetch then
 *  confirms it) and light the playlist up in the sidebar. */
export function notePlaylistAdd(qc: QueryClient, id: string, added: number) {
  if (added <= 0) return
  qc.setQueryData<PlaylistsResponse>(['playlists', 'mine'], (old) =>
    old && { ...old, items: old.items.map((p) => (p.id === id ? { ...p, track_count: p.track_count + added } : p)) },
  )
  lit = { id, n: (lit?.n ?? 0) + 1 }
  listeners.forEach((l) => l())
}

export function useLitPlaylist() {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => lit,
  )
}
