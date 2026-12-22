import { useEffect, useRef } from 'react'
import { useQueryClient, type QueryClient } from '@tanstack/react-query'
import { App } from '@capacitor/app'
import { api } from '@/shared/api/client'
import type {
  DailyMix,
  DailyMixesResponse,
  ExploreCard,
  ExploreTrack,
  LibraryItem,
  PlaylistSummary,
  PlaylistTrackRow,
} from '@/shared/api/types'
import { catalogToLibrary } from '@/shared/lib/libraryItem'
import { useT, type MsgKey, type TFn, type TParams } from '@/shared/i18n'
import { offlineIndex } from '@/features/offline/offlineIndex'
import { useOffline } from '@/features/offline/OfflineProvider'
import { useAuth } from '@/features/auth/AuthProvider'
import { collageCovers } from '@/features/playlists/PlaylistArt'
import { groupLibraryAlbums, groupLibraryArtists } from '@/features/albums/libraryAlbums'
import { mixText, toPreviewItem } from '@/features/catalog/lib'
import { dailyMixesQuery, exploreQuery, findCachedMix, recentQuery, statsQuery } from '@/features/catalog/queries'
import { exploreTitle, ytmPlaylistPath } from '@/features/explore/lib'
import { artistImagesFor } from '@/features/tracks/artistImages'
import { libraryQuery } from '@/features/tracks/likes'
import { albumPath, artistPath, splitArtists } from '@/features/tracks/links'
import { useLocalPlayerActions, type PlayerActions } from './AudioPlayerProvider'
import { NativeMedia, type CarFailure, type CarIcon, type CarItem } from './mediaSession'
import {
  CarError,
  TimeoutError,
  beginCarRequest,
  carListsFor,
  failureOf,
  findTrack,
  isGone,
  mixSlot,
  parseMediaId,
  pickIndex,
  previewOf,
  withTimeout,
  type Failure,
} from './carLogic'
import { getNowPlaying } from './nowPlayingStore'
import { setPlayContext, type PlayContext } from './playContext'

/**
 * Android Auto's side of the app, laid out like YouTube Music's: a Home tab
 * (quick access, recently played, mixes, top, suggestions), Explore (genres and
 * moods) and Library, plus the car's search box. It answers the browse and
 * search requests and plays what is picked there or asked for by voice. Native
 * only; the service in `media/PlaybackService.java` forwards the requests here.
 *
 * Media ids: the tabs `home`, `explore` and `library`; the folders `playlists`,
 * `albums`, `artists`, `downloads` and `exp|<slug>` (a genre or mood);
 * `list|<list>` for a list of songs and `track|<list>|<index>|<video_id>` for a
 * song in one. <list> is `liked`, `songs`, `recent`, `top`, `sugg`,
 * `mix:<id>`, `pl:<id>`, `off:<id>` (a download, `off:*` all of them),
 * `alb:<key>`, `art:<name>`, `ex:<slug>`, `ytpl:<id>` or `q:<query>` (a
 * search), with what follows the colon URI-encoded.
 */
type Collection = { items: LibraryItem[]; context: PlayContext | null }
type Offline = ReturnType<typeof useOffline>
/** `signedIn` is also true while the session is still being checked.
 *  `localOnly`: not signed in, but the session that ended left its downloads,
 *  which still play. `flags.degraded` is set when a list is built from the
 *  downloads for lack of a connection. */
type Deps = {
  qc: QueryClient
  t: TFn
  offline: Offline
  player: PlayerActions
  signedIn: boolean
  localOnly: boolean
  /** Whose lists these are. */
  userId: string | undefined
  flags?: { degraded: boolean }
}

/** Plenty for a car screen, and keeps the answer well under Binder's limit. */
const MAX_ITEMS = 300
/** Songs per section on Home. */
const ROW = 12

const playlistsQuery = {
  queryKey: ['playlists', 'mine'],
  queryFn: () => api.playlists({ owner: 'me' }),
  staleTime: 60_000,
}
// The same as Library › Playlists, for the public ones of others.
const allPlaylistsQuery = {
  queryKey: ['playlists', 'all'],
  queryFn: () => api.playlists(),
  staleTime: 60_000,
}
const othersPublic = (r: { items: PlaylistSummary[] } | null) => (r?.items ?? []).filter((p) => !p.is_owner && p.visibility === 'public')
// Same keys as the pages, so the car and the app share what they've loaded.
const suggestionsQuery = {
  queryKey: ['catalog-suggestions', 0],
  queryFn: () => api.suggestions({ limit: 18 }),
  staleTime: 10 * 60_000,
}
const exploreCategoryQuery = (slug: string) => ({
  queryKey: ['explore', slug],
  queryFn: () => api.exploreCategory(slug),
  staleTime: 10 * 60_000,
})
const explorePlaylistQuery = (id: string) => ({
  queryKey: ['explore', 'playlist', id],
  queryFn: () => api.explorePlaylist(id),
  staleTime: 10 * 60_000,
})
const discoverQuery = (q: string, scope: 'local' | 'external') => ({
  queryKey: ['discover', scope, q],
  queryFn: () =>
    scope === 'local'
      ? api.discover({ q, scope, limit: 40 })
      : api.discover({ q, scope, external_limit: 20 }),
  staleTime: scope === 'local' ? 30_000 : 5 * 60_000,
})

