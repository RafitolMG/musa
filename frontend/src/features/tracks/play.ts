import { useCallback, useMemo } from 'react'
import { useLocation } from 'react-router-dom'
import type { LibraryItem } from '@/shared/api/types'
import { usePlayerActions } from '@/features/player/AudioPlayerProvider'
import { nowPlayingKey, useNowPlayingState } from '@/features/player/nowPlayingStore'
import { useWithKept } from '@/features/player/previewKeep'
import { setPlayContext, useShownPlayContext, type PlayContext } from '@/features/player/playContext'
import { useT } from '@/shared/i18n'
import { totalDuration } from '@/shared/ui/EntityHeader'

/** Start a queue and remember where it came from for the now-playing view. */
export function usePlayFrom() {
  const player = usePlayerActions()
  return useCallback(
    (items: LibraryItem[], index: number, ctx: PlayContext | null, shuffle = false) => {
      if (items.length === 0) return
      setPlayContext(ctx)
      if (!shuffle) return player.play(items, index)
      const mixed = [...items]
      for (let i = mixed.length - 1; i > 0; i--) {
        const j = Math.floor(Math.random() * (i + 1))
        ;[mixed[i], mixed[j]] = [mixed[j], mixed[i]]
      }
      player.play(mixed, 0)
    },
    [player],
  )
}

/** Where the page is right now, for the queue's "Playing from" link. Read when
 *  the play starts, not from the last render: the router commits a new URL
 *  (a radio's next batch, say) in a transition, so a tap right after it would
 *  otherwise save the address it had before. */
export const pageNow = () => `${window.location.pathname}${window.location.search}`

/** The header play button of a collection page: is this page's queue the one
 *  playing? Matches on the play context and on the loaded track. */
export function useCollectionPlayback(items: LibraryItem[]) {
  const np = useNowPlayingState()
  const ctx = useShownPlayContext()
  const here = useLocation()
  const keys = useMemo(() => new Set(items.map((i) => nowPlayingKey(i.video_id, i.codec, i.bitrate))), [items])
  const isCurrent = !!np.key && keys.has(np.key) && ctx?.to === `${here.pathname}${here.search}`
  return { isCurrent, isPlaying: isCurrent && np.playing, here: `${here.pathname}${here.search}` }
}

/** A list whose rows play as one queue, in the order they show, from the row
 *  tapped: downloaded songs and, as previews, the ones still on YouTube Music.
 *  Row i plays `queue[i]`. */
export function useListPlay(listed: LibraryItem[], ctx: Omit<PlayContext, 'to'>) {
  const playFrom = usePlayFrom()
  const queue = useWithKept(listed)
  const pb = useCollectionPlayback(queue)
  const playAt = (at: number, shuffle = false) => playFrom(queue, at, { ...ctx, to: pageNow() }, shuffle)
  return { ...pb, playAt }
}

export function useDurationText() {
  const t = useT()
  return (secs: (number | null | undefined)[]) => {
    const d = totalDuration(secs)
    if (!d) return null
    return d.h > 0 ? t('common.hoursMinutes', { h: d.h, m: d.m }) : t('common.minutes', { n: d.m })
  }
}
