import { useMemo, useRef, useState } from 'react'
import { Navigate, useNavigate, useSearchParams } from 'react-router-dom'
import { useInfiniteQuery, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDownToLine, FileUp, Heart, ListMusic, Lock, Plus } from 'lucide-react'
import { api } from '@/shared/api/client'
import type { CatalogSort, PlaylistSummary } from '@/shared/api/types'
import { groupLibraryAlbums, groupLibraryArtists } from '@/features/albums/libraryAlbums'
import { useAuth } from '@/features/auth/AuthProvider'
import { offlineIndex } from '@/features/offline/offlineIndex'
import { useOffline, type DownloadedCollection } from '@/features/offline/OfflineProvider'
import { CreatePlaylistSheet } from '@/features/playlists/CreatePlaylistSheet'
import { PLAYLIST_DESCRIPTION_MAX, PLAYLIST_NAME_MAX } from '@/features/playlists/limits'
import { ArtistCard } from '@/features/tracks/cards'
import { Selectable } from '@/features/select/Selectable'
import { useLibrary } from '@/features/tracks/likes'
import { albumPath, playlistPath, splitArtists } from '@/features/tracks/links'
import { usePlayFrom } from '@/features/tracks/play'
import { VirtualTrackList } from '@/features/tracks/VirtualTrackList'
import { catalogToLibrary, playlistRowToLibrary } from '@/shared/lib/libraryItem'
import { useDebounced } from '@/shared/lib/useDebounced'
import { useT } from '@/shared/i18n'
import { FilterField } from '@/shared/ui/FilterField'
import { Button, IconButton } from '@/shared/ui/Button'
import { Cover } from '@/shared/ui/Cover'
import { PlaylistArt, collageCovers } from '@/features/playlists/PlaylistArt'
import { CardGrid, MediaCard } from '@/shared/ui/MediaCard'
import { CardSkeletons, Chips, Notice, RowSkeletons, Section } from '@/shared/ui/Section'
import { useToast } from '@/shared/ui/ToastProvider'

type Tab = 'playlists' | 'albums' | 'artists' | 'catalog' | 'offline'
type Sort = 'recent' | 'name' | 'count'

// What each tab shows comes from these: opening the tab asks again for any of
// them that failed.
const TAB_QUERIES: Record<Tab, readonly (readonly string[])[]> = {
  playlists: [['playlists']],
  albums: [['library']],
  artists: [['library']],
  catalog: [['catalog', 'browse']],
  offline: [],
}

const fold = (s: string | null | undefined) =>
  (s ?? '')
    .toLocaleLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')

