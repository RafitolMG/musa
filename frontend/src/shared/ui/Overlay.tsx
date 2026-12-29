import { useEffect, useLayoutEffect, useRef, useState, useSyncExternalStore, type ReactNode } from 'react'
import { createPortal } from 'react-dom'
import { X } from 'lucide-react'
import { useModalDismiss } from '@/shared/lib/backStack'
import { motion, reducedMotion } from '@/shared/lib/motion'
import { useT } from '@/shared/i18n'

const desktopMq = typeof window !== 'undefined' ? window.matchMedia('(min-width: 768px)') : null

/** True at the `md` breakpoint and up: sidebar layout, popovers instead of sheets. */
export function useIsDesktop(): boolean {
  return useSyncExternalStore(
    (cb) => {
      desktopMq?.addEventListener('change', cb)
      return () => desktopMq?.removeEventListener('change', cb)
    },
    () => desktopMq?.matches ?? true,
    () => true,
  )
}

let locks = 0
function useScrollLock() {
  useEffect(() => {
    if (locks++ === 0) document.documentElement.classList.add('scroll-locked')
    return () => {
      if (--locks === 0) document.documentElement.classList.remove('scroll-locked')
    }
  }, [])
}

const FOCUSABLE =
  'a[href], button:not([disabled]), input:not([disabled]):not([type="hidden"]), select:not([disabled]), textarea:not([disabled]), [tabindex]:not([tabindex="-1"])'

/** What Tab can reach inside `root`, in order; hidden ones (the sheet's close
 *  button on phones) left out. */
function focusables(root: HTMLElement): HTMLElement[] {
  return [...root.querySelectorAll<HTMLElement>(FOCUSABLE)].filter((el) => el.getClientRects().length > 0)
}

// Open sheets and menus, the top one last: Tab goes round inside that one
// instead of wandering to the page it covers.
const traps: HTMLElement[] = []
let trapInstalled = false

function onTrapKey(e: KeyboardEvent) {
  const top = traps[traps.length - 1]
  if (e.key !== 'Tab' || !top) return
  const items = focusables(top)
  const active = document.activeElement
  const first = items[0]
  const last = items[items.length - 1]
  if (!first) e.preventDefault()
  else if (!top.contains(active)) (e.preventDefault(), first.focus())
  else if (e.shiftKey && active === first) (e.preventDefault(), last.focus())
  else if (!e.shiftKey && active === last) (e.preventDefault(), first.focus())
}

function useFocusTrap(ref: React.RefObject<HTMLElement | null>) {
  useEffect(() => {
    const el = ref.current
    if (!el) return
    if (!trapInstalled) {
      trapInstalled = true
      document.addEventListener('keydown', onTrapKey)
    }
    traps.push(el)
    return () => {
      const i = traps.lastIndexOf(el)
      if (i !== -1) traps.splice(i, 1)
    }
  }, [ref])
}

function useInitialFocus(ref: React.RefObject<HTMLElement | null>) {
  // Read while rendering: by the time an effect runs, an autoFocus inside the
  // panel has already moved it.
  const [prev] = useState(() => document.activeElement as HTMLElement | null)
  useEffect(() => {
    const panel = ref.current
    // A field with autoFocus already has it; otherwise the one marked for it,
    // or the first thing that can take it.
    if (panel && !panel.contains(document.activeElement)) {
      const first = panel.querySelector<HTMLElement>('[data-autofocus]') ?? focusables(panel)[0]
      first?.focus({ preventScroll: true })
    }
    return () => {
      // Hand it back only if nothing else took it meanwhile, like the field
      // of a sheet opened from this menu.
      const now = document.activeElement
      if (!now || now === document.body || panel?.contains(now)) prev?.focus?.({ preventScroll: true })
    }
  }, [ref, prev])
}

/** Overlays leave at once, so focus, the page underneath and anything waiting
 *  for them to close never wait on an animation. A lifeless copy of the
 *  overlay plays the way out in its place, under any overlay opened next. */
function useExitGhost(ref: React.RefObject<HTMLElement | null>, leave: (ghost: HTMLElement) => Animation[]) {
  const alive = useRef(true)
  const latest = useRef(leave)
  useEffect(() => {
    latest.current = leave
  })
  useLayoutEffect(() => {
    alive.current = true
    const node = ref.current
    return () => {
      alive.current = false
      if (!node) return
      // Still on the page here; a copy starts scrolled to the top.
      const scrolled: [number, number][] = []
      node.querySelectorAll('*').forEach((el, i) => {
        if (el.scrollTop > 0) scrolled.push([i, el.scrollTop])
      })
      queueMicrotask(() => {
        // StrictMode's rehearsal unmount comes straight back.
        if (alive.current) return
        const ghost = node.cloneNode(true) as HTMLElement
        ghost.setAttribute('aria-hidden', 'true')
        ghost.inert = true
        // Under whatever opens next; .overlay-ghost stops its own animations.
        ghost.classList.add('overlay-ghost')
        ghost.style.zIndex = '69'
        ghost.querySelectorAll('[id], [data-testid]').forEach((el) => {
          el.removeAttribute('id')
          el.removeAttribute('data-testid')
        })
        document.body.appendChild(ghost)
        const all = ghost.querySelectorAll('*')
        for (const [i, top] of scrolled) all[i].scrollTop = top
        const anims = latest.current(ghost)
        const remove = () => ghost.remove()
        setTimeout(remove, motion().fast + 150)
        void Promise.all(anims.map((a) => a.finished)).then(remove, remove)
      })
    }
  }, [ref])
}

