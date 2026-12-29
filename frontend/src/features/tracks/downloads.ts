import { useSyncExternalStore } from 'react'
import type { QueryClient } from '@tanstack/react-query'
import { ApiError, api, wsUrl } from '@/shared/api/client'
import { errorText, jobErrorText } from '@/shared/api/errorText'
import { landed } from '@/features/player/previewKeep'
import { notePlaylistAdd } from '@/features/playlists/addedFlash'
import { ACTIVE_STATUSES, type ExternalCatalogItem, type WsEvent } from '@/shared/api/types'
import { catalogToLibrary } from '@/shared/lib/libraryItem'
import { noteOwned } from './likes'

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
// Asked into a playlist while already downloading for something else: the
// request that puts them there, for when that one is over.
const after = new Map<string, (() => void)[]>()
// Bumped when the store is wiped, so requests and sockets of before let go.
let generation = 0
const sockets = new Set<WebSocket>()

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
  const gen = generation
  const gone = () => gen !== generation
  const ws = new WebSocket(wsUrl(`/ws/progress/${jobId}`))
  sockets.add(ws)
  const finish = (ok: boolean, error?: string) => {
    if (ended || gone()) return
    ended = true
    set(id, { phase: ok ? 'done' : 'error', pct: ok ? 100 : states.get(id)?.pct ?? 0, jobId, error, playlistId })
    void qc.invalidateQueries({ queryKey: ['jobs'] })
    const next = after.get(id) ?? []
    after.delete(id)
    for (const start of next) start()
    if (!ok) return
    scheduleRefresh(qc)
    // From here on it's a downloaded song wherever it shows, without waiting
    // for its lists to be asked for again.
    void api.previewKeep(id).then((r) => {
      if (r.status !== 'ready' || gone()) return
      if (r.track.is_owned) noteOwned(qc, catalogToLibrary(r.track))
      landed(id, r.track)
    }, () => {})
    // Show the song in its playlist now, not after the batched refresh.
    if (playlistId) {
      notePlaylistAdd(qc, playlistId, 1)
      void qc.invalidateQueries({ queryKey: ['playlist', playlistId] })
      void qc.invalidateQueries({ queryKey: ['playlists'] })
    }
  }
  // Cancelled (from Downloads, say) isn't a failure: the row offers it again.
  const cancelled = () => {
    if (ended || gone()) return
    ended = true
    states.delete(id)
    after.delete(id)
    listeners.forEach((l) => l())
    void qc.invalidateQueries({ queryKey: ['jobs'] })
  }
  const running = (pct: number) => {
    if (!gone()) set(id, { phase: 'running', pct, jobId, playlistId })
  }
  ws.onmessage = (ev) => {
    const data = JSON.parse(ev.data) as WsEvent
    if (data.type === 'progress') running(data.value)
    else if (data.type === 'snapshot') {
      if (data.job.status === 'done') finish(true)
      else running(data.job.progress_pct ?? 0)
    } else if (data.type === 'done') finish(true)
    else if (data.type === 'error') finish(false, jobErrorText(data))
    else if (data.type === 'cancelled') cancelled()
  }
  ws.onclose = async () => {
    sockets.delete(ws)
    if (ended || gone()) return
    // The socket can drop without a terminal event (network blip): ask the
    // job list how it ended rather than guessing.
    try {
      const { jobs } = await api.jobs()
      if (gone()) return
      const job = jobs.find((j) => j.id === jobId)
      if (job?.status === 'done') finish(true)
      else if (job?.status === 'cancelled') cancelled()
      else if (job && ACTIVE_STATUSES.includes(job.status)) {
        setTimeout(() => {
          if (!gone()) follow(id, jobId, qc, playlistId)
        }, 2000)
      } else finish(false, job?.error_message ?? undefined)
    } catch {
      finish(false)
    }
  }
}

type Item = Pick<ExternalCatalogItem, 'video_id' | 'source_url'>
type Opts = { own?: boolean; playlistId?: string }
type Queued = { item: Item; qc: QueryClient; opts: Opts; settle: (ok: boolean) => void }

// A "download all" of a big album or mix used to fire every request at once,
// spending the user's whole rate budget in a second: some rows failed with 429
// and search, radio and covers failed with it for the next minute. Requests go
// out a few at a time; after a 429 they wait it out, then slow down enough to
// leave the rest of the app some room. Admins are never limited.
const PARALLEL = 3
const PACED_GAP_MS = 2500
const queue: Queued[] = []
let inFlight = 0
let pausedUntil = 0
let paced = false
let pumpTimer = 0
// Signed out: what's still queued waits for the same account to be back.
let held = false

