/**
 * "No me interesa" on the «Para ti» cards: a ⋮ on the picture (under the
 * mouse, or always on touch screens), a right click or a long press open a
 * menu with it. The card goes at once and comes back if the server says no.
 */
import { useCallback, useState } from 'react'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { Ban, EllipsisVertical, RotateCcw } from 'lucide-react'
import { api } from '@/shared/api/client'
import type { RecommendedVideos, VideoCard } from '@/shared/api/types'
import { useT } from '@/shared/i18n'
import { IconButton } from '@/shared/ui/Button'
import { Cover } from '@/shared/ui/Cover'
import { MenuItem, Popover, Sheet, useIsDesktop, type Anchor } from '@/shared/ui/Overlay'
import { useToast } from '@/shared/ui/ToastProvider'
import type { HintProgress } from './hint'
import { VideoShelfCard } from './VideoItems'
import { RECOMMENDED_KEY } from './watchHistory'

/** Videos dismissed here, hidden while the server is told. */
export function useNotInterested() {
  const qc = useQueryClient()
  const t = useT()
  const toast = useToast()
  const [gone, setGone] = useState<ReadonlySet<string>>(() => new Set())

  const dismiss = useCallback(
    (v: VideoCard) => {
      setGone((s) => new Set(s).add(v.video_id))
      api.dismissVideo(v.video_id).then(
        () => {
          // Out of the list kept for next time too, or it would show until
          // the tab asks again; and one more to forget.
          qc.setQueryData<RecommendedVideos>(RECOMMENDED_KEY, (old) =>
            old
              ? { ...old, items: old.items.filter((x) => x.video_id !== v.video_id), dismissed: (old.dismissed ?? 0) + 1 }
              : old,
          )
        },
        () => {
          setGone((s) => {
            const next = new Set(s)
            next.delete(v.video_id)
            return next
          })
          toast({ message: t('videos.dismissFailed'), variant: 'err' })
        },
      )
    },
    [qc, t, toast],
  )
  // Every "No me interesa" was forgotten: they can show again.
  const forget = useCallback(() => setGone(new Set()), [])
  return { gone, dismiss, forget }
}

/** By the «Para ti» heading while there is something to forget: every "No me
 *  interesa" goes, on every device, and the list is asked for again. It stays
 *  busy until the list is back, so an emptied «Para ti» doesn't blink out in
 *  between. */
export function UndismissButton({ count, onCleared }: { count: number; onCleared: () => void }) {
  const qc = useQueryClient()
  const t = useT()
  const toast = useToast()
  const undismiss = useMutation({
    mutationFn: api.clearDismissedVideos,
    onSuccess: async () => {
      onCleared()
      await qc.invalidateQueries({ queryKey: RECOMMENDED_KEY })
      // Gone already if the list came back; not if it didn't.
      qc.setQueryData<RecommendedVideos>(RECOMMENDED_KEY, (old) => (old ? { ...old, dismissed: 0 } : old))
      toast({ message: t('videos.undismissed'), variant: 'success' })
    },
    onError: () => toast({ message: t('videos.undismissFailed'), variant: 'err' }),
  })
  if (count <= 0) return null
  return (
    <IconButton size="sm" label={t('videos.undismiss')} disabled={undismiss.isPending} onClick={() => undismiss.mutate()}>
      <RotateCcw className="size-[18px]" aria-hidden />
    </IconButton>
  )
}

export type VideoMenuRequest = { v: VideoCard; anchor: Anchor; card: HTMLElement | null }

/** A «Para ti» card with its menu button. */
export function ForYouCard({
  v,
  watched,
  open,
  onMenu,
}: {
  v: VideoCard & Partial<HintProgress>
  watched?: number
  open: boolean
  onMenu: (req: VideoMenuRequest) => void
}) {
  const t = useT()
  const label = t('track.menuFor', { title: v.title ?? v.video_id })
  return (
    <VideoShelfCard
      v={v}
      watched={watched}
      onContextMenu={(e) => {
        e.preventDefault()
        onMenu({ v, anchor: { x: e.clientX, y: e.clientY }, card: e.currentTarget as HTMLElement })
      }}
      corner={
        <button
          type="button"
          aria-label={label}
          title={label}
          aria-haspopup="menu"
          aria-expanded={open}
          onClick={(e) => {
            const el = e.currentTarget
            onMenu({ v, anchor: el.getBoundingClientRect(), card: el.closest<HTMLElement>('.media-card-wrap') })
          }}
          className="card-menu focus-vis absolute right-1.5 top-1.5 inline-flex size-8 items-center justify-center rounded-xs bg-page/85 text-ink-hi transition hover:text-cool"
        >
          <EllipsisVertical className="size-4" aria-hidden />
        </button>
      }
    />
  )
}

/** The card's menu: a popover by the pointer on desktop, a sheet on phones. */
export function VideoMenu({ req, onClose, onDismiss }: { req: VideoMenuRequest; onClose: () => void; onDismiss: () => void }) {
  const t = useT()
  const desktop = useIsDesktop()
  const label = t('track.menuFor', { title: req.v.title ?? req.v.video_id })
  const item = (
    <MenuItem icon={<Ban />} onClick={onDismiss}>
      {t('videos.notInterested')}
    </MenuItem>
  )
  if (desktop) {
    return (
      <Popover anchor={req.anchor} onClose={onClose} label={label} width={220}>
        {item}
      </Popover>
    )
  }
  return (
    <Sheet
      onClose={onClose}
      label={label}
      title={
        <div className="flex items-center gap-3 font-normal">
          <Cover src={req.v.thumbnail} shape="video" size="sm" className="w-20 shrink-0" />
          <div className="min-w-0">
            <div className="truncate font-semibold text-ink-hi">{req.v.title}</div>
            {req.v.channel && <div className="truncate text-sm text-ink-lo">{req.v.channel}</div>}
          </div>
        </div>
      }
    >
      <div className="pb-2">{item}</div>
    </Sheet>
  )
}

/** Where the keyboard goes when a card leaves: the next card, or the one
 *  before it. */
export function neighbourLink(card: HTMLElement | null): HTMLElement | null {
  const wrap = card?.closest('.media-card-wrap') ?? card
  const sib = wrap?.nextElementSibling ?? wrap?.previousElementSibling
  return sib?.querySelector<HTMLElement>('a.media-card') ?? null
}
