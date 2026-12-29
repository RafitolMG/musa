import { memo, useEffect, useRef, useState, type CSSProperties, type ReactNode, type Ref } from 'react'
import { Check, CloudDownload, Ellipsis, LoaderCircle, Play, Plus } from 'lucide-react'
import type { ExternalCatalogItem, LibraryItem } from '@/shared/api/types'
import { usePlayerActions } from '@/features/player/AudioPlayerProvider'
import { usePreviewPlayback, useTrackPlayback } from '@/features/player/nowPlayingStore'
import { usePreviewWarm } from '@/features/player/previewWarm'
import { useKeptTrack } from '@/features/player/previewKeep'
import { PreviewTag } from '@/features/player/PreviewTag'
import { toPreviewItem } from '@/features/catalog/lib'
import { useRowSelect } from '@/features/select/selection'
import { SelectBox } from '@/features/select/SelectBox'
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
/** Positioning from a virtualizer; such rows skip content-visibility. */
type VirtualPosition = { ref: Ref<HTMLLIElement>; index: number; style: CSSProperties }

function Lead({ index, current, playing, picked }: { index?: number; current: boolean; playing: boolean; picked: boolean | null }) {
  if (picked !== null)
    return (
      <span className="track-index w-7 shrink-0">
        <SelectBox state={picked ? 'all' : 'none'} />
      </span>
    )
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

type Playback = { isCurrent: boolean; isPlaying: boolean }

/** What both kinds of row are made of. A song that lands in the catalog goes
 *  from one to the other in place: same row, same buttons under the finger. */
function Row({
  song,
  title,
  label,
  cover,
  dim = false,
  subtitle,
  index,
  playback: { isCurrent, isPlaying },
  durationSec,
  onPress,
  onMenu,
  rowRef,
  virtual,
  lead,
  buttons,
}: {
  /** What selecting the row picks. */
  song: LibraryItem
  title: string
  /** Of the button that plays it. */
  label: string
  cover: string | null
  /** Not downloaded: the cover a little darker. */
  dim?: boolean
  subtitle: ReactNode
  index?: number
  playback: Playback
  durationSec: number | null
  onPress: () => void
  onMenu: (anchor: TrackMenuRequest['anchor'], select?: () => void) => void
  rowRef?: Ref<HTMLLIElement>
  virtual?: VirtualPosition
  lead?: ReactNode
  buttons: ReactNode
}) {
  const t = useT()
  const { key, selecting, picked, start, press } = useRowSelect(song)
  return (
    <li
      ref={virtual?.ref ?? rowRef}
      data-index={virtual?.index}
      data-song={key}
      style={virtual?.style}
      className={`track-row group/row ${virtual ? '' : 'cv-row'} ${isCurrent ? 'is-current' : ''} ${selecting ? 'is-selecting' : ''} ${picked ? 'is-picked' : ''}`}
      onContextMenu={(e) => {
        e.preventDefault()
        if (!selecting) onMenu({ x: e.clientX, y: e.clientY }, start)
      }}
    >
      {lead}
      <button
        type="button"
        className="track-main"
        onClick={(e) => press(e) || onPress()}
        role={selecting ? 'checkbox' : undefined}
        aria-checked={selecting ? picked : undefined}
        aria-label={selecting ? t('select.toggle', { title }) : `${label}: ${title}`}
      >
        <Lead index={index} current={isCurrent} playing={isPlaying} picked={selecting ? picked : null} />
        <Cover src={cover} size="sm" className={`size-11 sm:size-12 shrink-0 transition-opacity duration-(--motion-mid) ${dim ? 'opacity-85' : ''}`} />
        <span className="min-w-0 flex-1">
          <span className="track-title block truncate">{title}</span>
          {subtitle}
        </span>
      </button>
      {buttons}
      {durationSec != null && (
        <span className="hidden md:block min-w-12 shrink-0 text-right font-pixel text-base tabular-nums text-ink-lo">
          {fmtDuration(durationSec)}
        </span>
      )}
      <button
        type="button"
        onClick={(e) => onMenu(e.currentTarget.getBoundingClientRect(), start)}
        aria-label={t('track.menuFor', { title })}
        title={t('common.more')}
        className="focus-vis more-btn"
      >
        <Ellipsis className="size-5" />
      </button>
    </li>
  )
}

/** The ♥ of a downloaded song. `owned` is the row's own is_owned flag, used
 *  until the library has loaded. */
function LikeButton({ track, owned }: { track: LibraryItem; owned?: boolean }) {
  const t = useT()
  const liked = useIsLiked(track, owned)
  const toggleLike = useToggleLike()
  const [likeTap, markLikeTap] = useLikeTap()
  return (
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
  )
}

function ArtistLine({ track, showAlbum = true, className = '' }: { track: LibraryItem; showAlbum?: boolean; className?: string }) {
  const t = useT()
  return (
    <span className={`block truncate text-[13px] text-ink-lo ${className}`}>
      {track.artist ?? t('common.unknownArtist')}
      {showAlbum && track.album ? <span className="hidden sm:inline"> · {track.album}</span> : null}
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
  virtual?: VirtualPosition
}) {
  const t = useT()
  const playback = useTrackPlayback(track.video_id, track.codec, track.bitrate)
  // A downloaded song shows the cover saved with it, which is there with no
  // connection: the Offline tab is all such rows.
  const cover = useLocalCover(track.video_id) ?? track.thumbnail_url
  return (
    <Row
      song={track}
      title={track.title ?? track.video_id}
      label={t('common.play')}
      cover={cover}
      subtitle={
        subtitle ? <span className="block truncate text-[13px] text-ink-lo">{subtitle}</span> : <ArtistLine track={track} showAlbum={showAlbum} />
      }
      index={index}
      playback={playback}
      durationSec={track.duration_sec}
      onPress={onPlay}
      onMenu={(anchor, select) => openTrackMenu({ anchor, track: { local: track, owned }, select, ...menu })}
      virtual={virtual}
      lead={lead}
      buttons={
        <>
          {trailing}
          <LikeButton track={track} owned={owned} />
          {action}
        </>
      }
    />
  )
})

