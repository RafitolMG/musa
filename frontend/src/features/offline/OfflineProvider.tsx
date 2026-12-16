/**
 * Owns the on-device download lifecycle: hydrates the offline index from the
 * disk manifest on mount, downloads/removes playlists, and exposes synchronous
 * lookups + per-playlist progress to the UI. The audio player reads the index
 * directly (see offlineIndex); this provider is what the playlist screen drives.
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
import { api, ensureMediaToken } from '@/shared/api/client'
import type { PlaylistTrackRow } from '@/shared/api/types'
import { offlineIndex } from './offlineIndex'
import { basename, dropCollections, leftovers, misnamed, pruneMissing, type FileStat } from './manifest'
import * as storage from './storage'
import type { Manifest, ManifestEntry } from './storage'

type Progress = { done: number; total: number }

type OfflineCtx = {
  supported: boolean
  ready: boolean
  /** Resolves once the manifest is loaded (at once off-native), for code that
   *  can't wait for a re-render: before it, nothing reads as downloaded. */
  whenReady: () => Promise<void>
  totalBytes: number
  /** Truthy when a copy of this exact track is on disk. */
  isDownloaded: (videoId: string, codec: string, bitrate: string) => boolean
  /** Active download progress for a playlist, or null when idle. */
  progressFor: (playlistId: string) => Progress | null
  downloadPlaylist: (
    playlistId: string,
    playlistName: string,
    tracks: PlaylistTrackRow[],
  ) => Promise<void>
  removePlaylist: (playlistId: string) => Promise<void>
  /** Tracks downloaded for a playlist, rebuilt from the on-disk manifest — used
   *  to render the playlist with no network. Empty when nothing is downloaded. */
  offlineTracksFor: (playlistId: string) => PlaylistTrackRow[]
  /** Saved name of a downloaded playlist, or null. */
  playlistName: (playlistId: string) => string | null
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
}

const Ctx = createContext<OfflineCtx | null>(null)

/** Give the entries stored under an old file name the right one. Returns the
 *  listing as it is afterwards and whether the manifest changed. */
async function renameMisnamed(m: Manifest, files: FileStat[]): Promise<{ files: FileStat[]; changed: boolean }> {
  const byName = new Map(files.map((f) => [f.name, f]))
  let changed = false
  for (const { entry, to } of misnamed(m)) {
    const from = basename(entry.audioFile)
    const toName = basename(to)
    // Already moved by a start that was stopped before saving the manifest.
    const moved = byName.has(toName) || (byName.has(from) && (await storage.renameFile(entry.audioFile, to)))
    if (!moved) continue
    if (!byName.has(toName)) byName.set(toName, { name: toName, mtime: byName.get(from)?.mtime ?? null })
    byName.delete(from)
    entry.audioFile = to
    changed = true
  }
  return { files: [...byName.values()], changed }
}

function deferred() {
  let resolve!: () => void
  const promise = new Promise<void>((r) => (resolve = r))
  return { promise, resolve }
}

