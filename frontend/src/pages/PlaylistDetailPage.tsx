import { useEffect, useMemo, useRef, useState } from 'react'
import { useNavigate, useParams } from 'react-router-dom'
import { useMutation, useQuery, useQueryClient } from '@tanstack/react-query'
import { ArrowDown, ArrowUp, ArrowUpDown, Check, Ellipsis, FileDown, GripVertical, ImageOff, ImagePlus, ListChecks, ListMusic, Pencil, Search, Share2, Trash2 } from 'lucide-react'
import { API_BASE, ApiError, api } from '@/shared/api/client'
import { errorText } from '@/shared/api/errorText'
import type { PlaylistDetail, PlaylistTrackRow, PlaylistVisibility } from '@/shared/api/types'
import { useOffline } from '@/features/offline/OfflineProvider'
import { OfflineCollection } from '@/features/offline/OfflineCollection'
import { OfflineDownloadButton, useOfflineMirror } from '@/features/offline/OfflineDownloadButton'
import { isPlaylist } from '@/features/offline/manifest'
import { offlineIndex } from '@/features/offline/offlineIndex'
import { notePlaylistAdd } from '@/features/playlists/addedFlash'
import { VisibilityPicker } from '@/features/playlists/CreatePlaylistSheet'
import { PlaylistArt, collageCovers } from '@/features/playlists/PlaylistArt'
import { PLAYLIST_DESCRIPTION_MAX, PLAYLIST_NAME_MAX } from '@/features/playlists/limits'
import { PlaylistRecommendations } from '@/features/playlists/PlaylistRecommendations'
import { prepareCover } from '@/features/playlists/prepareCover'
import { SelectList } from '@/features/select/Selectable'
import { keyOf, putBack, type SongKey } from '@/features/select/pick'
import { endSelection, useSelectable } from '@/features/select/selection'
import { CollectionActions } from '@/features/tracks/CollectionBody'
import { useCollectionPlayback, useDurationText, usePlayFrom } from '@/features/tracks/play'
import { VirtualTrackList } from '@/features/tracks/VirtualTrackList'
import { SAVE_LOCATION, saveTextToDevice, savesNatively } from '@/shared/lib/fileSaver'
import { playlistRowToLibrary } from '@/shared/lib/libraryItem'
import { useDebounced } from '@/shared/lib/useDebounced'
import { useT } from '@/shared/i18n'
import { FilterField } from '@/shared/ui/FilterField'
import { Button, ButtonLink, IconButton } from '@/shared/ui/Button'
import { Cover } from '@/shared/ui/Cover'
import { EntityHeader } from '@/shared/ui/EntityHeader'
import { Menu, MenuDivider, MenuItem, Sheet, type Anchor } from '@/shared/ui/Overlay'
import { Notice, RowSkeletons } from '@/shared/ui/Section'
import { withGlyphs } from '@/shared/ui/InlineGlyphs'
import { useToast } from '@/shared/ui/ToastProvider'

const trackKey = ({ video_id, codec, bitrate }: SongKey): SongKey => ({ video_id, codec, bitrate })
const localCover = (t: PlaylistTrackRow) => offlineIndex.getCover(t.video_id) ?? t.thumbnail_url
const fold = (s: string | null | undefined) =>
  (s ?? '')
    .toLocaleLowerCase()
    .normalize('NFD')
    .replace(/\p{Diacritic}/gu, '')

type TakeOut = { songs: SongKey[]; to?: { id: string; name: string } }

export default function PlaylistDetailPage() {
  const { id = '' } = useParams<{ id: string }>()
  // Remount per playlist so optimistic order state can't bleed across ids.
  return <PlaylistView key={id} id={id} />
}

