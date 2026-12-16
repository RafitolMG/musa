import { useSyncExternalStore } from 'react'

/** Where the current queue came from ("Playing from: Late Night Drive"), shown
 *  in the now-playing view with a link back. Kept beside the player rather than
 *  inside it so the player's queue logic stays context-free. */
export type PlayContext = { label: string; to?: string; kind?: string; id?: string }

const KEY = 'ytdl.player.context'
let ctx: PlayContext | null = (() => {
  try {
    return JSON.parse(localStorage.getItem(KEY) ?? 'null') as PlayContext | null
  } catch {
    return null
  }
})()
const listeners = new Set<() => void>()
// Set for the queue about to start: the player's play() takes it.
let claimed = false

/** Call right before player.play(); a queue started without one shows none. */
export function setPlayContext(next: PlayContext | null) {
  claimed = true
  ctx = next
  try {
    if (next) localStorage.setItem(KEY, JSON.stringify(next))
    else localStorage.removeItem(KEY)
  } catch {
    /* quota / private mode */
  }
  listeners.forEach((l) => l())
}

/** For play(): keep the context set for this queue, or drop the last one's. */
export function takePlayContext() {
  if (!claimed) setPlayContext(null)
  claimed = false
}

/** The context of the queue now, for code outside React. */
export function getPlayContext(): PlayContext | null {
  return ctx
}

export function usePlayContext(): PlayContext | null {
  return useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => ctx,
  )
}
