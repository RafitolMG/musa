import { memo, useRef } from 'react'
import { useNavigate } from 'react-router-dom'
import { Check, CloudDownload, Heart, ListMusic, LoaderCircle } from 'lucide-react'
import type { CatalogAccent, DailyMix, ExploreCard, ExternalCatalogItem, LibraryItem } from '@/shared/api/types'
import { usePlayerActions } from '@/features/player/AudioPlayerProvider'
import { usePreviewPlayback, useTrackPlayback } from '@/features/player/nowPlayingStore'
import { useKeptTrack } from '@/features/player/previewKeep'
import { usePreviewWarm } from '@/features/player/previewWarm'
import { mixText, toPreviewItem } from '@/features/catalog/lib'
import { explorePath, exploreTitle } from '@/features/explore/lib'
import { useExternalDownload } from '@/features/catalog/useExternalDownload'
import { useT } from '@/shared/i18n'
import { Cover, CoverCollage } from '@/shared/ui/Cover'
import { PlaylistArt } from '@/features/playlists/PlaylistArt'
import { MediaCard } from '@/shared/ui/MediaCard'
import { openTrackMenu } from './TrackMenu'
import { useArtistImage } from './artistImages'
import { artistPath } from './links'

/** A downloaded song as a shelf card: tapping plays it within `onPlay`'s list. */
export const TrackCard = memo(function TrackCard({ track, onPlay, subtitle }: { track: LibraryItem; onPlay: () => void; subtitle?: string }) {
  const t = useT()
  const player = usePlayerActions()
  const { isCurrent, isPlaying } = useTrackPlayback(track.video_id, track.codec, track.bitrate)
  return (
    <MediaCard
      art={<Cover src={track.thumbnail_url} size="md" />}
      title={track.title ?? track.video_id}
      subtitle={subtitle ?? track.artist ?? t('common.unknownArtist')}
      onOpen={() => (isCurrent ? player.togglePlay() : onPlay())}
      onPlay={() => (isCurrent ? player.togglePlay() : onPlay())}
      playing={isCurrent && isPlaying}
      playLabel={`${t('common.play')}: ${track.title ?? track.video_id}`}
      onContextMenu={(e) => {
        e.preventDefault()
        openTrackMenu({ anchor: { x: e.clientX, y: e.clientY }, track: { local: track } })
      }}
    />
  )
})

/** A YouTube Music suggestion: tap to preview (within `onPlay`'s list when
 *  given), the corner button downloads it. Once in the catalog, a TrackCard. */
export const RemoteTrackCard = memo(function RemoteTrackCard({
  item,
  own,
  onPlay,
}: {
  item: ExternalCatalogItem
  own?: boolean
  onPlay?: () => void
}) {
  const t = useT()
  const player = usePlayerActions()
  const dl = useExternalDownload(item, { own })
  const kept = useKeptTrack(item.video_id)
  const { isCurrent, isPlaying } = usePreviewPlayback(item.video_id)
  const cardRef = useRef<HTMLDivElement>(null)
  usePreviewWarm(cardRef, kept ? '' : item.video_id)
  const title = kept?.title ?? item.title ?? item.video_id
  const play = () => (isCurrent ? player.togglePlay() : onPlay ? onPlay() : player.play([toPreviewItem(item)]))
  return (
    <div ref={cardRef}>
      <MediaCard
        art={<Cover src={item.thumbnail_url} size="md" />}
        title={title}
        subtitle={kept?.artist ?? item.artist ?? t('common.unknownArtist')}
        onOpen={play}
        onPlay={play}
        playing={isCurrent && isPlaying}
        playLabel={`${t(kept ? 'common.play' : 'track.preview')}: ${title}`}
        onContextMenu={(e) => {
          e.preventDefault()
          openTrackMenu({ anchor: { x: e.clientX, y: e.clientY }, track: { remote: item } })
        }}
        corner={
          !kept && (
            <button
              type="button"
              onClick={dl.start}
              disabled={dl.isPending || dl.isDone}
              aria-label={`${dl.isDone ? t('track.downloaded') : t('track.download')}: ${title}`}
              title={dl.isDone ? t('track.downloaded') : t('track.download')}
              className="focus-vis absolute left-2 top-2 size-8 rounded-sm inline-flex items-center justify-center bg-page/80 text-cool border border-cool/40 backdrop-blur-sm hover:bg-page disabled:opacity-100"
            >
              {dl.isDone ? (
                <Check className="size-4" />
              ) : dl.isPending ? (
                <span className="font-pixel text-sm tabular-nums">{dl.pct > 0 ? Math.round(dl.pct) : <LoaderCircle className="size-4 animate-spin" />}</span>
              ) : (
                <CloudDownload className="size-4" />
              )}
            </button>
          )
        }
      />
    </div>
  )
})

export const MixCard = memo(function MixCard({ mix, onPlay, inGrid }: { mix: DailyMix; onPlay: () => void; inGrid?: boolean }) {
  const t = useT()
  const { title, subtitle } = mixText(mix, t)
  return (
    <MediaCard
      art={
        <div className="relative">
          <CoverCollage urls={mix.cover_urls.length ? mix.cover_urls : mix.tracks.map((x) => x.thumbnail_url)} size="md" />
          <div className={`mix-eq ${EQ_COLOR[mix.accent]}`} aria-hidden>
            {eqHeights(mix.id).map((h, i) => (
              <i key={i} style={{ height: h }} />
            ))}
          </div>
          {/* Above the equalizer and clear of the play button, which sits over
              the bottom-right corner. */}
          <span className="absolute left-2 right-16 bottom-6 line-clamp-2 font-pixel text-lg uppercase leading-none tracking-widest text-ink-hi [text-shadow:0_1px_6px_rgba(0,0,0,0.9)]">
            {title}
          </span>
        </div>
      }
      title={title}
      subtitle={subtitle}
      to={`/mixes/${encodeURIComponent(mix.id)}`}
      onPlay={onPlay}
      playLabel={`${t('common.play')}: ${title}`}
      inGrid={inGrid}
    />
  )
})