function PlaylistView({ id }: { id: string }) {
  const t = useT()
  const off = useOffline()
  const q = useQuery({ queryKey: ['playlist', id], queryFn: () => api.playlist(id), enabled: !!id })
  // Deleted, or someone else's made private: its copy on this device goes too.
  // Not for a lost connection, nor for a saved album, which has no list here.
  const gone = isPlaylist(id) && q.error instanceof ApiError && (q.error.status === 404 || q.error.status === 403)
  const saved = !!off.savedTracks(id)
  useEffect(() => {
    if (gone && saved) void off.removePlaylist(id).catch(() => undefined)
    // eslint-disable-next-line react-hooks/exhaustive-deps
  }, [gone, saved, id])

  if (q.isLoading) return <RowSkeletons count={10} />
  // A failed refetch keeps what was there.
  if (!q.data) {
    // Offline: a downloaded playlist still opens from its on-device copy.
    const tracks = gone ? [] : off.offlineTracksFor(id)
    if (tracks.length > 0) {
      return <OfflineCollection id={id} name={off.playlistName(id) ?? t('entity.playlist')} tracks={tracks} album={!isPlaylist(id) && id !== 'liked'} />
    }
    return (
      <Notice tone="error" icon={<ListMusic className="size-6" />} title={t('common.loadError')} hint={q.error ? errorText(q.error) : undefined}>
        <ButtonLink to="/library">{t('nav.library')}</ButtonLink>
      </Notice>
    )
  }
  return <Loaded playlist={q.data} />
}

