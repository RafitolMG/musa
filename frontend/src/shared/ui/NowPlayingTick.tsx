import { PixelLyre } from './Lyre'

/**
 * The pixel lyre marking the track currently loaded in the player. Its strings
 * play while the track plays and sit still when paused (and under
 * prefers-reduced-motion). Rendered in place of a row's index/number when its
 * (video_id, codec, bitrate) matches the player's current track. See `.nptick`
 * in index.css.
 */
export function NowPlayingTick({ playing, className = '' }: { playing: boolean; className?: string }) {
  return (
    <span
      className={`nptick ${className}`}
      data-playing={playing ? 'true' : 'false'}
      aria-label="now playing"
      title="now playing"
    >
      <PixelLyre />
    </span>
  )
}
