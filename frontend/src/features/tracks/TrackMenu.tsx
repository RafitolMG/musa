import { Suspense, useCallback, useEffect, useState, useSyncExternalStore } from 'react'
import { useNavigate } from 'react-router-dom'
import {
  CloudDownload,
  Disc3,
  Heart,
  HeartOff,
  Link2,
  ListChecks,
  ListEnd,
  ListPlus,
  ListStart,
  MicVocal,
  Play,
  Radio,
  Trash2,
} from 'lucide-react'
import type { ExternalCatalogItem, LibraryItem } from '@/shared/api/types'
import { usePlayerActions } from '@/features/player/AudioPlayerProvider'
import { keptTrack } from '@/features/player/previewKeep'
import { toPreviewItem } from '@/features/catalog/lib'
import { useExternalDownload } from '@/features/catalog/useExternalDownload'
import { useT } from '@/shared/i18n'
import { lazyView } from '@/shared/lib/lazyView'
import { Cover } from '@/shared/ui/Cover'
import { MenuDivider, MenuItem, Popover, Sheet, useIsDesktop, type Anchor } from '@/shared/ui/Overlay'
import { useToast } from '@/shared/ui/ToastProvider'
import { useIsLiked, useToggleLike } from './likes'
import { albumPath, artistPath, radioPath, splitArtists, ytmLink } from './links'

export const AddToPlaylist = lazyView(() => import('./AddToPlaylistSheet').then((m) => m.AddToPlaylistSheet))

export type TrackMenuRequest = {
  anchor: Anchor
  /** A downloaded track, or a YouTube Music result that isn't downloaded yet. */
  track: { local: LibraryItem; owned?: boolean } | { remote: ExternalCatalogItem }
  /** e.g. "remove from this playlist" — shown last, in red. */
  remove?: { label: string; run: () => void }
  /** Starts selecting songs with this one, in a list that can. */
  select?: () => void
  hideAlbum?: boolean
  hideArtist?: string
}

let current: TrackMenuRequest | null = null
const listeners = new Set<() => void>()
const emit = () => listeners.forEach((l) => l())

export function openTrackMenu(req: TrackMenuRequest) {
  // Listed as not downloaded, but in the catalog by now.
  const kept = 'remote' in req.track ? keptTrack(req.track.remote.video_id) : undefined
  current = kept ? { ...req, track: { local: kept } } : req
  emit()
}

function closeTrackMenu() {
  current = null
  emit()
}

/** Handlers for a row: right-click on desktop, long-press on touch (Chrome
 *  on Android fires `contextmenu` for a long press). */
export function trackMenuHandlers(build: () => Omit<TrackMenuRequest, 'anchor'>) {
  return {
    onContextMenu: (e: React.MouseEvent) => {
      e.preventDefault()
      openTrackMenu({ ...build(), anchor: { x: e.clientX, y: e.clientY } })
    },
  }
}

/** Mounted once by the app shell; every row opens the same menu. */
export function TrackMenuHost() {
  const req = useSyncExternalStore(
    (cb) => {
      listeners.add(cb)
      return () => listeners.delete(cb)
    },
    () => current,
  )
  const [addTo, setAddTo] = useState<LibraryItem | null>(null)
  const close = useCallback(() => closeTrackMenu(), [])

  return (
    <>
      {req && (
        <MenuBody
          key={'local' in req.track ? req.track.local.video_id : req.track.remote.video_id}
          req={req}
          onClose={close}
          onAddToPlaylist={(tr) => {
            close()
            setAddTo(tr)
          }}
        />
      )}
      {addTo && (
        <Suspense fallback={null}>
          <AddToPlaylist.View track={addTo} onClose={() => setAddTo(null)} />
        </Suspense>
      )}
    </>
  )
}

function MenuBody({
  req,
  onClose,
  onAddToPlaylist,
}: {
  req: TrackMenuRequest
  onClose: () => void
  onAddToPlaylist: (t: LibraryItem) => void
}) {
  const t = useT()
  const desktop = useIsDesktop()
  useEffect(AddToPlaylist.preload, [])
  const local = 'local' in req.track ? req.track.local : null
  const remote = 'remote' in req.track ? req.track.remote : null
  const base = (local ?? remote)!
  const title = base.title ?? base.video_id

  const content = local ? (
    <LocalItems track={local} owned={'owned' in req.track ? req.track.owned : undefined} req={req} onClose={onClose} onAddToPlaylist={onAddToPlaylist} />
  ) : (
    <RemoteItems track={remote!} req={req} onClose={onClose} />
  )

  if (desktop) {
    return (
      <Popover anchor={req.anchor} onClose={onClose} label={t('track.menuFor', { title })}>
        {content}
      </Popover>
    )
  }
  return (
    <Sheet
      onClose={onClose}
      label={t('track.menuFor', { title })}
      title={
        <div className="flex items-center gap-3 font-normal">
          <Cover src={base.thumbnail_url} size="sm" className="size-11 shrink-0" />
          <div className="min-w-0">
            <div className="truncate font-semibold text-ink-hi">{title}</div>
            <div className="truncate text-sm text-ink-lo">{base.artist ?? t('common.unknownArtist')}</div>
          </div>
        </div>
      }
    >
      <div className="pb-2">{content}</div>
    </Sheet>
  )
}

