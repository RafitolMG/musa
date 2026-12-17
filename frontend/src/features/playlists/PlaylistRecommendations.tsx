import { useEffect, useMemo, useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { Plus, RefreshCw } from 'lucide-react'
import { api } from '@/shared/api/client'
import type { CatalogItem, PlaylistDetail } from '@/shared/api/types'
import { toPreviewItem } from '@/features/catalog/lib'
import { RemoteTrackRow, TrackList, TrackRow } from '@/features/tracks/TrackRow'
import { useListPlay } from '@/features/tracks/play'
import { catalogToLibrary } from '@/shared/lib/libraryItem'
import { useT } from '@/shared/i18n'
import { IconButton } from '@/shared/ui/Button'
import { Section } from '@/shared/ui/Section'
import { useToast } from '@/shared/ui/ToastProvider'
import { notePlaylistAdd } from './addedFlash'

const COUNT = 10

/** Songs like the ones in a playlist of yours, under it. Catalog songs go in
 *  with one tap; YouTube Music ones are downloaded straight into it. Whatever
 *  you add leaves the list; it isn't refetched under your finger. Tapping one
 *  plays them all from there, and the queue then goes on with more of them. */
export function PlaylistRecommendations({
  playlist,
  inPlaylist,
  hide = false,
}: {
  playlist: PlaylistDetail
  /** Video ids already in the playlist: those never show. */
  inPlaylist: ReadonlySet<string>
  /** Out of the way (while reordering) without losing the batch on screen. */
  hide?: boolean
}) {
  const t = useT()
  const qc = useQueryClient()
  const toast = useToast()
  const id = playlist.id
  const [roll, setRoll] = useState(0)
  // Added from here: hidden right away, before the playlist has refetched.
  const [added, setAdded] = useState<ReadonlySet<string>>(() => new Set())

  const recsQuery = (r: number) => ({
    queryKey: ['playlist-recs', id, r],
    queryFn: () => api.playlistRecommendations(id, { limit: COUNT, refresh: r }),
    staleTime: 10 * 60_000,
  })
  const recs = useQuery({ ...recsQuery(roll), placeholderData: (prev) => prev })
  const [rolling, setRolling] = useState(false)
  // Another batch replaces this one only once it's here; a failed one would
  // have taken the whole section away.
  const reroll = async () => {
    setRolling(true)
    try {
      await qc.fetchQuery(recsQuery(roll + 1))
      setRoll(roll + 1)
    } catch {
      toast({ message: t('common.loadError'), variant: 'err' })
    } finally {
      setRolling(false)
    }
  }
  const busy = rolling || recs.isFetching

  const items = useMemo(
    () => (recs.data?.items ?? []).filter((x) => !inPlaylist.has(x.video_id) && !added.has(x.video_id)),
    [recs.data, inPlaylist, added],
  )
  const queue = useMemo(() => items.map((x) => (x.source === 'catalog' ? catalogToLibrary(x) : toPreviewItem(x))), [items])
  const list = useListPlay(queue, { label: t('playlist.recommended'), kind: 'playlist-recs', id })
  const into = useMemo(() => ({ id, name: playlist.name }), [id, playlist.name])

  // Everything added: bring the next batch.
  const drained = (recs.data?.items.length ?? 0) > 0 && items.length === 0
  useEffect(() => {
    if (drained) setRoll((r) => r + 1)
  }, [drained])

  const markAdded = (videoId: string, on: boolean) =>
    setAdded((prev) => {
      const next = new Set(prev)
      if (on) next.add(videoId)
      else next.delete(videoId)
      return next
    })

  const add = useMutation({
    mutationFn: (it: CatalogItem) => api.addToPlaylist(id, { video_id: it.video_id, codec: it.codec, bitrate: it.bitrate }),
    onMutate: (it) => markAdded(it.video_id, true),
    onSuccess: (r) => {
      notePlaylistAdd(qc, id, r.added ? 1 : 0)
      void qc.invalidateQueries({ queryKey: ['playlist', id] })
      void qc.invalidateQueries({ queryKey: ['playlists'] })
      toast({
        message: t(r.added ? 'track.addedTo' : 'track.alreadyIn', { name: playlist.name }),
        variant: r.added ? 'success' : 'info',
      })
    },
    onError: (_e, it) => {
      markAdded(it.video_id, false)
      toast({ message: t('common.error'), variant: 'err' })
    },
  })

  if (hide || items.length === 0) return null

  return (
    <Section
      title={t('playlist.recommended')}
      note={t('playlist.recommendedHint')}
      className="mt-10"
      action={
        <IconButton label={t('playlist.recommendedMore')} onClick={() => void reroll()} disabled={busy}>
          <RefreshCw className={`size-[18px] ${busy ? 'animate-spin' : ''}`} />
        </IconButton>
      }
    >
      <TrackList>
        {items.map((it, i) => {
          if (it.source === 'external')
            return <RemoteTrackRow key={`yt/${it.video_id}`} item={it} into={into} own={false} onPlay={() => list.playAt(i)} />
          const title = it.title ?? it.video_id
          return (
            <TrackRow
              key={`${it.video_id}/${it.codec}/${it.bitrate}`}
              track={queue[i]}
              owned={!!it.is_owned}
              onPlay={() => list.playAt(i)}
              action={
                <button
                  type="button"
                  onClick={() => add.mutate(it)}
                  aria-label={t('playlist.addRecommended', { title })}
                  title={t('playlist.addRecommended', { title })}
                  className="focus-vis dl-btn"
                >
                  <Plus className="size-5" />
                </button>
              }
            />
          )
        })}
      </TrackList>
    </Section>
  )
}
