import { useEffect, useRef, type RefObject } from 'react'
import { AudioHandoff } from './handoff'

/**
 * The iPhone app: when WebKit stops a video that should be playing because
 * the page went hidden (home, the screen locked), it goes on as sound alone
 * (handoff.ts) until the page shows again. In picture in picture WebKit keeps
 * the video's sound, and a pause there is the user's.
 * Returns the handoff, whose `media` is what the lock screen's buttons drive.
 */
export function useHandoff({
  video,
  audio,
  url,
  wantPlay,
  pip,
  onEnded,
}: {
  video: HTMLVideoElement | null
  audio: HTMLAudioElement | null
  /** The stream's audio alone; null where there is none (no handoff then). */
  url: string | null
  /** The user wants it playing: a pause they didn't ask for is WebKit's. */
  wantPlay: RefObject<boolean>
  pip: RefObject<boolean>
  onEnded: () => void
}): RefObject<AudioHandoff | null> {
  const ref = useRef<AudioHandoff | null>(null)
  const endedRef = useRef(onEnded)
  endedRef.current = onEnded

  useEffect(() => {
    if (!video || !audio || !url) return
    const h = new AudioHandoff(video, audio)
    ref.current = h
    const hidden = () => document.visibilityState === 'hidden'
    const handOff = () => {
      if (!h.active && hidden() && !pip.current && wantPlay.current && video.paused) h.start(url)
    }
    // WebKit's pause may come before the page is hidden or after it.
    const onVisibility = () => (hidden() ? handOff() : h.stop(wantPlay.current))
    // A video loaded while hidden (the next one after one that ended, new
    // URLs) isn't started by the player: from here, once it is in its place.
    let timer = 0
    const onLoaded = () => {
      window.clearTimeout(timer)
      timer = window.setTimeout(handOff, 0)
    }
    // The video playing again (the small window's button, or WebKit as the
    // app comes back) takes the sound back.
    const onPlay = () => h.active && h.stop(true)
    const onAudioEnd = () => {
      if (!h.active) return
      h.stop(false)
      endedRef.current()
    }
    document.addEventListener('visibilitychange', onVisibility)
    video.addEventListener('pause', handOff)
    video.addEventListener('play', onPlay)
    video.addEventListener('loadedmetadata', onLoaded)
    audio.addEventListener('ended', onAudioEnd)
    if (video.readyState > 0) handOff()
    return () => {
      window.clearTimeout(timer)
      document.removeEventListener('visibilitychange', onVisibility)
      video.removeEventListener('pause', handOff)
      video.removeEventListener('play', onPlay)
      video.removeEventListener('loadedmetadata', onLoaded)
      audio.removeEventListener('ended', onAudioEnd)
      // New URLs, or the player closing: the video has the sound again.
      h.stop(false)
      if (ref.current === h) ref.current = null
    }
  }, [video, audio, url, wantPlay, pip])

  return ref
}
