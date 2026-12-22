import { useState } from 'react'
import { useNavigate } from 'react-router-dom'
import { useMutation, useQueryClient } from '@tanstack/react-query'
import { ListPlus, X } from 'lucide-react'
import { api } from '@/shared/api/client'
import { errorText } from '@/shared/api/errorText'
import { useT } from '@/shared/i18n'
import { Button } from '@/shared/ui/Button'
import { Cover } from '@/shared/ui/Cover'
import { NowPlayingTick } from '@/shared/ui/NowPlayingTick'
import { useToast } from '@/shared/ui/ToastProvider'
import { playlistPath } from '@/features/tracks/links'
import { offlineIndex } from '@/features/offline/offlineIndex'
import { useAudioPlayer } from './AudioPlayerProvider'

/** The current track and what plays after it, in play order. Tap to jump,
 *  ✕ to drop an upcoming one. */
export function QueueList({ onNavigate }: { onNavigate?: () => void }) {
  const t = useT()
  const p = useAudioPlayer()
  if (p.remote) return <p className="px-1 py-3 text-sm text-ink-lo">{t('connect.queueThere', { device: p.remote.name })}</p>
  const current = p.orderedQueue.find((q) => q.isCurrent)
  const upcoming = p.orderedQueue.filter((q) => q.orderPos > p.orderPos)

  const row = (q: (typeof p.orderedQueue)[number]) => (
    <li key={`${q.orderPos}/${q.track.video_id}`} className={`track-row ${q.isCurrent ? 'is-current' : ''}`}>
      <button type="button" className="track-main" onClick={() => p.jumpTo(q.orderPos)}>
        <Cover src={offlineIndex.getCover(q.track.video_id) ?? q.track.thumbnail_url} size="sm" className="size-10 shrink-0" />
        <span className="min-w-0 flex-1">
          <span className="track-title block truncate">{q.track.title ?? q.track.video_id}</span>
          <span className="block truncate text-[13px] text-ink-lo">{q.track.artist ?? t('common.unknownArtist')}</span>
        </span>
        {q.isCurrent && <NowPlayingTick playing={p.isPlaying} />}
      </button>
      {!q.isCurrent && (
        <button
          type="button"
          onClick={() => p.removeFromQueueAt(q.orderPos)}
          aria-label={t('player.removeFromQueue')}
          title={t('player.removeFromQueue')}
          className="focus-vis more-btn"
        >
          <X className="size-4" />
        </button>
      )}
    </li>
  )

  return (
    <div>
      {current && (
        <>
          <h3 className="queue-heading">{t('player.nowPlaying')}</h3>
          <ol className="track-list mb-4">{row(current)}</ol>
        </>
      )}
      <div className="flex flex-wrap items-center justify-between gap-x-2">
        <h3 className="queue-heading whitespace-nowrap">{t('player.upNext')}</h3>
        <SaveQueueButton onSaved={onNavigate} />
      </div>
      {upcoming.length === 0 ? (
        <p className="px-1 py-3 text-sm text-ink-lo">{t('player.queueEmpty')}</p>
      ) : (
        <ol className="track-list">{upcoming.map(row)}</ol>
      )}
    </div>
  )
}

function SaveQueueButton({ onSaved }: { onSaved?: () => void }) {
  const t = useT()
  const p = useAudioPlayer()
  const navigate = useNavigate()
  const toast = useToast()
  const [naming, setNaming] = useState(false)
  const [name, setName] = useState('')
  const real = p.orderedQueue.filter((x) => x.track.codec !== 'preview')
  const cancel = () => {
    setNaming(false)
    setName('')
  }

  const qc = useQueryClient()
  const save = useMutation({
    mutationFn: async () => {
      const first = real[0]?.track.title
      const { id } = await api.createPlaylist({
        name: name.trim() || (first ? `${t('player.queue')} · ${first}` : t('player.queue')),
        visibility: 'private',
      })
      try {
        await api.addTracksToPlaylist(
          id,
          real.map(({ track }) => ({ video_id: track.video_id, codec: track.codec, bitrate: track.bitrate })),
        )
      } catch (e) {
        // Or an empty playlist stays behind, and another one with every retry.
        await api.deletePlaylist(id).catch(() => {})
        throw e
      }
      return id
    },
    onSuccess: (id) => {
      void qc.invalidateQueries({ queryKey: ['playlists'] })
      setNaming(false)
      toast({ message: t('player.queueSaved'), variant: 'success' })
      onSaved?.()
      navigate(playlistPath(id))
    },
    onError: (e) => toast({ message: errorText(e), variant: 'err' }),
  })

  if (real.length < 2) return null
  if (naming) {
    return (
      <form
        className="flex items-center gap-1.5"
        onSubmit={(e) => {
          e.preventDefault()
          if (!save.isPending) save.mutate()
        }}
      >
        <input
          autoFocus
          value={name}
          onChange={(e) => setName(e.target.value)}
          onKeyDown={(e) => {
            if (e.key !== 'Escape') return
            // Only the naming: the panel or view around it stays open.
            e.stopPropagation()
            cancel()
          }}
          placeholder={t('track.playlistName')}
          aria-label={t('track.playlistName')}
          className="input !h-8 w-36 text-sm"
        />
        <Button type="submit" size="sm" variant="primary" busy={save.isPending}>
          {t('common.save')}
        </Button>
        <button
          type="button"
          onClick={cancel}
          aria-label={t('common.cancel')}
          title={t('common.cancel')}
          className="focus-vis more-btn"
        >
          <X className="size-4" />
        </button>
      </form>
    )
  }
  return (
    <Button size="sm" variant="ghost" icon={<ListPlus className="size-4" />} onClick={() => setNaming(true)}>
      {t('player.saveQueue')}
    </Button>
  )
}
