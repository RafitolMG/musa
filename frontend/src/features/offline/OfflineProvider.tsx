/**
 * Owns the on-device download lifecycle: hydrates the offline index from the
 * disk manifest on mount, downloads/removes playlists, and exposes synchronous
 * lookups + per-playlist progress to the UI. The audio player reads the index
 * directly (see offlineIndex); this provider is what the playlist screen drives.
 *
 * Downloads belong to the account that made them: one account never sees,
 * plays from or removes another's, even where both saved the same files.
 *
 * Entirely inert off-native — `supported` is false, the index stays empty, and
 * the playlist screen hides its download button accordingly.
 */
import {
  createContext,
  useCallback,
  useContext,
  useEffect,
  useMemo,
  useRef,
  useState,
  type ReactNode,
} from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { useAuth } from '@/features/auth/AuthProvider'
import { ApiError, api, ensureMediaToken } from '@/shared/api/client'
import { libraryQuery } from '@/features/tracks/likes'
import type { LibraryResponse, PlaylistTrackRow } from '@/shared/api/types'
import { libraryToPlaylistRow } from '@/shared/lib/libraryItem'
import { mayDownloadInBackground } from '@/shared/lib/backgroundData'
import { limitResize, resizeLimited } from '@/features/player/nativeCover'
import { coverCandidates, refreshCovers, saveFirstCover, type CoverIO } from './coverRefresh'
import { backfillListCovers, fetchListCover, syncListCover, type ListCoverIO } from './listCovers'
import { syncDue, syncLists } from './listSync'
import { offlineIndex } from './offlineIndex'
import {
  adoptRenamed,
  albumCopy,
  applyListCovers,
  basename,
  claimUnowned,
  collectionKey,
  collectionTracks,
  dropCollections,
  emptyManifest,
  failureOf,
  isMisnamed,
  leftovers,
  listCoverStale,
  listOrder,
  mirrorCollection,
  misnamed,
  otherBytes as othersSize,
  otherKeys,
  pruneMissing,
  refreshFacts,
  refreshedCoverRel,
  saveable,
  serverRefused,
  trackKey,
  unusedFiles,
  userCollections,
  userKeys,
  userTracks,
  type FileStat,
  type Manifest,
  type ManifestEntry,
  type SaveFailure,
} from './manifest'
import * as storage from './storage'

type Progress = { done: number; total: number }

/** Tracks a download couldn't save, and why when the user can do something
 *  about it. */
export type DownloadResult = { failed: number; reason: SaveFailure | null }

export type SaveOptions = {
  /** The app saving on its own the songs a list saved whole gained: what it
   *  can't save now waits for another time, and the copy stays one saved
   *  whole. */
  background?: boolean
  /** An album's id on YouTube Music (see CollectionMeta.ytmId). */
  ytmId?: string | null
}

