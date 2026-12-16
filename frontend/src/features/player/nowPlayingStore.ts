import { useSyncExternalStore } from 'react'

/**
 * Which track is loaded and whether it is playing, outside React context.
 *
 * A track change updates the player context four or five times (position,
 * buffering, playing, cover). List rows only need to know "am I the current
 * track, and is it playing", so they subscribe here with a per-row selector
 * and only the rows whose answer flips re-render.
 */
type NowPlaying = { key: string | null; playing: boolean }

let state: NowPlaying = { key: null, playing: false }
const listeners = new Set<() => void>()

export function setNowPlaying(key: string | null, playing: boolean): void {
  if (state.key === key && state.playing === playing) return
  state = { key, playing }
  listeners.forEach((l) => l())
}

export function getNowPlaying(): NowPlaying {
  return state
}

function subscribe(cb: () => void): () => void {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

export function nowPlayingKey(videoId: string, codec: string, bitrate: string): string {
  return `${videoId}|${codec}|${bitrate}`
}

/** 0 = not this track, 1 = loaded and paused, 2 = playing. A number, so the
 * snapshot compares by value and unrelated rows never re-render. */
function useTrackPhase(match: (key: string | null) => boolean): 0 | 1 | 2 {
  return useSyncExternalStore(subscribe, () =>
    match(state.key) ? (state.playing ? 2 : 1) : 0,
  )
}

export function useTrackPlayback(videoId: string, codec: string, bitrate: string) {
  const want = nowPlayingKey(videoId, codec, bitrate)
  const phase = useTrackPhase((k) => k === want)
  return { isCurrent: phase > 0, isPlaying: phase === 2 }
}

/** For not-yet-downloaded rows, which play as a `preview` of the video id, or
 *  from the catalog once kept while playing. */
export function usePreviewPlayback(videoId: string) {
  const prefix = `${videoId}|`
  const phase = useTrackPhase((k) => k !== null && k.startsWith(prefix))
  return { isCurrent: phase > 0, isPlaying: phase === 2 }
}

export function useNowPlayingState(): NowPlaying {
  return useSyncExternalStore(subscribe, () => state)
}