const enc = encodeURIComponent
const rowToItem = (r: PlaylistTrackRow): LibraryItem => ({ ...r, source_playlist_title: null })
const exploreItem = (s: ExploreTrack): LibraryItem => (s.catalog ? catalogToLibrary(s.catalog) : toPreviewItem(s))
// Both parts, as the mix's page lists them: Fresh Finds is mostly external.
const mixItems = (m: DailyMix) => [...m.tracks.map(catalogToLibrary), ...m.external.map(toPreviewItem)]
const coverOf = (t: { video_id: string; thumbnail_url: string | null }) =>
  offlineIndex.getCover(t.video_id) ?? t.thumbnail_url
const byTitle = (a: LibraryItem, b: LibraryItem) =>
  (a.title ?? '').localeCompare(b.title ?? '', undefined, { sensitivity: 'base' })
const songs = (t: TFn, n: number) => t('common.tracks', { n })

/** One cover, or four for the collage; same rule as the app. */
function art(urls: readonly string[]): string[] {
  return urls.length >= 4 ? urls.slice(0, 4) : urls.slice(0, 1)
}

/** How long the car waits on the server for a list: with something cached,
 *  that's shown instead after a short while. */
const FETCH_MS = 6_000
const CACHED_FETCH_MS = 2_500
/** Home answers with the sections ready by then; the car waits 12 s. */
const SECTION_MS = 5_000
/** All of a search; the car gives up after 10 s. */
const SEARCH_MS = 7_500
/** Lists the snapshot gets through before it stops. */
const SNAPSHOT_MS = 60_000
/** How long the artists folder waits for the artists' photos. */
const PHOTOS_MS = 2_500
/** A cold start from the car gets here before the downloads are read. */
const OFFLINE_WAIT_MS = 3_000

/** CarError with a checked i18n key: carLogic can't import the dictionary. */
const carError = (reason: Failure, key?: MsgKey, params?: TParams) => new CarError(reason, key, params)

const offlineReady = ({ offline }: Deps) => withTimeout(offline.whenReady(), OFFLINE_WAIT_MS).catch(() => undefined)

type CarQuery<T> = { queryKey: readonly unknown[]; queryFn: () => Promise<T>; staleTime?: number }

/** When a request last failed for lack of a connection (0 after one that worked). */
let netDownAt = 0
const offlineNow = () => navigator.onLine === false || Date.now() - netDownAt < 30_000
const degrade = ({ flags }: Deps) => {
  if (flags) flags.degraded = true
}

/** fetchQuery for the car, which never comes to the front: no retry, a time
 *  limit, and what's cached when the server is slow or down. `late` runs if
 *  the fetch finishes after the limit. */
async function carFetch<T>(qc: QueryClient, q: CarQuery<T>, ms = FETCH_MS, late?: () => void): Promise<T> {
  // A retry held until the app is in front would hand this fetch the same
  // promise, and it'd never settle.
  if (qc.getQueryState(q.queryKey)?.fetchStatus === 'paused') {
    await qc.cancelQueries({ queryKey: q.queryKey, exact: true })
  }
  const cached = qc.getQueryData<T>(q.queryKey)
  // 'always': with no connection, fail now rather than wait for one.
  const queryFn = () =>
    q.queryFn().then(
      (r) => ((netDownAt = 0), r),
      (e: unknown) => {
        if (failureOf(e) === 'network') netDownAt = Date.now()
        throw e
      },
    )
  const p = qc.fetchQuery({ ...q, queryFn, retry: false, networkMode: 'always' })
  try {
    return await withTimeout(p, cached === undefined ? ms : Math.min(ms, CACHED_FETCH_MS))
  } catch (e) {
    if (late && e instanceof TimeoutError) p.then(late, () => undefined)
    // Not for a 401 or a 404: that list is gone for good.
    if (cached !== undefined && failureOf(e) === 'network') return cached
    throw e
  }
}

/** The liked songs, or what's downloaded when there's no server. For Liked
 *  Songs themselves (`liked`), not every download: their saved copy. */
async function libraryItems(deps: Deps, liked = false): Promise<LibraryItem[]> {
  const { qc, offline } = deps
  const downloaded = () => (degrade(deps), (liked ? offline.offlineTracksFor('liked') : offline.downloadedTracks()).map(rowToItem))
  let items: LibraryItem[]
  try {
    items = (await carFetch(qc, libraryQuery)).items
  } catch (e) {
    const local = downloaded()
    if (!local.length) throw e
    return local
  }
  if (!offlineNow()) return items
  // Kept in memory, so no request fails: with no connection only what's
  // downloaded can play.
  const playable = items.filter(isDownloaded)
  return playable.length ? (degrade(deps), playable) : downloaded()
}

