import { useSyncExternalStore } from 'react'
import { api, wsUrl } from '@/shared/api/client'
import { errorText } from '@/shared/api/errorText'
import type { ExternalCatalogItem, WsEvent } from '@/shared/api/types'
import { t } from '@/shared/i18n'
import { SAVE_LOCATION, saveJobFile, savesNatively } from '@/shared/lib/fileSaver'
import { useToast } from '@/shared/ui/ToastProvider'
import { rememberSavedVideo } from '@/features/video/savedVideos'
import { eventStep, rowStep, type JobEnd } from './videoJob'

/** YouTube videos (Search › Videos) downloaded as a file to the device, by
 *  video id. Kept apart from the library's download store: none of this goes
 *  into the catalog. App-wide, so the file is still saved once the row that
 *  started it is gone. */
type VideoDownload = {
  phase: 'starting' | 'running' | 'saving' | 'done' | 'error'
  pct: number
  error?: string
}

/** What Library › Videos shows for it comes along too. */
type Item = Pick<ExternalCatalogItem, 'video_id' | 'source_url'> &
  Partial<Pick<ExternalCatalogItem, 'title' | 'artist' | 'thumbnail_url' | 'duration_sec'>>
type Settle = (saved: boolean) => void

const states = new Map<string, VideoDownload>()
const listeners = new Set<() => void>()
const sockets = new Set<WebSocket>()
// Bumped when another account signs in, so what's under way lets go.
let generation = 0

// Sockets that close before saying anything, in a row, before giving up.
const RETRIES = 5
const RETRY_MS = 2000

function set(id: string, s: VideoDownload | null) {
  if (s) states.set(id, s)
  else states.delete(id)
  listeners.forEach((l) => l())
}

function subscribe(cb: () => void) {
  listeners.add(cb)
  return () => {
    listeners.delete(cb)
  }
}

/** Download the video as a file and save it to the device. Resolves to
 *  whether this call saved it; nothing starts if it's on its way or saved. */
export function startVideoDownload(item: Item): Promise<boolean> {
  const id = item.video_id
  const cur = states.get(id)
  if (cur && cur.phase !== 'error') return Promise.resolve(false)
  set(id, { phase: 'starting', pct: 0 })
  const gen = generation
  return new Promise((settle) => {
    // ext and resolution are only what the job list shows for it.
    api.download({ url: item.source_url, format_code: 'video', ext: 'mp4', resolution: 'MP4' }).then(
      ({ job_id }) => {
        if (gen !== generation) return settle(false)
        set(id, { phase: 'running', pct: 0 })
        follow(item, job_id, gen, settle, 0)
      },
      (e) => {
        if (gen === generation) set(id, { phase: 'error', pct: 0, error: errorText(e) })
        settle(false)
      },
    )
  })
}

function follow(item: Item, jobId: string, gen: number, settle: Settle, tries: number) {
  const id = item.video_id
  const gone = () => gen !== generation
  let over = false
  let heard = false

  const end = (step: JobEnd) => {
    over = true
    if (gone()) return settle(false)
    switch (step.kind) {
      case 'file':
        set(id, { phase: 'saving', pct: 100 })
        saveJobFile(jobId, step.filename).then(
          (saved) => {
            rememberSavedVideo(saved, {
              video_id: id,
              title: item.title ?? null,
              channel: item.artist ?? null,
              thumbnail: item.thumbnail_url ?? null,
              duration_sec: item.duration_sec ?? null,
            })
            if (!gone()) set(id, { phase: 'done', pct: 100 })
            settle(!gone())
          },
          (e) => {
            const msg = t('capture.saveFailed')
            if (!gone()) set(id, { phase: 'error', pct: 100, error: e instanceof Error && e.message ? `${msg}: ${e.message}` : msg })
            settle(false)
          },
        )
        return
      case 'done':
        set(id, { phase: 'done', pct: 100 })
        return settle(false)
      case 'cancelled':
        // Cancelled from Downloads: the row offers it again.
        set(id, null)
        return settle(false)
      case 'failed':
        set(id, { phase: 'error', pct: states.get(id)?.pct ?? 0, error: step.message ?? t('track.downloadFailed') })
        return settle(false)
    }
  }

  const ws = new WebSocket(wsUrl(`/ws/progress/${jobId}`))
  sockets.add(ws)
  ws.onmessage = (ev) => {
    heard = true
    if (over || gone()) return
    const step = eventStep(JSON.parse(ev.data) as WsEvent)
    if (!step) return
    if (step.kind === 'progress') set(id, { phase: 'running', pct: step.pct })
    else end(step)
  }
  ws.onclose = async () => {
    sockets.delete(ws)
    if (over) return
    if (gone()) return settle(false)
    // Closed without saying how it ended (the connection dropped, or it was
    // over before the socket opened): the job list says.
    try {
      const { jobs } = await api.jobs()
      const step = rowStep(jobs.find((j) => j.id === jobId))
      if (step !== 'running') return end(step)
      const next = heard ? 0 : tries + 1
      if (next > RETRIES) return end({ kind: 'failed', message: t('capture.lostConnection') })
      window.setTimeout(() => (gone() ? settle(false) : follow(item, jobId, gen, settle, next)), RETRY_MS)
    } catch {
      end({ kind: 'failed', message: t('capture.lostConnection') })
    }
  }
}

/** Forget them all: another account is signing in. */
export function resetVideoDownloads() {
  generation++
  for (const ws of sockets) ws.close()
  sockets.clear()
  states.clear()
  listeners.forEach((l) => l())
}

/** The download of this video as a file, for its row. */
export function useVideoDownload(item: Item) {
  const toast = useToast()
  const s = useSyncExternalStore(subscribe, () => states.get(item.video_id))
  const isPending = s?.phase === 'starting' || s?.phase === 'running' || s?.phase === 'saving'
  return {
    start: () => {
      void startVideoDownload(item).then((saved) => {
        // A browser shows its own download; the app has to say where it went.
        if (saved && savesNatively()) toast({ message: t('downloads.saved', { where: t(SAVE_LOCATION) }), variant: 'success' })
      })
    },
    isPending,
    isDone: s?.phase === 'done',
    pct: s?.pct ?? 0,
    failed: s?.phase === 'error' ? s.error ?? t('track.downloadFailed') : null,
  }
}
