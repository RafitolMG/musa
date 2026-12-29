import { Suspense, useEffect, type ReactNode } from 'react'
import { Outlet, useLocation } from 'react-router-dom'
import { PlayerBar } from '@/features/player/PlayerBar'
import { SelectionBar } from '@/features/select/SelectionBar'
import { TrackMenuHost } from '@/features/tracks/TrackMenu'
import { YoutubeReturn } from '@/features/youtube/YoutubeReturn'
import { useT } from '@/shared/i18n'
import { ErrorBoundary } from '@/app/ErrorBoundary'
import { RowSkeletons } from '@/shared/ui/Section'
import { BottomNav, MobileTopBar } from './MobileChrome'
import { PageTransition } from './PageTransition'
import { ShortcutsHost } from './Shortcuts'
import { Sidebar } from './Sidebar'

export function PageFallback() {
  return (
    <div className="pt-6" aria-busy>
      <div className="skeleton mb-6 h-10 w-56 rounded-md" />
      <RowSkeletons count={6} />
    </div>
  )
}

const scrollByKey = new Map<string, number>()

/** New page → top. Back to a page → where you left it, once its (lazy,
 *  query-fed) content is tall enough to scroll there. */
function ScrollManager() {
  const { key } = useLocation()
  useEffect(() => {
    const target = scrollByKey.get(key) ?? 0
    let frames = 0
    let raf = 0
    const restore = () => {
      window.scrollTo(0, target)
      if (Math.abs(window.scrollY - target) > 2 && frames++ < 30) raf = requestAnimationFrame(restore)
    }
    restore()
    // Recorded as it happens: by unmount time the next page's DOM is in and
    // the browser may already have clamped scrollY to it.
    const onScroll = () => scrollByKey.set(key, window.scrollY)
    window.addEventListener('scroll', onScroll, { passive: true })
    return () => {
      cancelAnimationFrame(raf)
      window.removeEventListener('scroll', onScroll)
    }
  }, [key])
  return null
}

/** A page that crashes takes only itself down: the sidebar, the player and
 *  the navigation stay, and going elsewhere starts over. On its own so that
 *  only it follows the location: in AppShell every navigation, a tab in the
 *  query string included, redrew the whole shell and the player with it. */
function PageBoundary({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  return <ErrorBoundary resetKey={pathname}>{children}</ErrorBoundary>
}

export function AppShell() {
  const t = useT()
  return (
    <>
      <a href="#main" className="skip-link">{t('shell.skip')}</a>
      <Sidebar />
      <div className="shell-main">
        <MobileTopBar />
        <main id="main" className="page pb-bottombars">
          <ScrollManager />
          <PageTransition>
            <PageBoundary>
              <Suspense fallback={<PageFallback />}>
                <Outlet />
              </Suspense>
            </PageBoundary>
          </PageTransition>
        </main>
      </div>
      <SelectionBar />
      <PlayerBar />
      <BottomNav />
      <TrackMenuHost />
      <ShortcutsHost />
      <YoutubeReturn />
    </>
  )
}