function Loaded({ playlist }: { playlist: PlaylistDetail }) {
  const t = useT()
  const off = useOffline()
  const qc = useQueryClient()
  const toast = useToast()
  const playFrom = usePlayFrom()
  const duration = useDurationText()
  const id = playlist.id
  const editKey = useMemo(() => ['playlist-edit', id], [id])
  const [order, setOrder] = useState<PlaylistTrackRow[]>(playlist.tracks)
  // While changes are on their way the server's copy is behind the screen.
  useEffect(() => {
    if (qc.isMutating({ mutationKey: editKey }) === 0) setOrder(playlist.tracks)
  }, [playlist.tracks, qc, editKey])
  const [reordering, setReordering] = useState(false)
  const [menu, setMenu] = useState<Anchor | null>(null)
  const [editing, setEditing] = useState(false)
  const [deleting, setDeleting] = useState(false)
  const [filter, setFilter] = useState('')
  const f = fold(useDebounced(filter.trim(), 150))

  const items = useMemo(() => order.map(playlistRowToLibrary), [order])
  const inPlaylist = useMemo(() => new Set(order.map((x) => x.video_id)), [order])
  const shown = useMemo(() => (f ? items.filter((x) => fold(`${x.title} ${x.artist}`).includes(f)) : items), [items, f])
  const pb = useCollectionPlayback(shown)
  const ctx = { label: playlist.name, kind: 'playlist' }

  /** What every change to the list has in common: one at a time and in turn,
   *  failing at once with no connection, and the server's list on screen after
   *  the last one, which also undoes a failed one. */
  const edit = {
    networkMode: 'always' as const,
    mutationKey: editKey,
    scope: { id: `playlist-edit/${id}` },
    onSettled: () => {
      if (qc.isMutating({ mutationKey: editKey }) > 1) return
      // Taken by hand, as an unchanged answer wouldn't re-render.
      const before = qc.getQueryState(['playlist', id])?.dataUpdatedAt
      void qc.invalidateQueries({ queryKey: ['playlist', id] }).then(() => {
        const st = qc.getQueryState<PlaylistDetail>(['playlist', id])
        if (st?.data && st.dataUpdatedAt !== before && qc.isMutating({ mutationKey: editKey }) === 0) setOrder(st.data.tracks)
      })
      // The collage shows the first four.
      void qc.invalidateQueries({ queryKey: ['playlists'] })
    },
  }
  const failed = (e: unknown) => toast({ message: errorText(e), variant: 'err' })
  const reorder = useMutation({
    ...edit,
    // Each move sends the whole order.
    mutationFn: (next: PlaylistTrackRow[]) => api.reorderPlaylist(id, next.map(trackKey)),
    onError: failed,
  })
  // Out of the list, and into another one with `to`.
  const takeOut = useMutation({
    ...edit,
    mutationFn: async ({ songs, to }: TakeOut) => {
      if (to) return (await api.movePlaylistTracks(id, to.id, songs)).added
      if (songs.length > 1) await api.removeTracksFromPlaylist(id, songs)
      else await api.removeFromPlaylist(id, songs[0].video_id, songs[0].codec, songs[0].bitrate)
      return 0
    },
    onMutate: ({ songs }) => {
      const gone = new Set(songs.map(keyOf))
      setOrder((now) => now.filter((x) => !gone.has(keyOf(x))))
      return { before: order }
    },
    onError: (_e, { songs }, ctx) => setOrder((now) => putBack(ctx?.before ?? [], now, songs)),
    onSuccess: (added, { songs, to }, ctx) => {
      if (to) intoAnother(to.id, added)
      const n = songs.length
      toast({
        message: to ? t('select.moved', { n, name: to.name }) : n > 1 ? t('select.removed', { n }) : t('playlist.removed'),
        variant: 'success',
        action: { label: t('playlist.undo'), onClick: () => undo.mutate({ songs, to, added, before: ctx.before }) },
      })
    },
  })
  const undo = useMutation({
    ...edit,
    mutationFn: async ({ songs, to, added, before }: TakeOut & { added: number; before: PlaylistTrackRow[] }) => {
      await api.addTracksToPlaylist(id, songs)
      // Adding appends, so put the old order back afterwards.
      await api.reorderPlaylist(id, putBack(before, orderRef.current, songs).map(trackKey))
      if (!to || added === 0) return
      // The ones it already had stay there; the ones moved went in after them.
      const gone = new Set(songs.map(keyOf))
      const there = added === songs.length ? songs : (await api.playlist(to.id)).tracks.filter((x) => gone.has(keyOf(x))).slice(-added)
      await api.removeTracksFromPlaylist(to.id, there)
    },
    onMutate: ({ songs, before }) => setOrder((now) => putBack(before, now, songs)),
    onSuccess: (_d, { to }) => {
      if (to) intoAnother(to.id, 0)
    },
    onError: failed,
  })
  const orderRef = useRef(order)
  useEffect(() => {
    orderRef.current = order
  })
  /** Songs came into another playlist from here, or left it again. */
  const intoAnother = (to: string, added: number) => {
    notePlaylistAdd(qc, to, added)
    void qc.invalidateQueries({ queryKey: ['playlist', to] })
  }
  const select = useSelectable({
    items,
    shown,
    playlist: playlist.is_owner
      ? {
          id,
          remove: (songs) => takeOut.mutateAsync({ songs }),
          move: (songs, to) => takeOut.mutateAsync({ songs, to }),
        }
      : undefined,
  })

  const move = (from: number, to: number) => {
    if (to < 0 || to >= order.length || from === to) return
    const next = order.slice()
    const [m] = next.splice(from, 1)
    next.splice(to, 0, m)
    setOrder(next)
    reorder.mutate(next)
  }

  // Here and not in the button, which goes with the last song: an emptied list
  // takes its copy with it.
  useOfflineMirror(id, playlist.name, order, playlist.cover_url)

  const shareUrl = `${API_BASE || window.location.origin}/playlists/${id}`
  const covers = useMemo(() => collageCovers(order, localCover), [order])
  // The copy on the phone when it's the same one: it still shows once the
  // connection goes.
  const cover = (
    <PlaylistArt
      cover={off.savedCover(id, playlist.cover_url) ?? playlist.cover_url}
      covers={covers}
      size="lg"
      eager
      fallback={
        <div className="aspect-square rounded-md cover-placeholder flex items-center justify-center text-ink-hi/80">
          <ListMusic className="size-16" />
        </div>
      }
    />
  )

  return (
    <div>
      <EntityHeader
        accent="violet"
        art={cover}
        kicker={`${t('entity.playlist')} · ${playlist.visibility === 'public' ? t('common.public') : t('common.private')}`}
        title={playlist.name}
        description={playlist.description || undefined}
        meta={[
          t('common.tracks', { n: order.length }),
          duration(order.map((x) => x.duration_sec)),
          playlist.source_url && <SourceLink url={playlist.source_url} />,
        ]}
        actions={
          <>
            {order.length > 0 && !reordering && (
              <CollectionActions local={shown} external={[]} ctx={ctx} extra={<OfflineDownloadButton id={id} name={playlist.name} tracks={order} cover={playlist.cover_url} />} />
            )}
            {reordering ? (
              <Button variant="primary" icon={<Check className="size-4" />} onClick={() => setReordering(false)}>
                {t('common.done')}
              </Button>
            ) : (
              <IconButton label={t('common.more')} size="lg" onClick={(e) => setMenu(e.currentTarget.getBoundingClientRect())}>
                <Ellipsis className="size-6" />
              </IconButton>
            )}
          </>
        }
      />

      {menu && (
        <Menu anchor={menu} title={playlist.name} onClose={() => setMenu(null)}>
          {playlist.is_owner && (
            <MenuItem icon={<Pencil />} onClick={() => (setMenu(null), setEditing(true))}>
              {t('playlist.edit')}
            </MenuItem>
          )}
          {order.length > 0 && !reordering && (
            <MenuItem icon={<ListChecks />} onClick={() => (setMenu(null), select.start())}>
              {t('select.songs')}
            </MenuItem>
          )}
          {playlist.is_owner && order.length > 1 && (
            <MenuItem icon={<ArrowUpDown />} onClick={() => (setMenu(null), endSelection(select), setFilter(''), setReordering(true))}>
              {t('playlist.reorder')}
            </MenuItem>
          )}
          {playlist.visibility === 'public' && (
            <MenuItem
              icon={<Share2 />}
              onClick={async () => {
                setMenu(null)
                try {
                  await navigator.clipboard.writeText(shareUrl)
                  toast({ message: t('common.linkCopied'), variant: 'success', durationMs: 2000 })
                } catch {
                  toast({ message: shareUrl, variant: 'info' })
                }
              }}
            >
              {t('common.copyLink')}
            </MenuItem>
          )}
          {order.length > 0 && (
            <MenuItem icon={<FileDown />} onClick={() => (setMenu(null), exportJson(playlist, order, toast, t))}>
              {t('playlist.export')}
            </MenuItem>
          )}
          {playlist.is_owner && (
            <>
              <MenuDivider />
              <MenuItem icon={<Trash2 />} danger onClick={() => (setMenu(null), setDeleting(true))}>
                {t('playlist.delete')}
              </MenuItem>
            </>
          )}
        </Menu>
      )}

      {order.length > 12 && !reordering && (
        <FilterField value={filter} onChange={setFilter} placeholder={t('playlist.filter')} label={t('playlist.filter')} className="mb-4 sm:!w-72" />
      )}

      {order.length === 0 ? (
        <Notice icon={<ListMusic className="size-6" />} title={t('playlist.empty')} hint={playlist.is_owner ? withGlyphs(t('playlist.emptyHint')) : undefined}>
          {playlist.is_owner && (
            <ButtonLink to="/search" variant="primary" icon={<Search className="size-4" />}>
              {t('nav.search')}
            </ButtonLink>
          )}
        </Notice>
      ) : reordering ? (
        <ReorderList tracks={order} onMove={move} />
      ) : shown.length === 0 ? (
        <Notice title={t('search.noResults', { q: filter })} />
      ) : (
        <SelectList scope={select}>
          <VirtualTrackList
            items={shown}
            onPlay={(i) => playFrom(shown, i, { ...ctx, to: pb.here })}
            rowProps={(it) =>
              playlist.is_owner
                ? { menu: { remove: { label: t('track.removeFromPlaylist'), run: () => takeOut.mutate({ songs: [it] }, { onError: failed }) } } }
                : {}
            }
          />
        </SelectList>
      )}

      {playlist.is_owner && order.length > 0 && <PlaylistRecommendations playlist={playlist} inPlaylist={inPlaylist} hide={reordering} />}

      {editing && <EditSheet playlist={playlist} covers={covers} onClose={() => setEditing(false)} />}
      {deleting && <DeleteSheet playlist={playlist} onClose={() => setDeleting(false)} />}
    </div>
  )
}

