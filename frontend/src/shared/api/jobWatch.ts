import { ACTIVE_STATUSES, type JobRow } from './types.ts'

/** The jobs that finished between two looks at the job list: done now, and
 *  either still running before or not listed yet (one that started and ended
 *  between two polls). The first look has nothing to compare with. */
export function finishedJobs(prev: readonly JobRow[] | undefined, next: readonly JobRow[]): JobRow[] {
  if (!prev) return []
  const before = new Map(prev.map((j) => [j.id, j.status]))
  return next.filter((j) => {
    if (j.status !== 'done') return false
    const was = before.get(j.id)
    return was === undefined || ACTIVE_STATUSES.includes(was)
  })
}