// What the car searched for lately, so picking a result doesn't search again.
const searches = new Map<string, LibraryItem[]>()

const changedLists = new Set<string>()
let changedTimer: ReturnType<typeof setTimeout> | undefined

/** The car reloads these lists if it's showing them. Batched: a like or a
 *  download touches several at once. */
function changed(parentIds: string[]): void {
  for (const id of parentIds) changedLists.add(id)
  changedTimer ??= setTimeout(() => {
    changedTimer = undefined
    const ids = [...changedLists]
    changedLists.clear()
    void NativeMedia.browseChanged({ parentIds: ids }).catch(() => undefined)
  }, 1_000)
}

/** The lists built from the downloads. */
const offlineLists = ({ offline }: Deps) => [
  'library',
  'downloads',
  'list|off:*',
  ...offline.downloadedCollections().map((c) => `list|off:${enc(c.id)}`),
]

/** Catalog matches first, then YouTube Music's (played without downloading). */
async function searchSongs(q: string, { qc }: Deps): Promise<LibraryItem[]> {
  let failure: unknown
  const soft = <T,>(p: Promise<T>) => p.catch((e: unknown) => ((failure = e), null))
  const [local, external] = await Promise.all([
    soft(carFetch(qc, discoverQuery(q, 'local'), SEARCH_MS)),
    soft(carFetch(qc, discoverQuery(q, 'external'), SEARCH_MS)),
  ])
  if (!local && !external) throw failure
  const seen = new Set<string>()
  const out: LibraryItem[] = []
  const add = (it: LibraryItem) => {
    if (!seen.has(it.video_id)) (seen.add(it.video_id), out.push(it))
  }
  for (const c of local?.db ?? []) add(catalogToLibrary(c))
  for (const c of external?.db ?? []) add(catalogToLibrary(c))
  for (const e of external?.external ?? []) add(toPreviewItem(e))
  searches.set(q, out)
  if (searches.size > 8) searches.delete(searches.keys().next().value!)
  return out
}

async function collection(list: string, deps: Deps): Promise<Collection> {
  const { qc, t, offline } = deps
  const colon = list.indexOf(':')
  const kind = colon < 0 ? list : list.slice(0, colon)
  const arg = colon < 0 ? '' : decodeURIComponent(list.slice(colon + 1))
  switch (kind) {
    case 'liked':
      return { items: await libraryItems(deps, true), context: { label: t('playlist.liked'), to: '/playlists/liked', kind: 'liked' } }
    case 'songs':
      return { items: [...(await libraryItems(deps))].sort(byTitle), context: { label: t('search.songs'), to: '/library' } }
    case 'recent': {
      const r = await carFetch(qc, recentQuery)
      return { items: r.items.map(catalogToLibrary), context: { label: t('home.recent'), to: '/' } }
    }
    case 'top': {
      const s = await carFetch(qc, statsQuery)
      return { items: s.top_tracks.map(catalogToLibrary), context: { label: t('home.top'), to: '/stats' } }
    }
    case 'sugg': {
      const r = await carFetch(qc, suggestionsQuery)
      return { items: r.external.map(toPreviewItem), context: { label: t('home.suggestions'), to: '/' } }
    }
    case 'mix': {
      let lineup: DailyMixesResponse | null = null
      let failure: unknown = carError('notFound')
      try {
        lineup = await carFetch(qc, dailyMixesQuery(0))
      } catch (e) {
        failure = e
      }
      const slot = mixSlot(arg)
      const mix =
        lineup?.mixes.find((m) => m.id === arg) ??
        findCachedMix(qc, arg) ??
        // Ids change every day, and the car may still show yesterday's.
        (slot === null ? undefined : lineup?.mixes.find((m) => mixSlot(m.id) === slot))
      if (!mix) throw failure
      return {
        items: mixItems(mix),
        context: { label: mixText(mix, t).title, to: `/mixes/${enc(mix.id)}`, kind: 'mix' },
      }
    }
    case 'pl': {
      const to = `/playlists/${enc(arg)}`
      try {
        const p = await carFetch(qc, { queryKey: ['playlist', arg], queryFn: () => api.playlist(arg), staleTime: 60_000 })
        return { items: p.tracks.map(rowToItem), context: { label: p.name, to, kind: 'playlist' } }
      } catch (e) {
        // Deleted or made private: its copy on the phone goes too.
        if (isGone(e)) {
          await offline.removePlaylist(arg).catch(() => undefined)
          throw e
        }
        const rows = offline.offlineTracksFor(arg)
        if (!rows.length) throw e
        degrade(deps)
        return { items: rows.map(rowToItem), context: { label: offline.playlistName(arg) ?? '', to, kind: 'playlist' } }
      }
    }
    case 'off':
      // Where the app shows them, so the player can lead back there.
      if (arg === '*') {
        return { items: offline.downloadedTracks().map(rowToItem), context: { label: t('car.allDownloads'), to: '/library?tab=offline' } }
      }
      return {
        items: offline.offlineTracksFor(arg).map(rowToItem),
        context: {
          label: offline.playlistName(arg) ?? '',
          to: `/playlists/${enc(arg)}`,
          kind: arg === 'liked' ? 'liked' : arg.startsWith('album:') ? 'album' : 'playlist',
        },
      }
    case 'alb': {
      const album = groupLibraryAlbums(await libraryItems(deps), coverOf).find((a) => a.key === arg)
      if (!album) throw carError('notFound')
      return {
        items: album.tracks,
        context: { label: album.title, to: albumPath(album.title, album.artist), kind: 'album' },
      }
    }
    case 'art': {
      const name = arg.toLocaleLowerCase()
      const items = (await libraryItems(deps)).filter((it) =>
        splitArtists(it.artist).some((n) => n.toLocaleLowerCase() === name),
      )
      // The list stays your songs by them (opening it asks YouTube Music
      // nothing, nor does the car's snapshot); the player then keeps to them.
      return { items, context: { label: arg, to: artistPath(arg), kind: 'artist' } }
    }
    case 'ex': {
      const d = await carFetch(qc, exploreCategoryQuery(arg))
      return { items: d.songs.map(exploreItem), context: { label: exploreTitle(d.category), to: `/explore/${enc(arg)}` } }
    }
    case 'ytpl': {
      const p = await carFetch(qc, explorePlaylistQuery(arg))
      return { items: p.tracks.map(exploreItem), context: { label: p.playlist.title, to: ytmPlaylistPath(arg) } }
    }
    case 'q':
      return { items: searches.get(arg) ?? (await searchSongs(arg, deps)), context: null }
  }
  throw carError('notFound')
}

