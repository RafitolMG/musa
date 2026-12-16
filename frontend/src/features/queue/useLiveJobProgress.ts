import { useEffect, useRef, useState } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { wsUrl } from '@/shared/api/client'
import { ACTIVE_STATUSES, type JobStatus, type WsEvent } from '@/shared/api/types'

/** Live overlay for an active job — subscribes to /ws/progress/{jobId} and
 * exposes the fields that update faster than the 2s polling can show. Stays
 * dormant (no socket) when `enabled` is false. */
export type LiveJobProgress = {
  progress: number | null
  status: JobStatus | null
  track: { index: number; total: number; title: string } | null
  skipped: number
}

const EMPTY: LiveJobProgress = {
  progress: null,
  status: null,
  track: null,
  skipped: 0,
}

export function useLiveJobProgress(
  jobId: string,
  enabled: boolean,
): LiveJobProgress {
  const [state, setState] = useState<LiveJobProgress>(EMPTY)
  const [attempt, setAttempt] = useState(0)
  const qc = useQueryClient()
  const wsRef = useRef<WebSocket | null>(null)

  useEffect(() => {
    if (!enabled) {
      // Tear down any leftover subscription and reset so the row stops
      // showing stale live data once the job has settled.
      wsRef.current?.close()
      wsRef.current = null
      setState(EMPTY)
      return
    }

    const ws = new WebSocket(wsUrl(`/ws/progress/${jobId}`))
    wsRef.current = ws
    let ended = false
    let disposed = false
    let retry = 0

    ws.onmessage = (ev) => {
      const data = JSON.parse(ev.data) as WsEvent
      switch (data.type) {
        case 'snapshot':
          // Already over: the server closes right after, with nothing to follow.
          if (!ACTIVE_STATUSES.includes(data.job.status)) ended = true
          setState((s) => ({
            ...s,
            progress: data.job.progress_pct,
            status: data.job.status,
          }))
          break
        case 'progress':
          // The server says nothing when a queued job starts: progress is the sign.
          setState((s) => ({
            ...s,
            progress: data.value,
            status: s.status === null || s.status === 'queued' ? 'downloading' : s.status,
          }))
          break
        case 'status':
          setState((s) => ({ ...s, status: data.value }))
          break
        case 'track':
          setState((s) => ({
            ...s,
            track: { index: data.index, total: data.total, title: data.title },
          }))
          break
        case 'track_skipped':
          setState((s) => ({ ...s, skipped: s.skipped + 1 }))
          break
        case 'done':
        case 'error':
        case 'cancelled':
          ended = true
          // Mirror the terminal event into `status`. The server sends `status`
          // only for the intermediate phases, so consumers that gate on it
          // (useExternalDownload's "✓ added" / failure states) would otherwise
          // wait on a value that never arrives and sit disabled forever.
          setState((s) => ({ ...s, status: data.type }))
          // The server closes the socket right after these; invalidate so the
          // polled job list picks up the terminal state immediately instead
          // of waiting for the next 2s tick.
          qc.invalidateQueries({ queryKey: ['jobs'] })
          break
      }
    }

    ws.onclose = () => {
      if (wsRef.current === ws) wsRef.current = null
      if (ended || disposed) return
      // Dropped mid-job: until a new socket is up the polled row is the truth,
      // not the last live numbers.
      setState(EMPTY)
      if (attempt < 5) retry = window.setTimeout(() => setAttempt((a) => a + 1), 3000)
    }

    return () => {
      disposed = true
      window.clearTimeout(retry)
      ws.close()
    }
  }, [jobId, enabled, qc, attempt])

  return state
}