/** Drag on desktop, arrows everywhere (HTML5 drag is mouse-only). */
function ReorderList({ tracks, onMove }: { tracks: PlaylistTrackRow[]; onMove: (from: number, to: number) => void }) {
  const t = useT()
  const [over, setOver] = useState<number | null>(null)
  return (
    <ol className="track-list" aria-label={t('playlist.reorder')}>
      {tracks.map((x, i) => (
        <li
          key={keyOf(x)}
          draggable
          onDragStart={(e) => {
            e.dataTransfer.effectAllowed = 'move'
            e.dataTransfer.setData('text/plain', String(i))
          }}
          onDragOver={(e) => {
            e.preventDefault()
            setOver(i)
          }}
          onDragLeave={() => setOver(null)}
          onDrop={(e) => {
            e.preventDefault()
            setOver(null)
            const from = Number(e.dataTransfer.getData('text/plain'))
            if (!Number.isNaN(from)) onMove(from, i)
          }}
          className={`track-row ${over === i ? 'shadow-[inset_0_2px_0_var(--color-cool)]' : ''}`}
        >
          <GripVertical className="hidden size-5 shrink-0 cursor-grab text-ink-lo md:block" aria-hidden />
          <span className="flex min-w-0 flex-1 items-center gap-3 py-1.5">
            <Cover src={offlineIndex.getCover(x.video_id) ?? x.thumbnail_url} size="sm" className="size-10 shrink-0" />
            <span className="min-w-0">
              <span className="track-title block truncate">{x.title ?? x.video_id}</span>
              <span className="block truncate text-[13px] text-ink-lo">{x.artist ?? t('common.unknownArtist')}</span>
            </span>
          </span>
          <IconButton label={t('playlist.moveUp')} disabled={i === 0} onClick={() => onMove(i, i - 1)}>
            <ArrowUp className="size-5" />
          </IconButton>
          <IconButton label={t('playlist.moveDown')} disabled={i === tracks.length - 1} onClick={() => onMove(i, i + 1)}>
            <ArrowDown className="size-5" />
          </IconButton>
        </li>
      ))}
    </ol>
  )
}