type OfflineCtx = {
  supported: boolean
  ready: boolean
  /** Resolves once the manifest is loaded (at once off-native), for code that
   *  can't wait for a re-render: before it, nothing reads as downloaded. */
  whenReady: () => Promise<void>
  /** What the signed-in account's downloads take on disk. */
  totalBytes: number
  /** What other accounts' downloads take, which this one doesn't see. */
  otherBytes: number
  removeOthers: () => Promise<void>
  /** What files no download refers to take: see unusedFiles. */
  unusedBytes: number
  removeUnused: () => Promise<void>
  /** Truthy when a copy of this exact track is on disk. */
  isDownloaded: (videoId: string, codec: string, bitrate: string) => boolean
  /** Active download progress for a playlist, or null when idle. */
  progressFor: (playlistId: string) => Progress | null
  /** `cover`: the playlist's own cover, saved with it; undefined for Liked
   *  Songs and albums, and where it isn't known. */
  downloadPlaylist: (
    playlistId: string,
    playlistName: string,
    tracks: PlaylistTrackRow[],
    cover?: string | null,
    opts?: SaveOptions,
  ) => Promise<DownloadResult>
  removePlaylist: (playlistId: string) => Promise<void>
  /** Keep a saved playlist as its list is now (see mirrorCollection): name,
   *  order, without the songs taken out of it, what the rows say about its
   *  songs, and with its cover as `cover` says. Nothing when it isn't saved. */
  mirror: (playlistId: string, playlistName: string, tracks: PlaylistTrackRow[], cover?: string | null) => Promise<void>
  /** Remove every download of the signed-in account. */
  removeAll: () => Promise<void>
  /** The tracks (see trackKey) saved for this playlist or album, or null when
   *  it was never saved. A track saved for another one doesn't count. */
  savedTracks: (playlistId: string) => Set<string> | null
  /** Tracks downloaded for a playlist, rebuilt from the on-disk manifest — used
   *  to render the playlist with no network. Empty when nothing is downloaded. */
  offlineTracksFor: (playlistId: string) => PlaylistTrackRow[]
  /** Saved name of a downloaded playlist, or null. */
  playlistName: (playlistId: string) => string | null
  /** The id an album's copy is saved under (see albumCopy in manifest), or
   *  null when it isn't saved. */
  albumCopy: (ids: string[], ytmId?: string | null) => string | null
  /** Record an album copy's YouTube Music id, so it's found from that page
   *  with no connection. */
  noteAlbumId: (id: string, ytmId: string) => Promise<void>
  /** The playlist's own cover saved on the device, or null. With `from`, only
   *  if it was saved from that URL: the list may have another one by now. */
  savedCover: (playlistId: string, from?: string | null) => string | null
  /** Everything on disk, for browsing with no network. Ids are playlist ids or
   *  the synthetic `album:<key>` used for downloaded albums. */
  downloadedCollections: () => DownloadedCollection[]
  /** Every downloaded track, playable with no network. The fallback the online
   *  views fall back *to* — deliberately not a cached copy of the catalog,
   *  which would list tracks that can't play offline. */
  downloadedTracks: () => PlaylistTrackRow[]
}

export type DownloadedCollection = {
  id: string
  name: string
  trackCount: number
  isAlbum: boolean
  /** The playlist's own cover, saved on the device. */
  cover: string | null
}

const Ctx = createContext<OfflineCtx | null>(null)

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => (resolve = r))
  return { promise, resolve }
}

/** How long after the downloads are ready the covers are looked at (see
 *  coverRefresh): the start has more urgent things to load. */
const COVER_REFRESH_DELAY_MS = 20_000

/** The saved Liked Songs follow the likes this long after they last
 *  changed, as a saved list follows its page (see useOfflineMirror). */
const LIKED_MIRROR_DELAY_MS = 2_000

/** When the saved playlists were last brought in line with the server, per
 *  account (see listSync). */
const LISTS_SYNCED_KEY = 'ytdl.offline.listsSyncedAt'

/** The most playlists the server lists in one go. */
const LISTS_LIMIT = 500

/** When this run of the app began: files written since may be on their way
 *  into the manifest (see unusedFiles). */
const startedAt = Date.now()

const toRow = (e: ManifestEntry, i: number): PlaylistTrackRow => ({
  video_id: e.video_id,
  codec: e.codec,
  bitrate: e.bitrate,
  title: e.title,
  artist: e.artist,
  album: e.album ?? null,
  album_artist: e.album_artist ?? null,
  release_year: e.release_year ?? null,
  duration_sec: e.duration_sec,
  thumbnail_url: e.thumbnail_url,
  source_url: e.source_url,
  file_size: null,
  position: i,
  added_at: '',
})

/** Give the entries stored under an old file name the right one. Returns the
 *  listing as it is afterwards, or null when nothing was renamed. */
async function renameMisnamed(m: Manifest, files: FileStat[]): Promise<FileStat[] | null> {
  const byName = new Map(files.map((f) => [f.name, f]))
  let changed = false
  for (const { entry, to } of misnamed(m)) {
    const from = byName.get(basename(entry.audioFile))
    if (!from || !(await storage.renameFile(entry.audioFile, to))) continue
    byName.delete(from.name)
    byName.set(basename(to), { ...from, name: basename(to) })
    entry.audioFile = to
    changed = true
  }
  return changed ? [...byName.values()] : null
}

