/**
 * What a file download's progress socket, or its row in the job list, says
 * about how it goes. Apart from the store so it can be tested on plain Node.
 */
import { ACTIVE_STATUSES, type JobRow, type WsEvent } from '../../shared/api/types.ts'

export type JobEnd =
  /** Done, with its file waiting on the server to be fetched. */
  | { kind: 'file'; filename: string }
  /** Done, with nothing left to fetch (it was fetched from elsewhere). */
  | { kind: 'done' }
  | { kind: 'failed'; message: string | null }
  | { kind: 'cancelled' }

export type JobStep = { kind: 'progress'; pct: number } | JobEnd

/** The step a socket event means; null for one that changes nothing here. */
export function eventStep(ev: WsEvent): JobStep | null {
  switch (ev.type) {
    case 'progress':
      return { kind: 'progress', pct: ev.value }
    case 'snapshot':
      // A job already over is told after its snapshot, if the server still
      // has how it ended, or by the job list once the socket closes.
      return ACTIVE_STATUSES.includes(ev.job.status) ? { kind: 'progress', pct: ev.job.progress_pct ?? 0 } : null
    case 'done':
      return ev.filename ? { kind: 'file', filename: ev.filename } : { kind: 'done' }
    case 'error':
      return { kind: 'failed', message: ev.message || null }
    case 'cancelled':
      return { kind: 'cancelled' }
    default:
      return null
  }
}

/** How the job list says it went, for a socket that closed without saying;
 *  'running' while it goes on. A job missing from the list failed. */
export function rowStep(job: JobRow | undefined): JobEnd | 'running' {
  if (!job) return { kind: 'failed', message: null }
  if (ACTIVE_STATUSES.includes(job.status)) return 'running'
  if (job.status === 'done') return job.file_name ? { kind: 'file', filename: job.file_name } : { kind: 'done' }
  if (job.status === 'cancelled') return { kind: 'cancelled' }
  return { kind: 'failed', message: job.error_message }
}