/** `undefined` keeps the current cover, `null` drops it, a string is a new one. */
type CoverDraft = string | null | undefined

function EditSheet({ playlist, covers, onClose }: { playlist: PlaylistDetail; covers: string[]; onClose: () => void }) {
  const t = useT()
  const qc = useQueryClient()
  const toast = useToast()
  const [name, setName] = useState(playlist.name)
  const [description, setDescription] = useState(playlist.description ?? '')
  const [visibility, setVisibility] = useState<PlaylistVisibility>(playlist.visibility)
  const [cover, setCover] = useState<CoverDraft>(undefined)
  const save = useMutation({
    mutationFn: async () => {
      if (cover) await api.uploadPlaylistCover(playlist.id, cover)
      else if (cover === null) await api.removePlaylistCover(playlist.id)
      await api.updatePlaylist(playlist.id, { name: name.trim(), description: description.trim() || null, visibility })
    },
    onSuccess: () => {
      toast({ message: t('playlist.saved'), variant: 'success' })
      onClose()
    },
    onError: (e) => toast({ message: errorText(e), variant: 'err' }),
    // A failure after the cover went up still changed it.
    onSettled: () => {
      qc.invalidateQueries({ queryKey: ['playlist', playlist.id] })
      qc.invalidateQueries({ queryKey: ['playlists'] })
    },
  })
  return (
    <Sheet title={t('playlist.edit')} onClose={onClose}>
      <form
        className="flex flex-col gap-4 p-4"
        onSubmit={(e) => {
          e.preventDefault()
          if (name.trim() && !save.isPending) save.mutate()
        }}
      >
        <CoverPicker current={playlist.cover_url} covers={covers} draft={cover} onChange={setCover} />
        <label className="flex flex-col gap-1.5">
          <span className="field-label">{t('playlist.name')}</span>
          <input className="input" value={name} onChange={(e) => setName(e.target.value)} maxLength={PLAYLIST_NAME_MAX} autoFocus />
        </label>
        <label className="flex flex-col gap-1.5">
          <span className="field-label">{t('playlist.description')}</span>
          <textarea className="input !h-24 py-2 resize-none" value={description} onChange={(e) => setDescription(e.target.value)} maxLength={PLAYLIST_DESCRIPTION_MAX} />
        </label>
        <VisibilityPicker value={visibility} onChange={setVisibility} />
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button type="submit" variant="primary" busy={save.isPending} disabled={!name.trim()}>
            {t('common.save')}
          </Button>
        </div>
      </form>
    </Sheet>
  )
}