export function OfflineProvider({ children }: { children: ReactNode }) {
  const supported = storage.isOfflineSupported()
  // Signed in, or the account whose session ended: its downloads still play.
  const uid = useAuth().local?.user_id ?? null
  // For async work, which must act for whoever is signed in when it runs.
  const uidRef = useRef(uid)
  const manifestRef = useRef<Manifest>(emptyManifest())
  const urlOfRef = useRef<((relPath: string) => string) | null>(null)
  const [loaded, setLoaded] = useState(!supported)
  const [ready, setReady] = useState(!supported)
  const [hydrated] = useState(() => {
    const d = deferred()
    if (!supported) d.resolve()
    return d
  })
  const whenReady = useCallback(() => hydrated.promise, [hydrated])
  const [totalBytes, setTotalBytes] = useState(0)
  const [otherBytes, setOtherBytes] = useState(0)
  const [unusedBytes, setUnusedBytes] = useState(0)
  // A manifest copy couldn't be read this session: whatever it lists may be on
  // disk, so no file is taken for unused.
  const unreadableRef = useRef(false)
  const [active, setActive] = useState<Record<string, Progress>>({})
  // Bumped on every index mutation so consumers calling isDownloaded re-render.
  const [version, setVersion] = useState(0)

  useEffect(() => offlineIndex.subscribe(() => setVersion((v) => v + 1)), [])

  const recomputeBytes = useCallback(() => {
    const u = uidRef.current
    setTotalBytes(u ? userTracks(manifestRef.current, u).reduce((n, e) => n + (e.bytes || 0), 0) : 0)
    setOtherBytes(u ? othersSize(manifestRef.current, u) : 0)
  }, [])

  /** What the hearts go by with no library from the server. */
  const publishLiked = useCallback(() => {
    const u = uidRef.current
    const saved = u ? collectionTracks(manifestRef.current, collectionKey(u, 'liked')) : []
    offlineIndex.setLiked(saved.map((e) => trackKey(e.video_id, e.codec, e.bitrate)))
  }, [])

  /** Index and size for what the signed-in account downloaded. */
  const publish = useCallback(() => {
    const u = uidRef.current
    const urlOf = urlOfRef.current
    // Until renamed, a file under its old name only plays where the player
    // looks at what's inside rather than at the name.
    const mine = u && urlOf ? userTracks(manifestRef.current, u).filter((e) => !storage.playsByName || !isMisnamed(e)) : []
    offlineIndex.reset(
      mine.map((e) => ({
        videoId: e.video_id,
        codec: e.codec,
        bitrate: e.bitrate,
        audioUrl: urlOf!(e.audioFile),
        cover: e.coverFile ? { url: urlOf!(e.coverFile), file: e.coverFile } : null,
      })),
    )
    publishLiked()
    recomputeBytes()
  }, [recomputeBytes, publishLiked])

  // Serialize every manifest read-modify-write. download/remove both mutate
  // manifestRef and then writeManifest; running two at once let their writes
  // race so the last writer clobbered the other's entries. A promise-chain mutex
  // makes them run one at a time (the chain survives a failed op via the dual
  // .then handlers).
  const opChainRef = useRef<Promise<unknown>>(Promise.resolve())
  const runExclusive = useCallback(<T,>(fn: () => Promise<T>): Promise<T> => {
    const result = opChainRef.current.then(fn, fn)
    opChainRef.current = result.then(
      () => undefined,
      () => undefined,
    )
    return result
  }, [])

  const coverIO = useMemo<CoverIO>(
    () => ({
      download: storage.saveCover,
      remove: storage.deleteFiles,
      measure: async (file) => (urlOfRef.current ? storage.imageSize(urlOfRef.current(file)) : null),
      googleOk: () => !resizeLimited(),
      restGoogle: limitResize,
    }),
    [],
  )

  /** Save the best cover there is for a song as `file`; true when one came. */
  const saveTrackCover = useCallback(
    async (t: PlaylistTrackRow, file: string): Promise<boolean> => {
      let ytm: string | null = null
      try {
        ytm = (await api.trackCover(t.video_id)).cover_url
      } catch {
        // the frames and the stored thumbnail are still there to try
      }
      return (await saveFirstCover(coverIO, coverCandidates(t.video_id, ytm, t.thumbnail_url), file)) === 'saved'
    },
    [coverIO],
  )

  const listIO = useMemo<ListCoverIO>(
    () => ({
      manifest: () => manifestRef.current,
      download: storage.saveCover,
      remove: storage.deleteFiles,
      exclusive: runExclusive,
      save: () => storage.writeManifest(manifestRef.current),
      changed: publish,
      now: Date.now,
    }),
    [runExclusive, publish],
  )

  // Load the manifest from disk once on native.
  useEffect(() => {
    if (!supported) return
    let cancelled = false
    void runExclusive(async () => {
      const read = await storage.readManifest()
      if (cancelled) return
      const m = read.manifest
      let files = read.files
      unreadableRef.current = read.unreadable
      let changed = read.recovered.length > 0
      if (files) {
        const adopted = adoptRenamed(m, files)
        const pruned = pruneMissing(m, files)
        changed ||= adopted || pruned
      }
      manifestRef.current = m
      try {
        urlOfRef.current = await storage.playableUrlResolver()
      } catch {
        // storage unavailable: nothing is playable offline this session
      }
      if (cancelled) return
      setLoaded(true)
      // After ready: one bridge call per file, and a library from before the
      // names followed the codec can have hundreds.
      const renamed = files && (await renameMisnamed(m, files))
      if (renamed) {
        files = renamed
        changed = true
        publish()
      }
      let gone: string[] = []
      if (changed) {
        const saved = await storage.writeManifest(m).then(
          () => true,
          () => false,
        )
        // Only once what they listed is in the manifest.
        if (saved) gone = read.recovered
      }
      // Reclaim files left behind by a download the app was killed mid-way
      // through (written to disk but never recorded in the manifest). Inside the
      // mutex so it can't race a download started the instant we're ready.
      if (files && read.savedAt !== null) gone = [...gone, ...leftovers(files, m, read.savedAt)]
      await storage.deleteFiles(gone)
      if (files && !read.unreadable) {
        const deleted = new Set(gone.map(basename))
        setUnusedBytes(unusedFiles(files.filter((f) => !deleted.has(f.name)), m).bytes)
      }
    })
    return () => {
      cancelled = true
    }
  }, [supported, runExclusive, publish])

  // Once loaded, and again whenever the account changes: show that account's
  // downloads only. The ones from before downloads were per account go to the
  // first account signed in.
  useEffect(() => {
    uidRef.current = uid
    if (!loaded || !supported) return
    const claimed = !!uid && claimUnowned(manifestRef.current, uid)
    publish()
    setReady(true)
    hydrated.resolve()
    if (claimed) void runExclusive(() => storage.writeManifest(manifestRef.current)).catch(() => undefined)
  }, [uid, loaded, supported, publish, hydrated, runExclusive])

  // Covers saved before the server kept each video's big frame are 480×360 or
  // smaller: bring them up to it in the background, once per start.
  useEffect(() => {
    if (!ready || !supported) return
    let cancelled = false
    const timer = setTimeout(() => {
      void refreshCovers({
        ...coverIO,
        manifest: () => manifestRef.current,
        squareArt: async (videoId) => (await api.trackCover(videoId)).cover_url,
        mayFetch: mayDownloadInBackground,
        exclusive: runExclusive,
        save: () => storage.writeManifest(manifestRef.current),
        changed: publish,
        sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
        now: Date.now,
        cancelled: () => cancelled,
      }).catch(() => undefined)
    }, COVER_REFRESH_DELAY_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [ready, supported, runExclusive, publish, coverIO])

  const isDownloaded = useCallback(
    (videoId: string, codec: string, bitrate: string) =>
      offlineIndex.has(videoId, codec, bitrate),
    [],
  )

  const progressFor = useCallback(
    (playlistId: string) => (uid ? active[collectionKey(uid, playlistId)] ?? null : null),
    [active, uid],
  )

  const downloadPlaylist = useCallback(
    (
      playlistId: string,
      playlistName: string,
      tracks: PlaylistTrackRow[],
      cover?: string | null,
      opts: SaveOptions = {},
    ) => runExclusive(async (): Promise<DownloadResult> => {
      const user = uidRef.current
      if (!supported || !user) return { failed: 0, reason: null }
      const key = collectionKey(user, playlistId)
      // Rejects if the session/connection is gone. Nothing is registered yet, so
      // the caller is responsible for surfacing it — see OfflineDownloadButton.
      await ensureMediaToken() // so trackStreamUrl carries the media token
      const real = saveable(tracks)
      const order = real.map((t) => trackKey(t.video_id, t.codec, t.bitrate))
      // Saving again keeps the cover saved before.
      const was = manifestRef.current.playlists[key]
      manifestRef.current.playlists[key] = { ...was, name: playlistName, user, id: playlistId, order }
      if (opts.ytmId) manifestRef.current.playlists[key].ytmId = opts.ytmId
      const added = manifestRef.current.tracks.length
      setActive((a) => ({ ...a, [key]: { done: 0, total: real.length } }))

      try {
        // A few transfers in flight instead of one: per-track latency (token,
        // cover lookup, two downloads) dominated over bandwidth. The manifest is
        // saved as tracks land, so killing the app mid-playlist keeps what's done.
        const urlOf = urlOfRef.current ?? (urlOfRef.current = await storage.playableUrlResolver())
        // Signed out meanwhile: keep going, but out of the next account's index.
        const show = (e: ManifestEntry) => {
          if (uidRef.current !== user) return
          const cover = e.coverFile ? { url: urlOf(e.coverFile), file: e.coverFile } : null
          offlineIndex.set(e.video_id, e.codec, e.bitrate, urlOf(e.audioFile), cover)
        }
        let done = 0
        let failed = 0
        let reason: SaveFailure | null = null
        let stop = false
        // Failed transfers since the last track saved.
        let streak = 0
        let unsaved = 0
        let saving: Promise<void> = Promise.resolve()
        let nextIdx = 0
        const downloadOne = async (t: PlaylistTrackRow) => {
          const existing = manifestRef.current.tracks.find(
            (e) =>
              e.video_id === t.video_id &&
              e.codec === t.codec &&
              e.bitrate === t.bitrate,
          )
          if (existing) {
            // Already on disk (another playlist pulled it in) — just ref it,
            // with what the server says about the song now.
            if (!existing.playlistIds.includes(key)) {
              existing.playlistIds.push(key)
            }
            refreshFacts(manifestRef.current, [t])
            // Saved with no cover: saving it again is another try. Not on
            // the app's own, which would ask for every one at once: the cover
            // refresh gives them theirs, spaced out.
            if (!existing.coverFile && !opts.background) {
              const file = refreshedCoverRel(t.video_id, Date.now())
              if (await saveTrackCover(t, file).catch(() => false)) existing.coverFile = file
            }
            show(existing)
            return
          }
          const streamUrl = api.trackStreamUrl(t.video_id, t.codec, t.bitrate)
          const res = await storage.downloadTrackFiles(t, streamUrl, (file) => saveTrackCover(t, file))
          const entry: ManifestEntry = {
            video_id: t.video_id,
            codec: t.codec,
            bitrate: t.bitrate,
            title: t.title,
            artist: t.artist,
            album: t.album ?? null,
            album_artist: t.album_artist ?? null,
            release_year: t.release_year ?? null,
            duration_sec: t.duration_sec,
            thumbnail_url: t.thumbnail_url,
            source_url: t.source_url,
            audioFile: res.audioFile,
            coverFile: res.coverFile,
            bytes: res.bytes,
            playlistIds: [key],
          }
          manifestRef.current.tracks.push(entry)
          show(entry)
          if (++unsaved >= 5) {
            unsaved = 0
            saving = saving.then(() => storage.writeManifest(manifestRef.current)).catch(() => {})
          }
        }
        const worker = async () => {
          while (nextIdx < real.length && !stop) {
            const t = real[nextIdx++]
            try {
              await downloadOne(t)
              streak = 0
            } catch (e) {
              // skip this track, keep going through the rest of the playlist
              failed++
              const why = failureOf(e) ?? (navigator.onLine === false ? 'network' : null)
              if (why === 'space') {
                // The rest would fail the same way, each after filling the disk again.
                stop = true
                reason = 'space'
              } else {
                reason ??= why
                // The connection went, or something else breaks every transfer:
                // the rest would only spend data before failing too.
                if (!serverRefused(e) && ++streak >= 3) stop = true
              }
            }
            done++
            setActive((a) => ({
              ...a,
              [key]: { done, total: real.length },
            }))
          }
        }
        await Promise.all(Array.from({ length: Math.min(3, real.length) }, worker))
        await saving
        listOrder(manifestRef.current, added, order)

        let unused: string[] = []
        const left = failed + real.length - done
        const meta = manifestRef.current.playlists[key]
        // Asked for by the user, the copy is saved whole when nothing was left
        // out; on its own the app only ever adds to one that is.
        if (meta && !opts.background) meta.whole = left === 0
        if (collectionTracks(manifestRef.current, key).length === 0) {
          unused = dropCollections(manifestRef.current, [key]).files
        } else if (cover !== undefined && listCoverStale(manifestRef.current, key, cover)) {
          // After the songs: the list's cover alone is no use offline.
          const fetched = await fetchListCover(listIO, key, cover)
          if (fetched) unused = applyListCovers(manifestRef.current, [fetched]).files
        }
        await storage.writeManifest(manifestRef.current)
        await storage.deleteFiles(unused)
        // Not tried once stopped: not saved either.
        return { failed: left, reason }
      } finally {
        recomputeBytes()
        if (playlistId === 'liked') publishLiked()
        setActive((a) => {
          const next = { ...a }
          delete next[key]
          return next
        })
      }
    }),
    [supported, recomputeBytes, runExclusive, listIO, saveTrackCover, publishLiked],
  )

  const removeKeys = useCallback(
    async (keys: string[]) => {
      const { files } = dropCollections(manifestRef.current, keys)
      publish()
      // Files before the manifest: the other way round, a stop in between would
      // leave them on disk with nothing pointing at them. This way the next
      // start drops the entries whose file is gone.
      await storage.deleteFiles(files)
      await storage.writeManifest(manifestRef.current).catch(() => undefined)
    },
    [publish],
  )

  const removePlaylist = useCallback(
    (playlistId: string) => runExclusive(async () => {
      const user = uidRef.current
      if (!supported || !user) return
      await removeKeys([collectionKey(user, playlistId)])
    }),
    [supported, removeKeys, runExclusive],
  )

  const mirror = useCallback(
    async (playlistId: string, playlistName: string, tracks: PlaylistTrackRow[], cover?: string | null) => {
      const missing = await runExclusive(async () => {
        const user = uidRef.current
        if (!supported || !user) return 0
        const rows = saveable(tracks)
        const keys = rows.map((t) => trackKey(t.video_id, t.codec, t.bitrate))
        const key = collectionKey(user, playlistId)
        const { changed, files, missing } = mirrorCollection(manifestRef.current, key, playlistName, keys)
        // Only a copy still saved: the songs it holds are what the rows are for.
        const facts = !!manifestRef.current.playlists[key] && refreshFacts(manifestRef.current, rows)
        if (!changed && !facts) return missing.length
        publish()
        // Files first, as when removing a playlist.
        await storage.deleteFiles(files)
        await storage.writeManifest(manifestRef.current).catch(() => undefined)
        return missing.length
      })
      const user = uidRef.current
      // The fetch outside the lock: the rest of the app needn't wait on it.
      if (supported && user && cover !== undefined) await syncListCover(listIO, collectionKey(user, playlistId), cover)
      // The songs a list saved whole gained, saved too when the connection is
      // one the user allows for it; else another time the list is seen.
      if (missing > 0 && uidRef.current === user && mayDownloadInBackground()) {
        await downloadPlaylist(playlistId, playlistName, tracks, undefined, { background: true })
      }
    },
    [supported, publish, runExclusive, listIO, downloadPlaylist],
  )

  // The saved Liked Songs follow the likes wherever they change, not only
  // while their page is open: an unlike from the player, the car or another
  // device (once the library is asked for again) takes the song off the phone.
  const qc = useQueryClient()
  useEffect(() => {
    if (!ready || !supported) return
    let timer: ReturnType<typeof setTimeout> | undefined
    const follow = () => {
      clearTimeout(timer)
      timer = setTimeout(() => {
        // A like shows before the server takes it, and goes back if it fails.
        if (qc.isMutating() > 0) return follow()
        const lib = qc.getQueryData<LibraryResponse>(['library'])
        const user = uidRef.current
        const name = user ? manifestRef.current.playlists[collectionKey(user, 'liked')]?.name : undefined
        if (!lib || name === undefined) return
        void mirror('liked', name, lib.items.map((x, i) => libraryToPlaylistRow(x, i))).catch(() => undefined)
      }, LIKED_MIRROR_DELAY_MS)
    }
    const off = qc.getQueryCache().subscribe((e) => {
      const key = e.query.queryKey
      if (e.type === 'updated' && e.action.type === 'success' && key.length === 1 && key[0] === 'library') follow()
    })
    if (qc.getQueryData(['library'])) follow()
    return () => {
      off()
      clearTimeout(timer)
    }
  }, [ready, supported, qc, mirror])

  // Once per start with a connection, and not again for a while: the saved
  // playlists are brought in line with the server one by one (see listSync),
  // then the covers of the ones saved before those were kept.
  useEffect(() => {
    if (!ready || !supported || !uid) return
    let cancelled = false
    const stop = () => cancelled || uidRef.current !== uid
    const syncedKey = `${LISTS_SYNCED_KEY}.${uid}`
    const timer = setTimeout(() => {
      void (async () => {
        const last = Number(localStorage.getItem(syncedKey)) || null
        if (mayDownloadInBackground() && syncDue(last, Date.now())) {
          // Liked Songs follow the library (see above): asking for it is enough.
          if (manifestRef.current.playlists[collectionKey(uid, 'liked')]) {
            await qc.fetchQuery({ ...libraryQuery, networkMode: 'always', retry: false }).catch(() => undefined)
          }
          const run = await syncLists<PlaylistTrackRow>({
            manifest: () => manifestRef.current,
            user: uid,
            fetch: async (id) => {
              try {
                const p = await qc.fetchQuery({
                  queryKey: ['playlist', id],
                  queryFn: () => api.playlist(id),
                  staleTime: 60_000,
                  networkMode: 'always',
                  retry: false,
                })
                return { name: p.name, tracks: p.tracks, cover: p.cover_url }
              } catch (e) {
                return e instanceof ApiError && (e.status === 404 || e.status === 403) ? 'gone' : 'stop'
              }
            },
            apply: (id, list) => mirror(id, list.name, list.tracks, list.cover).catch(() => undefined),
            drop: (id) => removePlaylist(id).catch(() => undefined),
            mayFetch: mayDownloadInBackground,
            sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
            now: Date.now,
            cancelled: stop,
          })
          if (!run.stopped && !stop()) {
            try {
              localStorage.setItem(syncedKey, String(Date.now()))
            } catch {
              // asked again next start
            }
          }
        }
        if (stop()) return
        await backfillListCovers({
          ...listIO,
          user: uid,
          lists: async () => {
            try {
              const { items } = await api.playlists({ limit: LISTS_LIMIT })
              return { covers: new Map(items.map((p) => [p.id, p.cover_url])), complete: items.length < LISTS_LIMIT }
            } catch {
              return null
            }
          },
          mayFetch: mayDownloadInBackground,
          sleep: (ms) => new Promise((resolve) => setTimeout(resolve, ms)),
          cancelled: stop,
        })
      })().catch(() => undefined)
    }, COVER_REFRESH_DELAY_MS)
    return () => {
      cancelled = true
      clearTimeout(timer)
    }
  }, [ready, supported, uid, listIO, qc, mirror, removePlaylist])

  const removeAll = useCallback(
    () => runExclusive(async () => {
      const user = uidRef.current
      if (!supported || !user) return
      await removeKeys(userKeys(manifestRef.current, user))
    }),
    [supported, removeKeys, runExclusive],
  )

  const removeOthers = useCallback(
    () => runExclusive(async () => {
      const user = uidRef.current
      if (!supported || !user) return
      await removeKeys(otherKeys(manifestRef.current, user))
    }),
    [supported, removeKeys, runExclusive],
  )

  const removeUnused = useCallback(
    () => runExclusive(async () => {
      if (!supported || unreadableRef.current) return
      const files = await storage.listFiles()
      if (!files) return
      const { paths } = unusedFiles(files, manifestRef.current, startedAt)
      // What was read back from a set-aside copy has to be saved before the
      // copy goes.
      if (paths.length > 0) {
        await storage.writeManifest(manifestRef.current)
        await storage.deleteFiles(paths)
      }
      setUnusedBytes(0)
    }),
    [supported, runExclusive],
  )

  const savedTracks = useCallback(
    (playlistId: string): Set<string> | null => {
      if (!uid) return null
      const key = collectionKey(uid, playlistId)
      if (!manifestRef.current.playlists[key]) return null
      return new Set(collectionTracks(manifestRef.current, key).map((e) => trackKey(e.video_id, e.codec, e.bitrate)))
    },
    [uid],
  )

  const offlineTracksFor = useCallback(
    (playlistId: string): PlaylistTrackRow[] =>
      uid ? collectionTracks(manifestRef.current, collectionKey(uid, playlistId)).map(toRow) : [],
    [uid],
  )

  const downloadedTracks = useCallback(
    (): PlaylistTrackRow[] => (uid ? userTracks(manifestRef.current, uid).map(toRow) : []),
    [uid],
  )

  const playlistName = useCallback(
    (playlistId: string): string | null =>
      uid ? manifestRef.current.playlists[collectionKey(uid, playlistId)]?.name ?? null : null,
    [uid],
  )

  const albumCopyOf = useCallback(
    (ids: string[], ytmId?: string | null): string | null => (uid ? albumCopy(manifestRef.current, uid, ids, ytmId) : null),
    [uid],
  )

  const noteAlbumId = useCallback(
    (id: string, ytmId: string) => runExclusive(async () => {
      const user = uidRef.current
      const meta = user ? manifestRef.current.playlists[collectionKey(user, id)] : undefined
      if (!supported || !meta || meta.ytmId === ytmId) return
      meta.ytmId = ytmId
      await storage.writeManifest(manifestRef.current).catch(() => undefined)
    }),
    [supported, runExclusive],
  )

  const savedCover = useCallback(
    (playlistId: string, from?: string | null): string | null => {
      const c = uid ? manifestRef.current.playlists[collectionKey(uid, playlistId)] : undefined
      if (!c?.coverFile || !urlOfRef.current || (from !== undefined && c.coverUrl !== from)) return null
      return urlOfRef.current(c.coverFile)
    },
    [uid],
  )

  const downloadedCollections = useCallback(
    (): DownloadedCollection[] => {
      const m = manifestRef.current
      const urlOf = urlOfRef.current
      return uid
        ? userCollections(m, uid).map((c) => {
            const file = m.playlists[c.key]?.coverFile
            return {
              id: c.id,
              name: c.name,
              trackCount: c.trackCount,
              isAlbum: c.id.startsWith('album:'),
              cover: file && urlOf ? urlOf(file) : null,
            }
          })
        : []
    },
    [uid],
  )

  const value = useMemo<OfflineCtx>(
    () => ({
      supported,
      ready,
      whenReady,
      totalBytes,
      otherBytes,
      removeOthers,
      unusedBytes,
      removeUnused,
      isDownloaded,
      progressFor,
      downloadPlaylist,
      removePlaylist,
      mirror,
      removeAll,
      savedTracks,
      offlineTracksFor,
      playlistName,
      albumCopy: albumCopyOf,
      noteAlbumId,
      savedCover,
      downloadedCollections,
      downloadedTracks,
    }),
    // `version`: the lookups read the manifest, which changes under them.
    [
      supported,
      ready,
      whenReady,
      totalBytes,
      otherBytes,
      removeOthers,
      unusedBytes,
      removeUnused,
      isDownloaded,
      progressFor,
      downloadPlaylist,
      removePlaylist,
      mirror,
      removeAll,
      savedTracks,
      offlineTracksFor,
      playlistName,
      albumCopyOf,
      noteAlbumId,
      savedCover,
      downloadedCollections,
      downloadedTracks,
      version,
    ],
  )

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useOffline(): OfflineCtx {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error('useOffline must be used within OfflineProvider')
  return ctx
}
