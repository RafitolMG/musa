import { useEffect, useRef, useState, type ReactNode } from 'react'
import { isCoarsePointer } from '@/shared/lib/device'

// How far to drag for a full gauge, and where the page waits meanwhile.
const FULL = 120
const HOLD = 0.8
const BARS = 5
// Each bar fills in six pixel steps.
const STEPS = 6

/** Touch only: with the page at the top, dragging it down fills a five-bar
 *  equalizer; let go once it is full and `onRefresh` runs, the bars playing
 *  until `busy` is over. Sideways drags (a shelf) and scrolling are left alone. */
export function PullToRefresh({
  onRefresh,
  busy,
  disabled = false,
  children,
}: {
  onRefresh: () => void
  busy: boolean
  disabled?: boolean
  children: ReactNode
}) {
  const root = useRef<HTMLDivElement>(null)
  const gauge = useRef<HTMLDivElement>(null)
  const content = useRef<HTMLDivElement>(null)
  const [refreshing, setRefreshing] = useState(false)
  const live = useRef({ busy, disabled, refreshing, onRefresh })
  useEffect(() => {
    live.current = { busy, disabled, refreshing, onRefresh }
  })

  // The drag moves the page and the gauge directly, frame by frame.
  const show = (pull: number, settle: boolean) => {
    const offset = Math.round(Math.min(pull, 1.15) * FULL)
    for (const el of [content.current, gauge.current]) {
      if (!el) continue
      el.classList.toggle('is-settling', settle)
      el.style.transform = offset ? `translateY(${offset}px)` : ''
    }
    if (gauge.current) gauge.current.style.opacity = pull > 0 ? '1' : ''
    gauge.current?.querySelectorAll<HTMLElement>('i').forEach((bar, i) => {
      const fill = Math.max(0, Math.min(1, pull * BARS - i))
      bar.style.transform = `scaleY(${Math.max(1, Math.round(fill * STEPS)) / STEPS})`
      bar.classList.toggle('is-full', fill >= 1)
    })
  }

  useEffect(() => {
    const el = root.current
    if (!el || !isCoarsePointer) return
    // Ours replaces the browser's (a reload) and the overscroll glow or bounce.
    const html = document.documentElement
    html.style.overscrollBehaviorY = 'none'
    let start: { x: number; y: number } | null = null
    let pulling = false
    let pull = 0
    const down = (e: TouchEvent) => {
      const { busy, disabled, refreshing } = live.current
      start = e.touches.length === 1 && window.scrollY <= 0 && !busy && !disabled && !refreshing
        ? { x: e.touches[0].clientX, y: e.touches[0].clientY }
        : null
      pulling = false
    }
    const move = (e: TouchEvent) => {
      if (!start) return
      const dx = e.touches[0].clientX - start.x
      const dy = e.touches[0].clientY - start.y
      if (!pulling) {
        if (Math.abs(dx) < 8 && Math.abs(dy) < 8) return
        if (Math.abs(dx) > Math.abs(dy) || dy < 0 || window.scrollY > 0) {
          start = null
          return
        }
        pulling = true
      }
      pull = Math.max(0, dy / FULL)
      show(pull, false)
    }
    const up = () => {
      if (!pulling) {
        start = null
        return
      }
      start = null
      pulling = false
      if (pull >= 1) {
        setRefreshing(true)
        live.current.onRefresh()
        show(HOLD, true)
        gauge.current?.querySelectorAll<HTMLElement>('i').forEach((bar) => {
          bar.style.transform = ''
          bar.classList.add('is-full')
        })
      } else {
        show(0, true)
      }
      pull = 0
    }
    el.addEventListener('touchstart', down, { passive: true })
    el.addEventListener('touchmove', move, { passive: true })
    el.addEventListener('touchend', up)
    el.addEventListener('touchcancel', up)
    return () => {
      html.style.overscrollBehaviorY = ''
      el.removeEventListener('touchstart', down)
      el.removeEventListener('touchmove', move)
      el.removeEventListener('touchend', up)
      el.removeEventListener('touchcancel', up)
    }
  }, [])

  // Back up once the refetch it started is over (or never started at all).
  const sawBusy = useRef(false)
  useEffect(() => {
    if (!refreshing) {
      sawBusy.current = false
      return
    }
    const done = () => {
      setRefreshing(false)
      show(0, true)
    }
    if (busy) {
      sawBusy.current = true
      return
    }
    if (sawBusy.current) {
      done()
      return
    }
    const t = window.setTimeout(done, 600)
    return () => window.clearTimeout(t)
  }, [refreshing, busy])

  if (!isCoarsePointer) return <>{children}</>
  return (
    <div ref={root} className="ptr">
      <div ref={gauge} className={`ptr-gauge ${refreshing ? 'is-playing' : ''}`} aria-hidden>
        {Array.from({ length: BARS }, (_, i) => (
          <i key={i} />
        ))}
      </div>
      <div ref={content}>{children}</div>
    </div>
  )
}