function CoverPicker({
  current,
  covers,
  draft,
  onChange,
}: {
  current: string | null
  covers: string[]
  draft: CoverDraft
  onChange: (next: CoverDraft) => void
}) {
  const t = useT()
  const toast = useToast()
  const input = useRef<HTMLInputElement>(null)
  const [reading, setReading] = useState(false)
  const shown = draft === undefined ? current : draft
  const pick = async (file: File | undefined) => {
    if (!file) return
    setReading(true)
    try {
      onChange(await prepareCover(file))
    } catch {
      toast({ message: t('playlist.coverBad'), variant: 'err' })
    } finally {
      setReading(false)
    }
  }
  return (
    <div className="flex items-center gap-4">
      <div className="w-28 shrink-0" role="img" aria-label={t('playlist.cover')}>
        <PlaylistArt
          cover={shown}
          covers={covers}
          size="md"
          eager
          fallback={
            <div className="aspect-square rounded-sm cover-placeholder flex items-center justify-center text-ink-hi/80">
              <ListMusic className="size-10" />
            </div>
          }
        />
      </div>
      <div className="flex min-w-0 flex-col items-start gap-2">
        <input
          ref={input}
          type="file"
          accept="image/*"
          className="sr-only"
          tabIndex={-1}
          aria-hidden
          onChange={(e) => {
            void pick(e.target.files?.[0])
            e.target.value = ''
          }}
        />
        <Button size="sm" icon={<ImagePlus className="size-4" />} busy={reading} onClick={() => input.current?.click()}>
          {t('playlist.coverChange')}
        </Button>
        {shown && (
          <Button size="sm" variant="ghost" icon={<ImageOff className="size-4" />} onClick={() => onChange(current ? null : undefined)}>
            {t('playlist.coverRemove')}
          </Button>
        )}
        <p className="text-[13px] text-ink-lo">{t('playlist.coverHint')}</p>
      </div>
    </div>
  )
}

function DeleteSheet({ playlist, onClose }: { playlist: PlaylistDetail; onClose: () => void }) {
  const t = useT()
  const qc = useQueryClient()
  const toast = useToast()
  const navigate = useNavigate()
  const off = useOffline()
  const del = useMutation({
    mutationFn: () => api.deletePlaylist(playlist.id),
    onSuccess: () => {
      // Its copy on this device could no longer be reached to remove it.
      void off.removePlaylist(playlist.id).catch(() => undefined)
      qc.invalidateQueries({ queryKey: ['playlists'] })
      toast({ message: t('playlist.deleted'), variant: 'success' })
      navigate('/library', { replace: true })
    },
    onError: () => toast({ message: t('common.error'), variant: 'err' }),
  })
  return (
    <Sheet title={t('playlist.delete')} onClose={onClose}>
      <div className="flex flex-col gap-4 p-4">
        <p className="text-ink-mid">{t('playlist.deleteConfirm', { name: playlist.name })}</p>
        <div className="flex justify-end gap-2">
          <Button onClick={onClose}>{t('common.cancel')}</Button>
          <Button variant="danger" icon={<Trash2 className="size-4" />} busy={del.isPending} onClick={() => del.mutate()}>
            {t('common.delete')}
          </Button>
        </div>
      </div>
    </Sheet>
  )
}

function exportJson(
  playlist: PlaylistDetail,
  tracks: PlaylistTrackRow[],
  toast: ReturnType<typeof useToast>,
  t: ReturnType<typeof useT>,
) {
  const data = {
    name: playlist.name,
    description: playlist.description,
    tracks: tracks.map((x) => ({ video_id: x.video_id, codec: x.codec, bitrate: x.bitrate, title: x.title, artist: x.artist })),
  }
  const filename = `${playlist.name.replace(/[^\w.-]+/g, '_').slice(0, 80) || 'playlist'}.json`
  saveTextToDevice(filename, JSON.stringify(data, null, 2), 'application/json')
    .then(() => {
      if (savesNatively()) toast({ message: t('playlist.exported', { where: t(SAVE_LOCATION) }), variant: 'success' })
    })
    .catch((e) => toast({ message: e instanceof Error ? e.message : t('common.error'), variant: 'err' }))
}

const SOURCES: [RegExp, string][] = [
  [/^music\.youtube\.com$/, 'YouTube Music'],
  [/(^|\.)youtube\.com$|^youtu\.be$/, 'YouTube'],
  [/(^|\.)spotify\.com$/, 'Spotify'],
]

/** "Imported from YouTube", linked to the original playlist. */
function SourceLink({ url }: { url: string }) {
  const t = useT()
  let parsed: URL
  try {
    parsed = new URL(url)
  } catch {
    return null
  }
  if (!/^https?:$/.test(parsed.protocol)) return null
  const host = parsed.hostname.replace(/^www\./, '')
  const source = SOURCES.find(([re]) => re.test(host))?.[1] ?? host
  return (
    <>
      {t('playlist.importedFrom')}{' '}
      <a href={url} target="_blank" rel="noreferrer" className="focus-vis rounded-xs text-cool hover:underline">
        {source}
      </a>
    </>
  )
}
