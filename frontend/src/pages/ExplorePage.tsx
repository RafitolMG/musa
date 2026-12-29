import { useMemo, useState, type ReactNode } from 'react'
import { useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { Compass, Shuffle } from 'lucide-react'
import { ApiError, api } from '@/shared/api/client'
import type { ExploreDetail, ExploreTrack, LibraryItem } from '@/shared/api/types'
import { toPreviewItem } from '@/features/catalog/lib'
import { exploreTitle, ytmPlaylistPath } from '@/features/explore/lib'
import { usePlayerActions } from '@/features/player/AudioPlayerProvider'
import { useListPlay } from '@/features/tracks/play'
import { Selectable } from '@/features/select/Selectable'
import { RemoteTrackRow, TrackList, TrackRow } from '@/features/tracks/TrackRow'
import { catalogToLibrary } from '@/shared/lib/libraryItem'
import { useT } from '@/shared/i18n'
import { IconButton, PlayFab } from '@/shared/ui/Button'
import { Cover, CoverCollage } from '@/shared/ui/Cover'
import { EntityHeader } from '@/shared/ui/EntityHeader'
import { MediaCard } from '@/shared/ui/MediaCard'
import { LoadFailed } from '@/shared/ui/LoadError'
import { Notice, RowSkeletons, Section, Shelf, Skeleton } from '@/shared/ui/Section'

const FOLDED = 8

/** A YouTube Music genre or mood: the user's tracks in it, what is popular
 *  now, YT Music's playlists and albums. */
export default function ExplorePage() {
  const { slug = '' } = useParams()
  const q = useQuery({
    queryKey: ['explore', slug],
    queryFn: () => api.exploreCategory(slug),
    staleTime: 10 * 60_000,
    retry: (count, e) => count < 2 && e instanceof ApiError && e.status >= 500,
  })
  if (q.isLoading)
    return (
      <>
        <div className="mb-6 flex flex-col items-center gap-5 md:flex-row md:items-end">
          <Skeleton className="size-48 md:size-56 rounded-md" />
          <div className="w-full max-w-md space-y-3">
            <Skeleton className="h-4 w-20 rounded-sm" />
            <Skeleton className="h-12 w-full rounded-sm" />
          </div>
        </div>
        <RowSkeletons count={8} />
      </>
    )
  if (q.isError || !q.data) return <LoadFailed error={q.error} icon={<Compass className="size-6" />} onRetry={() => void q.refetch()} />
  return <ExploreView detail={q.data} />
}

function asItem(s: ExploreTrack): LibraryItem {
  return s.catalog ? catalogToLibrary(s.catalog) : toPreviewItem(s)
}

function ExploreView({ detail }: { detail: ExploreDetail }) {
  const t = useT()
  const player = usePlayerActions()
  const { category, library_total, songs, shelves, albums } = detail
  const title = exploreTitle(category)
  const lib = useMemo(() => detail.library.map(catalogToLibrary), [detail.library])
  const now = useMemo(() => songs.map(asItem), [songs])
  const both = useMemo(() => [...lib, ...now], [lib, now])
  const ctx = { label: title, kind: category.kind }
  const libList = useListPlay(lib, ctx)
  const nowList = useListPlay(now, ctx)
  // Play plays your songs in it, or with none of them what is popular now.
  const queue = lib.length ? lib : now
  const header = lib.length ? libList : nowList

  const covers = useMemo(() => {
    const mine: string[] = []
    const artists = new Set<string>()
    for (const x of lib) {
      if (!x.thumbnail_url || artists.has(x.artist ?? '')) continue
      artists.add(x.artist ?? '')
      mine.push(x.thumbnail_url)
    }
    if (mine.length >= 4) return mine
    return [...albums.map((a) => a.thumbnail_url), ...shelves.flatMap((s) => s.playlists.map((p) => p.thumbnail_url)), ...songs.map((s) => s.thumbnail_url)]
  }, [lib, albums, shelves, songs])

  const empty = lib.length === 0 && songs.length === 0 && shelves.length === 0 && albums.length === 0
  return (
    <div>
      <EntityHeader
        accent={category.kind === 'mood' ? 'cool' : 'violet'}
        art={<CoverCollage urls={covers.slice(0, 4)} size="lg" />}
        kicker={t(category.kind === 'mood' ? 'entity.mood' : 'entity.genre')}
        title={title}
        meta={[library_total > 0 ? t('explore.mine', { n: library_total }) : null]}
        actions={
          queue.length > 0 ? (
            <>
              <PlayFab
                size="xl"
                label={lib.length ? t('common.play') : t('track.preview')}
                playing={header.isPlaying}
                onClick={() => (header.isCurrent ? player.togglePlay() : header.playAt(0))}
              />
              <IconButton label={t('common.shuffle')} size="lg" disabled={queue.length < 2} onClick={() => header.playAt(0, true)}>
                <Shuffle className="size-6" />
              </IconButton>
            </>
          ) : undefined
        }
      />

      {empty && <Notice title={t('explore.empty')} />}

      <Selectable items={both}>
        {lib.length > 0 && (
          <Folded title={t('explore.fromLibrary')} total={library_total} shown={lib.length}>
            {(open) => (
              <TrackList>
                {(open ? lib : lib.slice(0, FOLDED)).map((it, i) => (
                  <TrackRow key={it.video_id} track={it} owned onPlay={() => libList.playAt(i)} />
                ))}
              </TrackList>
            )}
          </Folded>
        )}

        {songs.length > 0 && (
          <Folded title={t('explore.now')} note={t('explore.nowNote')} total={songs.length} shown={songs.length}>
            {(open) => (
              <TrackList>
                {(open ? songs : songs.slice(0, FOLDED)).map((s, i) =>
                  s.catalog ? (
                    <TrackRow key={s.video_id} track={now[i]} index={i + 1} owned={!!s.catalog.is_owned} onPlay={() => nowList.playAt(i)} />
                  ) : (
                    <RemoteTrackRow key={s.video_id} item={s} index={i + 1} onPlay={() => nowList.playAt(i)} />
                  ),
                )}
              </TrackList>
            )}
          </Folded>
        )}
      </Selectable>

      {shelves.map((sh, i) => (
        <Section key={`${i}/${sh.title}`} title={category.kind === 'genre' && i === 0 ? t('explore.playlists') : sh.title}>
          <Shelf>
            {sh.playlists.map((p) => (
              <MediaCard key={p.id} art={<Cover src={p.thumbnail_url} size="md" />} title={p.title} subtitle={p.subtitle || undefined} to={ytmPlaylistPath(p.id)} />
            ))}
          </Shelf>
        </Section>
      ))}

      {albums.length > 0 && (
        <Section title={t('explore.albums')}>
          <Shelf>
            {albums.map((a) => (
              <MediaCard key={a.id} art={<Cover src={a.thumbnail_url} size="md" />} title={a.title} subtitle={a.artist ?? undefined} to={`/albums/${encodeURIComponent(a.id)}`} />
            ))}
          </Shelf>
        </Section>
      )}
    </div>
  )
}

/** A track section that shows its first rows and unfolds the rest in place. */
function Folded({
  title,
  note,
  total,
  shown,
  children,
}: {
  title: string
  note?: string
  total: number
  shown: number
  children: (open: boolean) => ReactNode
}) {
  const t = useT()
  const [open, setOpen] = useState(false)
  return (
    <Section
      title={title}
      note={note}
      action={
        shown > FOLDED ? (
          <button
            type="button"
            onClick={() => setOpen((o) => !o)}
            aria-expanded={open}
            className="focus-vis shrink-0 font-pixel text-sm uppercase tracking-widest text-ink-lo transition hover:text-cool"
          >
            {open ? t('explore.showLess') : shown < total ? t('common.seeAll') : t('explore.seeAll', { n: total })}
          </button>
        ) : undefined
      }
    >
      {children(open)}
    </Section>
  )
}
