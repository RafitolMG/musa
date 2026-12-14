import { useSyncExternalStore } from 'react'

/** The muse's voice: the accent colour the user picks in Settings. Magenta is
 *  the original look; the others swap --color-hot and friends (index.css). */
export type Voice = 'magenta' | 'cian' | 'violeta'
export const VOICES: readonly Voice[] = ['magenta', 'cian', 'violeta']

const PREF_KEY = 'ytdl.voice'
const listeners = new Set<() => void>()

function readPref(): Voice {
  try {
    const v = localStorage.getItem(PREF_KEY)
    return v === 'cian' || v === 'violeta' ? v : 'magenta'
  } catch {
    return 'magenta'
  }
}

let voice: Voice = readPref()

function apply() {
  if (typeof document !== 'undefined') document.documentElement.dataset.voice = voice
}
// On import, before the first render: no magenta flash for a cyan muse.
apply()

export function getVoice(): Voice {
  return voice
}

export function setVoice(next: Voice) {
  voice = next
  try {
    if (next === 'magenta') localStorage.removeItem(PREF_KEY)
    else localStorage.setItem(PREF_KEY, next)
  } catch {
    /* private mode: the choice just doesn't persist */
  }
  apply()
  listeners.forEach((l) => l())
}

function subscribe(fn: () => void) {
  listeners.add(fn)
  return () => listeners.delete(fn)
}

export function useVoice(): Voice {
  return useSyncExternalStore(subscribe, getVoice, getVoice)
}
