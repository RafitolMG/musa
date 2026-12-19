import { useT } from '@/shared/i18n'
import { PixelLyre } from './Lyre'

/**
 * The pixel lyre marking the track currently loaded in the player. Its strings
 * play while the track plays and sit still when paused (and under
 * prefers-reduced-motion). Rendered in place of a row's index/number when its
 * (video_id, codec, bitrate) matches the player's current track. See `.nptick`
 * in index.css.
 */
export function NowPlayingTick({ playing, className = '' }: { playing: boolean; className?: string }) {
  const t = useT()
  return (
    <span
      role="img"
      className={`nptick ${className}`}
      data-playing={playing ? 'true' : 'false'}
      aria-label={t('player.nowPlaying')}
      title={t('player.nowPlaying')}
    >
      <PixelLyre />
    </span>
  )
}

/** The three cyan bars before "Playing from" and "Playing on" (`.eq-tick`).
 *  `inline` sits them in a row; otherwise they hang into the left margin. */
export function EqTick({ playing, inline = false }: { playing: boolean; inline?: boolean }) {
  return (
    <span className={`eq-tick ${inline ? 'is-inline' : ''}`} data-playing={playing ? 'true' : 'false'} aria-hidden>
      <span />
      <span />
      <span />
    </span>
  )
}
