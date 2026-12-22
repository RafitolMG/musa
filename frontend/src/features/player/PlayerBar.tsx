import { Suspense, useEffect, useRef, useState } from 'react'
import { ListMusic, Maximize2, X } from 'lucide-react'
import { useAuth } from '@/features/auth/AuthProvider'
import { DeviceButton, PlayingOn } from '@/features/connect/DevicePicker'
import { ArtistLinks } from '@/features/tracks/ArtistLinks'
import { useT } from '@/shared/i18n'
import { useBackClose } from '@/shared/lib/backStack'
import { lazyView } from '@/shared/lib/lazyView'
import { Cover } from '@/shared/ui/Cover'
import { useIsDesktop } from '@/shared/ui/Overlay'
import { useAudioPlayer } from './AudioPlayerProvider'
import { LikeCurrentButton, PlayPauseButton, Scrubber, Transport, VolumeControl, useCurrentArt } from './controls'
import { PreviewTag } from './PreviewTag'
import { QueueList } from './QueueList'
import { CoverSplit, useSongChange } from './songChange'
import { useGlobalPlayerHotkeys } from './useGlobalPlayerHotkeys'

const NowPlaying = lazyView(() => import('./NowPlayingView').then((m) => m.default))

export function PlayerBar() {
  // Without a session the bar stays for what the phone has saved (see RequireAuth).
  const { user, local } = useAuth()
  const p = useAudioPlayer()
  const desktop = useIsDesktop()
  useGlobalPlayerHotkeys()
  const [queueOpen, setQueueOpen] = useState(false)
  // Mounted from the tap until it has closed; the bar hides behind it until
  // it starts to close.
  const [expanded, setExpanded] = useState(false)
  const [behind, setBehind] = useState(false)
  const visible = (!!user || !!local) && !!p.current
  const expand = () => setExpanded(true)

  // Fetched ahead, so the first tap opens it straight away.
  useEffect(() => {
    if (visible) NowPlaying.preload()
  }, [visible])

  // Pages reserve bottom padding for the bar through `.pb-bottombars`.
  useEffect(() => {
    document.body.classList.toggle('player-active', visible)
    return () => document.body.classList.remove('player-active')
  }, [visible])

  if (!visible) return null
  return (
    <>
      {desktop ? (
        <DesktopBar onExpand={expand} behind={behind} queueOpen={queueOpen} onToggleQueue={() => setQueueOpen((v) => !v)} />
      ) : (
        <MiniPlayer onExpand={expand} behind={behind} />
      )}
      {desktop && queueOpen && <QueuePanel onClose={() => setQueueOpen(false)} />}
      {expanded && (
        <Suspense fallback={null}>
          <NowPlaying.View onOpen={() => setBehind(true)} onClosing={() => setBehind(false)} onClose={() => setExpanded(false)} />
        </Suspense>
      )}
    </>
  )
}

function DesktopBar({
  onExpand,
  behind,
  queueOpen,
  onToggleQueue,
}: {
  onExpand: () => void
  behind: boolean
  queueOpen: boolean
  onToggleQueue: () => void
}) {
  const t = useT()
  const p = useAudioPlayer()
  const art = useCurrentArt()
  const cur = p.current!
  const changed = useSongChange(cur.video_id)
  return (
    <div data-testid="player-bar" className={`player-desktop ${behind ? 'is-behind' : ''}`}>
      <div className="flex min-w-0 items-center gap-3">
        <button type="button" onClick={onExpand} className="focus-vis relative shrink-0 rounded-sm" aria-label={t('player.openNowPlaying')} title={t('player.openNowPlaying')}>
          <Cover src={art} size="sm" className="np-bar-cover size-14 short:size-11" eager />
          <CoverSplit n={changed} />
        </button>
        <div className="min-w-0">
          <button type="button" data-testid="np-title" onClick={onExpand} className="focus-vis block max-w-full truncate text-left font-sans text-sm font-semibold text-ink-hi hover:underline">
            <span key={changed} className={`block truncate ${changed ? 'title-in' : ''}`}>
              {cur.title ?? cur.video_id}
            </span>
          </button>
          <div className="flex min-w-0 items-center gap-1.5">
            <PreviewTag videoId={cur.video_id} preview={cur.codec === 'preview'} />
            <ArtistLinks artist={cur.artist} className="block min-w-0 truncate text-[13px] text-ink-lo" />
          </div>
          <PlayingOn />
        </div>
        <LikeCurrentButton />
      </div>

      <div className="flex w-full max-w-[42rem] flex-col items-center gap-1 short:gap-0 justify-self-center">
        <Transport />
        <Scrubber fallbackDuration={cur.duration_sec ?? 0} className="w-full" />
      </div>

      <div className="flex items-center justify-end gap-1.5">
        {p.queue.length > 1 && (
          <span className="mr-1 hidden xl:inline font-pixel text-base tabular-nums text-ink-lo">
            {p.orderPos + 1}/{p.queue.length}
          </span>
        )}
        <button
          type="button"
          onClick={onToggleQueue}
          aria-pressed={queueOpen}
          aria-label={t('player.queue')}
          title={t('player.queue')}
          className={`focus-vis transport-btn ${queueOpen ? 'is-on' : ''}`}
        >
          <ListMusic className="size-5" />
        </button>
        <DeviceButton />
        <VolumeControl className="w-36" />
        <button type="button" onClick={onExpand} aria-label={t('player.openNowPlaying')} title={t('player.openNowPlaying')} className="focus-vis transport-btn">
          <Maximize2 className="size-[18px]" />
        </button>
        {!p.remote && (
          <button type="button" onClick={p.stop} aria-label={t('player.stop')} title={t('player.stop')} className="focus-vis transport-btn">
            <X className="size-[18px]" />
          </button>
        )}
      </div>
    </div>
  )
}

