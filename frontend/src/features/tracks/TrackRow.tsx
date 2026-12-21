import { memo, useEffect, useRef, type CSSProperties, type ReactNode, type Ref } from 'react'
import { Check, CloudDownload, Ellipsis, LoaderCircle, Play, Plus } from 'lucide-react'
import type { ExternalCatalogItem, LibraryItem } from '@/shared/api/types'
import { usePlayerActions } from '@/features/player/AudioPlayerProvider'
import { usePreviewPlayback, useTrackPlayback } from '@/features/player/nowPlayingStore'
import { usePreviewWarm } from '@/features/player/previewWarm'
import { PreviewTag } from '@/features/player/PreviewTag'
import { toPreviewItem } from '@/features/catalog/lib'
import { useLocalCover } from '@/features/offline/useLocalCover'
import { useExternalDownload } from '@/features/catalog/useExternalDownload'
import { fmtDuration } from '@/shared/lib/format'
import { fmtPercent, useT } from '@/shared/i18n'
import { Cover } from '@/shared/ui/Cover'
import { NowPlayingTick } from '@/shared/ui/NowPlayingTick'
import { useToast } from '@/shared/ui/ToastProvider'
import { useIsLiked, useToggleLike } from './likes'
import { LikeHeart, useLikeTap } from './LikeHeart'
import { openTrackMenu, type TrackMenuRequest } from './TrackMenu'

type MenuExtras = Pick<TrackMenuRequest, 'remove' | 'hideAlbum' | 'hideArtist'>

function Lead({ index, current, playing }: { index?: number; current: boolean; playing: boolean }) {
  if (index == null) return null
  return (
    <span className="track-index w-7 shrink-0 text-right font-pixel text-base tabular-nums text-ink-lo">
      {current ? (
        <NowPlayingTick playing={playing} />
      ) : (
        <>
          <span className="track-index-n">{index}</span>
          <Play className="track-index-play size-4 ml-auto fill-current text-ink-hi" aria-hidden />
        </>
      )}
    </span>
  )
}

/** One downloaded song, the same everywhere: tap plays it in its list,
 *  ♥ saves it, ⋯ / right-click / long-press opens the shared track menu. */
export const TrackRow = memo(function TrackRow({
  track,
  index,
  onPlay,
  owned,
  menu,
  showAlbum = true,
  lead,
  trailing,
  action,
  subtitle,
  virtual,
}: {
  track: LibraryItem
  index?: number
  onPlay: () => void
  /** The row's own is_owned flag, used until the library has loaded. */
  owned?: boolean
  menu?: MenuExtras
  showAlbum?: boolean
  /** Replaces the index column (e.g. a drag handle). */
  lead?: ReactNode
  trailing?: ReactNode
  /** After the ♥: where a RemoteTrackRow has its download button, so the two line up. */
  action?: ReactNode
  subtitle?: ReactNode
  /** Positioning from a virtualizer; such rows skip content-visibility. */
  virtual?: { ref: Ref<HTMLLIElement>; index: number; style: CSSProperties }
}) {
  const t = useT()
  const { isCurrent, isPlaying } = useTrackPlayback(track.video_id, track.codec, track.bitrate)
  const liked = useIsLiked(track, owned)
  const toggleLike = useToggleLike()
  const [likeTap, markLikeTap] = useLikeTap()
  // A downloaded song shows the cover saved with it, which is there with no
  // connection: the Offline tab is all such rows.
  const cover = useLocalCover(track.video_id) ?? track.thumbnail_url
  const title = track.title ?? track.video_id
  const open = (anchor: TrackMenuRequest['anchor']) =>
    openTrackMenu({ anchor, track: { local: track, owned }, ...menu })

  return (
    <li
      ref={virtual?.ref}
      data-index={virtual?.index}
      style={virtual?.style}
      className={`track-row group/row ${virtual ? '' : 'cv-row'} ${isCurrent ? 'is-current' : ''}`}
      onContextMenu={(e) => {
        e.preventDefault()
        open({ x: e.clientX, y: e.clientY })
      }}
    >
      {lead}
      <button type="button" className="track-main" onClick={onPlay} aria-label={`${t('common.play')}: ${title}`}>
        <Lead index={index} current={isCurrent} playing={isPlaying} />
        <Cover src={cover} size="sm" className="size-11 sm:size-12 shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="track-title block truncate">{title}</span>
          <span className="block truncate text-[13px] text-ink-lo">
            {subtitle ?? (
              <>
                {track.artist ?? t('common.unknownArtist')}
                {showAlbum && track.album ? <span className="hidden sm:inline"> · {track.album}</span> : null}
              </>
            )}
          </span>
        </span>
      </button>
      {trailing}
      <button
        type="button"
        onClick={() => {
          markLikeTap(!liked)
          toggleLike(track, !liked)
        }}
        aria-pressed={liked}
        aria-label={t(liked ? 'track.unlike' : 'track.like')}
        title={t(liked ? 'track.unlike' : 'track.like')}
        className={`focus-vis like-btn relative ${liked ? 'is-liked' : ''}`}
      >
        <LikeHeart liked={liked} tap={likeTap} className="size-[18px]" />
      </button>
      {action}
      {track.duration_sec != null && (
        <span className="hidden md:block min-w-12 shrink-0 text-right font-pixel text-base tabular-nums text-ink-lo">
          {fmtDuration(track.duration_sec)}
        </span>
      )}
      <button
        type="button"
        onClick={(e) => open(e.currentTarget.getBoundingClientRect())}
        aria-label={t('track.menuFor', { title })}
        title={t('common.more')}
        className="focus-vis more-btn"
      >
        <Ellipsis className="size-5" />
      </button>
    </li>
  )
})

