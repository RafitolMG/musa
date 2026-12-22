/**
 * The watch history in the app: the server's list (synced across devices),
 * what the player tells it, and a mark per video kept on this device so a
 * saved video starts where it was with no network, and the list is right the
 * moment the player closes.
 */
import { useCallback, useEffect, useMemo, useRef, useState } from 'react'
import { infiniteQueryOptions, useInfiniteQuery, useQuery, useQueryClient, type InfiniteData, type QueryClient } from '@tanstack/react-query'
import { api } from '@/shared/api/client'
import type { VideoHistoryEntry, VideoHistoryPage, VideoProgress } from '@/shared/api/types'
import { useAuth } from '@/features/auth/AuthProvider'
import { createOutbox } from '@/shared/lib/outbox'
import type { HintProgress } from './hint'
import { addMark, isFinished, newer, parseMarks, startAt, type LocalMark } from './history'

export const HISTORY_PAGE = 50
/** How long the player waits for its history entry before starting from the
 *  beginning (or this device's mark). The stream's own URLs usually take longer. */
const HISTORY_WAIT_MS = 1500

export const videoHistoryQuery = infiniteQueryOptions({
  queryKey: ['video-history'],
  queryFn: ({ pageParam }) => api.videoHistory({ limit: HISTORY_PAGE, before: pageParam }),
  initialPageParam: null as string | null,
  getNextPageParam: (last: VideoHistoryPage) => last.next,
  // Offline it fails at once instead of waiting for a network: the saved
  // videos still show.
  networkMode: 'always',
})

export const RECOMMENDED_KEY = ['video-recommended'] as const

// ── this device's marks ──────────────────────────────────────────────────────

const MARKS_KEY = 'ytdl.video.marks'
const marksKey = (userId: string | undefined) => `${MARKS_KEY}.${userId ?? ''}`

function readMarks(userId: string | undefined): Record<string, LocalMark> {
  try {
    return parseMarks(localStorage.getItem(marksKey(userId)))
  } catch {
    return {}
  }
}

function writeMarks(userId: string | undefined, marks: Record<string, LocalMark>) {
  try {
    localStorage.setItem(marksKey(userId), JSON.stringify(marks))
  } catch {
    /* not kept */
  }
}

// ── what didn't reach the server ────────────────────────────────────────────

// The last position of each video watched with no network, for when there is.
const keptProgress = createOutbox<{ id: string; body: VideoProgress }>({ name: 'video-progress', max: 200, maxAgeMs: 30 * 86_400_000 })

/** Worth sending again: it didn't arrive, the server failed or was busy, or
 *  the session is gone for now. */
const sendAgain = (status: number) => status === 0 || status >= 500 || status === 408 || status === 429 || status === 401

/** Send the positions kept for `user`, unless the video was watched since on
 *  another device: that one stands. */
export function sendKeptProgress(user: string): Promise<number> {
  return keptProgress.flush(user, async ({ id, body }, ago) => {
    const there = await api.videoHistoryEntry(id)
    if (there && Date.parse(there.watched_at) > Date.now() - ago * 1000) return 'drop'
    const status = await api.videoProgress(id, body)
    return status >= 200 && status < 300 ? 'sent' : sendAgain(status) ? 'retry' : 'drop'
  })
}

// ── the list ────────────────────────────────────────────────────────────────

type History = InfiniteData<VideoHistoryPage, string | null>

function mapHistory(qc: QueryClient, fn: (items: VideoHistoryEntry[], page: number) => VideoHistoryEntry[]) {
  qc.setQueryData<History>(videoHistoryQuery.queryKey, (old) =>
    old ? { ...old, pages: old.pages.map((p, i) => ({ ...p, items: fn(p.items, i) })) } : old,
  )
}

/** The whole history loaded so far, newest first. `staleTime` for a page
 *  that only wants it for the bars on thumbnails. */
export function useVideoHistory(staleTime = 0) {
  const q = useInfiniteQuery({ ...videoHistoryQuery, staleTime })
  const items = useMemo(() => q.data?.pages.flatMap((p) => p.items) ?? [], [q.data])
  return { ...q, items }
}

/** Remove one video from the history, here and on the server. */
export function useForgetVideo() {
  const qc = useQueryClient()
  const userId = useAuth().user?.user_id
  return useCallback(
    async (videoId: string) => {
      await api.forgetVideo(videoId)
      mapHistory(qc, (items) => items.filter((e) => e.video_id !== videoId))
      const marks = readMarks(userId)
      delete marks[videoId]
      writeMarks(userId, marks)
      void qc.invalidateQueries({ queryKey: RECOMMENDED_KEY })
    },
    [qc, userId],
  )
}

