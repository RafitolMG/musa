import { useCallback, useEffect, useLayoutEffect, useRef, useState } from 'react'
import { createPortal } from 'react-dom'
import { Link } from 'react-router-dom'
import { ChevronDown, Disc3, Ellipsis, Moon, X } from 'lucide-react'
import { openTrackMenu } from '@/features/tracks/TrackMenu'
import { albumPath } from '@/features/tracks/links'
import { useT } from '@/shared/i18n'
import { useModalDismiss } from '@/shared/lib/backStack'
import { youtubeFrameId } from '@/shared/lib/coverSource'
import { useCoverSource } from '@/shared/ui/Cover'
import { MenuItem, Popover, Sheet, useIsDesktop, type Anchor } from '@/shared/ui/Overlay'
import { useToast } from '@/shared/ui/ToastProvider'
import { useAudioPlayer } from './AudioPlayerProvider'
import { CoverGlow } from './CoverGlow'
import { LikeCurrentButton, Scrubber, Transport, VolumeControl } from './controls'
import { ArtistLinks } from '@/features/tracks/ArtistLinks'
import { usePlayContext } from './playContext'
import { PreviewTag } from './PreviewTag'
import { QueueList } from './QueueList'
import { setSleepTimer, useSleepTimer } from './sleepTimer'
import { closeNowPlaying, openNowPlaying } from './coverFlight'
import { CoverSplit, useSongChange } from './songChange'
import { DeviceButton } from '@/features/connect/DevicePicker'
import { EqTick } from '@/shared/ui/NowPlayingTick'

/** Full-screen player: big art, links to artist / album / where the queue
 *  came from, transport, sleep timer and the queue. Swipe the art to skip,
 *  swipe down (or back) to close. It comes up out of the bar's cover and
 *  goes back into it (coverFlight): `onOpen` when it starts to come,
 *  `onClosing` when it starts to go, `onClose` when it's gone. */
