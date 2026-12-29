import { useEffect, useMemo, useRef, useState } from 'react'
import { Link, useLocation, useSearchParams } from 'react-router-dom'
import { useInfiniteQuery, useQuery } from '@tanstack/react-query'
import { History, Search, SlidersHorizontal, X } from 'lucide-react'
import { api } from '@/shared/api/client'
import { useAuth } from '@/features/auth/AuthProvider'
import type { ExternalCatalogItem, LibraryItem, SearchResultItem } from '@/shared/api/types'
import { LinkPanel, isLink } from '@/features/capture/LinkPanel'
import { exploreQuery } from '@/features/catalog/queries'
import { ExploreBrowse } from '@/features/explore/ExploreSections'
import { usePlayerActions } from '@/features/player/AudioPlayerProvider'
import { usePreviewPlayback, useTrackPlayback } from '@/features/player/nowPlayingStore'
import { useKeptTrack } from '@/features/player/previewKeep'
import { toPreviewItem } from '@/features/catalog/lib'
import { Selectable } from '@/features/select/Selectable'
import { useVideoDownload } from '@/features/capture/videoDownloads'
import type { VideoHint } from '@/features/video/hint'
import { ArtistCard } from '@/features/tracks/cards'
import { DownloadButton, RemoteTrackRow, TrackList, TrackRow } from '@/features/tracks/TrackRow'
import { artistPath, splitArtists } from '@/features/tracks/links'
import { usePlayFrom } from '@/features/tracks/play'
import { catalogToLibrary } from '@/shared/lib/libraryItem'
import { SAVE_LOCATION, savesNatively } from '@/shared/lib/fileSaver'
import { fmtDuration } from '@/shared/lib/format'
import { useDebounced } from '@/shared/lib/useDebounced'
import { fmtNumber, fmtPercent, getLang, useT } from '@/shared/i18n'
import { Button, PlayFab } from '@/shared/ui/Button'
import { Cover } from '@/shared/ui/Cover'
import { CardGrid, MediaCard } from '@/shared/ui/MediaCard'
import { LoadError, RetryButton } from '@/shared/ui/LoadError'
import { useArtistImage } from '@/features/tracks/artistImages'
import { CardSkeletons, Chips, Notice, RowSkeletons, Section, Shelf } from '@/shared/ui/Section'

type Tab = 'all' | 'songs' | 'albums' | 'artists' | 'videos'

// The library answers from memory on every pause between keys. YouTube Music
// costs the user's extraction budget and takes seconds, so it waits this much
// longer for the typing to settle.
const REMOTE_SETTLE_MS = 450

// One list per account: on a shared device the next one to sign in mustn't
// see them. The old list, shared by everyone, is dropped.
const RECENT_KEY = 'ytdl.search.recent'
try {
  localStorage.removeItem(RECENT_KEY)
} catch {
  /* private mode */
}
const recentKey = (userId: string | undefined) => `${RECENT_KEY}.${userId ?? ''}`
function loadRecent(key: string): string[] {
  try {
    return JSON.parse(localStorage.getItem(key) ?? '[]') as string[]
  } catch {
    return []
  }
}
function saveRecent(key: string, list: string[]) {
  try {
    localStorage.setItem(key, JSON.stringify(list.slice(0, 12)))
  } catch {
    /* private mode */
  }
}

const norm = (s: string) =>
  s
    .toLocaleLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')
    .trim()

