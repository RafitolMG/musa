import { useEffect, useSyncExternalStore } from 'react'
import { api } from '@/shared/api/client'

/**
 * Artist photos from their YouTube Music pages, by name. Every card on screen
 * asks for its own, so requests are batched; names the server is still looking
 * up are asked again a few times, then settle on "no photo".
 */
const cache = new Map<string, string | null>()
const asked = new Set<string>()
const listeners = new Set<() => void>()
const tries = new Map<string, number>()
let queue: string[] = []
let timer: ReturnType<typeof setTimeout> | null = null

const BATCH = 60
const RETRY_MS = 2500
const MAX_TRIES = 6

const emit = () => listeners.forEach((l) => l())

function enqueue(name: string) {
  queue.push(name)
  timer ??= setTimeout(flush, 30)
}

async function flush() {
  timer = null
  const names = queue.splice(0, BATCH)
  if (queue.length) timer = setTimeout(flush, 30)
  if (!names.length) return
  try {
    const res = await api.artistImages(names)
    for (const [name, url] of Object.entries(res.images)) cache.set(name, url)
    const again: string[] = []
    for (const name of res.pending) {
      const n = (tries.get(name) ?? 0) + 1
      tries.set(name, n)
      if (n < MAX_TRIES) again.push(name)
      else cache.set(name, null)
    }
    if (again.length) setTimeout(() => again.forEach(enqueue), RETRY_MS)
  } catch {
    // Offline, signed out or a server hiccup: leave them without a photo until
    // the next load. Asking again from here re-rendered every card in a loop.
    return
  }
  emit()
}

function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

/** The artist's photo URL; null when they have none, undefined while unknown.
 *  With `ask` false it only reads what is already known: for a page that gets
 *  the photo some other way, so the server doesn't look the artist up twice. */
export function useArtistImage(name: string | null | undefined, ask = true): string | null | undefined {
  const url = useSyncExternalStore(subscribe, () => (name ? cache.get(name) : null))
  useEffect(() => {
    if (!ask || !name || asked.has(name)) return
    asked.add(name)
    enqueue(name)
  }, [name, ask])
  return url
}
