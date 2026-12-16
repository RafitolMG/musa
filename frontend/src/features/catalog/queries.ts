import { keepPreviousData, type QueryClient } from '@tanstack/react-query'
import { api } from '@/shared/api/client'
import type { DailyMix, DailyMixesResponse, ExploreOverview } from '@/shared/api/types'

export const dailyMixesQuery = (roll: number) => ({
  queryKey: ['daily-mixes', roll] as const,
  queryFn: () => api.dailyMixes({ count: 6, refresh: roll }),
  staleTime: 5 * 60_000,
  placeholderData: keepPreviousData,
})

/** A mix from whichever daily-mixes lineup is cached (the home page fetched
 *  it); a cold deep link refetches today's lineup. */
export function findCachedMix(qc: QueryClient, id: string): DailyMix | undefined {
  for (const [, data] of qc.getQueriesData<DailyMixesResponse>({ queryKey: ['daily-mixes'] })) {
    const hit = data?.mixes.find((m) => m.id === id)
    if (hit) return hit
  }
  return undefined
}

export const recentQuery = { queryKey: ['recent'] as const, queryFn: () => api.recentPlays(20), staleTime: 30_000 }
/** "Your top this month": the calendar month, like the Stats page it leads to
 *  (which shares this cache entry). */
export const statsQuery = { queryKey: ['my-stats', 'month', 0] as const, queryFn: () => api.myStats('month'), staleTime: 60_000 }
/** Polls while YouTube Music pages are still loading upstream. */
export const exploreQuery = {
  queryKey: ['explore'] as const,
  queryFn: () => api.explore(),
  staleTime: 10 * 60_000,
  refetchInterval: (q: { state: { data?: ExploreOverview } }) => ((q.state.data?.pending ?? 0) > 0 ? 2500 : false),
}
export const activityQuery = { queryKey: ['activity'] as const, queryFn: () => api.activity(12), staleTime: 30_000 }
