import { useState } from 'react'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ListMusic, Plus } from 'lucide-react'
import type { SongKey } from '@/features/select/pick'
import { api } from '@/shared/api/client'
import { errorText } from '@/shared/api/errorText'
import { useT } from '@/shared/i18n'
import { Sheet } from '@/shared/ui/Overlay'
import { Button } from '@/shared/ui/Button'
import { PlaylistArt } from '@/features/playlists/PlaylistArt'
import { PLAYLIST_NAME_MAX } from '@/features/playlists/limits'
import { notePlaylistAdd } from '@/features/playlists/addedFlash'
import { useToast } from '@/shared/ui/ToastProvider'

type Target = { id: string; name: string }

/** Pick (or create) one of your playlists for a track, or for whatever `run`
 *  does with it. */
export function AddToPlaylistSheet({
  track,
  run,
  title,
  exclude,
  onClose,
}: {
  track?: SongKey
  /** Throws when it couldn't, and the sheet stays open to try again. */
  run?: (to: Target) => Promise<unknown>
  title?: string
  /** A playlist that isn't offered: the one the songs come from. */
  exclude?: string
  onClose: () => void
}) {
  const t = useT()
  const qc = useQueryClient()
  const toast = useToast()
  const [name, setName] = useState('')
  const [creating, setCreating] = useState(false)
  // Made already, though adding to it failed: Save again only adds.
  const [made, setMade] = useState<Target | null>(null)

  const lists = useQuery({
    queryKey: ['playlists', 'mine'],
    queryFn: () => api.playlists({ owner: 'me' }),
    staleTime: 10_000,
  })
  const mine = (lists.data?.items ?? []).filter((p) => p.is_owner && p.id !== exclude)

  const addOne = async ({ id, name }: Target) => {
    const { added } = await api.addToPlaylist(id, track!)
    notePlaylistAdd(qc, id, added ? 1 : 0)
    void qc.invalidateQueries({ queryKey: ['playlists'] })
    void qc.invalidateQueries({ queryKey: ['playlist', id] })
    toast({ message: t(added ? 'track.addedTo' : 'track.alreadyIn', { name }), variant: added ? 'success' : 'info' })
  }
  // With no connection they fail at once instead of waiting for it, unseen.
  const add = useMutation({
    networkMode: 'always',
    mutationFn: run ?? addOne,
    onSuccess: onClose,
    onError: (e) => toast({ message: errorText(e), variant: 'err' }),
  })

  const create = useMutation({
    networkMode: 'always',
    mutationFn: async (n: string) => made ?? { id: (await api.createPlaylist({ name: n, visibility: 'private' })).id, name: n },
    onSuccess: (p) => {
      setMade(p)
      void qc.invalidateQueries({ queryKey: ['playlists'] })
      add.mutate(p)
    },
    onError: (e) => toast({ message: errorText(e), variant: 'err' }),
  })

  return (
    <Sheet title={title ?? t('track.addToPlaylist')} onClose={onClose}>
      <div className="p-2">
        {creating ? (
          <form
            className="flex gap-2 p-2"
            onSubmit={(e) => {
              e.preventDefault()
              const n = name.trim()
              if (n && !create.isPending && !add.isPending) create.mutate(n)
            }}
          >
            <input
              data-autofocus
              value={name}
              onChange={(e) => setName(e.target.value)}
              placeholder={t('track.playlistName')}
              aria-label={t('track.playlistName')}
              maxLength={PLAYLIST_NAME_MAX}
              className="input flex-1"
            />
            <Button type="submit" variant="primary" busy={create.isPending || add.isPending} disabled={!name.trim()}>
              {t('common.save')}
            </Button>
          </form>
        ) : (
          <button
            type="button"
            onClick={() => setCreating(true)}
            className="focus-vis w-full flex items-center gap-3 rounded-sm p-2 text-left hover:bg-violet/15"
          >
            <span className="size-12 shrink-0 rounded-sm border border-dashed border-cool/60 text-cool inline-flex items-center justify-center">
              <Plus className="size-5" />
            </span>
            <span className="font-sans font-semibold text-ink-hi">{t('track.newPlaylistFromTrack')}</span>
          </button>
        )}

        {lists.isLoading && <div className="p-4 text-sm text-ink-lo">{t('common.loading')}</div>}
        {!lists.isLoading && mine.length === 0 && (
          <div className="p-4 text-sm text-ink-lo">
            {lists.data ? t('track.noPlaylists') : lists.error ? errorText(lists.error) : t('apiError.network')}
          </div>
        )}
        <ul>
          {mine.map((p) => (
            <li key={p.id}>
              <button
                type="button"
                disabled={add.isPending}
                onClick={() => add.mutate({ id: p.id, name: p.name })}
                className="focus-vis w-full flex items-center gap-3 rounded-sm p-2 text-left hover:bg-violet/15 disabled:opacity-50"
              >
                <PlaylistArt
                  cover={p.cover_url}
                  covers={p.cover_urls}
                  size="sm"
                  className="size-12 shrink-0"
                  fallback={
                    <span className="size-12 shrink-0 rounded-sm cover-placeholder inline-flex items-center justify-center text-ink-hi/80">
                      <ListMusic className="size-5" />
                    </span>
                  }
                />
                <span className="min-w-0 flex-1">
                  <span className="block truncate font-sans font-semibold text-ink-hi">{p.name}</span>
                  <span className="block text-sm text-ink-lo">
                    {t('common.tracks', { n: p.track_count })} · {t(p.visibility === 'public' ? 'common.public' : 'common.private')}
                  </span>
                </span>
              </button>
            </li>
          ))}
        </ul>
      </div>
    </Sheet>
  )
}