export default function SearchPage() {
  const t = useT()
  const location = useLocation()
  const [params, setParams] = useSearchParams()
  const urlQ = params.get('q') ?? ''
  const tab = (params.get('type') as Tab) || 'all'
  const [text, setText] = useState(urlQ)
  const storeKey = recentKey(useAuth().user?.user_id)
  const [recent, setRecent] = useState(() => loadRecent(storeKey))
  const input = useRef<HTMLInputElement>(null)
  const q = useDebounced(text.trim(), 280)
  const link = isLink(text) ? text.trim() : null

  // Keep the box in step with back/forward, but not with our own debounced
  // writes: one committing after the box was cleared would put the old text back.
  const written = useRef(urlQ)
  useEffect(() => {
    if (urlQ === written.current) return
    written.current = urlQ
    setText(urlQ)
  }, [urlQ])
  useEffect(() => {
    if ((q || '') === urlQ) return
    // The user left while the debounce was pending: writing now would resolve
    // against /search and pull them back.
    if (window.location.pathname !== location.pathname) return
    const next = new URLSearchParams(params)
    if (q) next.set('q', q)
    else next.delete('q')
    written.current = q
    setParams(next, { replace: true })
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [q])

  useEffect(() => {
    const wantsFocus = (location.state as { focus?: boolean } | null)?.focus
    if (wantsFocus || (!urlQ && window.matchMedia('(pointer: fine)').matches)) input.current?.focus()
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [location.key])

  const remember = (term: string) => {
    const v = term.trim()
    if (v.length < 2 || isLink(v)) return
    const next = [v, ...recent.filter((r) => norm(r) !== norm(v))]
    setRecent(next)
    saveRecent(storeKey, next)
  }

  const setTab = (v: Tab) => {
    const next = new URLSearchParams(params)
    if (v === 'all') next.delete('type')
    else next.set('type', v)
    setParams(next, { replace: true })
  }

  const searching = !link && q.length >= 2

  return (
    <div>
      <h1 className="page-title mb-4 hidden text-4xl md:block">{t('nav.search')}</h1>
      <form
        role="search"
        className="search-bar"
        onSubmit={(e) => {
          e.preventDefault()
          remember(text)
          input.current?.blur()
        }}
      >
        <span aria-hidden className="font-pixel text-2xl leading-none text-hot">&gt;</span>
        <input
          ref={input}
          value={text}
          onChange={(e) => setText(e.target.value)}
          onBlur={() => remember(text)}
          placeholder={t('search.placeholder')}
          aria-label={t('search.label')}
          enterKeyHint="search"
          autoComplete="off"
          autoCorrect="off"
          spellCheck={false}
          className="min-w-0 flex-1 bg-transparent font-pixel text-2xl text-ink-hi placeholder:text-ink-lo caret-[var(--color-cool)] outline-none"
        />
        {text && (
          <button
            type="button"
            onClick={() => {
              setText('')
              input.current?.focus()
            }}
            aria-label={t('search.clear')}
            className="focus-vis transport-btn !size-8"
          >
            <X className="size-5" />
          </button>
        )}
      </form>

      {link && <LinkPanel key={link} link={link} onClose={() => setText('')} />}

      {!link && !searching && (
        <Idle
          recent={recent}
          onPick={(r) => {
            setText(r)
            remember(r)
          }}
          onClear={() => {
            setRecent([])
            saveRecent(storeKey, [])
          }}
          onRemove={(r) => {
            const next = recent.filter((x) => x !== r)
            setRecent(next)
            saveRecent(storeKey, next)
          }}
        />
      )}

      {searching && (
        <>
          <Chips<Tab>
            className="mb-5 mt-4"
            label={t('search.label')}
            value={tab}
            onChange={setTab}
            options={[
              { value: 'all', label: t('search.all') },
              { value: 'songs', label: t('search.songs') },
              { value: 'albums', label: t('search.albums') },
              { value: 'artists', label: t('search.artists') },
              { value: 'videos', label: t('search.videos') },
            ]}
          />
          <Results q={q} tab={tab} onCommit={() => remember(q)} onSuggest={setText} goTab={setTab} />
        </>
      )}
    </div>
  )
}

function Idle({
  recent,
  onPick,
  onClear,
  onRemove,
}: {
  recent: string[]
  onPick: (s: string) => void
  onClear: () => void
  onRemove: (s: string) => void
}) {
  const t = useT()
  const explore = useQuery(exploreQuery)
  return (
    <div className="mt-6">
      {recent.length > 0 && (
        <Section
          title={t('search.recent')}
          action={
            <button type="button" onClick={onClear} className="focus-vis shrink-0 font-pixel text-sm uppercase tracking-widest text-ink-lo transition hover:text-cool">
              {t('search.clearRecent')}
            </button>
          }
        >
          <ul className="-mx-2">
            {recent.slice(0, 8).map((r) => (
              <li key={r} className="track-row !min-h-12">
                <button type="button" className="track-main" onClick={() => onPick(r)}>
                  <History className="size-5 shrink-0 text-ink-lo" />
                  <span className="truncate text-ink-hi">{r}</span>
                </button>
                <button type="button" onClick={() => onRemove(r)} aria-label={`${t('common.delete')}: ${r}`} className="focus-vis more-btn">
                  <X className="size-4" />
                </button>
              </li>
            ))}
          </ul>
        </Section>
      )}
      <ExploreBrowse data={explore.data} loading={explore.isLoading} onRetry={explore.isError ? () => void explore.refetch() : undefined} />
    </div>
  )
}

type ArtistHit = { name: string; count: number }

function Results({
  q,
  tab,
  onCommit,
  onSuggest,
  goTab,
}: {
  q: string
  tab: Tab
  onCommit: () => void
  onSuggest: (s: string) => void
  goTab: (t: Tab) => void
}) {
  const t = useT()
  const playFrom = usePlayFrom()
  const settled = useDebounced(q, REMOTE_SETTLE_MS) === q

  const local = useQuery({
    queryKey: ['discover', 'local', q],
    queryFn: () => api.discover({ q, scope: 'local', limit: 40 }),
    staleTime: 30_000,
    placeholderData: (p) => p,
  })
  const external = useQuery({
    queryKey: ['discover', 'external', q],
    queryFn: () => api.discover({ q, scope: 'external', external_limit: 20 }),
    staleTime: 5 * 60_000,
    enabled: settled && tab !== 'videos',
  })
  const albums = useQuery({
    queryKey: ['album-search', q],
    queryFn: () => api.albumSearch(q, 12),
    staleTime: 5 * 60_000,
    enabled: settled && (tab === 'all' || tab === 'albums'),
  })
  const videos = useInfiniteQuery({
    queryKey: ['video-search', q],
    queryFn: ({ pageParam }) => api.search(q, 20, pageParam),
    initialPageParam: 0,
    getNextPageParam: (last) => last.next_offset ?? undefined,
    staleTime: 5 * 60_000,
    enabled: settled && tab === 'videos',
  })
  const suggest = useQuery({
    queryKey: ['suggest', q],
    queryFn: () => api.suggest(q, getLang()),
    staleTime: 5 * 60_000,
    enabled: settled && tab === 'all',
  })

  // The in-memory library index trails a fresh download by a moment; the
  // upstream query returns such tracks in `db`, so merge them in.
  const hits = useMemo(() => {
    const lib = local.data?.db ?? []
    const seen = new Set(lib.map((h) => h.video_id))
    return [...lib, ...(external.data?.db ?? []).filter((h) => !seen.has(h.video_id))]
  }, [local.data, external.data])
  const songs = useMemo(() => hits.map(catalogToLibrary), [hits])
  const ownedIds = useMemo(() => new Set(songs.map((s) => s.video_id)), [songs])
  const remote = useMemo(() => (external.data?.external ?? []).filter((e) => !ownedIds.has(e.video_id)), [external.data, ownedIds])

  const artists = useMemo<ArtistHit[]>(() => {
    const m = new Map<string, ArtistHit>()
    const add = (artist: string | null, w: number) => {
      for (const name of splitArtists(artist)) {
        const k = norm(name)
        const hit = m.get(k)
        if (hit) hit.count += w
        else m.set(k, { name, count: w })
      }
    }
    songs.forEach((s) => add(s.artist, 2))
    remote.forEach((r) => add(r.artist, 1))
    const nq = norm(q)
    return [...m.values()].sort((a, b) => {
      const am = norm(a.name).includes(nq) ? 1 : 0
      const bm = norm(b.name).includes(nq) ? 1 : 0
      return bm - am || b.count - a.count
    })
  }, [songs, remote, q])

  const ctx = { label: t('common.searchFor', { q }), to: `/search?q=${encodeURIComponent(q)}` }
  const playSong = (i: number) => {
    onCommit()
    playFrom(songs, i, ctx)
  }

  // Pending, not loading: a query still waiting for the typing to settle has
  // no answer yet either.
  const loading = local.isLoading && external.isPending
  // Only an answer from everyone can say nothing matches: a failed YouTube
  // Music is said as such, further down.
  const empty =
    !local.isLoading &&
    !external.isPending &&
    !albums.isPending &&
    !external.isError &&
    !albums.isError &&
    songs.length === 0 &&
    remote.length === 0 &&
    (albums.data?.albums.length ?? 0) === 0
  const altSuggestions = (suggest.data?.suggestions ?? []).filter((s) => norm(s) !== norm(q)).slice(0, 6)

  if (tab === 'videos') return <VideoResults q={q} query={videos} />

  if (loading) return <RowSkeletons count={8} />
  if (empty && tab === 'all')
    return (
      <>
        <Notice icon={<Search className="size-6" />} title={t('search.noResults', { q })} hint={t('search.noResultsHint')} />
        <Suggestions items={altSuggestions} onPick={onSuggest} />
      </>
    )

  const topArtist = artists[0] && norm(artists[0].name) === norm(q) ? artists[0] : null

  const noResults = <Notice icon={<Search className="size-6" />} title={t('search.noResults', { q })} />

  if (tab === 'songs')
    return songs.length === 0 && remote.length === 0 && !local.isLoading && !external.isPending && !external.isError ? (
      noResults
    ) : (
      <Selectable items={[...songs, ...remote.map(toPreviewItem)]}>
        {songs.length > 0 && (
          <Section title={t('search.inLibrary')}>
            <TrackList>
              {songs.map((s, i) => (
                <TrackRow key={`${s.video_id}/${s.codec}/${s.bitrate}`} track={s} onPlay={() => playSong(i)} owned={!!hits[i]?.is_owned} />
              ))}
            </TrackList>
          </Section>
        )}
        <RemoteSection items={remote} loading={external.isPending} failed={external.isError} />
      </Selectable>
    )

  if (tab === 'albums')
    return albums.isPending ? (
      <CardGrid>
        <CardSkeletons count={8} />
      </CardGrid>
    ) : albums.isError ? (
      <Notice tone="error" title={t('common.loadError')} hint={t('search.ytmFailed')}>
        <RetryButton onRetry={() => void albums.refetch()} />
      </Notice>
    ) : (albums.data?.albums.length ?? 0) === 0 ? (
      noResults
    ) : (
      <CardGrid>
        {albums.data!.albums.map((a) => (
          <MediaCard
            key={a.album_id}
            inGrid
            art={<Cover src={a.thumbnail} size="md" />}
            title={a.title ?? '—'}
            subtitle={a.artist ?? t('entity.album')}
            to={`/albums/${encodeURIComponent(a.album_id)}`}
          />
        ))}
      </CardGrid>
    )

  if (tab === 'artists')
    return artists.length === 0 ? (
      noResults
    ) : (
      <CardGrid>
        {artists.slice(0, 24).map((a) => (
          <ArtistCard key={a.name} name={a.name} inGrid />
        ))}
      </CardGrid>
    )

  // tab === 'all'
  const topSongs: ({ kind: 'local'; item: LibraryItem; i: number } | { kind: 'remote'; item: ExternalCatalogItem })[] = [
    ...songs.slice(0, 4).map((item, i) => ({ kind: 'local' as const, item, i })),
    ...remote.slice(0, Math.max(0, 4 - Math.min(4, songs.length))).map((item) => ({ kind: 'remote' as const, item })),
  ]
  const moreRemote = remote.slice(topSongs.filter((s) => s.kind === 'remote').length).slice(0, 8)
  const listed = [...topSongs.map((s) => (s.kind === 'local' ? s.item : toPreviewItem(s.item))), ...moreRemote.map(toPreviewItem)]

  return (
    <Selectable items={listed}>
      {topSongs.length > 0 && (
        <div className="mb-9 grid gap-6 lg:grid-cols-[minmax(0,22rem)_minmax(0,1fr)]">
          <section>
            <h2 className="section-title mb-3">{t('search.topResult')}</h2>
            <TopResult artist={topArtist} song={songs[0]} remote={remote[0]} onPlaySong={() => playSong(0)} />
          </section>
          <section className="min-w-0">
            <div className="mb-3 flex items-baseline justify-between gap-3">
              <h2 className="section-title">{t('search.songs')}</h2>
              <button type="button" onClick={() => goTab('songs')} className="focus-vis shrink-0 font-pixel text-sm uppercase tracking-widest text-ink-lo transition hover:text-cool">
                {t('common.seeAll')}
              </button>
            </div>
            <TrackList>
              {topSongs.map((s) =>
                s.kind === 'local' ? (
                  <TrackRow
                    key={s.item.video_id}
                    track={s.item}
                    onPlay={() => playSong(s.i)}
                    owned={!!hits[s.i]?.is_owned}
                  />
                ) : (
                  <RemoteTrackRow key={s.item.video_id} item={s.item} />
                ),
              )}
            </TrackList>
          </section>
        </div>
      )}

      {artists.length > 0 && (
        <Section title={t('search.artists')} action={<SeeAll onClick={() => goTab('artists')} />}>
          <Shelf>
            {artists.slice(0, 12).map((a) => (
              <ArtistCard key={a.name} name={a.name} />
            ))}
          </Shelf>
        </Section>
      )}

      {albums.isError ? (
        <Section title={t('search.albums')}>
          <LoadError onRetry={() => void albums.refetch()} />
        </Section>
      ) : (albums.isPending || (albums.data?.albums.length ?? 0) > 0) && (
        <Section title={t('search.albums')} action={<SeeAll onClick={() => goTab('albums')} />}>
          <Shelf>
            {albums.isPending ? (
              <CardSkeletons />
            ) : (
              albums.data!.albums.map((a) => (
                <MediaCard
                  key={a.album_id}
                  art={<Cover src={a.thumbnail} size="md" />}
                  title={a.title ?? '—'}
                  subtitle={a.artist ?? t('entity.album')}
                  to={`/albums/${encodeURIComponent(a.album_id)}`}
                />
              ))
            )}
          </Shelf>
        </Section>
      )}

      <RemoteSection items={moreRemote} loading={external.isPending} failed={external.isError} />

      <Section title={t('search.videos')}>
        <button type="button" onClick={() => goTab('videos')} className="chip chip-text">
          <Search className="size-4" /> {t('search.searchVideos', { q })}
        </button>
      </Section>

      <Suggestions items={altSuggestions} onPick={onSuggest} />
    </Selectable>
  )
}

function SeeAll({ onClick }: { onClick: () => void }) {
  const t = useT()
  return (
    <button type="button" onClick={onClick} className="focus-vis shrink-0 font-pixel text-sm uppercase tracking-widest text-ink-lo transition hover:text-cool">
      {t('common.seeAll')}
    </button>
  )
}

function Suggestions({ items, onPick }: { items: string[]; onPick: (s: string) => void }) {
  const t = useT()
  if (items.length === 0) return null
  return (
    <Section title={t('search.suggestions')}>
      <div className="flex flex-wrap gap-2">
        {items.map((s) => (
          <button key={s} type="button" className="chip chip-text" onClick={() => onPick(s)}>
            <Search className="size-3.5" /> {s}
          </button>
        ))}
      </div>
    </Section>
  )
}

function RemoteSection({ items, loading, failed }: { items: ExternalCatalogItem[]; loading: boolean; failed: boolean }) {
  const t = useT()
  if (failed) return <p className="mb-8 text-sm text-ink-lo">{t('search.ytmFailed')}</p>
  if (loading)
    return (
      <Section title={t('search.onYtm')} note={t('search.searchingYtm')}>
        <RowSkeletons count={4} />
      </Section>
    )
  if (items.length === 0) return null
  return (
    <Section title={t('search.onYtm')} note={t('search.onYtmNote')}>
      <TrackList>
        {items.map((e) => (
          <RemoteTrackRow key={e.video_id} item={e} />
        ))}
      </TrackList>
    </Section>
  )
}

function TopResult({
  artist,
  song,
  remote,
  onPlaySong,
}: {
  artist: ArtistHit | null
  song: LibraryItem | undefined
  remote: ExternalCatalogItem | undefined
  onPlaySong: () => void
}) {
  const t = useT()
  const player = usePlayerActions()
  const songState = useTrackPlayback(song?.video_id ?? '', song?.codec ?? '', song?.bitrate ?? '')
  const preview = usePreviewPlayback(remote?.video_id ?? '')
  const kept = useKeptTrack(remote?.video_id)

  if (artist)
    return <TopArtist name={artist.name} />

  const item = song ?? kept ?? (remote ? toPreviewItem(remote) : null)
  if (!item) return null
  const here = item.codec !== 'preview'
  const state = song ? songState : preview
  const play = () => (state.isCurrent ? player.togglePlay() : song ? onPlaySong() : player.play([item]))
  return (
    <div className="top-result group/card">
      <Cover src={item.thumbnail_url} size="md" className="size-24" />
      <div className="mt-4 line-clamp-2 text-2xl font-extrabold leading-tight text-ink-hi">{item.title ?? item.video_id}</div>
      <div className="mt-1 flex items-center gap-2 text-sm text-ink-mid">
        <span className="deck-tag">{here ? t('search.song') : t('track.preview')}</span>
        <span className="truncate">{item.artist ?? t('common.unknownArtist')}</span>
      </div>
      <PlayFab
        playing={state.isCurrent && state.isPlaying}
        onClick={play}
        label={here ? t('common.play') : t('track.preview')}
        size="lg"
        className="absolute bottom-5 right-5"
      />
    </div>
  )
}

type VideoSearch = {
  data?: { pages: { results: SearchResultItem[] }[] }
  isPending: boolean
  isError: boolean
  hasNextPage: boolean
  isFetchingNextPage: boolean
  isFetchNextPageError: boolean
  fetchNextPage: () => unknown
}

function VideoResults({ q, query }: { q: string; query: VideoSearch }) {
  const t = useT()
  const [open, setOpen] = useState<string | null>(null)
  const rows = useMemo(() => {
    // A later page can repeat one from before: YouTube's order shifts.
    const seen = new Set<string>()
    return (query.data?.pages ?? []).flatMap((p) => p.results).filter((v) => !seen.has(v.id) && !!seen.add(v.id))
  }, [query.data])
  if (query.isPending) return <RowSkeletons count={8} />
  if (query.isError && !query.data) return <Notice tone="error" title={t('common.loadError')} />
  if (rows.length === 0) return <Notice icon={<Search className="size-6" />} title={t('search.noResults', { q })} />
  return (
    <>
      {open && (
        <div className="mb-6">
          <LinkPanel key={open} link={open} onClose={() => setOpen(null)} />
        </div>
      )}
      <ul className="flex flex-col gap-1 -mx-2">
        {rows.map((v) => (
          <VideoRow key={v.id} v={v} onOptions={() => setOpen(v.url)} />
        ))}
      </ul>
      {query.hasNextPage && (
        <div className="mt-4 flex justify-center">
          <Button size="sm" onClick={() => void query.fetchNextPage()} busy={query.isFetchingNextPage}>
            {query.isFetchNextPageError ? t('common.retry') : t('common.showMore')}
          </Button>
        </div>
      )}
    </>
  )
}

function VideoRow({ v, onOptions }: { v: SearchResultItem; onOptions: () => void }) {
  const t = useT()
  const item: ExternalCatalogItem = {
    video_id: v.id,
    title: v.title,
    artist: v.channel,
    thumbnail_url: v.thumbnail,
    duration_sec: v.duration_seconds,
    source_url: v.url,
  }
  const dl = useVideoDownload(item)
  const hint: VideoHint = { title: v.title, channel: v.channel, thumbnail: v.thumbnail, duration_sec: v.duration_seconds }
  return (
    <li className="track-row !items-start !py-2">
      <Link to={`/video/${encodeURIComponent(v.id)}`} state={{ video: hint }} className="track-main !items-start" aria-label={`${t('video.watch')}: ${v.title}`}>
        <span className="relative w-36 sm:w-44 shrink-0">
          <Cover src={v.thumbnail} shape="video" size="md" className="rounded-sm" />
          {v.duration_seconds ? (
            <span className="absolute bottom-1 right-1 rounded-xs bg-page/85 px-1 font-pixel text-sm text-ink-hi">{fmtDuration(v.duration_seconds)}</span>
          ) : (
            // No length: a live stream or a premiere, which the player can't show.
            <span className="absolute bottom-1 right-1 rounded-xs bg-page/85 px-1 font-pixel text-sm uppercase tracking-widest text-hot-ink">{t('search.live')}</span>
          )}
        </span>
        <span className="min-w-0 flex-1 pt-0.5">
          <span className="track-title line-clamp-2">{v.title}</span>
          {dl.isPending ? (
            <span className="mt-0.5 block font-pixel text-sm text-cool tabular-nums">
              {t('track.downloading')} {fmtPercent(dl.pct)}
            </span>
          ) : dl.failed ? (
            <span className="mt-0.5 block truncate text-[13px] text-crit" title={dl.failed}>{dl.failed}</span>
          ) : (
            <span className="mt-0.5 block truncate text-[13px] text-ink-lo">
              {[v.channel, v.view_count != null ? t('search.views', { n: v.view_count, count: fmtNumber(v.view_count) }) : null].filter(Boolean).join(' · ')}
            </span>
          )}
        </span>
      </Link>
      <div className="flex shrink-0 flex-col items-center sm:flex-row">
        <DownloadButton
          state={dl}
          onStart={dl.start}
          label={t('search.downloadVideo')}
          doneLabel={savesNatively() ? t('downloads.saved', { where: t(SAVE_LOCATION) }) : t('capture.done')}
        />
        <button type="button" onClick={onOptions} aria-label={t('search.moreOptions')} title={t('search.moreOptions')} className="focus-vis more-btn">
          <SlidersHorizontal className="size-[18px]" />
        </button>
      </div>
    </li>
  )
}

function TopArtist({ name }: { name: string }) {
  const t = useT()
  const art = useArtistImage(name)
  return (
    <Link to={artistPath(name)} className="top-result group/card focus-vis">
      {art ? <Cover src={art} size="md" shape="round" className="size-24" /> : <div className="size-24 rounded-full cover-placeholder" />}
      <div className="mt-4 truncate text-2xl font-extrabold text-ink-hi">{name}</div>
      <span className="deck-tag mt-1">{t('search.artistLabel')}</span>
    </Link>
  )
}