/** A YouTube Music result that isn't downloaded: tap previews it, the cloud
 *  button downloads it into the catalog (progress shown in place). With
 *  `into` the button is a "+" that downloads it straight into that playlist. */
export const RemoteTrackRow = memo(function RemoteTrackRow({
  item,
  index,
  own,
  menu,
  into,
  onPlay,
}: {
  item: ExternalCatalogItem
  index?: number
  /** false: add to the catalog without liking (mix / radio candidates). */
  own?: boolean
  menu?: MenuExtras
  into?: { id: string; name: string }
  /** Plays it within its list instead of on its own. */
  onPlay?: () => void
}) {
  const t = useT()
  const toast = useToast()
  const player = usePlayerActions()
  const dl = useExternalDownload(item, { own, playlistId: into?.id })
  const { isCurrent, isPlaying } = usePreviewPlayback(item.video_id)
  const rowRef = useRef<HTMLLIElement>(null)
  usePreviewWarm(rowRef, item.video_id)
  const title = item.title ?? item.video_id
  const open = (anchor: TrackMenuRequest['anchor']) => openTrackMenu({ anchor, track: { remote: item }, ...menu })

  // Confirm the add once the download lands, but only for one seen starting
  // here, not one that finished while this row was elsewhere.
  const watched = useRef(false)
  useEffect(() => {
    if (!into) return
    if (dl.isPending) watched.current = true
    else if (dl.isDone && watched.current) {
      watched.current = false
      toast({ message: t('track.addedTo', { name: into.name }), variant: 'success' })
    }
  }, [into, dl.isPending, dl.isDone, toast, t])

  return (
    <li
      ref={rowRef}
      className={`track-row cv-row group/row is-remote ${isCurrent ? 'is-current' : ''}`}
      onContextMenu={(e) => {
        e.preventDefault()
        open({ x: e.clientX, y: e.clientY })
      }}
    >
      <button
        type="button"
        className="track-main"
        onClick={() => (isCurrent ? player.togglePlay() : onPlay ? onPlay() : player.play([toPreviewItem(item)]))}
        aria-label={`${t('track.preview')}: ${title}`}
      >
        <Lead index={index} current={isCurrent} playing={isPlaying} />
        <Cover src={item.thumbnail_url} size="sm" className="size-11 sm:size-12 shrink-0 opacity-85" />
        <span className="min-w-0 flex-1">
          <span className="track-title block truncate">{title}</span>
          <span className="flex items-center gap-1.5 text-[13px] text-ink-lo min-w-0">
            {dl.isPending ? (
              <span className="font-pixel text-sm text-cool tabular-nums">
                {t('track.downloading')} {fmtPercent(dl.pct)}
              </span>
            ) : dl.failed ? (
              <span className="truncate text-crit">{dl.failed}</span>
            ) : (
              <>
                <PreviewTag videoId={item.video_id} preview />
                <span className="truncate">{item.artist ?? t('common.unknownArtist')}</span>
              </>
            )}
          </span>
        </span>
      </button>
      {into ? (
        <DownloadButton
          state={dl}
          onStart={dl.start}
          icon={<Plus className="size-5" />}
          label={t('playlist.addRecommended', { title })}
          doneLabel={t('track.addedTo', { name: into.name })}
        />
      ) : (
        <DownloadButton state={dl} onStart={dl.start} />
      )}
      {item.duration_sec != null && (
        <span className="hidden md:block min-w-12 shrink-0 text-right font-pixel text-base tabular-nums text-ink-lo">
          {fmtDuration(item.duration_sec)}
        </span>
      )}
      <button
        type="button"
        onClick={(e) => open(e.currentTarget.getBoundingClientRect())}
        aria-label={t('track.menuFor', { title })}
        title={t('common.more')}
        className="focus-vis more-btn"
      >
        <Ellipsis className="size-5" />
      </button>
    </li>
  )
})

export function DownloadButton({
  state,
  onStart,
  icon,
  label,
  doneLabel,
}: {
  state: { isPending: boolean; isDone: boolean; pct: number }
  onStart: () => void
  /** For a download that does more than that (e.g. adds to a playlist). */
  icon?: ReactNode
  label?: string
  doneLabel?: string
}) {
  const t = useT()
  if (state.isDone) {
    const done = doneLabel ?? t('track.downloaded')
    return (
      <span className="dl-btn is-done" title={done} aria-label={done}>
        <Check className="size-[18px]" />
      </span>
    )
  }
  if (state.isPending) {
    return (
      <span className="dl-btn is-busy" role="progressbar" aria-valuenow={Math.round(state.pct)} aria-label={t('track.downloading')}>
        {state.pct > 0 ? (
          <svg viewBox="0 0 20 20" className="size-5 -rotate-90">
            <circle cx="10" cy="10" r="8" className="stroke-border" strokeWidth="2.5" fill="none" />
            <circle
              cx="10"
              cy="10"
              r="8"
              className="stroke-cool"
              strokeWidth="2.5"
              fill="none"
              strokeDasharray={`${(state.pct / 100) * 50.27} 50.27`}
            />
          </svg>
        ) : (
          <LoaderCircle className="size-[18px] animate-spin" />
        )}
      </span>
    )
  }
  return (
    <button
      type="button"
      onClick={onStart}
      className="focus-vis dl-btn"
      aria-label={label ?? t('track.download')}
      title={label ?? t('track.download')}
    >
      {icon ?? <CloudDownload className="size-[18px]" />}
    </button>
  )
}

/** Semantic list wrapper for TrackRow / RemoteTrackRow. */
export function TrackList({ children, className = '' }: { children: ReactNode; className?: string }) {
  return <ol className={`track-list ${className}`}>{children}</ol>
}
