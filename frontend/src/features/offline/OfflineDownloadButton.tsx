import { useEffect } from 'react'
import { useIsMutating } from '@tanstack/react-query'
import { ArrowDownToLine, CircleCheck, LoaderCircle } from 'lucide-react'
import type { PlaylistTrackRow } from '@/shared/api/types'
import { useT, type TFn } from '@/shared/i18n'
import { IconButton } from '@/shared/ui/Button'
import { useToast } from '@/shared/ui/ToastProvider'
import { failureOf, trackKey, type SaveFailure } from './manifest'
import { useOffline } from './OfflineProvider'

const WHY: Record<SaveFailure, 'offline.noSpace' | 'offline.noConnection'> = {
  space: 'offline.noSpace',
  network: 'offline.noConnection',
}

const withReason = (t: TFn, message: string, reason: SaveFailure | null) => (reason ? `${message} — ${t(WHY[reason])}` : message)

// A saved copy follows its list after this long without changes, so a quick
// undo, or a reorder made in steps, isn't followed half-way.
const MIRROR_DELAY_MS = 2_000

/** Keep the copy saved on the device of a list in step with it (see the
 *  provider's mirror). `tracks` is the list as the server has it, null while
 *  it isn't known; an empty one is a list emptied, whose copy goes. */
export function useOfflineMirror(id: string, name: string, tracks: PlaylistTrackRow[] | null, cover?: string | null) {
  const off = useOffline()
  const list = tracks && off.supported ? tracks.map((x) => trackKey(x.video_id, x.codec, x.bitrate)).join() : null
  // A like or a removal shows before the server takes it, and goes back if it
  // fails: the copy waits for the list to settle.
  const settling = useIsMutating() > 0
  useEffect(() => {
    if (list === null || settling) return
    const timer = setTimeout(() => void off.mirror(id, name, tracks!, cover).catch(() => undefined), MIRROR_DELAY_MS)
    return () => clearTimeout(timer)
    // The list's songs, not each new array of them.
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [list, id, name, cover, settling])
}

/** Save a playlist or album on the device (phone apps only). Removing asks
 *  through an undo-style toast rather than a second button. Done means saved
 *  for this one: the same songs saved for another playlist don't count. */
export function OfflineDownloadButton({
  id,
  name,
  tracks,
  cover,
  ytmId,
  onRemoved,
  mirror = false,
}: {
  id: string
  name: string
  tracks: PlaylistTrackRow[]
  /** An album's id on YouTube Music, kept with its copy. */
  ytmId?: string | null
  /** The playlist's own cover as the server has it, saved with the songs.
   *  Undefined where there's none to be had: Liked Songs, albums, offline. */
  cover?: string | null
  onRemoved?: () => void
  /** `tracks` is the list as the server has it: a saved copy follows it, and
   *  a song taken out of the list leaves the device (see useOfflineMirror).
   *  Not for an album, whose songs depend on what YouTube Music matched this
   *  time. */
  mirror?: boolean
}) {
  const t = useT()
  const off = useOffline()
  const toast = useToast()
  useOfflineMirror(id, name, mirror ? tracks : null, cover)
  if (!off.supported) return null

  const real = tracks.filter((x) => x.codec !== 'preview')
  if (real.length === 0) return null

  const progress = off.progressFor(id)
  if (progress) {
    return (
      <span className="inline-flex h-10 items-center gap-2 px-2 font-pixel text-lg text-cool tabular-nums" aria-live="polite">
        <LoaderCircle className="size-5 animate-spin" />
        {progress.done}/{progress.total}
      </span>
    )
  }

  const saved = off.savedTracks(id)
  const done = saved ? real.filter((x) => saved.has(trackKey(x.video_id, x.codec, x.bitrate))).length : 0
  if (done === real.length) {
    return (
      <IconButton
        label={t('track.removeOffline')}
        variant="active"
        size="lg"
        onClick={() =>
          toast({
            message: t('offline.removeConfirm', { name }),
            variant: 'info',
            durationMs: 6000,
            action: {
              label: t('common.delete'),
              onClick: () =>
                void off.removePlaylist(id).then(onRemoved, () => toast({ message: t('common.error'), variant: 'err' })),
            },
          })
        }
      >
        <CircleCheck className="size-6" />
      </IconButton>
    )
  }

  const save = async () => {
    try {
      const { failed, reason } = await off.downloadPlaylist(id, name, tracks, cover, { ytmId })
      if (failed > 0) toast({ message: withReason(t, t('offline.notSaved', { n: failed }), reason), variant: 'err' })
    } catch (e) {
      const why = failureOf(e) ?? (navigator.onLine === false ? 'network' : null)
      toast({
        message: why ? withReason(t, t('offline.failed'), why) : `${t('offline.failed')}${e instanceof Error ? ` — ${e.message}` : ''}`,
        variant: 'err',
      })
    }
  }

  return (
    <IconButton
      label={done > 0 ? `${t('track.saveOffline')} (${done}/${real.length})` : t('track.saveOffline')}
      size="lg"
      variant="outline"
      onClick={() => void save()}
    >
      <ArrowDownToLine className="size-6" />
    </IconButton>
  )
}
