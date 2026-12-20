import { useCallback, useEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { useLocation, useNavigate, useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { ArrowLeft, RotateCcw } from 'lucide-react'
import { ApiError, api } from '@/shared/api/client'
import type { VideoCard } from '@/shared/api/types'
import { errorText } from '@/shared/api/errorText'
import { useVideoDownload } from '@/features/capture/videoDownloads'
import { DownloadButton } from '@/features/tracks/TrackRow'
import { useAutoplay } from '@/features/video/autoplay'
import { hintOf, type VideoHint } from '@/features/video/hint'
import { nextUp, watchedRatio } from '@/features/video/history'
import { isPickedKey, pickedFile } from '@/features/video/localFiles'
import { OpenVideoButton } from '@/features/video/OpenVideoButton'
import { mayRefresh, refreshAt } from '@/features/video/playback'
import { RelatedVideos } from '@/features/video/Related'
import { savedVideo, savedVideoSrc, type SavedVideo } from '@/features/video/savedVideos'
import { hintState, videoPath } from '@/features/video/VideoItems'
import { VideoPlayer, warmVideoEngine, type RenewReason, type UpNext } from '@/features/video/VideoPlayer'
import { useProgressReport, useStartPosition, useVideoHistory } from '@/features/video/watchHistory'
import { SAVE_LOCATION, savesNatively } from '@/shared/lib/fileSaver'
import { useT, type TFn } from '@/shared/i18n'
import { Button, IconButton } from '@/shared/ui/Button'
import { PixelLyre } from '@/shared/ui/Lyre'

const VIDEO_ID = /^[A-Za-z0-9_-]{11}$/

function videoErrorText(e: unknown, t: TFn): string {
  if (e instanceof ApiError && e.status === 404) return t('video.unavailable')
  if (e instanceof ApiError && e.status === 422) return t('video.live')
  return errorText(e)
}

/** /video/:id streams a YouTube video through the server; /video/local/:key
 *  plays a file on this device (a saved one, or one picked in the browser). */
export default function VideoPage() {
  const { id, key } = useParams()
  const navigate = useNavigate()
  const t = useT()
  const view = useRef<HTMLDivElement>(null)

  useEffect(() => {
    document.body.classList.add('video-open')
    return () => document.body.classList.remove('video-open')
  }, [])

  // Another video from "A continuación" opens at the top, player first.
  useEffect(() => {
    view.current?.scrollTo(0, 0)
  }, [id, key])

  const back = () => {
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0
    if (idx > 0) navigate(-1)
    else navigate('/videos', { replace: true })
  }

  return createPortal(
    <div ref={view} className="video-view">
      <div className="flex shrink-0 items-center px-2 pb-1 pt-[calc(env(safe-area-inset-top)+0.5rem)] md:-mx-4">
        <IconButton label={t('nav.back')} onClick={back}>
          <ArrowLeft className="size-5" />
        </IconButton>
      </div>
      {key ? <LocalVideo key={key} fileKey={key} /> : <StreamVideo key={id} id={id ?? ''} />}
    </div>,
    document.body,
  )
}

function Layout({
  stage,
  title,
  channel,
  actions,
  below,
}: {
  stage: ReactNode
  title: string
  channel: string | null
  actions?: ReactNode
  below?: ReactNode
}) {
  return (
    <div className="video-measure">
      {stage}
      <div className={`flex items-start gap-3 px-4 pt-4 md:px-0 ${below ? 'pb-7' : 'pb-10'}`}>
        <div className="min-w-0 flex-1">
          <h1 className="line-clamp-2 text-lg font-semibold leading-snug text-ink-hi md:text-xl">{title}</h1>
          {channel && <p className="mt-1 truncate text-ink-mid">{channel}</p>}
        </div>
        {actions && <div className="flex shrink-0 items-center gap-1">{actions}</div>}
      </div>
      {below}
    </div>
  )
}

/** What comes after a video: the list under it, and the one autoplay takes. */
function useNextVideos(videoId: string | null) {
  const navigate = useNavigate()
  const [autoplay, setAutoplay] = useAutoplay()
  const related = useQuery({
    queryKey: ['video-related', videoId],
    queryFn: () => api.videoRelated(videoId!),
    enabled: !!videoId,
    // The server keeps them about an hour.
    staleTime: 30 * 60_000,
    // A saved video offline: no list, rather than one loading for ever.
    networkMode: 'always',
  })
  // For the bars on the thumbnails and to skip what was finished: a minute old will do.
  const history = useVideoHistory(60_000)
  const byId = useMemo(() => new Map(history.items.map((e) => [e.video_id, e])), [history.items])
  const items = useMemo(() => (related.data?.items ?? []).filter((v) => v.video_id !== videoId), [related.data, videoId])
  const next = videoId ? nextUp(items, videoId, (v) => byId.get(v)?.finished ?? false) : null

  const go = useCallback(
    (v: VideoCard) => navigate(videoPath(v.video_id), { replace: true, state: hintState(v) }),
    [navigate],
  )
  const upNext = useMemo<UpNext | null>(() => (next ? { video: next, onGo: () => go(next) } : null), [next, go])
  const watched = (v: string) => {
    const e = byId.get(v)
    return e ? watchedRatio(e) || undefined : undefined
  }
  const list = videoId ? (
    <RelatedVideos items={items} loading={related.isPending} autoplay={autoplay} onAutoplay={setAutoplay} watched={watched} />
  ) : null
  return { upNext, autoplay, list }
}

/** The player's frame while there's nothing to play yet: waiting, or why not. */
function Placeholder({ poster, children }: { poster: string | null; children?: ReactNode }) {
  const t = useT()
  return (
    <div className="video-stage">
      {poster && <img src={poster} alt="" className="absolute inset-0 size-full object-cover opacity-40" />}
      <div className="video-center flex-col gap-3 px-6 text-center">
        {children ?? (
          <span className="pp-btn is-waiting inline-flex size-16 items-center justify-center rounded-full" role="status" aria-label={t('player.buffering')}>
            <PixelLyre className="pp-wait size-8" />
          </span>
        )}
      </div>
    </div>
  )
}

function Problem({ text, action }: { text: string; action?: ReactNode }) {
  return (
    <div role="alert" className="flex flex-col items-center gap-3">
      <p className="max-w-sm text-base font-semibold text-ink-hi">{text}</p>
      {action}
    </div>
  )
}

function StreamVideo({ id }: { id: string }) {
  const t = useT()
  const location = useLocation()
  const [hint] = useState<VideoHint | null>(() => hintOf(location.state))
  const valid = VIDEO_ID.test(id)
  const q = useQuery({
    queryKey: ['video', id],
    queryFn: () => api.video(id),
    enabled: valid,
    // The URLs come with a lifetime of their own; the player asks for new ones.
    staleTime: Infinity,
    gcTime: 0,
    retry: false,
    refetchOnWindowFocus: false,
    refetchOnReconnect: false,
  })
  const lastRenew = useRef(0)
  const { refetch } = q
  const start = useStartPosition(valid ? id : null, hint?.progress)
  const next = useNextVideos(valid ? id : null)

  useEffect(warmVideoEngine, [])

  const renew = useCallback(
    (why: RenewReason) => {
      const now = Date.now()
      // A stream that keeps saying 401 with fresh URLs has another problem.
      if (why === 'expired' && !mayRefresh(lastRenew.current, now)) return false
      lastRenew.current = now
      void refetch()
      return true
    },
    [refetch],
  )

  const info = q.data
  const title = info?.title ?? hint?.title ?? ''
  const channel = info?.channel ?? hint?.channel ?? null
  const poster = info?.thumbnail ?? hint?.thumbnail ?? null
  const duration = info?.duration_sec ?? hint?.duration_sec ?? null
  const report = useProgressReport(valid ? { videoId: id, title, channel, thumbnail: poster, durationHint: duration } : null)

  let stage: ReactNode
  if (!valid) stage = <Placeholder poster={null}><Problem text={t('video.unavailable')} /></Placeholder>
  else if (info && (info.hls || info.progressive) && start !== null) {
    stage = (
      <VideoPlayer
        source={{ kind: 'stream', hls: info.hls, progressive: info.progressive, rev: q.dataUpdatedAt }}
        title={title}
        channel={channel}
        poster={poster}
        durationHint={duration}
        onRenew={renew}
        renewAt={refreshAt(q.dataUpdatedAt, info.expires_in)}
        startAt={start}
        onProgress={report}
        upNext={next.upNext}
        autoNext={next.autoplay}
      />
    )
  } else if (q.isError || (info && !info.hls && !info.progressive)) {
    const retryable = !(q.error instanceof ApiError && (q.error.status === 404 || q.error.status === 422))
    stage = (
      <Placeholder poster={poster}>
        <Problem
          text={info ? t('video.cantPlay') : videoErrorText(q.error, t)}
          action={
            retryable && (
              <Button size="sm" icon={<RotateCcw className="size-4" />} onClick={() => renew('retry')} busy={q.isFetching}>
                {t('common.retry')}
              </Button>
            )
          }
        />
      </Placeholder>
    )
  } else stage = <Placeholder poster={poster} />

  return (
    <Layout
      stage={stage}
      title={title}
      channel={channel}
      actions={valid && <StreamDownload id={id} title={title} channel={channel} thumbnail={poster} duration={duration} />}
      below={next.list}
    />
  )
}

function StreamDownload({ id, title, channel, thumbnail, duration }: { id: string; title: string; channel: string | null; thumbnail: string | null; duration: number | null }) {
  const t = useT()
  const dl = useVideoDownload({
    video_id: id,
    source_url: `https://www.youtube.com/watch?v=${id}`,
    title,
    artist: channel,
    thumbnail_url: thumbnail,
    duration_sec: duration,
  })
  return (
    <DownloadButton
      state={dl}
      onStart={dl.start}
      label={t('search.downloadVideo')}
      doneLabel={savesNatively() ? t('downloads.saved', { where: t(SAVE_LOCATION) }) : t('capture.done')}
    />
  )
}

function LocalVideo({ fileKey }: { fileKey: string }) {
  return isPickedKey(fileKey) ? <PickedVideo fileKey={fileKey} /> : <SavedVideoView id={fileKey} />
}

function PickedVideo({ fileKey }: { fileKey: string }) {
  const t = useT()
  const [file] = useState(() => pickedFile(fileKey))
  const [url, setUrl] = useState<string | null>(null)
  useEffect(() => {
    if (!file) return
    const u = URL.createObjectURL(file)
    setUrl(u)
    return () => URL.revokeObjectURL(u)
  }, [file])

  const title = file ? file.name.replace(/\.[^.]+$/, '') : ''
  const stage = !file ? (
    <Placeholder poster={null}>
      <Problem text={t('video.notOpen')} action={<OpenVideoButton replace />} />
    </Placeholder>
  ) : url ? (
    <VideoPlayer source={{ kind: 'file', url }} title={title} channel={null} poster={null} durationHint={null} />
  ) : (
    <Placeholder poster={null} />
  )
  return <Layout stage={stage} title={title} channel={null} />
}

function SavedVideoView({ id }: { id: string }) {
  const t = useT()
  const [entry] = useState<SavedVideo | undefined>(() => savedVideo(id))
  const [src, setSrc] = useState<string | 'gone' | 'pending' | null>(entry ? null : 'gone')
  // The same history as the stream, by the video's YouTube id: offline it
  // starts from what this device knows.
  const videoId = entry?.video_id ?? null
  const start = useStartPosition(videoId)
  const next = useNextVideos(videoId)
  const report = useProgressReport(
    entry ? { videoId: entry.video_id, title: entry.title, channel: entry.channel, thumbnail: entry.thumbnail, durationHint: entry.duration_sec } : null,
  )

  const look = useCallback(() => {
    if (!entry) return
    savedVideoSrc(entry).then(setSrc, () => setSrc('gone'))
  }, [entry])
  useEffect(look, [look])

  const stage =
    src === 'gone' || src === 'pending' ? (
      <Placeholder poster={entry?.thumbnail ?? null}>
        <Problem text={src === 'gone' ? t('video.fileGone') : t('video.stillSaving')} />
      </Placeholder>
    ) : src && start !== null ? (
      <VideoPlayer
        source={{ kind: 'file', url: src }}
        title={entry!.title}
        channel={entry!.channel}
        poster={entry!.thumbnail}
        durationHint={entry!.duration_sec}
        // Look again: a file deleted from the Files app shows up as gone.
        onFileError={look}
        startAt={start}
        onProgress={report}
        upNext={next.upNext}
        autoNext={next.autoplay}
      />
    ) : (
      <Placeholder poster={entry?.thumbnail ?? null} />
    )
  return <Layout stage={stage} title={entry?.title ?? ''} channel={entry?.channel ?? null} below={next.list} />
}
