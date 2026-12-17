import { useLayoutEffect, useRef, type ReactNode } from 'react'
import { useLocation, useNavigationType } from 'react-router-dom'
import { motion, reducedMotion } from '@/shared/lib/motion'
import { pageDirection } from './pageDirection'

/** The page's content comes in 8px from the side it is reached from, fading
 *  in. Only the content: the sidebar, the bars and the player stay still.
 *  The page in the query string (a tab, a search) doesn't count as a change. */
export function PageTransition({ children }: { children: ReactNode }) {
  const { pathname } = useLocation()
  const pop = useNavigationType() === 'POP'
  const ref = useRef<HTMLDivElement>(null)
  const last = useRef(pathname)

  useLayoutEffect(() => {
    const from = last.current
    last.current = pathname
    const el = ref.current
    if (from === pathname || !el || typeof el.animate !== 'function') return
    const { mid, ease } = motion()
    const dx = pageDirection(from, pathname, pop) === 'back' ? -8 : 8
    const anim = el.animate(
      reducedMotion()
        ? [{ opacity: 0 }, { opacity: 1 }]
        : [
            { opacity: 0, transform: `translateX(${dx}px)` },
            { opacity: 1, transform: 'none' },
          ],
      { duration: mid, easing: ease },
    )
    return () => anim.cancel()
  }, [pathname, pop])

  return <div ref={ref}>{children}</div>
}
