import { useCallback, useMemo, useState } from 'react'
import { useParams, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { Mic2 } from 'lucide-react'
import { api } from '@/shared/api/client'
import type { ArtistRelease, ArtistSong, LibraryItem } from '@/shared/api/types'
import { toPreviewItem } from '@/features/catalog/lib'
import { useOffline } from '@/features/offline/OfflineProvider'
import { useWithKept } from '@/features/player/previewKeep'
import { Selectable } from '@/features/select/Selectable'
import { CollectionActions } from '@/features/tracks/CollectionBody'
import { useArtistImage } from '@/features/tracks/artistImages'
import { ArtistCard } from '@/features/tracks/cards'
import { useLibrary } from '@/features/tracks/likes'
import { albumIdPath, splitArtists } from '@/features/tracks/links'
import { useCollectionPlayback, usePlayFrom } from '@/features/tracks/play'
import { RemoteTrackRow, TrackList, TrackRow } from '@/features/tracks/TrackRow'
import { catalogToLibrary, playlistRowToLibrary } from '@/shared/lib/libraryItem'
import { useT } from '@/shared/i18n'
import { Cover } from '@/shared/ui/Cover'
import { EntityHeader } from '@/shared/ui/EntityHeader'
import { CardGrid, MediaCard } from '@/shared/ui/MediaCard'
import { CardSkeletons, Chips, Notice, RowSkeletons, Section, Shelf } from '@/shared/ui/Section'
import { LoadError, RetryButton } from '@/shared/ui/LoadError'

const fold = (s: string | null | undefined) =>
  (s ?? '')
    .toLocaleLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()

/** Popular songs shown before "See more"; the server sends up to 10. */
const POPULAR = 5
/** Catalog songs shown before "See all". */
const CATALOG = 10

type Local = { item: LibraryItem; owned: boolean }
type Kind = 'albums' | 'singles'
type Row = ({ kind: 'local' } & Local) | { kind: 'remote'; item: ArtistSong }

/** /artists/:name[?id=<channel>]: the artist as YouTube Music has them (most
 *  played songs, releases, related artists) next to what the catalog has by
 *  them. Play queues the popular songs, downloaded or as previews, then the
 *  rest of the catalog; the player then keeps to the artist. */
export default function ArtistPage() {
  const t = useT()
  const { name = '' } = useParams()
  const [params] = useSearchParams()
  const channel = params.get('id')
  const key = fold(name)
  const playFrom = usePlayFrom()
  const lib = useLibrary()
  const off = useOffline()
  const [morePopular, setMorePopular] = useState(false)
  const [allCatalog, setAllCatalog] = useState(false)
  const [disc, setDisc] = useState<Kind>('albums')
  const [seeAll, setSeeAll] = useState<Record<Kind, boolean>>({ albums: false, singles: false })

  const page = useQuery({
    queryKey: ['artist', 'page', key, channel],
    queryFn: () => api.artistPage(name, channel),
    staleTime: 10 * 60_000,
  })
  const data = page.data
  // Not asked: there is no connection to ask with.
  const offline = page.fetchStatus === 'paused'
  const credits = useCallback((artist: string | null) => splitArtists(artist).some((a) => fold(a) === key), [key])

  const { popular, rest, queue: listed, missing } = useMemo(() => {
    const queue: LibraryItem[] = []
    const popular: Row[] = (data?.top ?? []).map((s) => {
      if (!s.db) {
        queue.push(toPreviewItem(s))
        return { kind: 'remote', item: s }
      }
      const item = catalogToLibrary(s.db)
      queue.push(item)
      return { kind: 'local', item, owned: !!s.db.is_owned }
    })
    // Without an answer from the server, the liked songs by them still play,
    // and so do the ones saved on the device; with no connection, only those.
    const saved = data || !(page.isError || offline) ? [] : off.downloadedTracks().map(playlistRowToLibrary).filter((it) => credits(it.artist))
    const liked = page.isError ? (lib.data?.items ?? []).filter((it) => credits(it.artist)) : []
    const likedIds = new Set(liked.map((it) => `${it.video_id}|${it.codec}|${it.bitrate}`))
    const rest: Local[] = data
      ? data.catalog.map((c) => ({ item: catalogToLibrary(c), owned: !!c.is_owned }))
      : [
          ...liked.map((item) => ({ item, owned: true })),
          ...saved.filter((it) => !likedIds.has(`${it.video_id}|${it.codec}|${it.bitrate}`)).map((item) => ({ item, owned: false })),
        ]
    queue.push(...rest.map((r) => r.item))
    const missing = (data?.top ?? []).filter((s) => !s.db)
    return { popular, rest, queue, missing }
  }, [data, page.isError, offline, lib.data, credits, off])

  const queue = useWithKept(listed)

  const title = data?.name ?? name
  const known = useArtistImage(name, page.isError)
  const image = data?.image ?? known
  const pb = useCollectionPlayback(queue)
  const ctx = { label: title, kind: 'artist', id: data?.id ?? undefined }
  const playAt = (at: number) => playFrom(queue, at, { ...ctx, to: pb.here })

  const ownedIds = useMemo(() => new Set((lib.data?.items ?? []).map((x) => x.video_id)), [lib.data])
  const locals = queue.filter((q) => q.codec !== 'preview')
  const likedCount = locals.filter((x) => ownedIds.has(x.video_id)).length
  const ytmFailed = page.isError || data?.ytm === 'failed'
  const releases: Record<Kind, ArtistRelease[]> = { albums: data?.albums ?? [], singles: data?.singles ?? [] }
  const kinds = (['albums', 'singles'] as const).filter((k) => releases[k].length > 0)
  const shelf = kinds.includes(disc) ? disc : kinds[0]
  // The shelf stops at about ten; the whole list is only asked for on "See all".
  const hasMore = !!(shelf && data?.id && data.more?.[shelf])
  const showAll = hasMore && seeAll[shelf!]
  const full = useQuery({
    queryKey: ['artistDiscography', data?.id, shelf],
    queryFn: () => api.artistDiscography(data!.id!, shelf!),
    enabled: showAll,
    staleTime: 60 * 60_000,
  })

  if (!page.isLoading && queue.length === 0 && kinds.length === 0) {
    // Nothing here because YouTube Music failed isn't "nothing by them".
    if (ytmFailed)
      return (
        <Notice icon={<Mic2 className="size-6" />} tone="error" title={t('common.loadError')} hint={t('search.ytmFailed')}>
          <RetryButton onRetry={() => void page.refetch()} />
        </Notice>
      )
    return <Notice icon={<Mic2 className="size-6" />} title={t('artist.notFound', { name: title })} hint={t('artist.notFoundHint')} />
  }

  const shownPopular = morePopular ? popular : popular.slice(0, POPULAR)
  const shownRest = allCatalog ? rest : rest.slice(0, CATALOG)
  const moreButton = 'focus-vis mt-2 px-2 font-pixel text-sm uppercase tracking-widest text-ink-lo transition hover:text-cool'
  const releaseCard = (a: ArtistRelease, inGrid: boolean) => (
    <MediaCard
      key={a.album_id}
      inGrid={inGrid}
      art={<Cover src={a.thumbnail} size="md" />}
      title={a.title ?? '—'}
      subtitle={[a.year, a.type === 'ep' ? t('artist.ep') : null].filter(Boolean).join(' · ') || undefined}
      to={albumIdPath(a.album_id)}
    />
  )
  return (
    <div>
      <EntityHeader
        round
        accent="hot"
        art={image ? <Cover src={image} size="lg" shape="round" eager /> : <div className="aspect-square rounded-full cover-placeholder" />}
        kicker={t('entity.artist')}
        title={title}
        meta={[
          locals.length ? t('common.tracks', { n: locals.length }) : null,
          likedCount ? t('artist.liked', { n: likedCount }) : null,
        ]}
        actions={
          queue.length > 0 && (
            <CollectionActions local={locals} external={missing} queue={queue} ctx={ctx} radioSeed={locals[0]?.video_id ?? queue[0]?.video_id} />
          )
        }
      />

      {(ytmFailed || data?.ytm === 'unknown') && (
        <div className="mb-8 flex flex-wrap items-center gap-3 text-sm text-ink-lo">
          <span>{t(ytmFailed ? 'search.ytmFailed' : 'artist.notOnYtm')}</span>
          {ytmFailed && <RetryButton onRetry={() => void page.refetch()} />}
        </div>
      )}

      {page.isLoading && <RowSkeletons count={POPULAR} />}

      <Selectable items={listed}>
        {popular.length > 0 && (
          <Section title={t('artist.popular')}>
            <TrackList>
              {shownPopular.map((r, i) =>
                r.kind === 'local' ? (
                  <TrackRow
                    key={`${r.item.video_id}/${r.item.codec}/${r.item.bitrate}`}
                    track={r.item}
                    index={i + 1}
                    owned={r.owned}
                    menu={{ hideArtist: title }}
                    onPlay={() => playAt(i)}
                  />
                ) : (
                  <RemoteTrackRow key={r.item.video_id} item={r.item} index={i + 1} menu={{ hideArtist: title }} onPlay={() => playAt(i)} />
                ),
              )}
            </TrackList>
            {popular.length > POPULAR && (
              <button type="button" onClick={() => setMorePopular((v) => !v)} className={moreButton}>
                {morePopular ? t('common.showLess') : t('common.showMore')}
              </button>
            )}
          </Section>
        )}

        {rest.length > 0 && (
          <Section title={t('artist.inCatalog')}>
            <TrackList>
              {shownRest.map((r, i) => (
                <TrackRow
                  key={`${r.item.video_id}/${r.item.codec}/${r.item.bitrate}`}
                  track={r.item}
                  index={i + 1}
                  owned={r.owned}
                  menu={{ hideArtist: title }}
                  onPlay={() => playAt(popular.length + i)}
                />
              ))}
            </TrackList>
            {rest.length > CATALOG && (
              <button type="button" onClick={() => setAllCatalog((v) => !v)} className={moreButton}>
                {allCatalog ? t('common.showLess') : t('explore.seeAll', { n: rest.length })}
              </button>
            )}
          </Section>
        )}
      </Selectable>

      {shelf && (
        <Section
          title={t('artist.discography')}
          action={
            hasMore && (
              <button
                type="button"
                aria-expanded={showAll}
                onClick={() => setSeeAll((s) => ({ ...s, [shelf]: !s[shelf] }))}
                className="focus-vis shrink-0 font-pixel text-sm uppercase tracking-widest text-ink-lo transition hover:text-cool"
              >
                {showAll ? t('common.showLess') : t('common.seeAll')}
              </button>
            )
          }
        >
          {kinds.length > 1 && (
            <Chips
              label={t('artist.discography')}
              value={shelf}
              onChange={setDisc}
              options={kinds.map((k) => ({ value: k, label: t(k === 'albums' ? 'artist.albums' : 'artist.singles') }))}
              className="mb-4"
            />
          )}
          {showAll && full.data ? (
            <CardGrid>{full.data.items.map((a) => releaseCard(a, true))}</CardGrid>
          ) : showAll && full.isPending ? (
            <CardGrid>
              <CardSkeletons count={12} grid />
            </CardGrid>
          ) : (
            <>
              {showAll && full.isError && <LoadError onRetry={() => void full.refetch()} className="mb-4" />}
              <Shelf>{releases[shelf].map((a) => releaseCard(a, false))}</Shelf>
            </>
          )}
        </Section>
      )}

      {(data?.related.length ?? 0) > 0 && (
        <Section title={t('artist.related')}>
          <Shelf>
            {data!.related.map((a) => (
              <ArtistCard key={a.id} name={a.name} image={a.image} id={a.id} />
            ))}
          </Shelf>
        </Section>
      )}
    </div>
  )
}
