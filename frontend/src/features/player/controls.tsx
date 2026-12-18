import { useRef, useState } from 'react'
import {
  Repeat,
  Repeat1,
  Shuffle,
  SkipBack,
  SkipForward,
  Volume1,
  Volume2,
  VolumeX,
} from 'lucide-react'
import { useAudioPlayer, usePlayerActions } from './AudioPlayerProvider'
import { usePlaybackTime } from './playbackStore'
import { offlineIndex } from '@/features/offline/offlineIndex'
import { useIsLiked, useToggleLike } from '@/features/tracks/likes'
import { LikeHeart, useLikeTap } from '@/features/tracks/LikeHeart'
import { fmtTime } from '@/shared/lib/format'
import { useT } from '@/shared/i18n'
import { PixelLyre } from '@/shared/ui/Lyre'

/** Draggable progress bar. Its own component so the ≥4 Hz clock re-renders
 *  only this, never the bar or the queue hanging off it. */
export function Scrubber({
  fallbackDuration,
  variant = 'full',
  className = '',
}: {
  fallbackDuration: number
  variant?: 'full' | 'thin'
  className?: string
}) {
  const t = useT()
  const { seek } = usePlayerActions()
  const { position, duration } = usePlaybackTime()
  const [drag, setDrag] = useState<number | null>(null)
  const bar = useRef<HTMLDivElement>(null)
  const dur = Number.isFinite(duration) && duration > 0 ? duration : fallbackDuration
  const ratio = drag ?? (dur > 0 ? Math.min(1, position / dur) : 0)

  const at = (clientX: number) => {
    const r = bar.current!.getBoundingClientRect()
    return Math.min(1, Math.max(0, (clientX - r.left) / r.width))
  }

  const track = (
    <div
      ref={bar}
      role="slider"
      tabIndex={variant === 'thin' ? -1 : 0}
      aria-label={t('player.seek')}
      aria-valuemin={0}
      aria-valuemax={Math.floor(dur)}
      aria-valuenow={Math.floor(position)}
      aria-valuetext={t('player.timeOf', { pos: fmtTime(position), dur: fmtTime(dur) })}
      onKeyDown={(e) => {
        if (e.key !== 'ArrowLeft' && e.key !== 'ArrowRight') return
        // The global hotkeys also seek on arrows; claim the press so it counts once.
        e.preventDefault()
        seek(e.key === 'ArrowLeft' ? Math.max(0, position - 5) : position + 5)
      }}
      onPointerDown={(e) => {
        if (dur <= 0 || variant === 'thin') return
        e.currentTarget.setPointerCapture(e.pointerId)
        setDrag(at(e.clientX))
      }}
      onPointerMove={(e) => {
        if (drag !== null) setDrag(at(e.clientX))
      }}
      onPointerUp={(e) => {
        if (drag === null) return
        seek(at(e.clientX) * dur)
        setDrag(null)
      }}
      onPointerCancel={() => setDrag(null)}
      className={`scrubber group/scrub focus-vis ${variant === 'thin' ? 'is-thin' : ''} ${drag !== null ? 'is-dragging' : ''}`}
    >
      <div className="scrubber-rail">
        <div className="scrubber-fill" style={{ transform: `scaleX(${ratio})` }} />
      </div>
      {variant === 'full' && <div className="scrubber-knob" style={{ left: `${ratio * 100}%` }} />}
    </div>
  )

  if (variant === 'thin') return <div className={className}>{track}</div>
  return (
    <div className={`flex items-center gap-3 ${className}`}>
      <span className="min-w-10 text-right font-pixel text-base tabular-nums text-ink-lo">{fmtTime(drag !== null ? drag * dur : position)}</span>
      <div className="flex-1">{track}</div>
      <span className="min-w-10 font-pixel text-base tabular-nums text-ink-lo">{fmtTime(dur)}</span>
    </div>
  )
}

export function PlayPauseButton({ size = 'md' }: { size?: 'sm' | 'md' | 'lg' }) {
  const t = useT()
  const p = useAudioPlayer()
  const loading = (p.isBuffering && p.isPlaying) || p.loadingNext
  const label = loading ? t('player.buffering') : p.isPlaying ? t('common.pause') : t('common.play')
  const dims = size === 'lg' ? 'size-[4.5rem]' : size === 'md' ? 'size-11 short:size-10' : 'size-10'
  const cls = size === 'sm' ? 'text-ink-hi hover:text-white' : 'play-fab text-page'
  // The glyph pops back in only after a wait, not on every mount.
  const waited = useRef(false)
  if (loading) waited.current = true
  return (
    <button
      type="button"
      onClick={p.togglePlay}
      aria-label={label}
      title={label}
      className={`focus-vis pp-btn ${dims} shrink-0 rounded-full inline-flex items-center justify-center ${cls} ${loading ? 'is-waiting' : ''}`}
    >
      {loading ? (
        <PixelLyre className={`pp-wait ${size === 'lg' ? 'size-8' : 'size-4'}`} />
      ) : (
        <span className={`pp-glyph ${size === 'lg' ? 'is-lg' : ''} ${p.isPlaying ? 'is-pause' : ''} ${waited.current ? 'pp-back' : ''}`} aria-hidden>
          <span />
          <span />
        </span>
      )}
    </button>
  )
}

