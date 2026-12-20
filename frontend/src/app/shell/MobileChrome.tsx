import { useEffect, useState } from 'react'
import { NavLink, useLocation, useNavigate } from 'react-router-dom'
import { ArrowLeft, Download, Film, House, Library, Search, WifiOff } from 'lucide-react'
import { countActive, useJobs } from '@/shared/api/useJobs'
import { useT } from '@/shared/i18n'
import { useOnlineStatus } from '@/shared/lib/useOnlineStatus'
import { isOfflineSupported } from '@/features/offline/storage'
import { Logo } from './Sidebar'
import { ProfileButton } from './ProfileMenu'

const ROOTS = ['/', '/search', '/library', '/videos']

/** Back that never leaves the app: a deep link opened cold has no history
 *  entry of ours, so it goes to the tab the page belongs to instead. */
export function useSmartBack() {
  const navigate = useNavigate()
  const location = useLocation()
  return () => {
    const idx = (window.history.state as { idx?: number } | null)?.idx ?? 0
    if (idx > 0) navigate(-1)
    else navigate(location.pathname.startsWith('/playlists') || location.pathname.startsWith('/albums') ? '/library' : '/', { replace: true })
  }
}

export function MobileTopBar() {
  const t = useT()
  const { pathname } = useLocation()
  const back = useSmartBack()
  const online = useOnlineStatus()
  const active = countActive(useJobs().data)
  const [scrolled, setScrolled] = useState(false)
  const isRoot = ROOTS.includes(pathname)

  useEffect(() => {
    const onScroll = () => setScrolled(window.scrollY > 8)
    onScroll()
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => window.removeEventListener('scroll', onScroll)
  }, [pathname])

  // The video player has a back button of its own, over this bar.
  if (pathname.startsWith('/video/')) return null

  return (
    // Desktop keeps the bar only for its back button: logo, downloads and
    // profile already live in the sidebar.
    <header className={`mobile-top ${isRoot ? 'md:hidden' : ''} ${scrolled ? 'is-scrolled' : ''}`}>
      {isRoot ? (
        <Logo />
      ) : (
        <button type="button" onClick={back} aria-label={t('nav.back')} className="focus-vis -ml-2 size-10 inline-flex items-center justify-center rounded-sm text-ink-hi hover:bg-violet/15 active:bg-violet/20 md:ml-0 md:bg-page/60">
          <ArrowLeft className="size-6" />
        </button>
      )}
      <div className="ml-auto flex items-center gap-1">
        {!online && (
          <span className="inline-flex items-center gap-1 px-2 text-sun text-xs" role="status" title={isOfflineSupported() ? t('shell.offlineHint') : undefined}>
            <WifiOff className="size-4" />
            {t('shell.offline')}
          </span>
        )}
        {active > 0 && (
          <NavLink to="/downloads" className="focus-vis relative size-10 md:hidden inline-flex items-center justify-center rounded-sm text-cool" aria-label={t('nav.activeDownloads', { n: active })}>
            <Download className="size-5 animate-pulse" />
            <span className="side-badge">{active}</span>
          </NavLink>
        )}
        <span className="md:hidden">
          <ProfileButton compact />
        </span>
      </div>
    </header>
  )
}

const TABS = [
  { to: '/', icon: House, key: 'nav.home' as const, end: true },
  { to: '/search', icon: Search, key: 'nav.search' as const, end: false },
  { to: '/library', icon: Library, key: 'nav.library' as const, end: false },
  { to: '/videos', icon: Film, key: 'nav.videos' as const, end: false },
]

export function BottomNav() {
  const t = useT()
  const { pathname } = useLocation()
  // Entity pages belong to a tab: an album opened from the library keeps the
  // library tab lit instead of none.
  const owner = pathname.startsWith('/playlists') || pathname.startsWith('/albums') || pathname === '/downloads'
    ? '/library'
    : pathname.startsWith('/artists') || pathname.startsWith('/explore')
      ? '/search'
      : null
  return (
    <nav className="bottom-nav md:hidden" aria-label={t('nav.primary')}>
      {TABS.map(({ to, icon: Icon, key, end }) => (
        <NavLink
          key={to}
          to={to}
          end={end}
          className={({ isActive }) => `bottom-tab ${isActive || owner === to ? 'is-active' : ''}`}
        >
          <Icon className="size-6" />
          <span>{t(key)}</span>
        </NavLink>
      ))}
    </nav>
  )
}
