import { useId } from 'react'
import type { VideoCard } from '@/shared/api/types'
import { useT } from '@/shared/i18n'
import { Skeleton } from '@/shared/ui/Section'
import { Switch } from '@/shared/ui/Switch'
import { VideoRow } from './VideoItems'

/** "A continuación" under the player: what YouTube suggests after this video.
 *  Opening one replaces the video, so Back still leaves the player. Hidden
 *  when there's nothing to suggest. */
export function RelatedVideos({
  items,
  loading,
  autoplay,
  onAutoplay,
  watched,
}: {
  items: VideoCard[]
  loading: boolean
  autoplay: boolean
  onAutoplay: (v: boolean) => void
  watched: (id: string) => number | undefined
}) {
  const t = useT()
  const heading = useId()
  if (!loading && items.length === 0) return null
  return (
    <section aria-labelledby={heading} className="px-4 pb-10 md:px-0">
      <div className="mb-2 flex items-center gap-3">
        <h2 id={heading} className="section-title min-w-0 flex-1 truncate">
          {t('video.upNext')}
        </h2>
        <Switch checked={autoplay} onChange={onAutoplay} label={t('video.autoplayShort')} name={t('video.autoplay')} className="-mr-1" />
      </div>
      {loading ? (
        <VideoRowSkeletons count={4} />
      ) : (
        <ul className="-mx-2 flex flex-col gap-1">
          {items.map((v) => (
            <VideoRow key={v.video_id} v={v} watched={watched(v.video_id)} replace />
          ))}
        </ul>
      )}
    </section>
  )
}

export function VideoRowSkeletons({ count = 4 }: { count?: number }) {
  return (
    <div className="flex flex-col gap-1" aria-hidden>
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="flex items-start gap-3 py-2">
          <Skeleton className="aspect-video w-36 shrink-0 sm:w-44" />
          <div className="flex-1 space-y-2 pt-1">
            <Skeleton className="h-3.5 w-4/5" />
            <Skeleton className="h-3 w-2/5" />
          </div>
        </div>
      ))}
    </div>
  )
}