export default function NowPlayingView({
  onOpen,
  onClosing,
  onClose,
}: {
  onOpen?: () => void
  onClosing?: () => void
  onClose: () => void
}) {
  const t = useT()
  const p = useAudioPlayer()
  const desktop = useIsDesktop()
  const ctx = usePlayContext()
  const sleep = useSleepTimer()
  const [sleepAnchor, setSleepAnchor] = useState<Anchor | null>(null)
  const swipe = useRef<{ x: number; y: number } | null>(null)
  const root = useRef<HTMLDivElement>(null)
  const artRef = useRef<HTMLDivElement>(null)
  const [scrolled, setScrolled] = useState(false)
  const [closing, setClosing] = useState(false)
  const closingRef = useRef(false)
  const changed = useSongChange(p.current?.video_id)
  // Square YT Music art or a downloaded cover as they are; a YouTube frame as
  // its maxres, or hqdefault when the video has none (as the lg covers).
  const art = useCoverSource(p.coverUrl ?? p.current?.thumbnail_url, 'lg')

  useLayoutEffect(() => {
    if (!root.current) return
    onOpen?.()
    return openNowPlaying(root.current, artRef.current)
    // On mount only: the parent's callbacks change with every render.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [])

  const close = useCallback(() => {
    if (closingRef.current) return
    closingRef.current = true
    setClosing(true)
    onClosing?.()
    if (!root.current) return onClose()
    void closeNowPlaying(root.current, artRef.current).then(onClose)
  }, [onClose, onClosing])
  useModalDismiss(close)

  const cur = p.current
  if (!cur) return null
  const year = cur.release_year

  const onTouchStart = (e: React.TouchEvent) => {
    swipe.current = { x: e.touches[0].clientX, y: e.touches[0].clientY }
  }
  const onTouchEnd = (e: React.TouchEvent, skip: boolean) => {
    const s = swipe.current
    swipe.current = null
    if (!s) return
    const dx = e.changedTouches[0].clientX - s.x
    const dy = e.changedTouches[0].clientY - s.y
    if (dy > 110 && dy > Math.abs(dx) * 1.5 && (root.current?.scrollTop ?? 0) <= 0) close()
    else if (skip && Math.abs(dx) > 60 && Math.abs(dx) > Math.abs(dy) * 1.5) {
      if (dx < 0) p.next()
      else p.prev()
    }
  }

  return createPortal(
    <div
      ref={root}
      role="dialog"
      aria-modal="true"
      aria-label={t('player.nowPlaying')}
      className={`now-playing ${closing ? 'is-closing' : ''}`}
      onTouchStart={onTouchStart}
      onTouchEnd={(e) => onTouchEnd(e, false)}
      onScroll={(e) => setScrolled(e.currentTarget.scrollTop > 8)}
    >
      {art.src && <CoverGlow src={art.src} original={cur.thumbnail_url} />}
      <div className={`now-playing-status ${scrolled ? 'is-scrolled' : ''}`} aria-hidden />

      <header className="np-late relative flex items-center gap-2 px-3 sm:px-6 pt-[calc(env(safe-area-inset-top)+0.5rem)] pb-2">
        <button type="button" onClick={close} aria-label={t('player.closeNowPlaying')} title={t('player.closeNowPlaying')} className="focus-vis transport-btn">
          {desktop ? <X className="size-6" /> : <ChevronDown className="size-7" />}
        </button>
        <div className="min-w-0 flex-1 text-center">
          {p.remote ? (
            <>
              <div className="text-xs font-medium text-ink-lo">
                <EqTick playing={p.isPlaying} />
                {t('connect.playingOn')}
              </div>
              <div className="truncate text-sm font-semibold text-cool">{p.remote.name}</div>
            </>
          ) : ctx && (
            <>
              <div className="text-xs font-medium text-ink-lo">
                <EqTick playing={p.isPlaying} />
                {t('player.playingFrom')}
              </div>
              {ctx.to ? (
                <Link to={ctx.to} onClick={close} className="block truncate text-sm font-semibold text-ink-hi hover:underline">
                  {ctx.label}
                </Link>
              ) : (
                <div className="truncate text-sm font-semibold text-ink-hi">{ctx.label}</div>
              )}
            </>
          )}
        </div>
        <button
          type="button"
          onClick={(e) => openTrackMenu({ anchor: e.currentTarget.getBoundingClientRect(), track: { local: cur } })}
          aria-label={t('common.more')}
          title={t('common.more')}
          disabled={cur.codec === 'preview'}
          className="focus-vis transport-btn"
        >
          <Ellipsis className="size-6" />
        </button>
      </header>

      <div className="relative mx-auto grid w-full max-w-6xl flex-1 grid-cols-[minmax(0,1fr)] gap-8 px-5 pb-[calc(env(safe-area-inset-bottom)+1.5rem)] sm:px-8 lg:grid-cols-[minmax(0,1fr)_24rem] lg:items-start lg:pt-6">
        <div className="mx-auto flex w-full max-w-[30rem] flex-col">
          <div className="relative mt-2 mb-7">
            <div
              ref={artRef}
              className="now-playing-art select-none"
              onTouchStart={onTouchStart}
              onTouchEnd={(e) => {
                e.stopPropagation()
                onTouchEnd(e, true)
              }}
            >
              {art.src ? (
                <img
                  src={art.src}
                  onError={art.fallBack}
                  onLoad={art.onLoad}
                  alt=""
                  className={`size-full object-cover ${art.zoom ? 'cover-zoom' : youtubeFrameId(art.src) ? 'cover-zoom-wide' : ''}`}
                  referrerPolicy="no-referrer"
                  draggable={false}
                />
              ) : (
                <div className="size-full cover-placeholder" />
              )}
            </div>
            <CoverSplit n={changed} big />
          </div>

          <div className="np-late mb-5 flex items-center gap-3">
            <div className="min-w-0 flex-1">
              <h2
                key={changed}
                className={`truncate font-sans text-2xl font-bold text-ink-hi sm:text-[1.7rem] ${changed ? 'title-in' : ''}`}
                title={cur.title ?? undefined}
              >
                {cur.title ?? cur.video_id}
              </h2>
              <div className="truncate text-base text-ink-mid">
                <PreviewTag videoId={cur.video_id} preview={cur.codec === 'preview'} className="mr-2 align-[2px]" />
                <ArtistLinks artist={cur.artist} onNavigate={close} />
                {cur.album && (
                  <>
                    {' · '}
                    <Link to={albumPath(cur.album, cur.album_artist ?? cur.artist)} onClick={close} className="hover:underline hover:text-ink-hi">
                      {cur.album}
                    </Link>
                  </>
                )}
                {year ? ` · ${year}` : ''}
              </div>
            </div>
            <LikeCurrentButton className="!size-11" />
          </div>

          <div className="np-late">
            <Scrubber fallbackDuration={cur.duration_sec ?? 0} className="mb-4" />
            <Transport big />
          </div>

          <div className="np-late mt-7 flex items-center justify-between gap-4">
            <button
              type="button"
              onClick={(e) => setSleepAnchor(e.currentTarget.getBoundingClientRect())}
              aria-label={t('player.sleepTimer')}
              title={t('player.sleepTimer')}
              className={`focus-vis inline-flex h-10 items-center gap-2 rounded-sm px-2 font-pixel text-lg transition ${sleep ? 'text-cool drop-shadow-[0_0_6px_rgba(0,240,255,0.6)]' : 'text-ink-lo hover:text-ink-hi'}`}
            >
              <Moon className="size-[18px]" />
              {sleep && <SleepLabel />}
            </button>
            {desktop && <VolumeControl className="w-44" />}
            <div className="flex items-center gap-1">
              {cur.album && !desktop && (
                <Link
                  to={albumPath(cur.album, cur.album_artist ?? cur.artist)}
                  onClick={close}
                  className="focus-vis inline-flex h-10 items-center gap-2 rounded-sm px-2 text-sm text-ink-lo hover:text-ink-hi"
                >
                  <Disc3 className="size-[18px]" />
                  {t('entity.album')}
                </Link>
              )}
              <DeviceButton />
            </div>
          </div>
        </div>

        <section className="np-late now-playing-queue" data-testid="np-queue">
          <QueueList onNavigate={close} />
        </section>
      </div>

      {sleepAnchor && <SleepMenu anchor={sleepAnchor} onClose={() => setSleepAnchor(null)} pause={p.pause} />}
    </div>,
    document.body,
  )
}

function SleepLabel() {
  const t = useT()
  const s = useSleepTimer()
  // Nothing else re-renders this while the minutes run down.
  const [, tick] = useState(0)
  const counting = s?.kind === 'minutes'
  useEffect(() => {
    if (!counting) return
    const id = window.setInterval(() => tick((n) => n + 1), 30_000)
    return () => window.clearInterval(id)
  }, [counting])
  if (!s) return null
  if (s.kind === 'end') return <span>{t('player.sleepEnd')}</span>
  return <span className="tabular-nums">{t('player.sleepIn', { n: Math.max(1, Math.round((s.until - Date.now()) / 60_000)) })}</span>
}

function SleepMenu({ anchor, onClose, pause }: { anchor: Anchor; onClose: () => void; pause: () => void }) {
  const t = useT()
  const desktop = useIsDesktop()
  const toast = useToast()
  const sleep = useSleepTimer()
  const pick = (v: { minutes: number } | { end: true } | null, label: string) => () => {
    setSleepTimer(v, pause)
    onClose()
    toast({ message: v ? t('player.sleepSet', { label }) : t('player.sleepCleared'), variant: 'info', durationMs: 1800 })
  }
  const items = (
    <>
      {[15, 30, 45, 60].map((m) => (
        <MenuItem key={m} icon={<Moon />} onClick={pick({ minutes: m }, `${m} min`)}>
          {t('common.minutes', { n: m })}
        </MenuItem>
      ))}
      <MenuItem icon={<Moon />} onClick={pick({ end: true }, t('player.sleepEnd'))}>
        {t('player.sleepEnd')}
      </MenuItem>
      {sleep && (
        <MenuItem icon={<X />} danger onClick={pick(null, '')}>
          {t('player.sleepOff')}
        </MenuItem>
      )}
    </>
  )
  return desktop ? (
    <Popover anchor={anchor} onClose={onClose} label={t('player.sleepTimer')} width={220}>
      {items}
    </Popover>
  ) : (
    <Sheet title={t('player.sleepTimer')} onClose={onClose}>
      <div className="py-1">{items}</div>
    </Sheet>
  )
}