function pump() {
  window.clearTimeout(pumpTimer)
  if (held) return
  const wait = pausedUntil - Date.now()
  if (wait > 0) {
    pumpTimer = window.setTimeout(pump, wait)
    return
  }
  if (queue.length === 0 && inFlight === 0) paced = false
  while (queue.length > 0 && inFlight < (paced ? 1 : PARALLEL)) {
    const next = queue.shift()!
    inFlight++
    void request(next).finally(() => {
      inFlight--
      if (paced) pumpTimer = window.setTimeout(pump, PACED_GAP_MS)
      else pump()
    })
  }
}

async function request(q: Queued) {
  const { item, qc, opts } = q
  const { playlistId } = opts
  const gen = generation
  try {
    const { job_id } = await api.download({
      url: item.source_url,
      format_code: 'mp3-320',
      as_file: false,
      own: opts.own ?? true,
      playlist_id: playlistId,
    })
    if (gen !== generation) return
    set(item.video_id, { phase: 'running', pct: 0, jobId: job_id, playlistId })
    void qc.invalidateQueries({ queryKey: ['jobs'] })
    follow(item.video_id, job_id, qc, playlistId)
    q.settle(true)
  } catch (e) {
    if (gen !== generation) return
    if (e instanceof ApiError && e.status === 401) {
      queue.unshift(q)
      held = true
      return
    }
    if (e instanceof ApiError && e.status === 429) {
      queue.unshift(q)
      pausedUntil = Date.now() + (e.retryAfter ?? 10) * 1000
      paced = true
      return
    }
    set(item.video_id, { phase: 'error', pct: 0, error: errorText(e), playlistId })
    q.settle(false)
  }
}

/** Mark a track as on its way, unless it already is or has landed. Putting it
 *  in a playlist still takes a request of its own once it has landed (the
 *  server then only adds it). */
function claim(item: Item, { playlistId }: Opts): boolean {
  const cur = states.get(item.video_id)
  const intoPlaylist = playlistId && cur?.phase === 'done' && cur.playlistId !== playlistId
  if (cur && cur.phase !== 'error' && !intoPlaylist) return false
  set(item.video_id, { phase: 'starting', pct: 0, playlistId })
  return true
}

/** Resolves once the server has the job (true), or it couldn't be started. */
export function startDownload(item: Item, qc: QueryClient, opts: Opts = {}): Promise<boolean> {
  if (!claim(item, opts)) return Promise.resolve(true)
  return new Promise((settle) => {
    queue.push({ item, qc, opts, settle })
    pump()
  })
}

/** Queue many at once; returns how many were not already on their way. */
export function startDownloads(items: Item[], qc: QueryClient, opts: Opts = {}): number {
  let n = 0
  for (const item of items) {
    if (!claim(item, opts)) continue
    queue.push({ item, qc, opts, settle: () => {} })
    n++
  }
  pump()
  return n
}

// Long enough to hear a refusal; held back by the rate limit, they go on their
// own.
const TAKEN_MS = 3_000

/** Queue many for someone waiting to know if it worked: how many were not
 *  already on their way, once the server has taken one. Throws if it takes
 *  none, for the reason it gave. */
export async function requestDownloads(items: Item[], qc: QueryClient, opts: Opts = {}): Promise<number> {
  const taken: Promise<boolean>[] = []
  for (const item of items) {
    const cur = states.get(item.video_id)
    const elsewhere = opts.playlistId && cur?.playlistId !== opts.playlistId
    if (elsewhere && (cur?.phase === 'starting' || cur?.phase === 'running')) {
      const start = () => void startDownload(item, qc, opts)
      after.set(item.video_id, [...(after.get(item.video_id) ?? []), start])
      taken.push(Promise.resolve(true))
    } else if (claim(item, opts)) {
      taken.push(new Promise((settle) => queue.push({ item, qc, opts, settle })))
    }
  }
  pump()
  if (taken.length === 0) return 0
  const first = new Promise<boolean>((resolve) => {
    for (const p of taken) void p.then((ok) => ok && resolve(true))
    void Promise.all(taken).then(() => resolve(false))
    window.setTimeout(() => resolve(true), TAKEN_MS)
  })
  if (!(await first)) throw new Error(items.map((i) => states.get(i.video_id)?.error).find(Boolean) ?? '')
  return taken.length
}

/** Signed out (`true`) or back in as the same account: the queue waits, then
 *  goes on where it was. */
export function holdDownloads(on: boolean) {
  held = on
  if (!on) pump()
}

/** Forget every download: another account is signing in. Their progress,
 *  ticks and failures aren't this one's, and nor are the sockets. */
export function resetDownloads() {
  generation++
  held = false
  for (const ws of sockets) ws.close()
  sockets.clear()
  for (const q of queue.splice(0)) q.settle(false)
  after.clear()
  pausedUntil = 0
  paced = false
  window.clearTimeout(pumpTimer)
  window.clearTimeout(refreshTimer)
  states.clear()
  listeners.forEach((l) => l())
}