export default function LibraryPage() {
  const t = useT()
  const off = useOffline()
  // No session: only the Offline tab opens (see RequireAuth), nothing to create.
  const signedIn = !!useAuth().user
  const [params, setParams] = useSearchParams()
  const asked = params.get('tab') as Tab | null
  // Only the phone app keeps songs offline: elsewhere there's no such tab, and
  // a link to it (a bookmark, a link copied from the phone) opens the first.
  const tab = asked && (asked !== 'offline' || off.supported) ? asked : 'playlists'
  const [filter, setFilter] = useState('')
  const [sort, setSort] = useState<Sort>(() => (localStorage.getItem('ytdl.library.sort') as Sort) || 'recent')
  const [creating, setCreating] = useState(false)
  const f = fold(useDebounced(filter.trim(), 150))

  const qc = useQueryClient()
  const setTab = (v: Tab) => {
    const next = new URLSearchParams(params)
    next.set('tab', v)
    setParams(next, { replace: true })
    setFilter('')
    // The tab's remount would retry them, but the router switches tabs in a
    // transition: two quick switches land in one render and the tab that
    // failed stays mounted, still failed.
    for (const queryKey of TAB_QUERIES[v]) {
      void qc.refetchQueries({ queryKey, type: 'active', predicate: (q) => q.state.status === 'error' }, { cancelRefetch: false })
    }
  }
  const pickSort = (s: Sort) => {
    setSort(s)
    localStorage.setItem('ytdl.library.sort', s)
  }

  const tabs: { value: Tab; label: string }[] = [
    { value: 'playlists', label: t('library.playlists') },
    { value: 'albums', label: t('library.albums') },
    { value: 'artists', label: t('library.artists') },
    { value: 'catalog', label: t('library.catalog') },
    ...(off.supported ? [{ value: 'offline' as const, label: t('library.offline') }] : []),
  ]

  // Videos moved to a tab of their own.
  if ((tab as string) === 'videos') return <Navigate to="/videos" replace />

  return (
    <div>
      <div className="mb-4 flex items-center gap-3">
        <h1 className="page-title flex-1 text-3xl sm:text-4xl">{t('library.title')}</h1>
        {signedIn && (
          <>
            <ImportJsonButton />
            <IconButton label={t('nav.newPlaylist')} variant="outline" onClick={() => setCreating(true)}>
              <Plus className="size-5" />
            </IconButton>
          </>
        )}
      </div>

      <div className="mb-5 flex flex-col gap-3 sm:flex-row sm:items-center">
        <Chips<Tab> label={t('library.title')} value={tab} onChange={setTab} options={tabs} className="flex-1" />
        {tab !== 'offline' && (
          <div className="flex items-center gap-2">
            <FilterField value={filter} onChange={setFilter} placeholder={t('library.filterPlaceholder')} label={t('library.filter')} />
            {tab !== 'catalog' && (
              <select
                value={sort}
                onChange={(e) => pickSort(e.target.value as Sort)}
                aria-label={t('library.sort')}
                className="chip chip-select"
              >
                <option value="recent">{t('library.sort.recent')}</option>
                <option value="name">{t('library.sort.name')}</option>
                {tab !== 'playlists' && <option value="count">{t('library.sort.count')}</option>}
              </select>
            )}
          </div>
        )}
      </div>

      {tab === 'playlists' && <PlaylistsTab filter={f} q={filter.trim()} sort={sort} onCreate={() => setCreating(true)} />}
      {tab === 'albums' && <AlbumsTab filter={f} q={filter.trim()} sort={sort} />}
      {tab === 'artists' && <ArtistsTab filter={f} q={filter.trim()} sort={sort} />}
      {tab === 'catalog' && <CatalogTab filter={f} />}
      {tab === 'offline' && <OfflineTab />}

      {creating && <CreatePlaylistSheet onClose={() => setCreating(false)} />}
    </div>
  )
}

function PlaylistsTab({ filter, q, sort, onCreate }: { filter: string; q: string; sort: Sort; onCreate: () => void }) {
  const t = useT()
  const mine = useQuery({ queryKey: ['playlists', 'mine'], queryFn: () => api.playlists({ owner: 'me' }), staleTime: 60_000 })
  const all = useQuery({ queryKey: ['playlists', 'all'], queryFn: () => api.playlists(), staleTime: 60_000 })

  const order = (list: PlaylistSummary[]) =>
    list
      .filter((p) => !filter || fold(p.name).includes(filter) || fold(p.description).includes(filter))
      .sort((a, b) => (sort === 'name' ? a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }) : b.updated_at.localeCompare(a.updated_at)))
  const own = order((mine.data?.items ?? []).filter((p) => p.is_owner))
  const others = order((all.data?.items ?? []).filter((p) => !p.is_owner && p.visibility === 'public'))
  const liked = mine.data?.liked_count ?? 0

  if (mine.isLoading)
    return (
      <CardGrid>
        <CardSkeletons count={8} grid />
      </CardGrid>
    )
  if (mine.isError && !mine.data) return <Notice tone="error" title={t('common.loadError')} />
  const showLiked = !filter || fold(t('playlist.liked')).includes(filter)
  if (filter && !showLiked && own.length === 0 && others.length === 0) return <Notice title={t('search.noResults', { q })} />

  return (
    <>
      <CardGrid>
        {showLiked && (
          <MediaCard
            inGrid
            art={
              <div className="liked-tile aspect-square rounded-sm flex flex-col justify-end p-3">
                <Heart className="size-8 fill-current mb-auto mt-1" />
              </div>
            }
            title={t('playlist.liked')}
            subtitle={t('common.tracks', { n: liked })}
            to="/playlists/liked"
          />
        )}
        {own.map((p) => (
          <PlaylistCard key={p.id} p={p} />
        ))}
        {!filter && own.length === 0 && (
          <button type="button" onClick={onCreate} className="new-playlist-card focus-vis">
            <Plus className="size-8" />
            <span className="mt-2 font-semibold">{t('library.emptyPlaylists')}</span>
            <span className="mt-1 text-[13px] text-ink-lo">{t('library.emptyPlaylistsHint')}</span>
          </button>
        )}
      </CardGrid>

      {others.length > 0 && (
        <Section id="public-playlists" title={t('library.publicPlaylists')} className="mt-10">
          <CardGrid>
            {others.map((p) => (
              <PlaylistCard key={p.id} p={p} />
            ))}
          </CardGrid>
        </Section>
      )}
    </>
  )
}

