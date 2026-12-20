import type { ReactNode } from 'react'
import { Link } from 'react-router-dom'
import type { VideoCard } from '@/shared/api/types'
import { fmtDuration } from '@/shared/lib/format'
import { useT } from '@/shared/i18n'
import { Cover } from '@/shared/ui/Cover'
import { MediaCard } from '@/shared/ui/MediaCard'
import type { HintProgress, VideoHint } from './hint'

export const videoPath = (id: string) => `/video/${encodeURIComponent(id)}`

/** What the player shows while the stream is looked up. */
export const hintState = (v: VideoCard & Partial<HintProgress>): { video: VideoHint } => ({
  video: {
    title: v.title,
    channel: v.channel,
    thumbnail: v.thumbnail,
    duration_sec: v.duration_sec,
    // From the history: where it was, so the player needn't ask.
    progress:
      v.position_sec != null && v.finished != null && v.watched_at != null
        ? { position_sec: v.position_sec, finished: v.finished, watched_at: v.watched_at }
        : undefined,
  },
})

/** A video's frame with its length in the corner and, once started, how
 *  far it was watched along the bottom. */
export function VideoThumb({ src, duration, watched, className = '' }: { src: string | null; duration: number | null; watched?: number; className?: string }) {
  return (
    <span className={`relative block ${className}`}>
      <Cover src={src} shape="video" size="md" className="rounded-sm" />
      {duration ? (
        <span className="absolute bottom-1.5 right-1 rounded-xs bg-page/85 px-1 font-pixel text-sm text-ink-hi">{fmtDuration(duration)}</span>
      ) : null}
      {watched ? (
        <span className="video-watched" aria-hidden>
          <span style={{ transform: `scaleX(${watched})` }} />
        </span>
      ) : null}
    </span>
  )
}

/** A video in a shelf. `meta` takes the channel's place under the title;
 *  `corner` and `onContextMenu` as in MediaCard. */
export function VideoShelfCard({
  v,
  watched,
  meta,
  corner,
  onContextMenu,
}: {
  v: VideoCard & Partial<HintProgress>
  watched?: number
  meta?: ReactNode
  corner?: ReactNode
  onContextMenu?: (e: React.MouseEvent) => void
}) {
  return (
    <MediaCard
      wide
      art={<VideoThumb src={v.thumbnail} duration={v.duration_sec} watched={watched} />}
      title={v.title}
      subtitle={meta ?? v.channel ?? undefined}
      to={videoPath(v.video_id)}
      linkState={hintState(v)}
      corner={corner}
      onContextMenu={onContextMenu}
    />
  )
}

/** A video in a list, as in Search › Vídeos: the frame, the title, a line
 *  under it, and whatever goes on the right. */
export function VideoRow({
  v,
  watched,
  meta,
  actions,
  replace = false,
  to,
}: {
  v: VideoCard & Partial<HintProgress>
  watched?: number
  meta?: ReactNode
  actions?: ReactNode
  /** Instead of the page: the player opening another video. */
  replace?: boolean
  /** Somewhere else than the stream (a file on the device). */
  to?: string
}) {
  const t = useT()
  return (
    <li className="track-row !items-start !py-2">
      <Link
        to={to ?? videoPath(v.video_id)}
        state={to ? undefined : hintState(v)}
        replace={replace}
        className="track-main !items-start"
        aria-label={`${t('video.watch')}: ${v.title}`}
      >
        <VideoThumb src={v.thumbnail} duration={v.duration_sec} watched={watched} className="w-36 shrink-0 sm:w-44" />
        <span className="min-w-0 flex-1 pt-0.5">
          <span className="track-title line-clamp-2">{v.title}</span>
          <span className="mt-0.5 block truncate text-[13px] text-ink-lo">{meta ?? v.channel}</span>
        </span>
      </Link>
      {actions && <div className="flex shrink-0 items-center">{actions}</div>}
    </li>
  )
}
