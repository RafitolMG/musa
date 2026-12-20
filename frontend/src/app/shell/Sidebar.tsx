import { Suspense, useEffect, useState } from 'react'
import { Link, NavLink, useLocation } from 'react-router-dom'
import { useQuery } from '@tanstack/react-query'
import { Download, Film, Heart, House, Library, ListMusic, Plus, RotateCcw, Search, WifiOff } from 'lucide-react'
import { api } from '@/shared/api/client'
import { countActive, useJobs } from '@/shared/api/useJobs'
import { useT } from '@/shared/i18n'
import { lazyView } from '@/shared/lib/lazyView'
import { useOnlineStatus } from '@/shared/lib/useOnlineStatus'
import { isOfflineSupported } from '@/features/offline/storage'
import { LyreHero, LyreMark } from '@/shared/ui/Lyre'
import { PlaylistArt } from '@/features/playlists/PlaylistArt'
import { useLitPlaylist } from '@/features/playlists/addedFlash'
import { playlistPath } from '@/features/tracks/links'
import { ProfileButton } from './ProfileMenu'

const CreatePlaylist = lazyView(() => import('@/features/playlists/CreatePlaylistSheet').then((m) => m.CreatePlaylistSheet))

/** The lyre and the wordmark. `hero` is the big one of the login screen, not a
 *  link; `compact` (the icon rail) is the word alone. */
export function Logo({ compact = false, hero = false }: { compact?: boolean; hero?: boolean }) {
  // Monoton's tracking also trails the last letter; the negative margin takes
  // it back so the word sits centred under (or next to) the lyre.
  const word = (
    <span
      className={`font-display uppercase leading-none ${hero ? 'login-logo text-chromatic-strong tracking-[0.12em] -mr-[0.12em]' : compact ? 'text-base text-chromatic tracking-[0.04em] -mr-[0.04em]' : 'text-2xl text-chromatic tracking-[0.12em] -mr-[0.12em]'}`}
    >
      MUSA
    </span>
  )
  if (hero) {
    return (
      <span role="img" aria-label="MUSA" className="vhs-tracking inline-flex flex-col items-center gap-5">
        <LyreHero className="size-24" />
        {word}
      </span>
    )
  }
  return (
    <Link to="/" className="focus-vis inline-flex items-center gap-2 rounded-sm" aria-label="MUSA">
      {!compact && <LyreMark className="size-7 shrink-0" />}
      {word}
    </Link>
  )
}

const MAIN = [
  { to: '/', icon: House, key: 'nav.home' as const, end: true },
  { to: '/search', icon: Search, key: 'nav.search' as const, end: false },
  { to: '/library', icon: Library, key: 'nav.library' as const, end: false },
  { to: '/videos', icon: Film, key: 'nav.videos' as const, end: false },
]

/** Desktop navigation rail: icons only at `md`, full width with your
 *  playlists at `lg`. */
