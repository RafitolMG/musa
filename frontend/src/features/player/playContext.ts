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
// The context of the queue here before that one was set.
let before: PlayContext | null = ctx

function put(next: PlayContext | null) {
  ctx = next
  try {
    if (next) localStorage.setItem(KEY, JSON.stringify(next))
    else localStorage.removeItem(KEY)
  } catch {
    /* quota / private mode */
  }
  listeners.forEach((l) => l())
}

/** Call right before player.play(); a queue started without one shows none. */
export function setPlayContext(next: PlayContext | null) {
  if (!claimed) before = ctx
  claimed = true
  put(next)
}

/** For play(): keep the context set for this queue, or drop the last one's. */
export function takePlayContext() {
  if (!claimed) setPlayContext(null)
  claimed = false
}

/** For a queue sent to play on another device: the context set for it, while
 *  the queue here gets its own back. */
export function takeRemotePlayContext(): PlayContext | null {
  if (!claimed) return null
  const sent = ctx
  claimed = false
  put(before)
  return sent
}

/** The context of a queue that came from another device, or the one put back
 *  when that's called off. Not a play() of its own: nothing to take. */
export function restorePlayContext(next: PlayContext | null) {
  claimed = false
  put(next)
}

/** The context of the queue now, for code outside React. */
export function getPlayContext(): PlayContext | null {
  return ctx
}

// The queue that went from here to play on another device, and that device;
// a null device is the one the switch under way makes active.
let sent: { device: string | null; ctx: PlayContext | null } | null = null
// Which device plays: this one ('here'), another, or none known.
let playing: string | null = null

/** A queue sent to `device`, or handed over to it at a switch (null: the
 *  device that switch makes active). */
export function setSentPlayContext(device: string | null, next: PlayContext | null) {
  sent = { device, ctx: next }
  listeners.forEach((l) => l())
}

/** The device that plays now: 'here', another's id, or null. */
export function setPlayingDevice(device: string | null) {
  if (device === playing) return
  playing = device
  if (device === 'here') sent = null
  else if (device && sent?.device === null) sent = { ...sent, device }
  listeners.forEach((l) => l())
}

function subscribe(cb: () => void) {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

export function usePlayContext(): PlayContext | null {
  return useSyncExternalStore(subscribe, () => ctx)
}

/** The context of what plays, here or on the device this one controls: for
 *  the pages' play buttons. Another device's queue that didn't go from here
 *  has none. */
export function shownPlayContext(): PlayContext | null {
  if (!playing || playing === 'here') return ctx
  return sent?.device === playing ? sent.ctx : null
}

export function useShownPlayContext(): PlayContext | null {
  return useSyncExternalStore(subscribe, shownPlayContext)
}
