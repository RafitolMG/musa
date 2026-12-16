import type { ReactNode } from 'react'
import { Radio, Shuffle } from 'lucide-react'
import { Link } from 'react-router-dom'
import type { ExternalCatalogItem, LibraryItem } from '@/shared/api/types'
import { toPreviewItem } from '@/features/catalog/lib'
import { usePlayerActions } from '@/features/player/AudioPlayerProvider'
import type { PlayContext } from '@/features/player/playContext'
import { useT } from '@/shared/i18n'
import { buttonClass, IconButton, PlayFab } from '@/shared/ui/Button'
import { Section } from '@/shared/ui/Section'
import { DownloadManyButton } from './DownloadManyButton'
import { useCollectionPlayback, usePlayFrom } from './play'
import { RemoteTrackRow, TrackList, TrackRow } from './TrackRow'

/** Play / shuffle / radio / "download the rest" — the action row every
 *  collection header shares. Plays previews when nothing is downloaded, or
 *  `queue` when the page puts its own together. */
export function CollectionActions({
  local,
  external,
  ctx,
  own,
  radioSeed,
  extra,
  queue: given,
}: {
  local: LibraryItem[]
  external: ExternalCatalogItem[]
  ctx: Omit<PlayContext, 'to'>
  own?: boolean
  radioSeed?: string
  extra?: ReactNode
  queue?: LibraryItem[]
}) {
  const t = useT()
  const player = usePlayerActions()
  const playFrom = usePlayFrom()
  const queue = given ?? (local.length ? local : external.map(toPreviewItem))
  const pb = useCollectionPlayback(queue)
  const full = { ...ctx, to: pb.here }
  return (
    <>
      <PlayFab
        size="xl"
        label={queue.some((q) => q.codec !== 'preview') ? t('common.play') : t('track.preview')}
        playing={pb.isPlaying}
        onClick={() => (pb.isCurrent ? player.togglePlay() : playFrom(queue, 0, full))}
      />
      <IconButton label={t('common.shuffle')} size="lg" disabled={queue.length < 2} onClick={() => playFrom(queue, 0, full, true)}>
        <Shuffle className="size-6" />
      </IconButton>
      {radioSeed && (
        <Link to={`/radio/${encodeURIComponent(radioSeed)}`} className={buttonClass('ghost', 'md')} title={t('artist.radio')}>
          <Radio className="size-5" />
          <span className="hidden sm:inline">{t('entity.radio')}</span>
        </Link>
      )}
      {extra}
      <DownloadManyButton items={external} own={own} />
    </>
  )
}

/** Downloaded tracks first (they play), then the ones still on YouTube Music. */
export function CollectionBody({
  local,
  external,
  ctx,
  own,
  externalTitle,
  externalNote,
  owned,
  subtitle,
}: {
  local: LibraryItem[]
  external: ExternalCatalogItem[]
  ctx: Omit<PlayContext, 'to'>
  own?: boolean
  externalTitle?: string
  externalNote?: string
  owned?: (item: LibraryItem) => boolean | undefined
  subtitle?: (item: LibraryItem, index: number) => ReactNode
}) {
  const t = useT()
  const playFrom = usePlayFrom()
  const pb = useCollectionPlayback(local)
  return (
    <>
      {local.length > 0 && (
        <TrackList>
          {local.map((it, i) => (
            <TrackRow
              key={`${it.video_id}/${it.codec}/${it.bitrate}`}
              track={it}
              index={i + 1}
              owned={owned?.(it)}
              subtitle={subtitle?.(it, i)}
              onPlay={() => playFrom(local, i, { ...ctx, to: pb.here })}
            />
          ))}
        </TrackList>
      )}
      {external.length > 0 && (
        <Section title={externalTitle ?? t('search.onYtm')} note={externalNote ?? t('search.onYtmNote')} className={local.length ? 'mt-8' : ''}>
          <TrackList>
            {external.map((e, i) => (
              <RemoteTrackRow key={e.video_id} item={e} index={local.length + i + 1} own={own} />
            ))}
          </TrackList>
        </Section>
      )}
    </>
  )
}