/** Empty the whole history. */
export function useClearVideoHistory() {
  const qc = useQueryClient()
  const userId = useAuth().user?.user_id
  return useCallback(async () => {
    await api.clearVideoHistory()
    qc.setQueryData<History>(videoHistoryQuery.queryKey, (old) =>
      old ? { pages: [{ items: [], next: null }], pageParams: [null] } : old,
    )
    writeMarks(userId, {})
    void qc.invalidateQueries({ queryKey: RECOMMENDED_KEY })
  }, [qc, userId])
}

// ── the player ──────────────────────────────────────────────────────────────

/** Where the player should start `videoId`: null while that's still being
 *  looked up. `known` is the history's entry when the video was opened from
 *  it; otherwise the server is asked for that one entry. Decided once: later
 *  changes to the history don't move it. */
export function useStartPosition(videoId: string | null, known?: HintProgress | null): number | null {
  const userId = useAuth().user?.user_id
  const [start, setStart] = useState<number | null>(() => {
    if (!videoId) return 0
    const mark = readMarks(userId)[videoId]
    if (known) return startAt(newer(known, mark))
    if (typeof navigator !== 'undefined' && !navigator.onLine) return startAt(mark)
    return null
  })
  const q = useQuery({
    queryKey: ['video-history-entry', videoId],
    queryFn: () => api.videoHistoryEntry(videoId!),
    enabled: start === null && !!videoId,
    staleTime: 0,
    gcTime: 0,
    retry: false,
    networkMode: 'always',
  })
  const [waited, setWaited] = useState(false)

  useEffect(() => {
    if (start !== null) return
    const id = window.setTimeout(() => setWaited(true), HISTORY_WAIT_MS)
    return () => window.clearTimeout(id)
  }, [start])

  const settled = q.isSuccess || q.isError || waited
  useEffect(() => {
    if (start !== null || !videoId || !settled) return
    setStart(startAt(newer(q.data, readMarks(userId)[videoId])))
  }, [start, videoId, settled, q.data, userId])

  return start
}

export type WatchMeta = {
  videoId: string
  title: string
  channel: string | null
  thumbnail: string | null
  durationHint: number | null
}

/** What the player calls with where it is (see VideoPlayer's onProgress):
 *  sent to the server without waiting, and noted here. */
export function useProgressReport(meta: WatchMeta | null) {
  const qc = useQueryClient()
  const userId = useAuth().user?.user_id
  const metaRef = useRef(meta)
  metaRef.current = meta
  const fresh = useRef(true)

  return useCallback(
    ({ position, duration }: { position: number; duration: number | null }) => {
      const m = metaRef.current
      if (!m) return
      const dur = duration ?? m.durationHint
      const pos = Math.max(0, Math.floor(dur ? Math.min(position, dur) : position))
      const durSec = dur ? Math.round(dur) : null
      // A saved video's poster is a file on this device: the server keeps
      // YouTube's, as other devices would show.
      const thumb = m.thumbnail?.startsWith('https://') ? m.thumbnail : null
      const body = { title: m.title, channel: m.channel, thumbnail: thumb, duration_sec: durSec, position_sec: pos }
      const videoId = m.videoId
      void api.videoProgress(videoId, body).then((status) => {
        if (!userId) return
        // Watched with no network: the last position goes once there is.
        if (sendAgain(status)) keptProgress.add(userId, { id: videoId, body }, undefined, videoId)
        else keptProgress.drop(userId, videoId)
      })
      const finished = isFinished(pos, durSec)
      writeMarks(userId, addMark(readMarks(userId), m.videoId, { position_sec: pos, finished, at: Date.now() }))
      const entry: VideoHistoryEntry = {
        video_id: m.videoId,
        title: m.title,
        channel: m.channel,
        thumbnail: thumb ?? `https://i.ytimg.com/vi/${m.videoId}/mqdefault.jpg`,
        duration_sec: durSec,
        position_sec: pos,
        finished,
        watched_at: new Date().toISOString(),
      }
      mapHistory(qc, (items, page) => {
        const rest = items.filter((e) => e.video_id !== m.videoId)
        return page === 0 ? [entry, ...rest] : rest
      })
      // What's recommended leaves out what was watched: ask again next time.
      if (fresh.current) {
        fresh.current = false
        void qc.invalidateQueries({ queryKey: RECOMMENDED_KEY, refetchType: 'none' })
      }
    },
    [qc, userId],
  )
}