const fadeOut = (el: Element) =>
  el.animate([{ opacity: 1 }, { opacity: 0 }], { duration: motion().fast, easing: 'linear', fill: 'forwards' })

/** Modal panel: a bottom sheet on phones (drag down to dismiss), a centred
 *  dialog on desktop. Mount it only while open. */
export function Sheet({
  title,
  label,
  onClose,
  children,
  footer,
  wide = false,
}: {
  title?: ReactNode
  /** Accessible name when the title isn't plain text. */
  label?: string
  onClose: () => void
  children: ReactNode
  footer?: ReactNode
  wide?: boolean
}) {
  const t = useT()
  const root = useRef<HTMLDivElement>(null)
  const panel = useRef<HTMLDivElement>(null)
  const drag = useRef<{ y: number; dy: number } | null>(null)
  useModalDismiss(onClose)
  useScrollLock()
  useInitialFocus(panel)
  useFocusTrap(panel)
  // A sheet goes back down, a dialog fades.
  useExitGhost(root, (ghost) => {
    const backdrop = ghost.firstElementChild
    const box = ghost.querySelector('.sheet')
    if (!backdrop || !box || desktopMq?.matches || reducedMotion()) return [fadeOut(ghost)]
    return [
      fadeOut(backdrop),
      box.animate([{ transform: 'translateY(100%)' }], { duration: motion().fast, easing: 'ease-in', fill: 'forwards' }),
    ]
  })

  const onTouchStart = (e: React.TouchEvent) => {
    // Only from the grab area or when the content is scrolled to the top, so
    // scrolling a long list inside the sheet doesn't drag it.
    const body = panel.current?.querySelector('[data-sheet-body]')
    if (body && body.scrollTop > 0 && !(e.target as HTMLElement).closest('[data-grab]')) return
    drag.current = { y: e.touches[0].clientY, dy: 0 }
  }
  const onTouchMove = (e: React.TouchEvent) => {
    if (!drag.current || !panel.current) return
    drag.current.dy = Math.max(0, e.touches[0].clientY - drag.current.y)
    panel.current.style.transform = `translateY(${drag.current.dy}px)`
  }
  const onTouchEnd = () => {
    if (!drag.current || !panel.current) return
    const { dy } = drag.current
    drag.current = null
    if (dy > 90) onClose()
    else panel.current.style.transform = ''
  }

  return createPortal(
    <div ref={root} className="fixed inset-0 z-[70] flex items-end md:items-center justify-center">
      <div className="absolute inset-0 bg-page/75 backdrop-blur-[2px] animate-fade-in" onClick={onClose} aria-hidden />
      <div
        ref={panel}
        role="dialog"
        aria-modal="true"
        aria-label={label ?? (typeof title === 'string' ? title : undefined)}
        onTouchStart={onTouchStart}
        onTouchMove={onTouchMove}
        onTouchEnd={onTouchEnd}
        className={`sheet relative w-full ${wide ? 'md:max-w-2xl' : 'md:max-w-md'} max-h-[88dvh] flex flex-col bg-page-mid border border-violet/40 rounded-t-xl md:rounded-md shadow-[var(--shadow-glow-violet)] pb-[env(safe-area-inset-bottom)] md:pb-0 transition-transform duration-150`}
      >
        <div data-grab className="md:hidden flex justify-center pt-2.5 pb-1">
          <span className="h-1 w-10 rounded-full bg-ink-lo/40" />
        </div>
        {title != null && (
          <div className="flex items-center gap-3 px-4 pt-2 pb-3 md:pt-4 border-b border-border/60">
            <div className="min-w-0 flex-1 font-sans text-base font-semibold text-ink-hi truncate">{title}</div>
            <button
              type="button"
              onClick={onClose}
              aria-label={t('common.close')}
              className="focus-vis hidden md:inline-flex size-8 items-center justify-center rounded-sm text-ink-lo hover:text-ink-hi hover:bg-violet/10"
            >
              <X className="size-4" />
            </button>
          </div>
        )}
        <div data-sheet-body className="flex-1 overflow-y-auto overscroll-contain">
          {children}
        </div>
        {footer && <div className="border-t border-border/60 p-3 flex justify-end gap-2">{footer}</div>}
      </div>
    </div>,
    document.body,
  )
}

export type Anchor = { x: number; y: number } | DOMRect

/** Floating menu pinned to a point (right-click) or an element (⋯ button);
 *  flips to stay on screen. Desktop only — phones use a Sheet. */
