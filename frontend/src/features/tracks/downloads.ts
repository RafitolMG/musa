import { useSyncExternalStore } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import { api, wsUrl } from '@/shared/api/client'
import { errorText } from '@/shared/api/errorText'
import { ACTIVE_STATUSES, type ExternalCatalogItem, type WsEvent } from '@/shared/api/types'

/** Library imports of YouTube Music results, tracked app-wide by video id so a
 *  download started from a menu, a row or "download all" shows the same
 *  progress wherever that track is on screen — and survives the row unmounting. */
export type DownloadState = {
  phase: 'starting' | 'running' | 'done' | 'error'
  pct: number
  jobId?: string
  error?: string
  /** The playlist this download goes into (a playlist recommendation). */
  playlistId?: string
}

const states = new Map<string, DownloadState>()
const listeners = new Set<() => void>()

function set(id: string, s: DownloadState) {
  states.set(id, s)
  listeners.forEach((l) => l())
}

function subscribe(cb: () => void) {
  listeners.add(cb)
  return () => listeners.delete(cb)
}

export function useDownloadState(videoId: string): DownloadState | undefined {
  return useSyncExternalStore(subscribe, () => states.get(videoId))
}

/** How many of these tracks are downloading / done / failed. Encoded as one
 *  string so the store snapshot stays referentially stable. */
export function useDownloadSummary(videoIds: string[]): { running: number; done: number; failed: number } {
  const key = useSyncExternalStore(subscribe, () => {
    let running = 0
    let done = 0
    let failed = 0
    for (const id of videoIds) {
      const st = states.get(id)
      if (!st) continue
      if (st.phase === 'done') done++
      else if (st.phase === 'error') failed++
      else running++
    }
    return `${running}/${done}/${failed}`
  })
  const [running, done, failed] = key.split('/').map(Number)
  return { running, done, failed }
}

const REFRESH_AFTER_DOWNLOAD = [
  'discover', 'catalog', 'daily-mixes', 'library', 'activity', 'album', 'radio', 'explore', 'artist',
  // Imports fill a playlist of their own.
  'playlists', 'playlist', 'ytm-playlists',
]

// A "download all" finishes a dozen jobs within seconds; refetch once for the
// lot instead of pulling the whole library after each.
let refreshTimer = 0
/** Refetch what a finished download or import changes. Called for every job
 *  that ends, wherever it was started from. */
export function scheduleRefresh(qc: QueryClient) {
  window.clearTimeout(refreshTimer)
  refreshTimer = window.setTimeout(() => {
    for (const key of REFRESH_AFTER_DOWNLOAD) void qc.invalidateQueries({ queryKey: [key] })
  }, 1200)
}

function follow(id: string, jobId: string, qc: QueryClient, playlistId?: string) {
  let ended = false
  const ws = new WebSocket(wsUrl(`/ws/progress/${jobId}`))
  const finish = (ok: boolean, error?: string) => {
    if (ended) return
    ended = true
    set(id, { phase: ok ? 'done' : 'error', pct: ok ? 100 : states.get(id)?.pct ?? 0, jobId, error, playlistId })
    void qc.invalidateQueries({ queryKey: ['jobs'] })
    if (!ok) return
    scheduleRefresh(qc)
    // Show the song in its playlist now, not after the batched refresh.
    if (playlistId) {
      void qc.invalidateQueries({ queryKey: ['playlist', playlistId] })
      void qc.invalidateQueries({ queryKey: ['playlists'] })
    }
  }
  // Cancelled (from Downloads, say) isn't a failure: the row offers it again.
  const cancelled = () => {
    if (ended) return
    ended = true
    states.delete(id)
    listeners.forEach((l) => l())
    void qc.invalidateQueries({ queryKey: ['jobs'] })
  }
  const running = (pct: number) => set(id, { phase: 'running', pct, jobId, playlistId })
  ws.onmessage = (ev) => {
    const data = JSON.parse(ev.data) as WsEvent
    if (data.type === 'progress') running(data.value)
    else if (data.type === 'snapshot') {
      if (data.job.status === 'done') finish(true)
      else running(data.job.progress_pct ?? 0)
    } else if (data.type === 'done') finish(true)
    else if (data.type === 'error') finish(false, data.message)
    else if (data.type === 'cancelled') cancelled()
  }
  ws.onclose = async () => {
    if (ended) return
    // The socket can drop without a terminal event (network blip): ask the
    // job list how it ended rather than guessing.
    try {
      const { jobs } = await api.jobs()
      const job = jobs.find((j) => j.id === jobId)
      if (job?.status === 'done') finish(true)
      else if (job?.status === 'cancelled') cancelled()
      else if (job && ACTIVE_STATUSES.includes(job.status)) setTimeout(() => follow(id, jobId, qc, playlistId), 2000)
      else finish(false, job?.error_message ?? undefined)
    } catch {
      finish(false)
    }
  }
}

export async function startDownload(
  item: Pick<ExternalCatalogItem, 'video_id' | 'source_url'>,
  qc: QueryClient,
  opts: { own?: boolean; playlistId?: string } = {},
): Promise<boolean> {
  const { playlistId } = opts
  const cur = states.get(item.video_id)
  // Already here or on its way. Putting it in a playlist still takes a
  // request of its own once it has landed (the server then only adds it).
  const intoPlaylist = playlistId && cur?.phase === 'done' && cur.playlistId !== playlistId
  if (cur && cur.phase !== 'error' && !intoPlaylist) return true
  set(item.video_id, { phase: 'starting', pct: 0, playlistId })
  try {
    const { job_id } = await api.download({
      url: item.source_url,
      format_code: 'mp3-320',
      as_file: false,
      own: opts.own ?? true,
      playlist_id: playlistId,
    })
    set(item.video_id, { phase: 'running', pct: 0, jobId: job_id, playlistId })
    void qc.invalidateQueries({ queryKey: ['jobs'] })
    follow(item.video_id, job_id, qc, playlistId)
    return true
  } catch (e) {
    set(item.video_id, { phase: 'error', pct: 0, error: errorText(e), playlistId })
    return false
  }
}