function PrevButton({ size }: { size: string }) {
  const t = useT()
  const p = useAudioPlayer()
  const { position } = usePlaybackTime()
  return (
    <button
      type="button"
      onClick={p.prev}
      disabled={!p.canGoPrev && position < 3}
      aria-label={t('player.prev')}
      title={t('player.prev')}
      className="focus-vis transport-btn"
    >
      <SkipBack className={`${size} fill-current`} />
    </button>
  )
}

export function Transport({ big = false }: { big?: boolean }) {
  const t = useT()
  const p = useAudioPlayer()
  const ic = big ? 'size-7' : 'size-5'
  const small = big ? 'size-6' : 'size-[18px]'
  const repeatLabel = p.repeat === 'off' ? t('player.repeatOff') : p.repeat === 'all' ? t('player.repeatAll') : t('player.repeatOne')
  return (
    <div className={`flex items-center justify-center ${big ? 'gap-5 sm:gap-7' : 'gap-3'}`}>
      <button
        type="button"
        onClick={p.toggleShuffle}
        aria-pressed={p.shuffle}
        aria-label={p.shuffle ? t('player.shuffleOn') : t('player.shuffleOff')}
        title={p.shuffle ? t('player.shuffleOn') : t('player.shuffleOff')}
        className={`focus-vis transport-btn ${p.shuffle ? 'is-on' : ''}`}
      >
        <Shuffle className={small} />
      </button>
      <PrevButton size={ic} />
      <PlayPauseButton size={big ? 'lg' : 'md'} />
      <button
        type="button"
        onClick={p.next}
        disabled={!p.canGoNext}
        aria-label={t('player.next')}
        title={t('player.next')}
        className="focus-vis transport-btn"
      >
        <SkipForward className={`${ic} fill-current`} />
      </button>
      <button
        type="button"
        onClick={p.cycleRepeat}
        aria-pressed={p.repeat !== 'off'}
        aria-label={repeatLabel}
        title={repeatLabel}
        className={`focus-vis transport-btn ${p.repeat !== 'off' ? 'is-on' : ''}`}
      >
        {p.repeat === 'one' ? <Repeat1 className={small} /> : <Repeat className={small} />}
      </button>
    </div>
  )
}

export function LikeCurrentButton({ className = '' }: { className?: string }) {
  const t = useT()
  const p = useAudioPlayer()
  const toggle = useToggleLike()
  const cur = p.current
  const liked = useIsLiked(cur ?? { video_id: '', codec: '', bitrate: '' })
  const [tap, markTap] = useLikeTap()
  if (!cur || cur.codec === 'preview') return null
  return (
    <button
      type="button"
      onClick={() => {
        markTap(!liked)
        toggle(cur, !liked)
      }}
      aria-pressed={liked}
      aria-label={t(liked ? 'track.unlike' : 'track.like')}
      title={t(liked ? 'track.unlike' : 'track.like')}
      className={`focus-vis like-btn relative !inline-flex !opacity-100 ${liked ? 'is-liked' : ''} ${className}`}
    >
      <LikeHeart liked={liked} tap={tap} className="size-5" />
    </button>
  )
}

export function VolumeControl({ className = '' }: { className?: string }) {
  const t = useT()
  const p = useAudioPlayer()
  const Icon = p.volume === 0 ? VolumeX : p.volume < 0.5 ? Volume1 : Volume2
  // An iPhone's volume belongs to the phone.
  const fixed = !!p.remote && !p.remote.caps.volume
  return (
    <div className={`flex items-center gap-2 ${className}`}>
      <button
        type="button"
        onClick={p.toggleMute}
        disabled={fixed}
        aria-label={p.volume > 0 ? t('player.mute') : t('player.unmute')}
        title={p.volume > 0 ? t('player.mute') : t('player.unmute')}
        className={`focus-vis transport-btn ${p.volume === 0 ? '!text-crit' : ''}`}
      >
        <Icon className="size-5" />
      </button>
      <input
        type="range"
        min={0}
        max={1}
        step={0.01}
        value={p.volume}
        onChange={(e) => p.setVolume(Number(e.target.value))}
        disabled={fixed}
        aria-label={t('player.volume')}
        className="volume-range flex-1 min-w-0"
        style={{ ['--vol' as string]: `${p.volume * 100}%` }}
      />
    </div>
  )
}

/** Best artwork for the loaded track: offline copy, YT Music square cover,
 *  then the video thumbnail. */
export function useCurrentArt(): string | null {
  const p = useAudioPlayer()
  const cur = p.current
  if (!cur) return null
  return p.coverUrl ?? offlineIndex.getCover(cur.video_id) ?? cur.thumbnail_url ?? null
}