export function Popover({
  anchor,
  onClose,
  children,
  label,
  width = 264,
  bare = false,
}: {
  anchor: Anchor
  onClose: () => void
  children: ReactNode
  label?: string
  width?: number
  /** No inner padding: the content lays out its own sections. */
  bare?: boolean
}) {
  const root = useRef<HTMLDivElement>(null)
  const ref = useRef<HTMLDivElement>(null)
  const [pos, setPos] = useState<{ left: number; top: number; origin: string } | null>(null)
  useModalDismiss(onClose)
  useInitialFocus(ref)
  useFocusTrap(ref)
  useExitGhost(root, (ghost) => [fadeOut(ghost)])

  useLayoutEffect(() => {
    const el = ref.current
    if (!el) return
    const h = el.offsetHeight
    const vw = window.innerWidth
    const vh = window.innerHeight
    let left: number
    let top: number
    if ('width' in anchor) {
      left = anchor.right - width
      top = anchor.bottom + 6
      if (top + h > vh - 8) top = anchor.top - h - 6
    } else {
      left = anchor.x
      top = anchor.y
      if (top + h > vh - 8) top = anchor.y - h
    }
    left = Math.min(Math.max(8, left), vw - width - 8)
    top = Math.min(Math.max(8, top), vh - h - 8)
    // It grows out of what opened it: the button, or the pointer.
    const [ax, ay] = 'width' in anchor ? [anchor.left + anchor.width / 2, anchor.top + anchor.height / 2] : [anchor.x, anchor.y]
    const ox = Math.min(Math.max(0, ax - left), width)
    const oy = Math.min(Math.max(0, ay - top), h)
    setPos({ left, top, origin: `${Math.round(ox)}px ${Math.round(oy)}px` })
  }, [anchor, width])

  useEffect(() => {
    // The page moving leaves the menu pointing at nothing; the menu scrolling
    // its own items (a long one in a short window) is just reading it. A
    // scroll that ended before the menu opened can still be reported a frame
    // later: the page is where it was, so the menu stays.
    const x = window.scrollX
    const y = window.scrollY
    const close = (e: Event) => {
      if (e.type === 'scroll') {
        if (e.target instanceof Node && ref.current?.contains(e.target)) return
        if (e.target === document && window.scrollX === x && window.scrollY === y) return
      }
      onClose()
    }
    window.addEventListener('resize', close)
    window.addEventListener('scroll', close, { passive: true, capture: true })
    return () => {
      window.removeEventListener('resize', close)
      window.removeEventListener('scroll', close, { capture: true })
    }
  }, [onClose])

  return createPortal(
    <div ref={root} className="fixed inset-0 z-[70]" onClick={onClose} onContextMenu={(e) => { e.preventDefault(); onClose() }}>
      <div
        ref={ref}
        role="menu"
        aria-label={label}
        onClick={(e) => e.stopPropagation()}
        style={{ width, left: pos?.left ?? -9999, top: pos?.top ?? -9999, transformOrigin: pos?.origin }}
        className={`fixed max-h-[70vh] overflow-y-auto bg-page-mid border border-violet/40 rounded-md shadow-[0_12px_40px_rgba(0,0,0,0.6),var(--shadow-glow-violet)] animate-pop-in ${bare ? '' : 'py-1.5'}`}
      >
        {children}
      </div>
    </div>,
    document.body,
  )
}

/** MenuItems under a ⋯ button: a popover on desktop, a sheet on phones. */
export function Menu({ anchor, title, onClose, children }: { anchor: Anchor; title: string; onClose: () => void; children: ReactNode }) {
  return useIsDesktop() ? (
    <Popover anchor={anchor} onClose={onClose} label={title}>
      {children}
    </Popover>
  ) : (
    <Sheet title={title} onClose={onClose}>
      <div className="py-1">{children}</div>
    </Sheet>
  )
}

export function MenuItem({
  icon,
  children,
  onClick,
  danger = false,
  disabled = false,
  hint,
}: {
  icon?: ReactNode
  children: ReactNode
  onClick: () => void
  danger?: boolean
  disabled?: boolean
  hint?: ReactNode
}) {
  return (
    <button
      type="button"
      role="menuitem"
      disabled={disabled}
      onClick={onClick}
      className={`focus-vis w-full flex items-center gap-3 px-4 md:px-3 h-12 md:h-10 text-left text-[15px] md:text-sm transition disabled:opacity-40 ${
        danger ? 'text-crit hover:bg-crit/10' : 'text-ink-hi hover:bg-violet/15 focus-visible:bg-violet/15'
      }`}
    >
      <span className={`shrink-0 [&>svg]:size-[18px] ${danger ? '' : 'text-ink-mid'}`}>{icon}</span>
      <span className="min-w-0 flex-1 truncate">{children}</span>
      {hint && <span className="shrink-0 text-xs text-ink-lo">{hint}</span>}
    </button>
  )
}

export function MenuDivider() {
  return <div className="my-1.5 border-t border-border/60" role="separator" />
}
