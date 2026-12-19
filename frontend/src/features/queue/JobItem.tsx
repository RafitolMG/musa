import { useMutation, useQueryClient } from '@tanstack/react-query'
import { AlertTriangle, Download, ListMusic, Play, RotateCcw, Trash2, X } from 'lucide-react'
import { api } from '@/shared/api/client'
import { errorText } from '@/shared/api/errorText'
import { ACTIVE_STATUSES, type JobRow, type JobStatus } from '@/shared/api/types'
import { useLibrary } from '@/features/tracks/likes'
import { usePlayFrom } from '@/features/tracks/play'
import { SAVE_LOCATION, saveJobFile, savesNatively } from '@/shared/lib/fileSaver'
import { rememberSavedVideo, youtubeId } from '@/features/video/savedVideos'
import { fmtPercent, fmtRelative, useT } from '@/shared/i18n'
import { IconButton } from '@/shared/ui/Button'
import { Cover } from '@/shared/ui/Cover'
import { useToast } from '@/shared/ui/ToastProvider'
import { useLiveJobProgress } from './useLiveJobProgress'

export const isActive = (s: JobStatus) => ACTIVE_STATUSES.includes(s)

/** The url the server gives a track-list import, which has none of its own. */
const TRACKLIST_IMPORT_URL = 'tracklist-import'

export function JobItem({ job, showOwner = false }: { job: JobRow; showOwner?: boolean }) {
  const t = useT()
  const qc = useQueryClient()
  const toast = useToast()
  const playFrom = usePlayFrom()
  const active = isActive(job.status)
  const live = useLiveJobProgress(job.id, active)
  const status = live.status ?? job.status
  const pct = live.progress ?? job.progress_pct
  const lib = useLibrary()
  const vid = job.is_playlist ? null : youtubeId(job.url)
  const landed = vid && job.status === 'done' ? lib.data?.items.find((x) => x.video_id === vid) : undefined

  const after = {
    onSettled: () => {
      void qc.invalidateQueries({ queryKey: ['jobs'] })
      void qc.invalidateQueries({ queryKey: ['admin'] })
    },
    onError: (e: Error) => toast({ message: errorText(e), variant: 'err' as const }) }
  const cancel = useMutation({ mutationFn: () => api.cancel(job.id), ...after })
  const retry = useMutation({ mutationFn: () => api.retry(job.id), ...after })
  const del = useMutation({ mutationFn: () => api.delete(job.id), ...after })
  // The page that started it may have closed before the end; the file waits
  // here until fetched once.
  const fileName = job.file_name
  const save = useMutation({
    mutationFn: (name: string) => saveJobFile(job.id, name),
    onSuccess: (saved) => {
      const videoId = youtubeId(job.url)
      if (videoId) {
        rememberSavedVideo(saved, {
          video_id: videoId,
          title: job.title,
          channel: job.uploader,
          thumbnail: job.thumbnail_url,
          duration_sec: job.duration_sec,
        })
      }
      if (savesNatively()) toast({ message: t('downloads.saved', { where: t(SAVE_LOCATION) }), variant: 'success' })
    },
    ...after,
  })

  const statusKey =
    status === 'downloading' || status === 'merging' || status === 'transcoding' ? 'running' : (status as 'queued' | 'done' | 'error' | 'cancelled' | 'interrupted')
  // A track-list import that failed before reading its list has no title, and
  // its url is only a marker.
  const title = job.title ?? job.playlist_title ?? (job.url === TRACKLIST_IMPORT_URL ? t('import.defaultName') : job.url)
  const meta = [
    job.is_playlist ? t('downloads.playlistOf', { n: job.playlist_count ?? 0 }) : job.uploader,
    job.resolution || job.format_code,
    showOwner ? job.owner_id : null,
    fmtRelative(job.created_at),
  ].filter(Boolean)

  return (
    <li data-testid="job-row" className="job-item">
      {/* A song shows its square art like every other list; a video keeps its frame. */}
      {job.resolution ? (
        <Cover src={job.thumbnail_url} shape="video" size="sm" className="w-24 sm:w-28 shrink-0 rounded-sm" />
      ) : (
        <Cover src={landed?.thumbnail_url ?? job.thumbnail_url} size="sm" className="size-14 shrink-0" />
      )}
      <div className="min-w-0 flex-1">
        <div className="flex items-center gap-2">
          <span className={`job-status is-${statusKey}`}>{t(`downloads.status.${statusKey}`)}</span>
          {job.is_playlist ? <ListMusic className="size-4 text-violet" aria-hidden /> : null}
        </div>
        <div className="mt-0.5 truncate font-semibold text-ink-hi" title={title}>
          {title}
        </div>
        <div className="truncate text-[13px] text-ink-lo">{meta.join(' · ')}</div>
        {active && (
          <div className="mt-2">
            <div className="scrubber-rail">
              <div className="scrubber-fill transition-transform duration-500" style={{ transform: `scaleX(${Math.min(1, pct / 100)})` }} />
            </div>
            <div className="mt-1 flex justify-between gap-3 text-[13px] text-ink-mid">
              <span className="truncate">{live.track ? `${live.track.index}/${live.track.total} · ${live.track.title}` : ''}</span>
              <span className="font-pixel text-base tabular-nums text-cool">{fmtPercent(pct)}</span>
            </div>
          </div>
        )}
        {status === 'error' && job.error_message && (
          <p className="mt-1 flex items-start gap-1.5 text-[13px] text-crit" title={job.error_message}>
            <AlertTriangle className="mt-0.5 size-3.5 shrink-0" />
            <span className="line-clamp-2 break-words">{job.error_message}</span>
          </p>
        )}
      </div>
      <div className="flex shrink-0 items-center gap-1">
        {active ? (
          <IconButton label={t('downloads.cancel')} onClick={() => cancel.mutate()} disabled={cancel.isPending}>
            <X className="size-5" />
          </IconButton>
        ) : (
          <>
            {fileName && !save.isSuccess && (
              <IconButton label={t('downloads.save')} onClick={() => save.mutate(fileName)} disabled={save.isPending}>
                <Download className="size-5" />
              </IconButton>
            )}
            {landed && (
              <IconButton label={t('common.play')} onClick={() => playFrom([landed], 0, null)}>
                <Play className="size-5 fill-current" />
              </IconButton>
            )}
            {status !== 'done' && !job.retried_as && (
              <IconButton label={t('downloads.retry')} onClick={() => retry.mutate()} disabled={retry.isPending || retry.isSuccess}>
                <RotateCcw className="size-5" />
              </IconButton>
            )}
            <IconButton label={t('downloads.delete')} onClick={() => del.mutate()} disabled={del.isPending}>
              <Trash2 className="size-[18px]" />
            </IconButton>
          </>
        )}
      </div>
    </li>
  )
}
