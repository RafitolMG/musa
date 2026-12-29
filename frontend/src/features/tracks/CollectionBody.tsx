import { useMemo, type ReactNode } from 'react'
import { Radio, Shuffle } from 'lucide-react'
import { Link } from 'react-router-dom'
import type { ExternalCatalogItem, LibraryItem } from '@/shared/api/types'
import { toPreviewItem } from '@/features/catalog/lib'
import { usePlayerActions } from '@/features/player/AudioPlayerProvider'
import type { PlayContext } from '@/features/player/playContext'
import { useWithKept } from '@/features/player/previewKeep'
import { Selectable } from '@/features/select/Selectable'
import { useT } from '@/shared/i18n'
import { buttonClass, IconButton, PlayFab } from '@/shared/ui/Button'
import { Section } from '@/shared/ui/Section'
import { DownloadManyButton } from './DownloadManyButton'
import { useListPlay } from './play'
import { RemoteTrackRow, TrackList, TrackRow } from './TrackRow'

/** Play / shuffle / radio / "download the rest" — the action row every
 *  collection header shares. Plays the downloaded songs and then the rest as
 *  previews, as CollectionBody lists them, or `queue` when the page puts its
 *  own together. */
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
  const queue = useWithKept(useMemo(() => given ?? [...local, ...external.map(toPreviewItem)], [given, local, external]))
  const list = useListPlay(queue, ctx)
  return (
    <>
      <PlayFab
        size="xl"
        label={queue.some((q) => q.codec !== 'preview') ? t('common.play') : t('track.preview')}
        playing={list.isPlaying}
        onClick={() => (list.isCurrent ? player.togglePlay() : list.playAt(0))}
      />
      <IconButton label={t('common.shuffle')} size="lg" disabled={queue.length < 2} onClick={() => list.playAt(0, true)}>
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

/** Downloaded tracks first, then the ones still on YouTube Music: one queue,
 *  the latter as previews. */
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
  const queue = useMemo(() => [...local, ...external.map(toPreviewItem)], [local, external])
  const list = useListPlay(queue, ctx)
  return (
    <Selectable items={queue}>
      {local.length > 0 && (
        <TrackList>
          {local.map((it, i) => (
            <TrackRow
              key={`${it.video_id}/${it.codec}/${it.bitrate}`}
              track={it}
              index={i + 1}
              owned={owned?.(it)}
              subtitle={subtitle?.(it, i)}
              onPlay={() => list.playAt(i)}
            />
          ))}
        </TrackList>
      )}
      {external.length > 0 && (
        <Section title={externalTitle ?? t('search.onYtm')} note={externalNote ?? t('search.onYtmNote')} className={local.length ? 'mt-8' : ''}>
          <TrackList>
            {external.map((e, i) => (
              <RemoteTrackRow key={e.video_id} item={e} index={local.length + i + 1} own={own} onPlay={() => list.playAt(local.length + i)} />
            ))}
          </TrackList>
        </Section>
      )}
    </Selectable>
  )
}
