import { useCallback, useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { api, wsUrl } from '@/shared/api/client'
import { saveUrlToDevice } from '@/shared/lib/fileSaver'
import { getLang, translate } from '@/shared/i18n'
import {
  ACTIVE_STATUSES,
  type FormatInfo,
  type JobStatus,
  type PlaylistTrack,
  type ResolutionsResponse,
  type WsEvent,
} from '@/shared/api/types'

type Phase = 'idle' | 'analyzing' | 'ready' | 'downloading' | 'done' | 'error'

export type CaptureMetadata = {
  title: string | null
  uploader: string | null
  thumbnail_url: string | null
  duration_sec: number | null
  is_playlist: boolean
  playlist_title: string | null
  playlist_count: number | null
}

const EMPTY_META: CaptureMetadata = {
  title: null,
  uploader: null,
  thumbnail_url: null,
  duration_sec: null,
  is_playlist: false,
  playlist_title: null,
  playlist_count: null,
}

export function useCapture() {
  const queryClient = useQueryClient()
  const [url, setUrl] = useState('')
  // The URL last analyzed successfully. Diverges from `url` while the user is
  // typing something new in the input — the page uses that divergence to hide
  // the previous video's metadata so it doesn't bleed through the dropdown.
  const [committedUrl, setCommittedUrl] = useState('')
  const [phase, setPhase] = useState<Phase>('idle')
  const [errorMsg, setErrorMsg] = useState<string | null>(null)

  const [formats, setFormats] = useState<FormatInfo[]>([])
  const [thumbnailUrl, setThumbnailUrl] = useState<string | null>(null)
  const [meta, setMeta] = useState<CaptureMetadata>(EMPTY_META)
  const [playlistTracks, setPlaylistTracks] = useState<PlaylistTrack[]>([])
  /** True when the analyzed single video is detected as music (drives whether
   * the library option is offered — non-music audio downloads only run via
   * the file-download flow). Defaults true so playlists and pre-analyze
   * states don't accidentally hide controls. */
  const [isMusic, setIsMusic] = useState(true)

  const [selectedFormat, setSelectedFormat] = useState<FormatInfo | null>(null)
  // Mutually exclusive with selectedFormat — picking one clears the other.
  // When `audioMode === 'library'` the download is routed through the
  // library import flow; `'file'` produces a downloadable audio file.
  // Library mode always uses mp3-320 (the catalog's canonical bitrate);
  // file mode honours whatever preset the user picks.
  const [selectedAudio, setSelectedAudio] = useState<string | null>(null)
  const [audioMode, setAudioMode] = useState<'library' | 'file'>('library')
  // Playlist target: 'import' goes into the shared library (always mp3-320),
  // 'zip' bundles every track into one downloadable archive at the chosen
  // quality.
  const [playlistMode, setPlaylistMode] = useState<'import' | 'zip'>('import')
  const [playlistQuality, setPlaylistQuality] = useState('mp3-320')
  /** True after a `done` event whose `filename` was null — meaning the job
   * landed in the library rather than producing a downloadable file. Drives
   * the "view library" CTA on the capture page. */
  const [completedAsImport, setCompletedAsImport] = useState(false)
  /** Summary numbers from the final `done` event of a playlist/library import.
   * `skipped` covers tracks the backend couldn't resolve (unavailable, private,
   * region-locked) — surfaced in the CTA so the user knows the count. */
  const [importSummary, setImportSummary] = useState<{
    imported: number
    reused: number
    skipped: number
  } | null>(null)

  const [jobId, setJobId] = useState<string | null>(null)
  const [status, setStatus] = useState<JobStatus | null>(null)
  const [progress, setProgress] = useState(0)
  const [trackInfo, setTrackInfo] = useState<{ index: number; total: number; title: string } | null>(null)

  const wsRef = useRef<WebSocket | null>(null)

  const reset = useCallback(() => {
    setPhase('idle')
    setErrorMsg(null)
    setFormats([])
    setThumbnailUrl(null)
    setMeta(EMPTY_META)
    setPlaylistTracks([])
    setIsMusic(true)
    setSelectedFormat(null)
    setSelectedAudio(null)
    setAudioMode('library')
    setPlaylistMode('import')
    setPlaylistQuality('mp3-320')
    setCompletedAsImport(false)
    setImportSummary(null)
    setCommittedUrl('')
    setJobId(null)
    setStatus(null)
    setProgress(0)
    setTrackInfo(null)
    const ws = wsRef.current
    wsRef.current = null
    ws?.close()
  }, [])

  const analyze = useCallback(async (overrideUrl?: string) => {
    const target = (overrideUrl ?? url).trim()
    if (!target) return
    setPhase('analyzing')
    setErrorMsg(null)
    try {
      const res: ResolutionsResponse = await api.resolutions(target)
      if ('is_playlist' in res && res.is_playlist) {
        setMeta({
          ...EMPTY_META,
          is_playlist: true,
          playlist_title: res.title,
          playlist_count: res.count,
          thumbnail_url: res.thumbnail_url ?? null,
        })
        setPlaylistTracks(res.tracks ?? [])
        setThumbnailUrl(res.thumbnail_url ?? null)
        setFormats([])
        setIsMusic(true)
        setCommittedUrl(target)
        setPhase('ready')
      } else if ('formats' in res) {
        setFormats(res.formats)
        setThumbnailUrl(res.thumbnail_url ?? null)
        setMeta({ ...EMPTY_META })
        setPlaylistTracks([])
        setIsMusic(res.is_music)
        setSelectedFormat(res.formats[0] ?? null)
        // Non-music videos can't go to library — default the audio mode to
        // file so that if the user does pick an audio preset, it downloads
        // as a file instead of polluting the library.
        if (!res.is_music) {
          setAudioMode('file')
        }
        setCommittedUrl(target)
        setPhase('ready')
      } else {
        throw new Error('Unexpected /api/resolutions response.')
      }
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e))
      setPhase('error')
    }
  }, [url])

  const subscribeWs = useCallback(
    (id: string) => {
      let reconnects = 0
      const open = (attempt: number) => {
        const ws = new WebSocket(wsUrl(`/ws/progress/${id}`))
        wsRef.current = ws
        // Distinguishes a normal close (after a done/error/cancelled event) from a
        // mid-download disconnect, so the latter surfaces an error instead of
        // leaving the UI stuck on "downloading" forever.
        let terminated = false
        let heard = false
        let snapshotStatus: JobStatus | null = null
        let snapshotError: string | null = null

        ws.onmessage = (ev) => {
          heard = true
          const data = JSON.parse(ev.data) as WsEvent
          switch (data.type) {
            case 'snapshot':
              snapshotStatus = data.job.status
              snapshotError = data.job.error_message
              setStatus(data.job.status)
              setProgress(data.job.progress_pct)
              if (data.job.title) {
                setMeta((m) => ({
                  ...m,
                  title: data.job.title,
                  uploader: data.job.uploader,
                  thumbnail_url: data.job.thumbnail_url,
                  duration_sec: data.job.duration_sec,
                }))
                if (data.job.thumbnail_url) setThumbnailUrl(data.job.thumbnail_url)
              }
              break
            case 'metadata':
              setMeta((m) => ({
                ...m,
                title: data.title ?? m.title,
                uploader: data.uploader ?? m.uploader,
                thumbnail_url: data.thumbnail_url ?? m.thumbnail_url,
                duration_sec: data.duration_sec ?? m.duration_sec,
                playlist_title: data.playlist_title ?? m.playlist_title,
                playlist_count: data.playlist_count ?? m.playlist_count,
              }))
              if (data.thumbnail_url) setThumbnailUrl(data.thumbnail_url)
              break
            case 'progress':
              setProgress(data.value)
              // The server says nothing when a queued job starts: progress is the sign.
              setStatus((s) => (s == null || s === 'queued' ? 'downloading' : s))
              break
            case 'status':
              setStatus(data.value)
              break
            case 'track':
              setTrackInfo({ index: data.index, total: data.total, title: data.title })
              break
            case 'track_skipped':
              // Backend reports a per-track failure but keeps the playlist
              // running. We don't show each one inline — the final `done`
              // event aggregates them as `skipped`.
              break
            case 'done':
              terminated = true
              setStatus('done')
              setProgress(100)
              setPhase('done')
              queryClient.invalidateQueries({ queryKey: ['jobs'] })
              queryClient.invalidateQueries({ queryKey: ['library'] })
              // Video downloads still produce a file the user must save.
              // Library imports (playlist + single-video audio without `as_file`)
              // emit `filename: null` — the page surfaces a "View library" CTA
              // instead of a browser download.
              if (data.filename) {
                const filename = data.filename
                void (async () => {
                  try {
                    // /api/file is media-token authed and the native saver fetches
                    // outside the WebView (no cookie jar), so the URL has to carry
                    // a token — fileUrl mints the file-scoped one.
                    await saveUrlToDevice(await api.fileUrl(id), filename)
                  } catch (e) {
                    setStatus('error')
                    setPhase('error')
                    const msg = translate(getLang(), 'capture.saveFailed')
                    setErrorMsg(e instanceof Error ? `${msg}: ${e.message}` : msg)
                  }
                })()
              } else {
                setCompletedAsImport(true)
                setImportSummary({
                  imported: data.imported ?? 0,
                  reused: data.reused ?? 0,
                  skipped: data.skipped ?? 0,
                })
                // A library import lands in the shared catalog and the "recent
                // activity" feed — refresh both so the new track shows without a
                // reload (the queue + Liked view already refresh above).
                queryClient.invalidateQueries({ queryKey: ['catalog'] })
                queryClient.invalidateQueries({ queryKey: ['activity'] })
              }
              ws.close()
              break
            case 'error':
              terminated = true
              setStatus('error')
              setErrorMsg(data.message)
              setPhase('error')
              queryClient.invalidateQueries({ queryKey: ['jobs'] })
              ws.close()
              break
            case 'cancelled':
              terminated = true
              setStatus('cancelled')
              // Back to the format picker so it can be started again.
              setPhase('ready')
              queryClient.invalidateQueries({ queryKey: ['jobs'] })
              ws.close()
              break
          }
        }
        ws.onerror = () => {
          // onerror is always followed by onclose, which decides the phase.
          setErrorMsg(translate(getLang(), 'capture.lostConnection'))
        }
        ws.onclose = () => {
          // Closed on purpose: reset, or the panel went away.
          if (wsRef.current !== ws || terminated) return
          // Finished before we subscribed and its outcome has expired
          // server-side: the row still says how it ended.
          if (snapshotStatus && !ACTIVE_STATUSES.includes(snapshotStatus)) {
            queryClient.invalidateQueries({ queryKey: ['jobs'] })
            if (snapshotStatus === 'done') {
              setProgress(100)
              setPhase('done')
            } else if (snapshotStatus === 'cancelled') {
              setPhase('ready')
            } else {
              setErrorMsg(snapshotError ?? translate(getLang(), 'capture.lostConnection'))
              setPhase('error')
            }
            return
          }
          // Dropped mid-download (a network blip, the app sent to the
          // background). The job goes on server-side: follow it again, and the
          // server replays how it ended if it already has, file included.
          const next = heard ? 0 : attempt + 1
          if (next <= 5 && ++reconnects <= 30) {
            window.setTimeout(() => {
              if (wsRef.current === ws) open(next)
            }, 2000)
            return
          }
          // Don't leave the UI frozen on "downloading".
          setErrorMsg((m) => m ?? translate(getLang(), 'capture.lostConnection'))
          setPhase((p) => (p === 'downloading' ? 'error' : p))
        }
      }
      open(0)
    },
    [queryClient],
  )

  const startDownload = useCallback(async () => {
    if (meta.is_playlist) {
      try {
        setPhase('downloading')
        setStatus('queued')
        setProgress(0)
        setCompletedAsImport(false)
        const asFile = playlistMode === 'zip'
        const { job_id } = await api.downloadPlaylist(url.trim(), {
          // Library imports always use mp3-320 server-side; for the zip
          // path the user picks via `playlistQuality`.
          quality: asFile ? playlistQuality : 'mp3-320',
          as_file: asFile,
        })
        setJobId(job_id)
        subscribeWs(job_id)
        queryClient.invalidateQueries({ queryKey: ['jobs'] })
      } catch (e) {
        setErrorMsg(e instanceof Error ? e.message : String(e))
        setPhase('error')
      }
      return
    }
    if (!selectedFormat && !selectedAudio) return
    try {
      setPhase('downloading')
      setStatus('queued')
      setProgress(0)
      setCompletedAsImport(false)
      const payload = selectedAudio
        ? {
            url: url.trim(),
            // Library is locked to mp3-320 regardless of what's selected;
            // file mode honours the user's choice.
            format_code: audioMode === 'library' ? 'mp3-320' : selectedAudio,
            as_file: audioMode === 'file',
          }
        : {
            url: url.trim(),
            format_code: selectedFormat!.format_code,
            resolution: selectedFormat!.resolution,
            ext: selectedFormat!.ext,
          }
      const { job_id } = await api.download(payload)
      setJobId(job_id)
      subscribeWs(job_id)
      queryClient.invalidateQueries({ queryKey: ['jobs'] })
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e))
      setPhase('error')
    }
  }, [audioMode, meta.is_playlist, playlistMode, playlistQuality, queryClient, selectedAudio, selectedFormat, subscribeWs, url])

  const abort = useCallback(async () => {
    if (!jobId) return
    try {
      await api.cancel(jobId)
    } catch (e) {
      setErrorMsg(e instanceof Error ? e.message : String(e))
    }
  }, [jobId])

  useEffect(
    () => () => {
      const ws = wsRef.current
      wsRef.current = null
      ws?.close()
    },
    [],
  )

  // Selection helpers that keep video format and audio preset mutually
  // exclusive — picking one always clears the other.
  const selectFormat = useCallback((f: FormatInfo) => {
    setSelectedFormat(f)
    setSelectedAudio(null)
  }, [])
  const selectAudio = useCallback((q: string, mode: 'library' | 'file' = 'library') => {
    setSelectedAudio(q)
    setAudioMode(mode)
    setSelectedFormat(null)
  }, [])

  return {
    url,
    setUrl,
    committedUrl,
    phase,
    errorMsg,
    formats,
    thumbnailUrl,
    meta,
    playlistTracks,
    selectedFormat,
    selectedAudio,
    audioMode,
    isMusic,
    selectFormat,
    selectAudio,
    playlistMode,
    setPlaylistMode,
    playlistQuality,
    setPlaylistQuality,
    status,
    progress,
    trackInfo,
    completedAsImport,
    importSummary,
    analyze,
    startDownload,
    abort,
    reset,
  }
}
