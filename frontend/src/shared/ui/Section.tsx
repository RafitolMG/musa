import { useEffect, useId, useRef, useState, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { ChevronLeft, ChevronRight } from 'lucide-react'
import { useT } from '@/shared/i18n'

/** A titled block of a page. `to` turns the title row into a "see all" link. */
export function Section({
  title,
  note,
  action,
  to,
  children,
  className = '',
  id,
}: {
  title: ReactNode
  note?: ReactNode
  action?: ReactNode
  to?: string
  children: ReactNode
  className?: string
  id?: string
}) {
  const t = useT()
  const autoId = useId()
  const headingId = id ?? autoId
  return (
    <section className={`mb-9 ${className}`} aria-labelledby={headingId}>
      <div className="mb-3 flex items-end gap-3">
        <div className="min-w-0 flex-1">
          <h2 id={headingId} className="section-title truncate">
            {to ? (
              <Link to={to} className="hover:underline decoration-hot/60 underline-offset-4">
                {title}
              </Link>
            ) : (
              title
            )}
          </h2>
          {note && <p className="mt-0.5 text-sm text-ink-lo truncate">{note}</p>}
        </div>
        {action}
        {to && !action && (
          <Link
            to={to}
            className="focus-vis shrink-0 font-pixel text-sm uppercase tracking-widest text-ink-lo hover:text-cool transition"
          >
            {t('common.seeAll')}
          </Link>
        )}
      </div>
      {children}
    </section>
  )
}

/** Horizontal, snap-scrolling row of cards. Desktop gets arrow buttons that
 *  appear only when there is something to scroll to. */
export function Shelf({ children, className = '' }: { children: ReactNode; className?: string }) {
  const t = useT()
  const ref = useRef<HTMLDivElement>(null)
  const [edges, setEdges] = useState({ start: true, end: true })

  useEffect(() => {
    const el = ref.current
    if (!el) return
    const update = () =>
      setEdges({
        start: el.scrollLeft <= 4,
        end: el.scrollLeft + el.clientWidth >= el.scrollWidth - 4,
      })
    update()
    el.addEventListener('scroll', update, { passive: true })
    const ro = new ResizeObserver(update)
    ro.observe(el)
    return () => {
      el.removeEventListener('scroll', update)
      ro.disconnect()
    }
  }, [])

  const page = (dir: 1 | -1) => {
    const el = ref.current
    if (el) el.scrollBy({ left: dir * el.clientWidth * 0.85, behavior: 'smooth' })
  }

  return (
    <div className="group/shelf relative">
      <div
        ref={ref}
        className={`shelf flex gap-3 sm:gap-4 overflow-x-auto snap-x snap-mandatory scroll-px-3 -mx-3 px-3 sm:mx-0 sm:px-0 sm:scroll-px-0 pb-1 ${className}`}
      >
        {children}
      </div>
      {!edges.start && (
        <button
          type="button"
          onClick={() => page(-1)}
          aria-label={t('common.scrollBack')}
          tabIndex={-1}
          className="shelf-arrow left-0 -translate-x-1/2"
        >
          <ChevronLeft className="size-5" />
        </button>
      )}
      {!edges.end && (
        <button
          type="button"
          onClick={() => page(1)}
          aria-label={t('common.scrollOn')}
          tabIndex={-1}
          className="shelf-arrow right-0 translate-x-1/2"
        >
          <ChevronRight className="size-5" />
        </button>
      )}
    </div>
  )
}

export function Chips<T extends string>({
  value,
  options,
  onChange,
  label,
  className = '',
}: {
  value: T
  options: { value: T; label: ReactNode; count?: number }[]
  onChange: (v: T) => void
  label: string
  className?: string
}) {
  // Tabs as the keyboard expects them: one stop for the whole row, the
  // arrows (and Home/End) move between them.
  const onKeyDown = (e: React.KeyboardEvent<HTMLDivElement>) => {
    // From the focused tab: the selection may not have redrawn yet when keys
    // come quickly.
    const tabs = [...e.currentTarget.querySelectorAll<HTMLElement>('[role="tab"]')]
    const focused = tabs.indexOf(document.activeElement as HTMLElement)
    const i = focused !== -1 ? focused : options.findIndex((o) => o.value === value)
    const to =
      e.key === 'ArrowRight' ? i + 1 : e.key === 'ArrowLeft' ? i - 1 : e.key === 'Home' ? 0 : e.key === 'End' ? options.length - 1 : null
    if (to === null || options.length === 0) return
    e.preventDefault()
    const next = (to + options.length) % options.length
    onChange(options[next].value)
    tabs[next]?.focus()
  }
  return (
    <div role="tablist" aria-label={label} onKeyDown={onKeyDown} className={`flex gap-2 overflow-x-auto -mx-3 px-3 sm:mx-0 sm:px-0 no-scrollbar ${className}`}>
      {options.map((o) => {
        const on = o.value === value
        return (
          <button
            key={o.value}
            type="button"
            role="tab"
            aria-selected={on}
            tabIndex={on ? 0 : -1}
            onClick={() => onChange(o.value)}
            className={`focus-vis chip ${on ? 'chip-on' : ''}`}
          >
            {o.label}
            {o.count != null && <span className="tabular-nums opacity-70">{o.count}</span>}
          </button>
        )
      })}
    </div>
  )
}

export function Skeleton({ className = '' }: { className?: string }) {
  return <div className={`skeleton rounded-sm ${className}`} aria-hidden />
}

export function RowSkeletons({ count = 6 }: { count?: number }) {
  return (
    <div className="flex flex-col gap-1" aria-hidden>
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className="flex items-center gap-3 px-2 py-2">
          <Skeleton className="size-12 shrink-0" />
          <div className="flex-1 space-y-2">
            <Skeleton className="h-3.5 w-2/5" />
            <Skeleton className="h-3 w-1/4" />
          </div>
        </div>
      ))}
    </div>
  )
}

/** `grid`: inside a CardGrid, where each card takes its column's width
 *  instead of a shelf card's fixed one. */
export function CardSkeletons({ count = 6, grid = false }: { count?: number; grid?: boolean }) {
  return (
    <>
      {Array.from({ length: count }).map((_, i) => (
        <div key={i} className={grid ? 'min-w-0' : 'media-card-w'} aria-hidden>
          <Skeleton className="aspect-square w-full" />
          <Skeleton className="mt-2 h-3.5 w-3/4" />
          <Skeleton className="mt-1.5 h-3 w-1/2" />
        </div>
      ))}
    </>
  )
}

/** Centered message for empty / error states, with optional actions. */
export function Notice({
  icon,
  title,
  hint,
  children,
  tone = 'neutral',
}: {
  icon?: ReactNode
  title: ReactNode
  hint?: ReactNode
  children?: ReactNode
  tone?: 'neutral' | 'error'
}) {
  return (
    <div className="card-vapor rounded-sm px-6 py-10 text-center flex flex-col items-center gap-3">
      {icon && <div className={tone === 'error' ? 'text-crit' : 'text-cool'}>{icon}</div>}
      <div className={`font-sans text-lg font-semibold ${tone === 'error' ? 'text-crit' : 'text-ink-hi'}`}>
        {title}
      </div>
      {hint && <p className="max-w-md text-sm text-ink-mid">{hint}</p>}
      {children && <div className="mt-2 flex flex-wrap justify-center gap-2">{children}</div>}
    </div>
  )
}