export function OfflineProvider({ children }: { children: ReactNode }) {
  const supported = storage.isOfflineSupported()
  const manifestRef = useRef<Manifest>({ tracks: [], playlists: {} })
  const [ready, setReady] = useState(!supported)
  const [hydrated] = useState(() => {
    const d = deferred()
    if (!supported) d.resolve()
    return d
  })
  const whenReady = useCallback(() => hydrated.promise, [hydrated])
  const [totalBytes, setTotalBytes] = useState(0)
  const [active, setActive] = useState<Record<string, Progress>>({})
  // Bumped on every index mutation so consumers calling isDownloaded re-render.
  const [, setVersion] = useState(0)

  useEffect(() => offlineIndex.subscribe(() => setVersion((v) => v + 1)), [])

  const recomputeBytes = useCallback(() => {
    setTotalBytes(
      manifestRef.current.tracks.reduce((n, e) => n + (e.bytes || 0), 0),
    )
  }, [])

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

  // Hydrate the index from disk once on native.
  useEffect(() => {
    if (!supported) return
    let cancelled = false
    void runExclusive(async () => {
      const read = await storage.readManifest()
      if (cancelled) return
      const manifest = read.manifest
      let files = read.files
      let changed = false
      if (files) {
        const renamed = await renameMisnamed(manifest, files)
        files = renamed.files
        changed = pruneMissing(manifest, files) || renamed.changed
      }
      manifestRef.current = manifest
      try {
        const urlOf = await storage.playableUrlResolver()
        for (const e of manifest.tracks) {
          offlineIndex.set(
            e.video_id, e.codec, e.bitrate,
            urlOf(e.audioFile), e.coverFile ? urlOf(e.coverFile) : null,
          )
        }
      } catch {
        // storage unavailable: nothing is playable offline this session
      }
      if (cancelled) return
      recomputeBytes()
      setReady(true)
      hydrated.resolve()
      if (changed) await storage.writeManifest(manifest).catch(() => undefined)
      // Reclaim files left behind by a download the app was killed mid-way
      // through (written to disk but never recorded in the manifest). Inside the
      // mutex so it can't race a download started the instant we're ready.
      if (files && read.savedAt !== null) await storage.deleteFiles(leftovers(files, manifest, read.savedAt))
    })
    return () => {
      cancelled = true
    }
  }, [supported, recomputeBytes, runExclusive, hydrated])

  const isDownloaded = useCallback(
    (videoId: string, codec: string, bitrate: string) =>
      offlineIndex.has(videoId, codec, bitrate),
    [],
  )

  const progressFor = useCallback(
    (playlistId: string) => active[playlistId] ?? null,
    [active],
  )

  const downloadPlaylist = useCallback(
    (
      playlistId: string,
      playlistName: string,
      tracks: PlaylistTrackRow[],
    ) => runExclusive(async () => {
      if (!supported) return
      // Rejects if the session/connection is gone. Nothing is registered yet, so
      // the caller is responsible for surfacing it — see OfflineDownloadButton.
      await ensureMediaToken() // so trackStreamUrl carries the media token
      manifestRef.current.playlists[playlistId] = { name: playlistName }
      // Previews aren't real DB tracks — they can't be streamed offline.
      const real = tracks.filter((t) => t.codec !== 'preview')
      setActive((a) => ({ ...a, [playlistId]: { done: 0, total: real.length } }))

      // A few transfers in flight instead of one: per-track latency (token,
      // cover lookup, two downloads) dominated over bandwidth. The manifest is
      // saved as tracks land, so killing the app mid-playlist keeps what's done.
      const urlOf = await storage.playableUrlResolver()
      let done = 0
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
          // Already on disk (another playlist pulled it in) — just ref it.
          if (!existing.playlistIds.includes(playlistId)) {
            existing.playlistIds.push(playlistId)
          }
          return
        }
        const streamUrl = api.trackStreamUrl(t.video_id, t.codec, t.bitrate)
        let coverRemote: string | null = null
        try {
          coverRemote = (await api.trackCover(t.video_id)).cover_url
        } catch {
          // fall back to the stored thumbnail inside downloadTrackFiles
        }
        const res = await storage.downloadTrackFiles(t, streamUrl, coverRemote)
        manifestRef.current.tracks.push({
          video_id: t.video_id,
          codec: t.codec,
          bitrate: t.bitrate,
          title: t.title,
          artist: t.artist,
          duration_sec: t.duration_sec,
          thumbnail_url: t.thumbnail_url,
          source_url: t.source_url,
          audioFile: res.audioFile,
          coverFile: res.coverFile,
          bytes: res.bytes,
          playlistIds: [playlistId],
        })
        offlineIndex.set(
          t.video_id, t.codec, t.bitrate,
          urlOf(res.audioFile), res.coverFile ? urlOf(res.coverFile) : null,
        )
        if (++unsaved >= 5) {
          unsaved = 0
          saving = saving.then(() => storage.writeManifest(manifestRef.current)).catch(() => {})
        }
      }
      const worker = async () => {
        while (nextIdx < real.length) {
          const t = real[nextIdx++]
          try {
            await downloadOne(t)
          } catch {
            // skip this track, keep going through the rest of the playlist
          }
          done++
          setActive((a) => ({
            ...a,
            [playlistId]: { done, total: real.length },
          }))
        }
      }
      await Promise.all(Array.from({ length: Math.min(3, real.length) }, worker))
      await saving

      await storage.writeManifest(manifestRef.current)
      recomputeBytes()
      setActive((a) => {
        const next = { ...a }
        delete next[playlistId]
        return next
      })
    }),
    [supported, recomputeBytes, runExclusive],
  )

  const removePlaylist = useCallback(
    (playlistId: string) => runExclusive(async () => {
      if (!supported) return
      const { gone, files } = dropCollections(manifestRef.current, [playlistId])
      for (const e of gone) offlineIndex.remove(e.video_id, e.codec, e.bitrate)
      await storage.deleteFiles(files)
      await storage.writeManifest(manifestRef.current)
      recomputeBytes()
    }),
    [supported, recomputeBytes, runExclusive],
  )

  const toRow = (e: ManifestEntry, i: number): PlaylistTrackRow => ({
    video_id: e.video_id,
    codec: e.codec,
    bitrate: e.bitrate,
    title: e.title,
    artist: e.artist,
    duration_sec: e.duration_sec,
    thumbnail_url: e.thumbnail_url,
    source_url: e.source_url,
    file_size: null,
    position: i,
    added_at: '',
  })

  const offlineTracksFor = useCallback(
    (playlistId: string): PlaylistTrackRow[] =>
      manifestRef.current.tracks
        .filter((e) => e.playlistIds.includes(playlistId))
        .map(toRow),
    [],
  )

  const downloadedTracks = useCallback(
    (): PlaylistTrackRow[] => manifestRef.current.tracks.map(toRow),
    [],
  )

  const playlistName = useCallback(
    (playlistId: string): string | null =>
      manifestRef.current.playlists[playlistId]?.name ?? null,
    [],
  )

  const downloadedCollections = useCallback((): DownloadedCollection[] => {
    const { playlists, tracks } = manifestRef.current
    return Object.entries(playlists)
      .map(([id, meta]) => ({
        id,
        name: meta.name,
        trackCount: tracks.filter((t) => t.playlistIds.includes(id)).length,
        isAlbum: id.startsWith('album:'),
      }))
      .filter((c) => c.trackCount > 0)
      .sort((a, b) => a.name.localeCompare(b.name))
  }, [])

  const value = useMemo<OfflineCtx>(
    () => ({
      supported,
      ready,
      whenReady,
      totalBytes,
      isDownloaded,
      progressFor,
      downloadPlaylist,
      removePlaylist,
      offlineTracksFor,
      playlistName,
      downloadedCollections,
      downloadedTracks,
    }),
    [
      supported,
      ready,
      whenReady,
      totalBytes,
      isDownloaded,
      progressFor,
      downloadPlaylist,
      removePlaylist,
      offlineTracksFor,
      playlistName,
      downloadedCollections,
      downloadedTracks,
    ],
  )

  return <Ctx.Provider value={value}>{children}</Ctx.Provider>
}

export function useOffline(): OfflineCtx {
  const ctx = useContext(Ctx)
  if (!ctx) throw new Error('useOffline must be used within OfflineProvider')
  return ctx
}
