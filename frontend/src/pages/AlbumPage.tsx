import { Fragment, useMemo } from 'react'
import { Link, useParams, useSearchParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { AlertTriangle, Disc3, RotateCcw, Shuffle } from 'lucide-react'
import { ApiError, api } from '@/shared/api/client'
import { errorText } from '@/shared/api/errorText'
import type { AlbumDetailResponse, CatalogItem, ExternalCatalogItem, LibraryItem } from '@/shared/api/types'
import { albumKey, normalizeTitle } from '@/features/albums/libraryAlbums'
import { OfflineDownloadButton } from '@/features/offline/OfflineDownloadButton'
import { usePlayerActions } from '@/features/player/AudioPlayerProvider'
import { DownloadManyButton } from '@/features/tracks/DownloadManyButton'
import { useLibrary } from '@/features/tracks/likes'
import { artistPath, splitArtists } from '@/features/tracks/links'
import { useCollectionPlayback, useDurationText, usePlayFrom } from '@/features/tracks/play'
import { toPreviewItem } from '@/features/catalog/lib'
import { RemoteTrackRow, TrackList, TrackRow } from '@/features/tracks/TrackRow'
import { catalogToLibrary, libraryToPlaylistRow } from '@/shared/lib/libraryItem'
import { useT } from '@/shared/i18n'
import { Button, IconButton, PlayFab } from '@/shared/ui/Button'
import { Cover } from '@/shared/ui/Cover'
import { EntityHeader } from '@/shared/ui/EntityHeader'
import { Notice, RowSkeletons, Section, Skeleton } from '@/shared/ui/Section'

type Row =
  | { kind: 'local'; item: LibraryItem; owned: boolean; n: number }
  | { kind: 'remote'; item: ExternalCatalogItem; n: number }

/** /albums/:id (a YouTube Music album) and /albums/find?title=&artist= (an
 *  album grouped from the library, matched to its YTM edition). Both end up
 *  as one tracklist: what plays now, what you own under another id, and what
 *  is still to download. */
export default function AlbumPage() {
  const { id } = useParams()
  const [params] = useSearchParams()
  const findTitle = params.get('title') ?? ''
  const findArtist = params.get('artist')
  const lib = useLibrary()

  const detail = useQuery({
    queryKey: id ? ['album', id] : ['album', 'resolve', albumKey(findTitle), findArtist],
    queryFn: () => (id ? api.album(id) : api.albumResolve(findTitle, findArtist)),
    staleTime: 30 * 60_000,
    // A 404 is an answer; a 5xx is YouTube Music being flaky. Retry only that.
    retry: (count, e) => count < 2 && e instanceof ApiError && e.status >= 500,
    enabled: !!id || !!findTitle,
  })

  const title = detail.data?.album.title ?? findTitle
  const owned = useMemo(() => {
    const k = albumKey(title || findTitle)
    const ids = new Set(detail.data?.tracks.map((x) => x.video_id) ?? [])
    return (lib.data?.items ?? []).filter((x) => (x.album && albumKey(x.album) === k) || ids.has(x.video_id))
  }, [lib.data, title, findTitle, detail.data])

  return <AlbumView detail={detail.data} loading={detail.isLoading} error={detail.error} owned={owned} byId={!!id} fallbackTitle={findTitle} fallbackArtist={findArtist} onRetry={() => detail.refetch()} />
}

function AlbumView({
  detail,
  loading,
  error,
  owned,
  byId,
  fallbackTitle,
  fallbackArtist,
  onRetry,
}: {
  detail: AlbumDetailResponse | undefined
  loading: boolean
  error: Error | null
  owned: LibraryItem[]
  byId: boolean
  fallbackTitle: string
  fallbackArtist: string | null
  onRetry: () => void
}) {
  const t = useT()
  const player = usePlayerActions()
  const playFrom = usePlayFrom()
  const duration = useDurationText()

  const remote = useMemo(() => detail?.tracks ?? [], [detail])
  const dbById = useMemo(() => new Map<string, CatalogItem>((detail?.db ?? []).map((d) => [d.video_id, d])), [detail])
  const ownedByTitle = useMemo(() => {
    const m = new Map<string, LibraryItem>()
    for (const o of owned) {
      const k = normalizeTitle(o.title)
      if (k && !m.has(k)) m.set(k, o)
    }
    return m
  }, [owned])
  // A track ripped from plain YouTube has another id than its YTM twin; fall
  // back to the normalised title so it isn't offered for download again.
  const ownedMatch = (x: ExternalCatalogItem) => owned.find((o) => o.video_id === x.video_id) ?? ownedByTitle.get(normalizeTitle(x.title))

  // A library album matched by title is trusted only if at least one owned
  // track is on that edition; a bare title search can land on a karaoke copy.
  const matched = remote.filter((x) => ownedMatch(x) || dbById.has(x.video_id)).length
  const confident = remote.length > 0 && (byId || matched >= 1)

  const { rows, stray, missing, playable } = useMemo(() => {
    if (!confident) {
      const rows: Row[] = owned.map((item, i) => ({ kind: 'local', item, owned: true, n: i + 1 }))
      return { rows, stray: [] as LibraryItem[], missing: [] as ExternalCatalogItem[], playable: owned }
    }
    const used = new Set<string>()
    const rows: Row[] = remote.map((x, i) => {
      const hit = dbById.get(x.video_id)
      if (hit) {
        const item = catalogToLibrary(hit)
        used.add(`${item.video_id}/${item.codec}/${item.bitrate}`)
        return { kind: 'local', item, owned: !!hit.is_owned, n: i + 1 }
      }
      const mine = ownedMatch(x)
      if (mine) {
        used.add(`${mine.video_id}/${mine.codec}/${mine.bitrate}`)
        return { kind: 'local', item: mine, owned: true, n: i + 1 }
      }
      return { kind: 'remote', item: x, n: i + 1 }
    })
    const stray = owned.filter((o) => !used.has(`${o.video_id}/${o.codec}/${o.bitrate}`))
    const missing = rows.flatMap((r) => (r.kind === 'remote' ? [r.item] : []))
    const playable = [...rows.flatMap((r) => (r.kind === 'local' ? [r.item] : [])), ...stray]
    return { rows, stray, missing, playable }
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [confident, remote, dbById, owned, ownedByTitle])

  const album = detail?.album
  const title = album?.title ?? fallbackTitle
  const artist = album?.artist ?? fallbackArtist ?? owned[0]?.album_artist ?? owned[0]?.artist ?? null
  const cover = album?.thumbnail ?? owned[0]?.thumbnail_url ?? null
  const year = owned.find((o) => o.release_year)?.release_year
  // Nothing downloaded yet: Play previews the YouTube Music tracklist.
  const queue = useMemo(() => (playable.length ? playable : missing.map(toPreviewItem)), [playable, missing])
  const pb = useCollectionPlayback(queue)
  const ctx = { label: title, to: pb.here, kind: 'album' }
  // The same from the first render on: /albums/find goes by its URL, since the
  // edition it finds can be titled otherwise. The artist too, as titles repeat.
  const offlineKey = byId
    ? `album:${albumKey(title)}|${albumKey(album?.artist ?? '')}`
    : `album:${albumKey(fallbackTitle)}|${albumKey(fallbackArtist ?? '')}`

  if (loading && owned.length === 0)
    return (
      <>
        <div className="mb-6 flex flex-col items-center gap-5 md:flex-row md:items-end">
          <Skeleton className="size-48 md:size-56 rounded-md" />
          <div className="w-full max-w-md space-y-3">
            <Skeleton className="h-4 w-20 rounded-sm" />
            <Skeleton className="h-12 w-full rounded-sm" />
            <Skeleton className="h-4 w-1/2 rounded-sm" />
          </div>
        </div>
        <RowSkeletons count={10} />
      </>
    )

  if (!loading && !detail && owned.length === 0)
    return <Notice tone="error" icon={<Disc3 className="size-6" />} title={t('common.notFound')} hint={error && !(error instanceof ApiError && error.status === 404) ? errorText(error) : undefined} />

  const artists = splitArtists(artist)
  return (
    <div>
      <EntityHeader
        accent="violet"
        art={<Cover src={cover} size="lg" eager />}
        kicker={t('entity.album')}
        title={title}
        meta={[
          artists.length ? (
            <span className="font-semibold text-ink-hi">
              {artists.map((a, i) => (
                <Fragment key={a}>
                  {i > 0 && ', '}
                  <Link to={artistPath(a)} className="hover:underline">
                    {a}
                  </Link>
                </Fragment>
              ))}
            </span>
          ) : null,
          year ? String(year) : null,
          confident ? t('entity.ofTotal', { have: remote.length - missing.length, total: remote.length }) : t('common.tracks', { n: owned.length }),
          duration(playable.map((p) => p.duration_sec)),
          missing.length > 0 ? <span className="text-cool">{t('entity.missing', { n: missing.length })}</span> : null,
        ]}
        actions={
          <>
            <PlayFab
              size="xl"
              label={playable.length ? t('common.play') : t('track.preview')}
              playing={pb.isPlaying}
              onClick={() => (pb.isCurrent ? player.togglePlay() : playFrom(queue, 0, ctx))}
            />
            <IconButton label={t('common.shuffle')} size="lg" disabled={queue.length < 2} onClick={() => playFrom(queue, 0, ctx, true)}>
              <Shuffle className="size-6" />
            </IconButton>
            <OfflineDownloadButton id={offlineKey} name={title} tracks={playable.map((p, i) => libraryToPlaylistRow(p, i))} />
            <DownloadManyButton items={missing} label={owned.length > 0 ? t('entity.downloadMissing', { n: missing.length }) : undefined} />
          </>
        }
      />

      {loading && <p className="mb-3 text-sm text-ink-lo">{t('album.finding')}</p>}
      {!loading && !confident && (
        <div className="mb-4 flex flex-wrap items-center gap-3 rounded-md border border-sun/30 bg-sun/5 px-3 py-2.5">
          <AlertTriangle className="size-5 shrink-0 text-sun" />
          <p className="min-w-0 flex-1 text-sm text-ink-mid">
            {error instanceof ApiError && error.status >= 500
              ? t('album.ytmDown')
              : detail?.album.title
                ? t('album.otherEdition', { found: detail.album.title, n: owned.length })
                : t('album.notOnYtm', { n: owned.length })}
          </p>
          <Button size="sm" icon={<RotateCcw className="size-4" />} onClick={onRetry}>
            {t('common.retry')}
          </Button>
        </div>
      )}

      <TrackList>
        {rows.map((r) =>
          r.kind === 'local' ? (
            <TrackRow
              key={`${r.n}/${r.item.video_id}`}
              track={r.item}
              index={r.n}
              owned={r.owned}
              showAlbum={false}
              menu={{ hideAlbum: true }}
              onPlay={() => playFrom(playable, Math.max(0, playable.indexOf(r.item)), ctx)}
            />
          ) : (
            <RemoteTrackRow key={`${r.n}/${r.item.video_id}`} item={r.item} index={r.n} menu={{ hideAlbum: true }} />
          ),
        )}
      </TrackList>

      {stray.length > 0 && (
        <Section title={t('album.alsoOwned')} note={t('album.alsoOwnedNote')} className="mt-8">
          <TrackList>
            {stray.map((s) => (
              <TrackRow key={s.video_id} track={s} owned showAlbum={false} onPlay={() => playFrom(playable, playable.indexOf(s), ctx)} />
            ))}
          </TrackList>
        </Section>
      )}
    </div>
  )
}