/** Phone mini-player floating above the tab bar: tap or swipe up to open,
 *  swipe sideways to skip. */
function MiniPlayer({ onExpand, behind }: { onExpand: () => void; behind: boolean }) {
  const t = useT()
  const p = useAudioPlayer()
  const art = useCurrentArt()
  const cur = p.current!
  const changed = useSongChange(cur.video_id)
  const touch = useRef<{ x: number; y: number } | null>(null)

  return (
    <div
      data-testid="player-bar"
      className={`player-mini ${behind ? 'is-behind' : ''}`}
      onTouchStart={(e) => (touch.current = { x: e.touches[0].clientX, y: e.touches[0].clientY })}
      onTouchEnd={(e) => {
        const s = touch.current
        touch.current = null
        if (!s) return
        const dx = e.changedTouches[0].clientX - s.x
        const dy = e.changedTouches[0].clientY - s.y
        if (dy < -40 && Math.abs(dy) > Math.abs(dx)) onExpand()
        else if (Math.abs(dx) > 70 && Math.abs(dx) > Math.abs(dy) * 1.5) {
          if (dx < 0 && p.canGoNext) p.next()
          else if (dx > 0) p.prev()
        }
      }}
    >
      <button
        type="button"
        onClick={onExpand}
        className="flex min-w-0 flex-1 items-center gap-3 text-left"
        aria-label={t('player.openNowPlaying')}
      >
        <span className="relative shrink-0">
          <Cover src={art} size="sm" className="np-bar-cover size-10" eager />
          <CoverSplit n={changed} />
        </span>
        <span className="min-w-0 flex-1">
          <span key={changed} data-testid="np-title" className={`block truncate text-sm font-semibold text-ink-hi ${changed ? 'title-in' : ''}`}>
            {cur.title ?? cur.video_id}
          </span>
          {p.remote ? (
            <PlayingOn />
          ) : (
            <span className="flex min-w-0 items-center gap-1.5 text-xs text-ink-lo">
              <PreviewTag videoId={cur.video_id} preview={cur.codec === 'preview'} />
              <span className="truncate">{cur.artist ?? t('common.unknownArtist')}</span>
            </span>
          )}
        </span>
      </button>
      <LikeCurrentButton />
      <PlayPauseButton size="sm" />
      <Scrubber fallbackDuration={cur.duration_sec ?? 0} variant="thin" className="absolute inset-x-2 bottom-0" />
    </div>
  )
}

function QueuePanel({ onClose }: { onClose: () => void }) {
  const t = useT()
  useBackClose(true, onClose)
  return (
    <aside data-testid="play-queue" className="queue-panel animate-fade-in" aria-label={t('player.queue')}>
      <div className="flex items-center justify-between px-4 pt-4 pb-2">
        <h2 className="section-title">{t('player.queue')}</h2>
        <button type="button" onClick={onClose} aria-label={t('common.close')} className="focus-vis transport-btn">
          <X className="size-[18px]" />
        </button>
      </div>
      <div className="flex-1 overflow-y-auto px-3 pb-4">
        <QueueList />
      </div>
    </aside>
  )
}
