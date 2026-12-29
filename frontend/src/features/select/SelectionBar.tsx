import { Suspense, useEffect, useLayoutEffect, useMemo, useRef, useState, type ReactNode } from 'react'
import { useQueryClient } from '@tanstack/react-query'
import { CloudDownload, Ellipsis, FolderInput, Heart, HeartOff, ListEnd, ListPlus, ListStart, Trash2, X } from 'lucide-react'
import { api } from '@/shared/api/client'
import { errorText } from '@/shared/api/errorText'
import { usePlayerActions } from '@/features/player/AudioPlayerProvider'
import { notePlaylistAdd } from '@/features/playlists/addedFlash'
import { requestDownloads } from '@/features/tracks/downloads'
import { useLibrary, useLikeMany } from '@/features/tracks/likes'
import { AddToPlaylist } from '@/features/tracks/TrackMenu'
import { useT } from '@/shared/i18n'
import { useModalDismiss } from '@/shared/lib/backStack'
import { IconButton } from '@/shared/ui/Button'
import { Menu, MenuItem, type Anchor } from '@/shared/ui/Overlay'
import { useToast } from '@/shared/ui/ToastProvider'
import { keyOf } from './pick'
import { SelectBox } from './SelectBox'
import { endSelection, pickAll, pickedSongs, pickNone, useSelection, withSelection } from './selection'

type Action = { id: string; label: string; icon: ReactNode; run: () => void; danger?: boolean }

/** Over the player while songs are being selected. Mounted once by the app
 *  shell; what it acts on is in selection.ts. */
export function SelectionBar() {
  const selection = useSelection()
  return selection && <Bar selection={selection} />
}

function Bar({ selection }: { selection: NonNullable<ReturnType<typeof useSelection>> }) {
  const t = useT()
  const qc = useQueryClient()
  const toast = useToast()
  const player = usePlayerActions()
  const library = useLibrary().data
  const likeMany = useLikeMany()
  const [sheet, setSheet] = useState<'add' | 'move' | null>(null)
  const { scope, picked, busy } = selection
  const { playlist, shown } = scope
  const songs = useMemo(() => pickedSongs(selection), [selection])
  const n = songs.length
  const local = songs.filter((x) => x.codec !== 'preview')
  const remote = songs.filter((x) => x.codec === 'preview')
  const liked = useMemo(() => new Set(library?.items.map(keyOf)), [library])
  const toLike = (n ? local : scope.items).filter((x) => !liked.has(keyOf(x)))

  useModalDismiss(() => endSelection())
  useSelectAllKey()
  useBarFocus(selection.anchor)
  useEffect(AddToPlaylist.preload, [])
  // The page, the toasts and the queue make room for it (index.css).
  useLayoutEffect(() => {
    document.body.classList.add('selecting')
    return () => document.body.classList.remove('selecting')
  }, [])

  const run = (action: () => unknown) => void withSelection(action).catch((e) => toast({ message: errorText(e), variant: 'err' }))
  const queue = (add: typeof player.enqueue) =>
    run(async () => {
      if ((await add(songs)) === false) return false
      toast({ message: t('select.queued', { n }), variant: 'success', durationMs: 1600 })
    })

  const addTo = async (to: { id: string; name: string }) => {
    let added = 0
    if (local.length > 0) {
      added = (await api.addTracksToPlaylist(to.id, local)).added
      notePlaylistAdd(qc, to.id, added)
      void qc.invalidateQueries({ queryKey: ['playlists'] })
      void qc.invalidateQueries({ queryKey: ['playlist', to.id] })
      if (added > 0) toast({ message: t('select.added', { n: added, name: to.name }), variant: 'success' })
    }
    const coming = remote.length > 0 ? await requestDownloads(remote, qc, { own: false, playlistId: to.id }) : 0
    if (coming > 0) toast({ message: t('select.downloading', { n: coming }), variant: 'success' })
    if (added + coming === 0) toast({ message: t('select.allIn', { name: to.name }), variant: 'info' })
  }

  const actions: Action[] = [
    { id: 'next', label: t('track.playNext'), icon: <ListStart />, run: () => queue(player.playNext) },
    { id: 'queue', label: t('track.addToQueue'), icon: <ListEnd />, run: () => queue(player.enqueue) },
    { id: 'add', label: t('track.addToPlaylist'), icon: <ListPlus />, run: () => setSheet('add') },
  ]
  if (playlist) actions.push({ id: 'move', label: t('select.move'), icon: <FolderInput />, run: () => setSheet('move') })
  if (n === 0 || local.length > 0) {
    actions.push(
      toLike.length > 0
        ? { id: 'like', label: t('track.like'), icon: <Heart />, run: () => run(() => likeMany(toLike, true)) }
        : { id: 'like', label: t('track.unlike'), icon: <HeartOff />, run: () => run(() => likeMany(local, false)) },
    )
  }
  if (remote.length > 0) {
    const download = async () => {
      const started = await requestDownloads(remote, qc)
      toast({ message: t('select.downloading', { n: started || remote.length }), variant: 'success' })
    }
    actions.push({ id: 'download', label: t('track.download'), icon: <CloudDownload />, run: () => run(download) })
  }
  if (playlist) {
    actions.push({ id: 'remove', label: t('track.removeFromPlaylist'), icon: <Trash2 />, danger: true, run: () => run(() => playlist.remove(songs)) })
  }

  const all = shown.length > 0 && shown.every((x) => picked.has(keyOf(x)))
  const allLabel = t(all ? 'select.none' : 'select.all')
  return (
    <div data-testid="select-bar" role="toolbar" aria-label={t('select.songs')} aria-busy={busy} className="select-bar">
      <IconButton label={t('common.close')} onClick={() => endSelection()}>
        <X className="size-5" />
      </IconButton>
      <span className="select-count" aria-live="polite">
        {t('select.count', { n })}
      </span>
      <button type="button" className="select-act focus-vis" onClick={all ? pickNone : pickAll} disabled={busy} aria-label={allLabel} title={allLabel}>
        <SelectBox state={all ? 'all' : n > 0 ? 'some' : 'none'} />
        <span className="select-label">{allLabel}</span>
      </button>
      <Actions actions={actions} disabled={busy || n === 0} />
      {sheet && (
        <Suspense fallback={null}>
          {sheet === 'move' && playlist ? (
            <AddToPlaylist.View
              title={t('select.move')}
              exclude={playlist.id}
              run={(to) => withSelection(() => playlist.move(songs, to))}
              onClose={() => setSheet(null)}
            />
          ) : (
            <AddToPlaylist.View run={(to) => withSelection(() => addTo(to))} onClose={() => setSheet(null)} />
          )}
        </Suspense>
      )}
    </div>
  )
}

