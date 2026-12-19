import { useEffect } from 'react'
import { Link } from 'react-router-dom'
import { Film } from 'lucide-react'
import { savesNatively } from '@/shared/lib/fileSaver'
import { fmtBytes, fmtDuration } from '@/shared/lib/format'
import { fmtPercent, useT } from '@/shared/i18n'
import { ConfirmButton } from '@/shared/ui/ConfirmButton'
import { Cover } from '@/shared/ui/Cover'
import { Notice } from '@/shared/ui/Section'
import { OpenVideoButton } from './OpenVideoButton'
import { checkSavedVideos, deleteSavedVideo, useSavedProgress, useSavedVideos, useSavingAny, type SavedVideo } from './savedVideos'

/** Library › Videos. The phone apps list the videos they saved; a browser
 *  can't see its downloads folder, so it opens a file instead. */
export function VideosTab() {
  const t = useT()
  const native = savesNatively()
  if (!native) {
    return (
      <Notice icon={<Film className="size-6" />} title={t('video.webFolder')}>
        <OpenVideoButton variant="primary" />
      </Notice>
    )
  }
  return <SavedList />
}

function SavedList() {
  const t = useT()
  const list = useSavedVideos()
  const saving = useSavingAny()

  // Look at the files each time the tab opens, and follow downloads under way.
  useEffect(() => {
    void checkSavedVideos()
    if (!saving) return
    const id = window.setInterval(() => void checkSavedVideos(), 2000)
    return () => window.clearInterval(id)
  }, [saving])

  if (list.length === 0) return <Notice icon={<Film className="size-6" />} title={t('videos.empty')} hint={t('videos.emptyHint')} />
  return (
    <ul className="-mx-2 flex flex-col gap-1">
      {list.map((v) => (
        <SavedRow key={v.id} v={v} />
      ))}
    </ul>
  )
}

function SavedRow({ v }: { v: SavedVideo }) {
  const t = useT()
  const pct = useSavedProgress(v.id)
  const thumb = (
    <span className="relative w-36 shrink-0 sm:w-44">
      <Cover src={v.thumbnail} shape="video" size="md" className="rounded-sm" />
      {v.duration_sec ? (
        <span className="absolute bottom-1 right-1 rounded-xs bg-page/85 px-1 font-pixel text-sm text-ink-hi">{fmtDuration(v.duration_sec)}</span>
      ) : null}
    </span>
  )
  const text = (
    <span className="min-w-0 flex-1 pt-0.5">
      <span className="track-title line-clamp-2">{v.title}</span>
      {pct !== null ? (
        <span className="mt-0.5 block font-pixel text-sm tabular-nums text-cool">
          {t('track.downloading')} {fmtPercent(pct)}
        </span>
      ) : (
        <span className="mt-0.5 block truncate text-[13px] text-ink-lo">{[v.channel, v.size != null ? fmtBytes(v.size) : null].filter(Boolean).join(' · ')}</span>
      )}
    </span>
  )
  return (
    <li className="track-row !items-start !py-2">
      {pct !== null ? (
        <div className="track-main !items-start">
          {thumb}
          {text}
        </div>
      ) : (
        <Link to={`/video/local/${encodeURIComponent(v.id)}`} className="track-main !items-start" aria-label={`${t('video.watch')}: ${v.title}`}>
          {thumb}
          {text}
        </Link>
      )}
      <div className="shrink-0">
        <ConfirmButton label={t('videos.delete')} onConfirm={() => void deleteSavedVideo(v)} />
      </div>
    </li>
  )
}