function PlaylistCard({ p }: { p: PlaylistSummary }) {
  const t = useT()
  return (
    <MediaCard
      inGrid
      art={
        <PlaylistArt
          cover={p.cover_url}
          covers={p.cover_urls}
          size="md"
          fallback={
            <div className="aspect-square rounded-sm cover-placeholder flex items-center justify-center text-ink-hi/80">
              <ListMusic className="size-10" />
            </div>
          }
        />
      }
      badge={p.visibility === 'private' && p.is_owner ? <Lock className="size-4 text-ink-hi drop-shadow" aria-label={t('common.private')} /> : undefined}
      title={p.name}
      subtitle={t('common.tracks', { n: p.track_count })}
      to={playlistPath(p.id)}
    />
  )
}

function AlbumsTab({ filter, q, sort }: { filter: string; q: string; sort: Sort }) {
  const t = useT()
  const lib = useLibrary()
  const playFrom = usePlayFrom()
  const albums = useMemo(() => groupLibraryAlbums(lib.data?.items ?? []), [lib.data])
  const shown = useMemo(() => {
    const list = albums.filter((a) => !filter || fold(a.title).includes(filter) || fold(a.artist).includes(filter))
    if (sort === 'name') list.sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }))
    else if (sort === 'recent') list.sort((a, b) => b.latest.localeCompare(a.latest))
    return list
  }, [albums, filter, sort])

  if (lib.isLoading)
    return (
      <CardGrid>
        <CardSkeletons count={12} grid />
      </CardGrid>
    )
  if (lib.isError && !lib.data) return <Notice tone="error" title={t('common.loadError')} />
  if (albums.length === 0) return <Notice title={t('library.emptyAlbums')} hint={t('library.emptyAlbumsHint')} />
  if (shown.length === 0) return <Notice title={t('search.noResults', { q })} />
  return (
    <CardGrid>
      {shown.map((a) => (
        <MediaCard
          key={a.key}
          inGrid
          art={<Cover src={a.cover} size="md" />}
          title={a.title}
          subtitle={[a.artist, t('common.tracks', { n: a.tracks.length })].filter(Boolean).join(' · ')}
          to={albumPath(a.title, a.artist)}
          onPlay={() => playFrom(a.tracks, 0, { label: a.title, to: albumPath(a.title, a.artist), kind: 'album' })}
          playLabel={`${t('common.play')}: ${a.title}`}
        />
      ))}
    </CardGrid>
  )
}

function ArtistsTab({ filter, q, sort }: { filter: string; q: string; sort: Sort }) {
  const t = useT()
  const lib = useLibrary()
  const artists = useMemo(() => groupLibraryArtists(lib.data?.items ?? [], splitArtists), [lib.data])
  const shown = useMemo(() => {
    const list = artists.filter((a) => !filter || fold(a.name).includes(filter))
    if (sort === 'name') list.sort((a, b) => a.name.localeCompare(b.name, undefined, { sensitivity: 'base' }))
    else if (sort === 'recent') list.sort((a, b) => b.latest.localeCompare(a.latest))
    return list
  }, [artists, filter, sort])

  if (lib.isLoading)
    return (
      <CardGrid>
        <CardSkeletons count={12} grid />
      </CardGrid>
    )
  if (lib.isError && !lib.data) return <Notice tone="error" title={t('common.loadError')} />
  if (artists.length === 0) return <Notice title={t('library.emptyArtists')} />
  if (shown.length === 0) return <Notice title={t('search.noResults', { q })} />
  return (
    <CardGrid>
      {shown.map((a) => (
        <ArtistCard key={a.name} name={a.name} subtitle={t('common.tracks', { n: a.count })} inGrid />
      ))}
    </CardGrid>
  )
}