function songRows(list: string, items: LibraryItem[], max = MAX_ITEMS): CarItem[] {
  return items.slice(0, max).map((it, i) => {
    const cover = coverOf(it)
    return {
      id: `track|${list}|${i}|${it.video_id}`,
      title: it.title ?? it.video_id,
      subtitle: it.artist ?? undefined,
      art: cover ? [cover] : undefined,
      playable: true,
    }
  })
}

const inGroup = (group: string, style?: CarItem['style']) => (it: CarItem): CarItem => ({ ...it, group, style })

function likedItem(t: TFn, items: LibraryItem[] | null, count: number): CarItem {
  return {
    id: 'list|liked',
    title: t('playlist.liked'),
    subtitle: songs(t, items?.length ?? count),
    art: art(collageCovers(items ?? [], coverOf)),
    children: 'list',
  }
}

function playlistItem(t: TFn, p: PlaylistSummary): CarItem {
  return {
    id: `list|pl:${enc(p.id)}`,
    title: p.name,
    subtitle: songs(t, p.track_count),
    art: p.cover_url ? [p.cover_url] : art(p.cover_urls ?? []),
    children: 'list',
  }
}

/** What's on the phone, for when the server can't be reached. */
function downloads({ t, offline }: Deps): CarItem[] {
  const collections = offline.downloadedCollections()
  if (!collections.length) return []
  const all = offline.downloadedTracks()
  return [
    {
      id: 'list|off:*',
      title: t('car.allDownloads'),
      subtitle: songs(t, all.length),
      art: art(collageCovers(all, coverOf)),
      children: 'list',
    },
    ...collections.map((c) => ({
      id: `list|off:${enc(c.id)}`,
      title: c.name,
      subtitle: songs(t, c.trackCount),
      art: c.cover ? [c.cover] : art(collageCovers(offline.offlineTracksFor(c.id), coverOf)),
      children: 'list' as const,
    })),
  ]
}

/** The app's home page, section by section; a section that fails or is late
 *  is left out. */
async function home(deps: Deps): Promise<CarItem[]> {
  const { qc, t } = deps
  // A section that comes in later (mixes and suggestions can take 10 s cold)
  // reloads Home in the car.
  const late = () => changed(['home'])
  const soft = <T,>(q: CarQuery<T>) => carFetch(qc, q, SECTION_MS, late).catch(() => null)
  const [lists, liked, recent, mixes, stats, sugg] = await Promise.all([
    soft(playlistsQuery),
    soft(libraryQuery),
    soft(recentQuery),
    soft(dailyMixesQuery(0)),
    soft(statsQuery),
    soft(suggestionsQuery),
  ])
  const out: CarItem[] = []
  if (lists || liked) {
    const quick = [
      likedItem(t, liked?.items ?? null, lists?.liked_count ?? 0),
      ...(lists?.items ?? []).filter((p) => p.is_owner).slice(0, 5).map((p) => playlistItem(t, p)),
    ]
    out.push(...quick.map(inGroup(t('car.quick'), 'grid')))
  }
  if (recent?.items.length) {
    out.push(...songRows('recent', recent.items.map(catalogToLibrary), ROW).map(inGroup(t('home.recent'), 'grid')))
  }
  if (mixes?.mixes.length) {
    const group = t(mixes.personalized === false ? 'home.mixesGeneric' : 'home.mixes')
    out.push(
      ...mixes.mixes.map((m) => {
        const { title, subtitle } = mixText(m, t)
        return inGroup(group, 'grid')({ id: `list|mix:${enc(m.id)}`, title, subtitle, art: art(m.cover_urls), children: 'list' })
      }),
    )
  }
  if (stats?.top_tracks.length) {
    out.push(...songRows('top', stats.top_tracks.map(catalogToLibrary), ROW).map(inGroup(t('home.top'), 'grid')))
  }
  if (sugg?.external.length) {
    out.push(...songRows('sugg', sugg.external.map(toPreviewItem), ROW).map(inGroup(t('home.suggestions'), 'grid')))
  }
  if (!out.length) {
    degrade(deps)
    out.push(...downloads(deps).map(inGroup(t('car.allDownloads'), 'grid')))
  }
  // Nothing at all: the service shows what it had last time.
  if (!out.length) throw new Error('nothing to show')
  return out
}

