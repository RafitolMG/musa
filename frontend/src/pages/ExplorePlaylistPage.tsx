import { useMemo, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { Check, ListMusic, ListPlus, Shuffle } from 'lucide-react'
import { ApiError, api } from '@/shared/api/client'
import type { YtmPlaylistDetail } from '@/shared/api/types'
import { toPreviewItem } from '@/features/catalog/lib'
import { usePlayerActions } from '@/features/player/AudioPlayerProvider'
import { Selectable } from '@/features/select/Selectable'
import { useDurationText, useListPlay } from '@/features/tracks/play'
import { RemoteTrackRow, TrackList, TrackRow } from '@/features/tracks/TrackRow'
import { catalogToLibrary } from '@/shared/lib/libraryItem'
import { useT } from '@/shared/i18n'
import { Button, IconButton, PlayFab } from '@/shared/ui/Button'
import { Cover } from '@/shared/ui/Cover'
import { EntityHeader } from '@/shared/ui/EntityHeader'
import { LoadFailed, ytmFailureText } from '@/shared/ui/LoadError'
import { RowSkeletons, Skeleton } from '@/shared/ui/Section'
import { useToast } from '@/shared/ui/ToastProvider'

/** A YouTube Music playlist opened from Explore: what plays now, what is
 *  still to download, and importing the whole thing as a playlist. */
export default function ExplorePlaylistPage() {
  const { id = '' } = useParams()
  const q = useQuery({
    queryKey: ['explore', 'playlist', id],
    queryFn: () => api.explorePlaylist(id),
    staleTime: 30 * 60_000,
    retry: (count, e) => count < 2 && e instanceof ApiError && e.status >= 500,
  })
  if (q.isLoading)
    return (
      <>
        <div className="mb-6 flex flex-col items-center gap-5 md:flex-row md:items-end">
          <Skeleton className="size-48 md:size-56 rounded-md" />
          <div className="w-full max-w-md space-y-3">
            <Skeleton className="h-4 w-20 rounded-sm" />
            <Skeleton className="h-12 w-full rounded-sm" />
          </div>
        </div>
        <RowSkeletons count={10} />
      </>
    )
  if (q.isError || !q.data) return <LoadFailed error={q.error} icon={<ListMusic className="size-6" />} onRetry={() => void q.refetch()} />
  return <PlaylistView detail={q.data} />
}

function PlaylistView({ detail }: { detail: YtmPlaylistDetail }) {
  const t = useT()
  const player = usePlayerActions()
  const duration = useDurationText()
  const { playlist, tracks } = detail
  const items = useMemo(() => tracks.map((x) => (x.catalog ? catalogToLibrary(x.catalog) : toPreviewItem(x))), [tracks])
  const have = tracks.filter((x) => x.catalog).length
  const list = useListPlay(items, { label: playlist.title, kind: 'playlist' })

  return (
    <div>
      <EntityHeader
        accent="cool"
        art={<Cover src={playlist.thumbnail_url ?? tracks[0]?.thumbnail_url} size="lg" eager />}
        kicker={t('entity.playlist')}
        title={playlist.title}
        description={playlist.description}
        meta={[
          playlist.author ? <span className="font-semibold text-ink-hi">{playlist.author}</span> : null,
          t('entity.ofTotal', { have, total: tracks.length }),
          duration(tracks.map((x) => x.duration_sec)),
          have < tracks.length ? <span className="text-cool">{t('entity.missing', { n: tracks.length - have })}</span> : null,
        ]}
        actions={
          <>
            <PlayFab
              size="xl"
              label={have ? t('common.play') : t('track.preview')}
              playing={list.isPlaying}
              onClick={() => (list.isCurrent ? player.togglePlay() : list.playAt(0))}
            />
            <IconButton label={t('common.shuffle')} size="lg" disabled={items.length < 2} onClick={() => list.playAt(0, true)}>
              <Shuffle className="size-6" />
            </IconButton>
            <ImportButton url={playlist.url} title={playlist.title} />
          </>
        }
      />
      <Selectable items={items}>
        <TrackList>
          {tracks.map((x, i) =>
            x.catalog ? (
              <TrackRow key={`${i}/${x.video_id}`} track={items[i]} index={i + 1} owned={!!x.catalog.is_owned} onPlay={() => list.playAt(i)} />
            ) : (
              <RemoteTrackRow key={`${i}/${x.video_id}`} item={x} index={i + 1} onPlay={() => list.playAt(i)} />
            ),
          )}
        </TrackList>
      </Selectable>
    </div>
  )
}

function ImportButton({ url, title }: { url: string; title: string }) {
  const t = useT()
  const toast = useToast()
  const navigate = useNavigate()
  const [state, setState] = useState<'idle' | 'busy' | 'done'>('idle')
  return (
    <Button
      variant="cool"
      icon={state === 'done' ? <Check className="size-4" /> : <ListPlus className="size-4" />}
      busy={state === 'busy'}
      disabled={state === 'done'}
      onClick={async () => {
        setState('busy')
        try {
          await api.downloadPlaylist(url)
          setState('done')
          toast({ message: t('explore.importing', { title }), variant: 'success', action: { label: t('nav.downloads'), onClick: () => navigate('/downloads') } })
        } catch (e) {
          setState('idle')
          toast({ message: ytmFailureText(t, e, 'explore.importFailed'), variant: 'err' })
        }
      }}
    >
      {t('explore.import')}
    </Button>
  )
}