const PAGE = 200
const CATALOG_SORT_KEY = 'ytdl.catalog.sort'
const CATALOG_SORTS: CatalogSort[] = ['newest', 'popular', 'title', 'artist']

function savedCatalogSort(): CatalogSort {
  try {
    const v = localStorage.getItem(CATALOG_SORT_KEY) as CatalogSort | null
    return v && CATALOG_SORTS.includes(v) ? v : 'newest'
  } catch {
    return 'newest'
  }
}

function CatalogTab({ filter }: { filter: string }) {
  const t = useT()
  const playFrom = usePlayFrom()
  const [sort, setSort] = useState<CatalogSort>(savedCatalogSort)
  const pickSort = (s: CatalogSort) => {
    setSort(s)
    try {
      localStorage.setItem(CATALOG_SORT_KEY, s)
    } catch {
      /* private mode: just not remembered */
    }
  }
  const q = useInfiniteQuery({
    queryKey: ['catalog', 'browse', sort, filter],
    queryFn: ({ pageParam }) => api.catalog({ q: filter || undefined, sort, limit: PAGE, offset: pageParam }),
    initialPageParam: 0,
    getNextPageParam: (last, pages) => (last.items.length < PAGE ? undefined : pages.length * PAGE),
    staleTime: 60_000,
  })
  const raw = useMemo(() => q.data?.pages.flatMap((p) => p.items) ?? [], [q.data])
  const items = useMemo(() => raw.map(catalogToLibrary), [raw])
  const owned = useMemo(() => new Set(raw.filter((r) => r.is_owned).map((r) => r.video_id)), [raw])

  // The server filters and sorts: what's picked outlives what it answers.
  return (
    <Selectable items={items} partial>
      <div className="mb-4 flex sm:justify-end">
        <Chips<CatalogSort>
          className="min-w-0"
          label={t('library.sort')}
          value={sort}
          onChange={pickSort}
          options={[
            { value: 'newest', label: t('library.sort.newest') },
            { value: 'popular', label: t('library.sort.popular') },
            { value: 'title', label: t('library.sort.title') },
            { value: 'artist', label: t('library.sort.artist') },
          ]}
        />
      </div>
      {q.isLoading ? (
        <RowSkeletons count={10} />
      ) : q.isError && !q.data ? (
        <Notice tone="error" title={t('common.loadError')} />
      ) : items.length === 0 ? (
        <Notice title={t('search.noResults', { q: filter })} />
      ) : (
        <>
          <VirtualTrackList
            items={items}
            onPlay={(i) => playFrom(items, i, { label: t('library.catalog'), to: '/library?tab=catalog' })}
            rowProps={(it) => ({ owned: owned.has(it.video_id) })}
          />
          {q.hasNextPage && (
            <div className="mt-4 flex justify-center">
              <Button busy={q.isFetchingNextPage} onClick={() => void q.fetchNextPage()}>
                {t('common.more')}
              </Button>
            </div>
          )}
        </>
      )}
    </Selectable>
  )
}

function OfflineTab() {
  const t = useT()
  const off = useOffline()
  const playFrom = usePlayFrom()
  const collections = off.ready ? off.downloadedCollections() : []
  const tracks = useMemo(() => (off.ready ? off.downloadedTracks().map(playlistRowToLibrary) : []), [off])

  if (!off.ready) return <RowSkeletons />
  if (collections.length === 0 && tracks.length === 0)
    return <Notice icon={<ArrowDownToLine className="size-6" />} title={t('library.emptyOffline')} hint={t('library.emptyOfflineHint')} />
  // Liked Songs first, as in Playlists.
  const lists = collections.filter((c) => !c.isAlbum).sort((a, b) => Number(b.id === 'liked') - Number(a.id === 'liked'))
  const albums = collections.filter((c) => c.isAlbum)
  return (
    <>
      {lists.length > 0 && (
        <Section title={t('library.playlists')}>
          <CardGrid>
            {lists.map((c) => (
              <OfflineCard key={c.id} c={c} />
            ))}
          </CardGrid>
        </Section>
      )}
      {albums.length > 0 && (
        <Section title={t('library.albums')}>
          <CardGrid>
            {albums.map((c) => (
              <OfflineCard key={c.id} c={c} />
            ))}
          </CardGrid>
        </Section>
      )}
      {tracks.length > 0 && (
        <Section title={t('common.tracks', { n: tracks.length })}>
          <Selectable items={tracks}>
            <VirtualTrackList items={tracks} onPlay={(i) => playFrom(tracks, i, { label: t('library.offline'), to: '/library?tab=offline' })} />
          </Selectable>
        </Section>
      )}
    </>
  )
}