/** A YouTube Music result that isn't downloaded: tap previews it, the cloud
 *  button downloads it into the catalog (progress shown in place). With
 *  `into` the button is a "+" that downloads it straight into that playlist.
 *  Once in the catalog (kept as a preview, or downloaded) it is a TrackRow in
 *  all but its place in the list, "+" included. */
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
  /** `add` puts it there once there's nothing left to download. */
  into?: { id: string; name: string; add: (track: LibraryItem) => void }
  /** Plays it within its list instead of on its own. */
  onPlay?: () => void
}) {
  const t = useT()
  const toast = useToast()
  const player = usePlayerActions()
  const dl = useExternalDownload(item, { own, playlistId: into?.id })
  const kept = useKeptTrack(item.video_id)
  // On its way into the playlist it stays what it was: the "+" ends in a tick.
  const track = into && (dl.isPending || dl.isDone) ? undefined : kept
  const [bornKept] = useState(!!track)
  const turned = track && !bornKept ? 'animate-fade-in' : ''
  const playback = usePreviewPlayback(item.video_id)
  const rowRef = useRef<HTMLLIElement>(null)
  usePreviewWarm(rowRef, kept ? '' : item.video_id)
  const title = track?.title ?? item.title ?? item.video_id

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
    <Row
      song={track ?? toPreviewItem(item)}
      title={title}
      label={t(track ? 'common.play' : 'track.preview')}
      cover={item.thumbnail_url}
      dim={!track}
      subtitle={
        track ? (
          <ArtistLine key="kept" track={track} showAlbum={!menu?.hideAlbum} className={turned} />
        ) : (
          <span className="flex items-center gap-1.5 text-[13px] text-ink-lo min-w-0">
            {dl.isPending ? (
              <span className="font-pixel text-sm text-cool tabular-nums">
                {t('track.downloading')} {fmtPercent(dl.pct)}
              </span>
            ) : dl.failed ? (
              <span className="truncate text-crit">{dl.failed}</span>
            ) : (
              <>
                <PreviewTag />
                <span className="truncate">{item.artist ?? t('common.unknownArtist')}</span>
              </>
            )}
          </span>
        )
      }
      index={index}
      playback={playback}
      durationSec={item.duration_sec}
      onPress={() => (playback.isCurrent ? player.togglePlay() : onPlay ? onPlay() : player.play([toPreviewItem(item)]))}
      onMenu={(anchor, select) => openTrackMenu({ anchor, track: { remote: item }, select, ...menu })}
      rowRef={rowRef}
      buttons={
        <>
          {track && <LikeButton track={track} />}
          {into && track ? (
            <AddToListButton title={title} onAdd={() => into.add(track)} />
          ) : into ? (
            <DownloadButton
              state={dl}
              onStart={dl.start}
              icon={<Plus className="size-5" />}
              label={t('playlist.addRecommended', { title })}
              doneLabel={t('track.addedTo', { name: into.name })}
            />
          ) : (
            !track && <DownloadButton state={dl} onStart={dl.start} />
          )}
        </>
      }
    />
  )
})

/** The "+" of a playlist's recommendation that is already in the catalog. */
export function AddToListButton({ title, onAdd }: { title: string; onAdd: () => void }) {
  const t = useT()
  const label = t('playlist.addRecommended', { title })
  return (
    <button type="button" onClick={onAdd} aria-label={label} title={label} className="focus-vis dl-btn">
      <Plus className="size-5" />
    </button>
  )
}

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
