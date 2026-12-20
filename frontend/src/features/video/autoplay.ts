/** Whether the next video plays on its own at the end. On by default, kept on
 *  this device. */
import { useCallback, useSyncExternalStore } from 'react'

const KEY = 'ytdl.video.autoplay'
const listeners = new Set<() => void>()

function read(): boolean {
  try {
    return localStorage.getItem(KEY) !== '0'
  } catch {
    return true
  }
}

let on = typeof localStorage === 'undefined' ? true : read()

function subscribe(cb: () => void) {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

export function useAutoplay(): [boolean, (v: boolean) => void] {
  const value = useSyncExternalStore(subscribe, () => on, () => true)
  const set = useCallback((v: boolean) => {
    on = v
    try {
      localStorage.setItem(KEY, v ? '1' : '0')
    } catch {
      /* this run only */
    }
    listeners.forEach((l) => l())
  }, [])
  return [value, set]
}