/** A playlist or album saved on the phone, with the covers saved with it:
 *  they show with no connection. A playlist's own cover first, as online. */
function OfflineCard({ c }: { c: DownloadedCollection }) {
  const t = useT()
  const off = useOffline()
  const liked = c.id === 'liked'
  const covers = liked ? [] : collageCovers(off.offlineTracksFor(c.id), (x) => offlineIndex.getCover(x.video_id) ?? x.thumbnail_url)
  const art = liked ? (
    <div className="liked-tile aspect-square rounded-sm flex flex-col justify-end p-3">
      <Heart className="size-8 fill-current mb-auto mt-1" />
    </div>
  ) : c.isAlbum ? (
    <Cover src={covers[0]} size="md" />
  ) : (
    <PlaylistArt
      cover={c.cover}
      covers={covers}
      size="md"
      fallback={
        <div className="aspect-square rounded-sm cover-placeholder flex items-center justify-center text-ink-hi/80">
          <ListMusic className="size-10" />
        </div>
      }
    />
  )
  return (
    <MediaCard
      inGrid
      art={art}
      title={liked ? t('playlist.liked') : c.name}
      subtitle={t('common.tracks', { n: c.trackCount })}
      to={`/playlists/${encodeURIComponent(c.id)}`}
    />
  )
}

/** Recreate a playlist from an exported JSON file; tracks already on the
 *  server link at once, the rest are reported as skipped. */
function ImportJsonButton() {
  const t = useT()
  const qc = useQueryClient()
  const toast = useToast()
  const navigate = useNavigate()
  const input = useRef<HTMLInputElement>(null)
  const [busy, setBusy] = useState(false)

  async function onFile(file: File) {
    setBusy(true)
    let made: string | null = null
    let added = 0
    try {
      const data = JSON.parse(await file.text())
      const name = String(data?.name || file.name.replace(/\.json$/i, '') || 'Playlist').slice(0, PLAYLIST_NAME_MAX)
      const tracks: Array<{ video_id?: string; codec?: string; bitrate?: string }> = Array.isArray(data?.tracks) ? data.tracks : []
      const { id } = await api.createPlaylist({
        name,
        description: typeof data?.description === 'string' ? data.description.slice(0, PLAYLIST_DESCRIPTION_MAX) : null,
        visibility: 'private',
      })
      made = id
      const keys = tracks.flatMap((x) => (x?.video_id && x?.codec && x?.bitrate ? [{ video_id: x.video_id, codec: x.codec, bitrate: x.bitrate }] : []))
      for (let i = 0; i < keys.length; i += 500) added += (await api.addTracksToPlaylist(id, keys.slice(i, i + 500))).added
      const missing = tracks.length - added
      toast({
        message: t('library.imported', { name, n: added, missing }),
        variant: missing ? 'info' : 'success',
        action: { label: t('common.open'), onClick: () => navigate(playlistPath(id)) },
      })
    } catch {
      // Nothing went in: don't leave an empty copy behind for the next try.
      if (made && added === 0) await api.deletePlaylist(made).catch(() => {})
      toast({ message: t('library.importFailed'), variant: 'err' })
    } finally {
      if (made) void qc.invalidateQueries({ queryKey: ['playlists'] })
      setBusy(false)
      if (input.current) input.current.value = ''
    }
  }

  return (
    <>
      <input
        ref={input}
        type="file"
        accept="application/json,.json"
        className="hidden"
        onChange={(e) => {
          const file = e.target.files?.[0]
          if (file) void onFile(file)
        }}
      />
      <IconButton label={t('library.importJson')} variant="outline" disabled={busy} onClick={() => input.current?.click()}>
        <FileUp className="size-5" />
      </IconButton>
    </>
  )
}