const MORE_PX = 40

/** The actions that fit, and a ⋯ menu with the rest. */
function Actions({ actions, disabled }: { actions: Action[]; disabled: boolean }) {
  const t = useT()
  const box = useRef<HTMLDivElement>(null)
  const row = useRef<HTMLDivElement>(null)
  const [fit, setFit] = useState({ n: actions.length, width: 0 })
  const [menu, setMenu] = useState<Anchor | null>(null)
  // All of them are laid out, the ones that don't fit out of sight, so that
  // their widths are known in any language.
  useLayoutEffect(() => {
    const measure = () => {
      if (!box.current || !row.current) return
      const room = box.current.clientWidth
      const widths = [...row.current.children].map((el) => (el as HTMLElement).offsetWidth)
      let width = widths.reduce((a, b) => a + b, 0)
      let n = widths.length
      if (width > room) while (n > 0 && width > room - MORE_PX) width -= widths[--n]
      setFit((prev) => (prev.n === n && prev.width === width ? prev : { n, width }))
    }
    measure()
    const ro = new ResizeObserver(measure)
    ro.observe(box.current!)
    for (const el of row.current!.children) ro.observe(el)
    return () => ro.disconnect()
  }, [actions.length])
  const rest = actions.slice(fit.n)
  return (
    <div ref={box} className="select-actions">
      <div ref={row} className="select-fit" style={{ width: fit.width }}>
        {actions.map((a, i) => (
          <button
            key={a.id}
            type="button"
            onClick={a.run}
            disabled={disabled}
            aria-label={a.label}
            title={a.label}
            style={i < fit.n ? undefined : { visibility: 'hidden' }}
            className={`select-act focus-vis ${a.danger ? 'is-danger' : ''}`}
          >
            {a.icon}
            <span className="select-label">{a.label}</span>
          </button>
        ))}
      </div>
      {rest.length > 0 && (
        <IconButton label={t('common.more')} disabled={disabled} onClick={(e) => setMenu(e.currentTarget.getBoundingClientRect())}>
          <Ellipsis className="size-5" />
        </IconButton>
      )}
      {menu && (
        <Menu anchor={menu} title={t('common.more')} onClose={() => setMenu(null)}>
          {rest.map((a) => (
            <MenuItem key={a.id} icon={a.icon} danger={a.danger} onClick={() => (setMenu(null), a.run())}>
              {a.label}
            </MenuItem>
          ))}
        </Menu>
      )}
    </div>
  )
}

/** Ctrl/⌘+A takes the whole list, except in a text field or a menu. */
function useSelectAllKey() {
  useEffect(() => {
    const onKey = (e: KeyboardEvent) => {
      if (!(e.ctrlKey || e.metaKey) || e.shiftKey || e.altKey || e.key.toLowerCase() !== 'a') return
      if (e.target instanceof Element && e.target.closest('input, textarea, select, [contenteditable], [role="dialog"], [role="menu"]')) return
      e.preventDefault()
      pickAll()
    }
    window.addEventListener('keydown', onKey)
    return () => window.removeEventListener('keydown', onKey)
  }, [])
}

/** The keyboard's place goes back to the last row touched when what had it
 *  goes: the row's ⋯ as selecting starts, the bar's buttons as it ends. */
function useBarFocus(anchor: string | null) {
  const last = useRef(anchor)
  useLayoutEffect(() => {
    last.current = anchor
  })
  useEffect(() => {
    const lost = () => !document.activeElement || document.activeElement === document.body
    const back = () => {
      if (!last.current || !lost()) return
      document.querySelector<HTMLElement>(`[data-song="${CSS.escape(last.current)}"] .track-main`)?.focus({ preventScroll: true })
    }
    // After the menu it was started from has handed the focus back.
    const id = window.setTimeout(back)
    return () => {
      window.clearTimeout(id)
      window.setTimeout(back)
    }
  }, [])
}
