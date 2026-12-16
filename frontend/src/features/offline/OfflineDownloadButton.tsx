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

/** Save a playlist or album on the device (phone apps only). Removing asks
 *  through an undo-style toast rather than a second button. Done means saved
 *  for this one: the same songs saved for another playlist don't count. */
export function OfflineDownloadButton({
  id,
  name,
  tracks,
  onRemoved,
}: {
  id: string
  name: string
  tracks: PlaylistTrackRow[]
  onRemoved?: () => void
}) {
  const t = useT()
  const off = useOffline()
  const toast = useToast()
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
      const { failed, reason } = await off.downloadPlaylist(id, name, tracks)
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