const ACCENTS: CatalogAccent[] = ['hot', 'cool', 'violet']

/** One of the user's genres: their own covers, an accent bar and the mix
 *  card's readout, and who they listen to in it. */
export function GenreCard({ card, index, inGrid }: { card: ExploreCard; index: number; inGrid?: boolean }) {
  const t = useT()
  const title = exploreTitle(card)
  return (
    <MediaCard
      art={
        <div className="relative">
          <CoverCollage urls={card.covers} size="md" />
          <div className={`absolute inset-x-0 bottom-0 h-1 ${ACCENT_BAR[ACCENTS[index % ACCENTS.length]]}`} />
          <span className="absolute inset-x-2 bottom-2.5 truncate font-pixel text-lg uppercase tracking-widest text-ink-hi [text-shadow:0_1px_6px_rgba(0,0,0,0.9)]">
            {title}
          </span>
        </div>
      }
      title={card.artists.join(', ') || title}
      subtitle={t('explore.mine', { n: card.mine })}
      to={explorePath(card.slug)}
      inGrid={inGrid}
    />
  )
}

// A card's accent is its own colour: 'hot' stays magenta whatever the voice.
const ACCENT_BAR: Record<CatalogAccent, string> = {
  hot: 'bg-magenta shadow-[var(--shadow-glow-magenta)]',
  cool: 'bg-cool shadow-[var(--shadow-glow-cool)]',
  violet: 'bg-violet shadow-[var(--shadow-glow-violet)]',
}

const EQ_COLOR: Record<CatalogAccent, string> = {
  hot: 'text-magenta',
  cool: 'text-cool',
  violet: 'text-violet',
}

/** Fourteen bar heights, 5 to 16px, picked from the mix id: the same mix
 *  always shows the same shape. */
function eqHeights(id: string): number[] {
  let s = 2166136261
  for (let i = 0; i < id.length; i++) s = Math.imul(s ^ id.charCodeAt(i), 16777619)
  return Array.from({ length: 14 }, () => {
    s ^= s << 13
    s ^= s >>> 17
    s ^= s << 5
    return 5 + ((s >>> 0) % 12)
  })
}

/** `image` and `id` when the photo and the YouTube Music channel are known
 *  already (a related artist): no lookup by name, and the page opens on them. */
export function ArtistCard({
  name,
  subtitle,
  inGrid,
  image,
  id,
}: {
  name: string
  subtitle?: string
  inGrid?: boolean
  image?: string | null
  id?: string
}) {
  const known = useArtistImage(name, image === undefined)
  const art = image ?? known
  return (
    <MediaCard
      round
      inGrid={inGrid}
      art={
        art ? (
          <Cover src={art} size="md" shape="round" />
        ) : (
          <div className="aspect-square rounded-full cover-placeholder flex items-center justify-center font-display text-4xl text-ink-hi/90">
            {name.slice(0, 1).toUpperCase()}
          </div>
        )
      }
      title={name}
      subtitle={subtitle}
      to={id ? `${artistPath(name)}?id=${encodeURIComponent(id)}` : artistPath(name)}
    />
  )
}

/** Compact tile for the home quick-access grid (liked, playlists, mixes). */
export function QuickTile({
  label,
  art,
  covers,
  to,
  liked,
  onPlay,
}: {
  label: string
  art?: string | null
  /** Collage covers, used when there's no `art`. */
  covers?: readonly string[]
  to: string
  liked?: boolean
  onPlay?: () => void
}) {
  const navigate = useNavigate()
  const t = useT()
  return (
    <div className="quick-tile group/tile">
      <button type="button" className="focus-vis flex min-w-0 flex-1 items-center gap-3 text-left" onClick={() => navigate(to)}>
        {liked ? (
          <span className="liked-tile size-12 sm:size-14 shrink-0 inline-flex items-center justify-center">
            <Heart className="size-5 fill-current" />
          </span>
        ) : (
          <PlaylistArt
            cover={art}
            covers={covers}
            size="sm"
            className="size-12 sm:size-14 shrink-0 !rounded-none"
            fallback={
              <span className="size-12 sm:size-14 shrink-0 cover-placeholder inline-flex items-center justify-center text-ink-hi/80">
                <ListMusic className="size-5" />
              </span>
            }
          />
        )}
        <span className="min-w-0 flex-1 line-clamp-2 break-words pr-2 text-[13px] leading-tight sm:text-sm font-bold text-ink-hi">{label}</span>
      </button>
      {onPlay && (
        <button
          type="button"
          onClick={onPlay}
          aria-label={`${t('common.play')}: ${label}`}
          className="play-fab focus-vis mr-2 hidden size-9 shrink-0 items-center justify-center rounded-full text-page opacity-0 transition group-hover/tile:opacity-100 focus-visible:opacity-100 md:inline-flex"
        >
          <svg viewBox="0 0 24 24" className="size-4 fill-current translate-x-[1px]"><path d="M7 4v16l13-8z" /></svg>
        </button>
      )}
    </div>
  )
}