export function Sidebar() {
  const t = useT()
  const online = useOnlineStatus()
  const [creating, setCreating] = useState(false)
  useEffect(CreatePlaylist.preload, [])
  const active = countActive(useJobs().data)
  const lists = useQuery({
    queryKey: ['playlists', 'mine'],
    queryFn: () => api.playlists({ owner: 'me' }),
    staleTime: 60_000,
  })
  const mine = (lists.data?.items ?? []).filter((p) => p.is_owner)
  const likedCount = lists.data?.liked_count
  const lit = useLitPlaylist()

  const watching = useLocation().pathname.startsWith('/video/')
  const item = (isActive: boolean) =>
    `focus-vis side-link ${isActive ? 'is-active' : ''}`

  return (
    <aside className="sidebar hidden md:flex" aria-label={t('nav.primary')}>
      <div className="px-3 lg:px-5 pt-6 pb-5 short:pt-4 short:pb-3 flex justify-center lg:justify-start">
        <span className="lg:hidden"><Logo compact /></span>
        <span className="hidden lg:inline"><Logo /></span>
      </div>

      <nav className="px-2 lg:px-3 flex flex-col gap-0.5">
        {MAIN.map(({ to, icon: Icon, key, end }) => (
          // The video player belongs to Vídeos, wherever it was opened from.
          <NavLink key={to} to={to} end={end} className={({ isActive }) => item(isActive || (to === '/videos' && watching))} title={t(key)}>
            <Icon className="size-[22px] shrink-0" />
            <span className="side-label">{t(key)}</span>
          </NavLink>
        ))}
        <NavLink to="/downloads" className={({ isActive }) => item(isActive)} title={t('nav.downloads')}>
          <span className="relative shrink-0">
            <Download className="size-[22px]" />
            {active > 0 && <span className="side-badge">{active}</span>}
          </span>
          <span className="side-label">{t('nav.downloads')}</span>
        </NavLink>
      </nav>

      {/* Sideways on a phone the playlists give way to the profile; they are in Library. */}
      <div className="mt-5 mx-2 lg:mx-3 border-t border-border/60 short:hidden" />

      <div className="hidden lg:flex short:hidden items-center justify-between px-5 pt-4 pb-2">
        <span className="text-xs font-semibold text-ink-lo">{t('nav.yourPlaylists')}</span>
        <button
          type="button"
          onClick={() => setCreating(true)}
          className="focus-vis size-7 inline-flex items-center justify-center rounded-sm text-ink-lo hover:text-ink-hi hover:bg-violet/15"
          aria-label={t('nav.newPlaylist')}
          title={t('nav.newPlaylist')}
        >
          <Plus className="size-4" />
        </button>
      </div>
      <button
        type="button"
        onClick={() => setCreating(true)}
        className="lg:hidden short:hidden focus-vis side-link mx-2 mt-3"
        aria-label={t('nav.newPlaylist')}
        title={t('nav.newPlaylist')}
      >
        <Plus className="size-[22px]" />
      </button>

      <div className="flex-1 min-h-0 overflow-y-auto px-2 lg:px-3 pb-3 flex flex-col gap-0.5 short:invisible">
        <NavLink to="/playlists/liked" className={({ isActive }) => item(isActive)} title={t('playlist.liked')}>
          <span className="liked-tile size-9 lg:size-8 shrink-0 rounded-sm inline-flex items-center justify-center">
            <Heart className="size-4 fill-current" />
          </span>
          <span className="side-label min-w-0">
            <span className="block truncate">{t('playlist.liked')}</span>
            {likedCount != null && <span className="block text-xs text-ink-lo font-normal">{t('common.tracks', { n: likedCount })}</span>}
          </span>
        </NavLink>
        {mine.map((p) => (
          <NavLink key={p.id} to={playlistPath(p.id)} className={({ isActive }) => item(isActive)} title={p.name}>
            {/* A song just went in: a flicker of neon, the count already up. */}
            {lit?.id === p.id && <span key={lit.n} className="side-lit" aria-hidden />}
            <PlaylistArt
              cover={p.cover_url}
              covers={p.cover_urls}
              size="sm"
              className="size-9 lg:size-8 shrink-0"
              fallback={
                <span className="size-9 lg:size-8 shrink-0 rounded-sm cover-placeholder inline-flex items-center justify-center text-ink-hi/80">
                  <ListMusic className="size-4" />
                </span>
              }
            />
            <span className="side-label min-w-0">
              <span className="block truncate">{p.name}</span>
              <span className="block text-xs text-ink-lo font-normal">{t('common.tracks', { n: p.track_count })}</span>
            </span>
          </NavLink>
        ))}
        {lists.isError && (
          <button type="button" onClick={() => void lists.refetch()} className={item(false)} title={t('common.retry')}>
            <span className="size-9 lg:size-8 shrink-0 inline-flex items-center justify-center text-crit">
              <RotateCcw className="size-4" aria-hidden />
            </span>
            <span className="side-label min-w-0 text-left">
              <span className="block truncate">{t('common.loadError')}</span>
              <span className="block text-xs text-ink-lo font-normal">{t('common.retry')}</span>
            </span>
          </button>
        )}
      </div>

      <div className="border-t border-border/60 p-2 lg:p-3 flex flex-col gap-2">
        {!online && (
          <div role="status" className="flex items-center justify-center lg:justify-start gap-2 px-2 text-sun text-sm" title={isOfflineSupported() ? t('shell.offlineHint') : undefined}>
            <WifiOff className="size-4 shrink-0" />
            <span className="side-label">{t('shell.offline')}</span>
          </div>
        )}
        <span className="lg:hidden flex justify-center"><ProfileButton compact /></span>
        <span className="hidden lg:block"><ProfileButton /></span>
      </div>
      {creating && (
        <Suspense fallback={null}>
          <CreatePlaylist.View onClose={() => setCreating(false)} />
        </Suspense>
      )}
    </aside>
  )
}