function ArtistItems({ artist, hide, go }: { artist: string | null; hide?: string; go: (to: string) => void }) {
  const t = useT()
  const names = splitArtists(artist).filter((a) => a !== hide)
  return (
    <>
      {names.map((a) => (
        <MenuItem key={a} icon={<MicVocal />} onClick={() => go(artistPath(a))} hint={names.length > 1 ? a : undefined}>
          {names.length > 1 ? t('track.goToArtist') : `${t('track.goToArtist')} · ${a}`}
        </MenuItem>
      ))}
    </>
  )
}

function SelectItem({ req, onClose }: { req: TrackMenuRequest; onClose: () => void }) {
  const t = useT()
  if (!req.select) return null
  return (
    <MenuItem icon={<ListChecks />} onClick={() => (onClose(), req.select!())}>
      {t('select.start')}
    </MenuItem>
  )
}

function LocalItems({
  track,
  owned,
  req,
  onClose,
  onAddToPlaylist,
}: {
  track: LibraryItem
  owned?: boolean
  req: TrackMenuRequest
  onClose: () => void
  onAddToPlaylist: (t: LibraryItem) => void
}) {
  const t = useT()
  const player = usePlayerActions()
  const navigate = useNavigate()
  const toast = useToast()
  const liked = useIsLiked(track, owned)
  const toggleLike = useToggleLike()
  const run = (fn: () => void) => () => {
    onClose()
    fn()
  }
  const go = (to: string, state?: unknown) => {
    onClose()
    navigate(to, { state })
  }

  return (
    <>
      <MenuItem icon={<ListStart />} onClick={run(() => { player.playNext(track); toast({ message: t('track.playingNext'), variant: 'success', durationMs: 1600 }) })}>
        {t('track.playNext')}
      </MenuItem>
      <MenuItem icon={<ListEnd />} onClick={run(() => { player.enqueue(track); toast({ message: t('track.queued'), variant: 'success', durationMs: 1600 }) })}>
        {t('track.addToQueue')}
      </MenuItem>
      <MenuDivider />
      <MenuItem icon={liked ? <HeartOff /> : <Heart />} onClick={run(() => toggleLike(track, !liked))}>
        {t(liked ? 'track.unlike' : 'track.like')}
      </MenuItem>
      <MenuItem icon={<ListPlus />} onClick={() => onAddToPlaylist(track)}>
        {t('track.addToPlaylist')}
      </MenuItem>
      <SelectItem req={req} onClose={onClose} />
      <MenuDivider />
      <ArtistItems artist={track.artist} hide={req.hideArtist} go={go} />
      {track.album && !req.hideAlbum && (
        <MenuItem icon={<Disc3 />} onClick={() => go(albumPath(track.album!, track.album_artist ?? track.artist))}>
          {t('track.goToAlbum')}
        </MenuItem>
      )}
      <MenuItem icon={<Radio />} onClick={() => go(radioPath(track.video_id), { seed: { title: track.title, artist: track.artist, thumbnail_url: track.thumbnail_url } })}>
        {t('track.radio')}
      </MenuItem>
      <ShareItem videoId={track.video_id} title={track.title} onDone={onClose} />
      {req.remove && (
        <>
          <MenuDivider />
          <MenuItem icon={<Trash2 />} danger onClick={run(req.remove.run)}>
            {req.remove.label}
          </MenuItem>
        </>
      )}
    </>
  )
}

function RemoteItems({ track, req, onClose }: { track: ExternalCatalogItem; req: TrackMenuRequest; onClose: () => void }) {
  const t = useT()
  const player = usePlayerActions()
  const navigate = useNavigate()
  const toast = useToast()
  const dl = useExternalDownload(track)
  const go = (to: string, state?: unknown) => {
    onClose()
    navigate(to, { state })
  }
  return (
    <>
      <MenuItem icon={<Play />} onClick={() => { onClose(); player.play([toPreviewItem(track)]) }}>
        {t('track.preview')}
      </MenuItem>
      <MenuItem icon={<ListEnd />} onClick={() => { onClose(); player.enqueue(toPreviewItem(track)); toast({ message: t('track.queued'), variant: 'success', durationMs: 1600 }) }}>
        {t('track.addToQueue')}
      </MenuItem>
      <MenuItem icon={<CloudDownload />} disabled={dl.isPending || dl.isDone} onClick={() => { dl.start(); onClose() }}>
        {dl.isDone ? t('track.downloaded') : t('track.download')}
      </MenuItem>
      <SelectItem req={req} onClose={onClose} />
      <MenuDivider />
      <ArtistItems artist={track.artist} hide={req.hideArtist} go={go} />
      <MenuItem icon={<Radio />} onClick={() => go(radioPath(track.video_id), { seed: { title: track.title, artist: track.artist, thumbnail_url: track.thumbnail_url } })}>
        {t('track.radio')}
      </MenuItem>
      <ShareItem videoId={track.video_id} title={track.title} onDone={onClose} />
    </>
  )
}

function ShareItem({ videoId, title, onDone }: { videoId: string; title: string | null; onDone: () => void }) {
  const t = useT()
  const toast = useToast()
  return (
    <MenuItem
      icon={<Link2 />}
      onClick={async () => {
        onDone()
        const url = ytmLink(videoId)
        if (navigator.share && matchMedia('(pointer: coarse)').matches) {
          try {
            await navigator.share({ title: title ?? undefined, url })
            return
          } catch {
            /* dismissed: fall through to the clipboard */
          }
        }
        try {
          await navigator.clipboard.writeText(url)
          toast({ message: t('common.linkCopied'), variant: 'success', durationMs: 1600 })
        } catch {
          toast({ message: url, variant: 'info' })
        }
      }}
    >
      {t('common.share')}
    </MenuItem>
  )
}
