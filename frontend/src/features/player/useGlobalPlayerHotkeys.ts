import { useEffect } from 'react'
import { useIsLiked, useToggleLike } from '@/features/tracks/likes'
import { useAudioPlayer } from './AudioPlayerProvider'
import { getPlaybackTime } from './playbackStore'

/**
 * Global playback keyboard shortcuts, mounted once (from PlayerBar). Pure
 * leverage over the player actions that already exist. Bindings:
 *   Space            play / pause
 *   ← / →            seek ∓5s
 *   Shift+← / Shift+→  prev / next
 *   Shift+↑ / Shift+↓  volume ±5%
 *   M  mute toggle · S  shuffle · R  cycle repeat · L  like / unlike
 *
 * No-ops while typing (INPUT/TEXTAREA/SELECT/contenteditable) or when nothing
 * is loaded, so it never hijacks the search box. Plain ↑ / ↓ are left to scroll
 * the page. A held key only repeats the arrows; the toggles fire once.
 */
export function useGlobalPlayerHotkeys() {
  const p = useAudioPlayer()
  const toggleLike = useToggleLike()
  const liked = useIsLiked(p.current ?? { video_id: '', codec: '', bitrate: '' })
  useEffect(() => {
    function onKey(e: KeyboardEvent) {
      if (e.defaultPrevented || e.metaKey || e.ctrlKey || e.altKey) return
      const el = e.target as HTMLElement | null
      const tag = el?.tagName
      if (
        tag === 'INPUT' ||
        tag === 'TEXTAREA' ||
        tag === 'SELECT' ||
        el?.isContentEditable
      )
        return
      // Space and Enter activate whatever the user is focused on. Claiming them
      // here would preventDefault() the browser's synthesized click, so a
      // keyboard user on any control would pause the music instead of pressing
      // it — and on our role="button" rows, do both at once.
      if (
        tag === 'BUTTON' ||
        tag === 'A' ||
        tag === 'SUMMARY' ||
        el?.getAttribute('role') === 'button'
      )
        return
      if (!p.current) return
      if (e.repeat && !e.key.startsWith('Arrow')) {
        // Space would scroll the page instead.
        if (e.key === ' ') e.preventDefault()
        return
      }

      switch (e.key) {
        case ' ':
          e.preventDefault()
          p.togglePlay()
          break
        case 'ArrowLeft':
          if (e.shiftKey) p.prev()
          else p.seek(Math.max(0, getPlaybackTime().position - 5))
          break
        case 'ArrowRight':
          if (e.shiftKey) p.next()
          else p.seek(getPlaybackTime().position + 5)
          break
        case 'ArrowUp':
          if (!e.shiftKey) return
          e.preventDefault()
          p.setVolume(Math.min(1, p.volume + 0.05))
          break
        case 'ArrowDown':
          if (!e.shiftKey) return
          e.preventDefault()
          p.setVolume(Math.max(0, p.volume - 0.05))
          break
        case 'm':
        case 'M':
          p.toggleMute()
          break
        case 's':
        case 'S':
          p.toggleShuffle()
          break
        case 'r':
        case 'R':
          p.cycleRepeat()
          break
        case 'l':
        case 'L':
          if (p.current.codec !== 'preview') toggleLike(p.current, !liked)
          break
      }
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [p, toggleLike, liked])
}
