import { useSyncExternalStore } from 'react'
import { backgroundAllowed, parseBackgroundNet, type BackgroundNet } from './metered'
import { onMeteredConnection } from './network'

/** The connections the phone app's downloads of its own may use (see
 *  BackgroundNet), chosen in Settings and kept on this device. */
const PREF_KEY = 'ytdl.offline.backgroundNet'
const listeners = new Set<() => void>()

function readPref(): BackgroundNet {
  try {
    return parseBackgroundNet(localStorage.getItem(PREF_KEY))
  } catch {
    return 'wifi'
  }
}

let pref = readPref()

export function getBackgroundNet(): BackgroundNet {
  return pref
}

export function setBackgroundNet(next: BackgroundNet) {
  pref = next
  try {
    if (next === 'wifi') localStorage.removeItem(PREF_KEY)
    else localStorage.setItem(PREF_KEY, next)
  } catch {
    /* private mode: the choice just doesn't persist */
  }
  listeners.forEach((l) => l())
}

function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function useBackgroundNet(): BackgroundNet {
  return useSyncExternalStore(subscribe, getBackgroundNet, getBackgroundNet)
}

/** Whether a download the app makes on its own may go out now. */
export function mayDownloadInBackground(): boolean {
  return backgroundAllowed(pref, navigator.onLine !== false, onMeteredConnection())
}