async function explore({ qc, t }: Deps): Promise<CarItem[]> {
  const o = await carFetch(qc, exploreQuery)
  const card = (group: string) => (c: ExploreCard): CarItem => ({
    id: `exp|${enc(c.slug)}`,
    title: exploreTitle(c),
    subtitle: c.artists.slice(0, 3).join(', ') || undefined,
    art: art(c.covers),
    group,
    style: 'grid',
    children: 'list',
  })
  return [...o.genres.map(card(t('explore.genres'))), ...o.moods.map(card(t('explore.moods')))]
}

async function exploreCategory(slug: string, { qc, t }: Deps): Promise<CarItem[]> {
  const d = await carFetch(qc, exploreCategoryQuery(slug))
  const now = songRows(`ex:${enc(slug)}`, d.songs.map(exploreItem), 40).map(inGroup(t('explore.now'), 'list'))
  const seen = new Set<string>()
  const playlists = d.shelves.flatMap((s) =>
    s.playlists
      .filter((p) => !seen.has(p.id) && seen.add(p.id))
      .map((p) =>
        inGroup(s.title, 'grid')({
          id: `list|ytpl:${enc(p.id)}`,
          title: p.title,
          subtitle: p.subtitle || undefined,
          art: p.thumbnail_url ? [p.thumbnail_url] : undefined,
          children: 'list',
        }),
      ),
  )
  return [...now, ...playlists]
}

function libraryRows({ t, offline }: Deps): CarItem[] {
  const row = (id: string, title: string, icon: CarIcon, children: CarItem['children'] = 'list'): CarItem => ({
    id,
    title,
    icon,
    style: 'list',
    children,
  })
  const rows = [
    row('list|recent', t('home.recent'), 'recent'),
    row('playlists', t('library.playlists'), 'playlists', 'grid'),
    row('albums', t('library.albums'), 'albums', 'grid'),
    row('list|songs', t('search.songs'), 'songs'),
    row('artists', t('library.artists'), 'artists', 'grid'),
  ]
  if (offline.downloadedCollections().length) rows.push(row('downloads', t('nav.downloads'), 'downloads', 'grid'))
  return rows
}

async function playlists(deps: Deps): Promise<CarItem[]> {
  const { qc, t } = deps
  try {
    const [lists, liked, all] = await Promise.all([
      carFetch(qc, playlistsQuery),
      carFetch(qc, libraryQuery).catch(() => null),
      carFetch(qc, allPlaylistsQuery).catch(() => null),
    ])
    return [
      likedItem(t, liked?.items ?? null, lists.liked_count ?? 0),
      ...lists.items.filter((p) => p.is_owner).map((p) => playlistItem(t, p)),
      ...othersPublic(all).map((p) => inGroup(t('library.publicPlaylists'))(playlistItem(t, p))),
    ].slice(0, MAX_ITEMS)
  } catch (e) {
    const offline = downloads(deps).slice(1)
    if (!offline.length) throw e
    degrade(deps)
    return offline
  }
}

/** The lists that are only the downloads: they open without a session. */
const isDownloadsList = (id: string) => id === 'downloads' || id.startsWith('list|off:') || id.startsWith('off:')

