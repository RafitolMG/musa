import { useEffect } from 'react'
import { fmtBytes } from '@/shared/lib/format'
import { fmtPercent, useT } from '@/shared/i18n'
import { ConfirmButton } from '@/shared/ui/ConfirmButton'
import { VideoRow, VideoThumb } from './VideoItems'
import { checkSavedVideos, deleteSavedVideo, useSavedProgress, useSavingAny, type SavedVideo } from './savedVideos'

/** The videos the phone apps saved to this device, each one deletable. A
 *  browser can't see its downloads folder: there the page offers to open a
 *  file instead. */
export function SavedVideoList({ list, watched }: { list: SavedVideo[]; watched: (videoId: string) => number | undefined }) {
  const saving = useSavingAny()

  // Look at the files each time the list shows, and follow downloads under way.
  useEffect(() => {
    void checkSavedVideos()
    if (!saving) return
    const id = window.setInterval(() => void checkSavedVideos(), 2000)
    return () => window.clearInterval(id)
  }, [saving])

  return (
    <ul className="-mx-2 flex flex-col gap-1">
      {list.map((v) => (
        <SavedRow key={v.id} v={v} watched={watched(v.video_id)} />
      ))}
    </ul>
  )
}

function SavedRow({ v, watched }: { v: SavedVideo; watched?: number }) {
  const t = useT()
  const pct = useSavedProgress(v.id)
  const remove = <ConfirmButton label={t('videos.delete')} onConfirm={() => void deleteSavedVideo(v)} />
  if (pct !== null) {
    // Still downloading: nothing to play yet.
    return (
      <li className="track-row !items-start !py-2">
        <div className="track-main !items-start">
          <VideoThumb src={v.thumbnail} duration={v.duration_sec} className="w-36 shrink-0 sm:w-44" />
          <span className="min-w-0 flex-1 pt-0.5">
            <span className="track-title line-clamp-2">{v.title}</span>
            <span className="mt-0.5 block font-pixel text-sm tabular-nums text-cool">
              {t('track.downloading')} {fmtPercent(pct)}
            </span>
          </span>
        </div>
        <div className="shrink-0">{remove}</div>
      </li>
    )
  }
  return (
    <VideoRow
      v={v}
      to={`/video/local/${encodeURIComponent(v.id)}`}
      watched={watched}
      meta={[v.channel, v.size != null ? fmtBytes(v.size) : null].filter(Boolean).join(' · ')}
      actions={remove}
    />
  )
}
