import { useCallback, useMemo, useState } from 'react'
import { useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { Mic2 } from 'lucide-react'
import { api } from '@/shared/api/client'
import type { LibraryItem } from '@/shared/api/types'
import { CollectionActions } from '@/features/tracks/CollectionBody'
import { useLibrary } from '@/features/tracks/likes'
import { splitArtists } from '@/features/tracks/links'
import { useCollectionPlayback, usePlayFrom } from '@/features/tracks/play'
import { RemoteTrackRow, TrackList, TrackRow } from '@/features/tracks/TrackRow'
import { catalogToLibrary } from '@/shared/lib/libraryItem'
import { useT } from '@/shared/i18n'
import { Cover } from '@/shared/ui/Cover'
import { EntityHeader } from '@/shared/ui/EntityHeader'
import { MediaCard } from '@/shared/ui/MediaCard'
import { useArtistImage } from '@/features/tracks/artistImages'
import { CardSkeletons, Notice, RowSkeletons, Section, Shelf } from '@/shared/ui/Section'
import { RetryButton } from '@/shared/ui/LoadError'

const fold = (s: string | null | undefined) =>
  (s ?? '')
    .toLocaleLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()

/** Built on the client: the catalog's tracks credited to the artist, their
 *  YouTube Music results we don't have yet, and their albums. */
export default function ArtistPage() {
  const t = useT()
  const { name = '' } = useParams()
  const key = fold(name)
  const credits = useCallback((artist: string | null) => splitArtists(artist).some((a) => fold(a) === key), [key])
  const playFrom = usePlayFrom()
  const [expanded, setExpanded] = useState(false)

  const lib = useLibrary()
  const local = useQuery({
    queryKey: ['artist', 'local', key],
    queryFn: () => api.discover({ q: name, scope: 'local', limit: 100 }),
    staleTime: 60_000,
  })
  const external = useQuery({
    queryKey: ['artist', 'external', key],
    queryFn: () => api.discover({ q: name, scope: 'external', external_limit: 25 }),
    staleTime: 10 * 60_000,
  })
  const albums = useQuery({
    queryKey: ['artist', 'albums', key],
    queryFn: () => api.albumSearch(name, 12),
    staleTime: 10 * 60_000,
  })

  const ownedIds = useMemo(() => new Set((lib.data?.items ?? []).map((x) => x.video_id)), [lib.data])
  const tracks = useMemo<LibraryItem[]>(() => {
    const seen = new Set<string>()
    const out: LibraryItem[] = []
    // Library first: liked songs lead, the rest of the catalog follows.
    for (const it of lib.data?.items ?? []) if (credits(it.artist) && !seen.has(it.video_id)) (seen.add(it.video_id), out.push(it))
    for (const c of local.data?.db ?? []) if (credits(c.artist) && !seen.has(c.video_id)) (seen.add(c.video_id), out.push(catalogToLibrary(c)))
    return out
  }, [lib.data, local.data, credits])
  const have = useMemo(() => new Set(tracks.map((x) => x.video_id)), [tracks])
  const remote = useMemo(() => (external.data?.external ?? []).filter((e) => credits(e.artist) && !have.has(e.video_id)), [external.data, have, credits])
  const artistAlbums = useMemo(() => (albums.data?.albums ?? []).filter((a) => credits(a.artist)), [albums.data, credits])

  const pb = useCollectionPlayback(tracks)
  const loading = local.isLoading && lib.isLoading
  const art = useArtistImage(name)
  const ctx = { label: name, kind: 'artist' }
  const shown = expanded ? tracks : tracks.slice(0, 10)

  if (loading) return <RowSkeletons count={10} />
  if (tracks.length === 0 && !external.isLoading && !albums.isLoading && remote.length === 0 && artistAlbums.length === 0) {
    // Nothing here because YouTube Music failed isn't "nothing by them".
    if (external.isError || albums.isError)
      return (
        <Notice icon={<Mic2 className="size-6" />} tone="error" title={t('common.loadError')} hint={t('search.ytmFailed')}>
          <RetryButton
            onRetry={() => {
              if (external.isError) void external.refetch()
              if (albums.isError) void albums.refetch()
            }}
          />
        </Notice>
      )
    return <Notice icon={<Mic2 className="size-6" />} title={t('artist.notFound', { name })} hint={t('artist.notFoundHint')} />
  }

  const likedCount = tracks.filter((x) => ownedIds.has(x.video_id)).length
  return (
    <div>
      <EntityHeader
        round
        accent="hot"
        art={art ? <Cover src={art} size="lg" shape="round" eager /> : <div className="aspect-square rounded-full cover-placeholder" />}
        kicker={t('entity.artist')}
        title={name}
        meta={[
          tracks.length ? t('common.tracks', { n: tracks.length }) : null,
          likedCount ? t('artist.liked', { n: likedCount }) : null,
          remote.length ? <span className="text-cool">{t('entity.missing', { n: remote.length })}</span> : null,
        ]}
        actions={<CollectionActions local={tracks} external={remote} ctx={ctx} radioSeed={tracks[0]?.video_id ?? remote[0]?.video_id} />}
      />

      {tracks.length > 0 && (
        <Section title={t('artist.popular')}>
          <TrackList>
            {shown.map((it, i) => (
              <TrackRow
                key={`${it.video_id}/${it.codec}/${it.bitrate}`}
                track={it}
                index={i + 1}
                owned={ownedIds.has(it.video_id)}
                menu={{ hideArtist: name }}
                onPlay={() => playFrom(tracks, i, { ...ctx, to: pb.here })}
              />
            ))}
          </TrackList>
          {tracks.length > 10 && (
            <button type="button" onClick={() => setExpanded((v) => !v)} className="focus-vis mt-2 px-2 font-pixel text-sm uppercase tracking-widest text-ink-lo transition hover:text-cool">
              {expanded ? t('common.showLess') : t('explore.seeAll', { n: tracks.length })}
            </button>
          )}
        </Section>
      )}

      {(albums.isLoading || artistAlbums.length > 0) && (
        <Section title={t('artist.albums')}>
          <Shelf>
            {albums.isLoading ? (
              <CardSkeletons />
            ) : (
              artistAlbums.map((a) => (
                <MediaCard
                  key={a.album_id}
                  art={<Cover src={a.thumbnail} size="md" />}
                  title={a.title ?? '—'}
                  subtitle={t('common.tracks', { n: a.track_count })}
                  to={`/albums/${encodeURIComponent(a.album_id)}`}
                />
              ))
            )}
          </Shelf>
        </Section>
      )}

      {external.isError && <p className="mb-8 text-sm text-ink-lo">{t('search.ytmFailed')}</p>}
      {(external.isLoading || remote.length > 0) && (
        <Section title={t('artist.more')} note={external.isLoading ? t('search.searchingYtm') : t('search.onYtmNote')}>
          {external.isLoading ? (
            <RowSkeletons count={4} />
          ) : (
            <TrackList>
              {remote.map((e) => (
                <RemoteTrackRow key={e.video_id} item={e} menu={{ hideArtist: name }} />
              ))}
            </TrackList>
          )}
        </Section>
      )}
    </div>
  )
}