async function children(parentId: string, deps: Deps): Promise<CarItem[]> {
  const { t } = deps
  if (!deps.signedIn && parentId !== 'root' && !(deps.localOnly && isDownloadsList(parentId))) {
    // An empty folder only to say so; playing anything shows the sign-in error.
    const tab = ['home', 'explore', 'library'].includes(parentId)
    if (!tab) return []
    const signIn: CarItem = { id: 'signin', title: t('car.signIn'), children: 'list' }
    return parentId === 'library' && deps.localOnly
      ? [signIn, ...libraryRows(deps).filter((r) => r.id === 'downloads')]
      : [signIn]
  }
  switch (parentId) {
    case 'root':
      return [
        { id: 'home', title: t('nav.home'), icon: 'home' },
        { id: 'explore', title: t('car.explore'), icon: 'explore' },
        { id: 'library', title: t('car.library'), icon: 'library' },
      ]
    case 'home':
      return home(deps)
    case 'explore':
      return explore(deps)
    case 'library':
      return libraryRows(deps)
    case 'playlists':
      return playlists(deps)
    case 'albums': {
      const albums = groupLibraryAlbums(await libraryItems(deps), coverOf).sort((a, b) => b.latest.localeCompare(a.latest))
      return albums.slice(0, MAX_ITEMS).map((a) => ({
        id: `list|alb:${enc(a.key)}`,
        title: a.title,
        subtitle: a.artist ?? undefined,
        art: a.cover ? [a.cover] : undefined,
        children: 'list',
      }))
    }
    case 'artists': {
      const artists = groupLibraryArtists(await libraryItems(deps), splitArtists, coverOf)
        .sort((a, b) => b.count - a.count)
        .slice(0, MAX_ITEMS)
      // Their photos, as on the app's artist cards; with no connection, or
      // until they come, a cover of theirs.
      const photos = offlineNow() ? new Map<string, string | null | undefined>() : await artistImagesFor(artists.map((a) => a.name), PHOTOS_MS)
      return artists.map((a) => {
        const photo = photos.get(a.name) ?? a.cover
        return {
          id: `list|art:${enc(a.name)}`,
          title: a.name,
          subtitle: songs(t, a.count),
          art: photo ? [photo] : undefined,
          children: 'list',
        }
      })
    }
    case 'downloads':
      return downloads(deps)
  }
  if (parentId.startsWith('exp|')) return exploreCategory(decodeURIComponent(parentId.slice(4)), deps)
  if (parentId.startsWith('list|')) {
    const list = parentId.slice(5)
    return songRows(list, (await collection(list, deps)).items)
  }
  return []
}

/** The car's search box: your playlists by name, then songs. */
async function search(query: string, deps: Deps): Promise<CarItem[]> {
  const { qc, t } = deps
  const q = query.trim()
  if (!q || !deps.signedIn) return []
  const needle = q.toLocaleLowerCase()
  const [lists, all, found] = await Promise.allSettled([
    carFetch(qc, playlistsQuery, SEARCH_MS),
    carFetch(qc, allPlaylistsQuery, SEARCH_MS),
    searchSongs(q, deps),
  ])
  const matches = (p: PlaylistSummary) => p.name.toLocaleLowerCase().includes(needle)
  const named = [
    ...(lists.status === 'fulfilled' ? lists.value.items : [])
      .filter((p) => p.is_owner && matches(p))
      .map((p) => inGroup(t('library.playlists'), 'grid')(playlistItem(t, p))),
    ...othersPublic(all.status === 'fulfilled' ? all.value : null)
      .filter(matches)
      .map((p) => inGroup(t('library.publicPlaylists'), 'grid')(playlistItem(t, p))),
  ]
  if (found.status === 'rejected' && !named.length) throw found.reason
  const items = found.status === 'fulfilled' ? found.value : []
  const rows = songRows(`q:${enc(q)}`, items).map((row, i) =>
    inGroup(items[i].codec === 'preview' ? t('search.onYtm') : t('search.inLibrary'), 'list')(row),
  )
  return [...named, ...rows]
}

/** The account the car shows, or its downloads alone once its session has ended. */
const whose = ({ signedIn, localOnly, userId }: Deps) => (signedIn ? userId : localOnly ? `local:${userId}` : undefined)

/** `current` turns false once the car asks for something else. */
type Current = () => boolean

const isDownloaded = (it: LibraryItem) => offlineIndex.has(it.video_id, it.codec, it.bitrate)

/** A song from whatever has it cached, the liked songs last. */
async function findSong(videoId: string, { qc, offline }: Deps): Promise<LibraryItem | null> {
  const scan = () =>
    findTrack(
      [offline.downloadedTracks(), ...qc.getQueryCache().getAll().map((q) => q.state.data), [...searches.values()]],
      videoId,
    )
  const hit = scan()
  if (hit) return hit
  await carFetch(qc, libraryQuery).catch(() => null)
  return scan()
}

async function playFromId(mediaId: string, deps: Deps, current: Current): Promise<void> {
  const target = parseMediaId(mediaId)
  if (!target) throw carError('notFound')
  if (!deps.signedIn && !(deps.localOnly && isDownloadsList(target.list))) throw carError('auth')
  await offlineReady(deps)
  if (target.kind === 'list') {
    const { items, context } = await collection(target.list, deps)
    if (!items.length) throw carError('notFound')
    if (!current()) return
    setPlayContext(context)
    deps.player.play(items, 0)
    return
  }
  let col: Collection = { items: [], context: null }
  let failure: unknown = null
  const flags = { degraded: false }
  try {
    col = await collection(target.list, { ...deps, flags })
  } catch (e) {
    failure = e
  }
  if (failure !== null && failureOf(failure) === 'auth') throw failure
  let queue = col.items
  let at = pickIndex(queue, target.index, target.videoId)
  if (at < 0) {
    // The list changed since the car got it: play that song, not another.
    const song = await findSong(target.videoId, deps)
    queue = [song ?? previewOf(target.videoId), ...queue.filter((it) => it.video_id !== target.videoId)]
    at = 0
  }
  const noNetwork = navigator.onLine === false || flags.degraded || (failure !== null && failureOf(failure) === 'network')
  if (noNetwork && !isDownloaded(queue[at])) throw carError('network', 'car.notDownloaded')
  if (!current()) return
  setPlayContext(col.context)
  deps.player.play(queue, at)
}

/** "Play X on MUSA": a playlist by name, else liked songs that match,
 *  else a search; with no query, resume or start the liked songs. */
async function playFromSearch(query: string, deps: Deps, current: Current): Promise<void> {
  if (!deps.signedIn) throw carError('auth')
  await offlineReady(deps)
  const q = query.trim()
  if (!q) {
    if (getNowPlaying().key) {
      if (current()) deps.player.resume()
      return
    }
    return playFromId('list|liked', deps, current).catch((e) => {
      throw failureOf(e) === 'notFound' ? carError('notFound', 'car.nothingToPlay') : e
    })
  }
  const needle = q.toLocaleLowerCase()
  const [lists, all, liked] = await Promise.all([
    carFetch(deps.qc, playlistsQuery).catch(() => null),
    carFetch(deps.qc, allPlaylistsQuery).catch(() => null),
    libraryItems(deps).catch(() => []),
  ])
  // Yours first, then the public ones of others.
  const named = (p: PlaylistSummary) => p.name.toLocaleLowerCase().includes(needle)
  const playlist = lists?.items.find(named) ?? othersPublic(all).find(named)
  if (playlist) return playFromId(`list|pl:${enc(playlist.id)}`, deps, current)
  let hits = liked.filter((it) =>
    [it.title, it.artist, it.album].some((s) => s?.toLocaleLowerCase().includes(needle)),
  )
  if (!hits.length) hits = await searchSongs(q, deps)
  if (!hits.length) throw carError('notFound', 'search.noResults', { q })
  if (!current()) return
  setPlayContext(null)
  deps.player.play(hits, 0)
}

/** Lists the snapshot doesn't open: each would cost a YouTube Music request,
 *  and with the app closed the car can't play them anyway. */
const skipInSnapshot = (id: string) => /^(exp\||list\|(ex|ytpl):)/.test(id)

/** Every list the car can open, for the service to answer with while the app is
 *  closed: it has no WebView to ask then. Lists that fail to load, or aren't
 *  reached in time, are left out, and the service keeps its previous copy. */
async function snapshot(deps: Deps): Promise<Record<string, CarItem[]>> {
  const lists: Record<string, CarItem[]> = {}
  const until = Date.now() + SNAPSHOT_MS
  const visited = new Set<string>()
  const walk = async (parentId: string) => {
    if (visited.has(parentId) || Date.now() >= until) return
    visited.add(parentId)
    const flags = { degraded: false }
    let items: CarItem[]
    try {
      items = await withTimeout(children(parentId, { ...deps, flags }), until - Date.now())
    } catch {
      return
    }
    // The downloads-only stand-in would replace the real list for the car.
    if (flags.degraded) return
    lists[parentId] = items
    for (const it of items) if (!it.playable && !skipInSnapshot(it.id)) await walk(it.id)
  }
  await walk('root')
  return lists
}

const FAILURE_TEXT: Record<CarFailure, MsgKey> = {
  auth: 'car.signIn',
  network: 'car.offline',
  notFound: 'car.notFound',
  endOfQueue: 'car.failed',
  other: 'car.failed',
}

/** Wait after start-up; going to the background syncs again, but not twice
 *  within a minute (switching apps back and forth). */
const SYNC_DELAY_MS = 8_000
const SYNC_GAP_MS = 60_000
/** After the downloads change (a list saved, covers swapped for bigger ones,
 *  which deletes the old files the car's copy points to), once they've been
 *  still this long. */
const RESYNC_MS = 30_000

export function AndroidAuto() {
  const qc = useQueryClient()
  const t = useT()
  const offline = useOffline()
  // The car is plugged into this phone: it plays here, whatever plays elsewhere.
  const player = useLocalPlayerActions()
  const { user, local, loading } = useAuth()
  const signedIn = !!user || loading
  const localOnly = !signedIn && !!local
  const userId = user?.user_id ?? (localOnly ? local!.user_id : undefined)
  const deps = useRef<Deps>({ qc, t, offline, player, signedIn, localOnly, userId })
  deps.current = { qc, t, offline, player, signedIn, localOnly, userId }

  // Signed in, out or as someone else: the tabs again, once this render is in
  // (clearBrowse can reach the car first), and a fresh search memory.
  const who = whose(deps.current)
  const lastUser = useRef(who)
  useEffect(() => {
    if (lastUser.current === who) return
    lastUser.current = who
    searches.clear()
    changed(['home', 'explore', 'library'])
  }, [who])

  useEffect(() => {
    // Data the car may be showing, changed in the app: a like, a new playlist, a download.
    const seen = new Map<string, unknown>()
    const offQueries = qc.getQueryCache().subscribe((e) => {
      if (e.type !== 'updated' || e.action.type !== 'success') return
      const ids = carListsFor(e.query.queryKey)
      if (!ids) return
      const before = seen.get(e.query.queryHash)
      seen.set(e.query.queryHash, e.query.state.data)
      // Same data is the same object (structural sharing).
      if (before !== undefined && before !== e.query.state.data) changed(ids)
    })
    let offlineTimer: ReturnType<typeof setTimeout> | undefined
    const offOffline = offlineIndex.subscribe(() => {
      clearTimeout(offlineTimer)
      offlineTimer = setTimeout(() => changed(offlineLists(deps.current)), 2_000)
    })
    return () => {
      offQueries()
      offOffline()
      clearTimeout(offlineTimer)
    }
  }, [qc])

  useEffect(() => {
    const answer = async (requestId: string, load: () => Promise<CarItem[]>) => {
      let items: CarItem[] | undefined
      try {
        items = await load()
      } catch {
        // The service answers with what it showed last time (nothing, for a search).
      }
      void NativeMedia.browseResult({ requestId, items })
    }
    // Without this the car keeps "connecting" and then shows nothing.
    const play = (run: (current: Current) => Promise<void>) => {
      const current = beginCarRequest()
      run(current).catch((e: unknown) => {
        if (!current()) return
        const { t } = deps.current
        const reason = failureOf(e)
        const own = e instanceof CarError ? e : null
        const message = own?.key ? t(own.key as MsgKey, own.params) : t(FAILURE_TEXT[reason])
        void NativeMedia.playFailed({ message, reason }).catch(() => undefined)
      })
    }
    const subs = [
      NativeMedia.addListener('browse', ({ requestId, parentId }) =>
        void answer(requestId, async () => {
          await offlineReady(deps.current)
          return children(parentId, deps.current)
        }),
      ),
      NativeMedia.addListener('search', ({ requestId, query }) =>
        void answer(requestId, () => search(query, deps.current)),
      ),
      NativeMedia.addListener('playFromId', ({ mediaId }) =>
        play((current) => playFromId(mediaId, deps.current, current)),
      ),
      NativeMedia.addListener('playFromSearch', ({ query }) =>
        play((current) => playFromSearch(query, deps.current, current)),
      ),
      NativeMedia.addListener('skipToQueueItem', ({ id }) => {
        beginCarRequest()
        deps.current.player.jumpTo(id)
      }),
    ]
    return () => {
      for (const s of subs) void s.then((h) => h.remove())
    }
  }, [])

  // Keep the service's copy current: shortly after start-up and whenever the
  // app goes to the background, which is usually right before the drive.
  useEffect(() => {
    let last = 0
    let lastUser: string | undefined
    let running = false
    // Changes to the downloads, and how many the car's copy has seen: one
    // that hasn't seen them all is synced again even within the minute.
    let changes = 0
    let synced = 0
    const sync = async () => {
      const who = whose(deps.current)
      if (running || who === undefined || (who === lastUser && Date.now() - last < SYNC_GAP_MS)) return
      running = true
      try {
        await offlineReady(deps.current)
        const seen = changes
        const lists = await snapshot(deps.current)
        // Signed out or another account meanwhile: the car's copy was cleared
        // for it, and these lists are the old account's.
        if (whose(deps.current) !== who) return
        if (Object.keys(lists).length) {
          await NativeMedia.cacheBrowse({ lists })
          last = Date.now()
          lastUser = who
          synced = seen
          // Changed again while this one went.
          if (synced !== changes) later()
        }
      } catch {
        // Next time.
      } finally {
        running = false
      }
    }
    // A copy that hasn't seen every change isn't fresh, however recent.
    const syncUnseen = () => {
      if (synced !== changes) last = 0
      void sync()
    }
    const timer = window.setTimeout(() => void sync(), SYNC_DELAY_MS)
    let resync: ReturnType<typeof setTimeout> | undefined
    function later() {
      clearTimeout(resync)
      resync = setTimeout(syncUnseen, Math.max(RESYNC_MS, last + SYNC_GAP_MS - Date.now()))
    }
    const offOffline = offlineIndex.subscribe(() => {
      changes++
      later()
    })
    // Leaving the app, not the page going hidden: the plugin shows the page
    // for a moment to wake it for each command from the car.
    const sub = App.addListener('appStateChange', ({ isActive }) => {
      if (!isActive) syncUnseen()
    })
    return () => {
      window.clearTimeout(timer)
      clearTimeout(resync)
      offOffline()
      void sub.then((h) => h.remove())
    }
  }, [])

  return null
}
