import { useEffect, type RefObject } from 'react'
import { ApiError, api } from '@/shared/api/client'

/**
 * Warm-ups for previews (songs not downloaded yet, streamed via /api/preview).
 *
 * Nearly all of a preview's start-up time is the server resolving its YouTube
 * URL (~5 s); after that it starts in a few hundred ms. So the server is asked
 * to resolve the likely ones before they're played: what comes next in the
 * queue, the first rows of a list on screen, a row the pointer rests on.
 *
 * Calls made close together go out as one request, priority ids first, and an
 * id is sent at most once an hour: the server keeps it resolved for hours.
 */

const MAX_PER_REQUEST = 20
const DELAY_MS = 150
const PRIORITY_DELAY_MS = 20
const REMEMBER_MS = 60 * 60_000

/** id → when it was sent (or loaded by the player). */
const sent = new Map<string, number>()
/** id → priority, in the order asked for. */
const pending = new Map<string, boolean>()
let timer: ReturnType<typeof setTimeout> | undefined
let timerDue = 0
// A backend without the endpoint: stop asking for this session.
let unsupported = false

function isKnown(id: string, now: number): boolean {
  const at = sent.get(id)
  return at !== undefined && now - at < REMEMBER_MS
}

function schedule(delay: number) {
  const due = Date.now() + delay
  if (timer !== undefined && timerDue <= due) return
  clearTimeout(timer)
  timerDue = due
  timer = setTimeout(flush, delay)
}

function flush() {
  timer = undefined
  if (!navigator.onLine) {
    // Not marked as sent: a later trigger asks again once back online.
    pending.clear()
    return
  }
  const now = Date.now()
  // Stable sort: priority first, call order kept within each group.
  const batch = [...pending]
    .sort((a, b) => Number(b[1]) - Number(a[1]))
    .slice(0, MAX_PER_REQUEST)
    .map(([id]) => id)
  for (const id of batch) {
    pending.delete(id)
    sent.set(id, now)
  }
  if (pending.size) schedule(DELAY_MS)
  if (sent.size > 2000) {
    for (const [id, at] of sent) if (now - at >= REMEMBER_MS) sent.delete(id)
  }
  api.warmPreviews(batch).catch((e: unknown) => {
    if (e instanceof ApiError && (e.status === 404 || e.status === 405)) {
      unsupported = true
      return
    }
    // A network error or a 5xx may pass: let a later trigger ask again.
    if (e instanceof ApiError && e.status < 500) return
    for (const id of batch) if (sent.get(id) === now) sent.delete(id)
  })
}

/** Ask the server to resolve these previews ahead of a play. Most wanted first;
 *  `priority` ones (the queue, a row about to be tapped) go out at once and
 *  ahead of the rest. Never throws; does nothing offline. */
export function warmPreviews(ids: readonly string[], opts: { priority?: boolean } = {}): void {
  if (unsupported || !navigator.onLine) return
  const priority = !!opts.priority
  const now = Date.now()
  let added = false
  for (const id of ids) {
    if (!id || isKnown(id, now)) continue
    const was = pending.get(id)
    if (was === undefined || (priority && !was)) {
      pending.set(id, priority)
      added = true
    }
  }
  if (added) schedule(priority ? PRIORITY_DELAY_MS : DELAY_MS)
}

/** The player is loading this preview itself, which resolves it on the server
 *  all the same: no warm-up for it. */
export function notePreviewLoading(id: string): void {
  sent.set(id, Date.now())
  pending.delete(id)
}

// ── rows and cards ───────────────────────────────────────────────────────────

// Only the first few previews of a list warm themselves when shown, and only
// once they have stayed on screen a moment: search results replaced while the
// query is still being typed, or a list scrolled straight past, don't count.
const LIST_HEAD = 5
const LIST_DWELL_MS = 400
const HOVER_MS = 150
const TOUCH_HOLD_MS = 100
const MARK = 'data-preview-warm'

const watched = new Map<Element, { id: string; timer?: ReturnType<typeof setTimeout> }>()
let io: IntersectionObserver | undefined

function watch(el: Element, id: string) {
  io ??= new IntersectionObserver(
    (entries) => {
      for (const e of entries) {
        const w = watched.get(e.target)
        if (!w) continue
        clearTimeout(w.timer)
        w.timer = e.isIntersecting
          ? setTimeout(() => {
              unwatch(e.target)
              warmPreviews([w.id])
            }, LIST_DWELL_MS)
          : undefined
      }
    },
    // A screen's height ahead, so the rows just below are ready when reached.
    { rootMargin: '100% 0px' },
  )
  watched.set(el, { id })
  io.observe(el)
}

function unwatch(el: Element) {
  clearTimeout(watched.get(el)?.timer)
  watched.delete(el)
  io?.unobserve(el)
}

/** One of the first LIST_HEAD previews among its siblings. */
function leadsList(el: Element): boolean {
  let n = 0
  for (let s = el.previousElementSibling; s; s = s.previousElementSibling) {
    if (s.hasAttribute(MARK) && ++n >= LIST_HEAD) return false
  }
  return true
}

/**
 * For a row or card that previews `videoId` when tapped. Warms it when it is
 * one of the first previews of its list and comes on screen, and right away
 * when the pointer rests on it, it gets focus or is pressed. Plain DOM
 * listeners: nothing here re-renders the row. An empty id warms nothing (the
 * song is in the catalog by now).
 */
export function usePreviewWarm(ref: RefObject<HTMLElement | null>, videoId: string): void {
  useEffect(() => {
    const el = ref.current
    if (!el) return
    el.setAttribute(MARK, '')
    if (leadsList(el)) watch(el, videoId)

    let wait: ReturnType<typeof setTimeout> | undefined
    const now = () => warmPreviews([videoId], { priority: true })
    const later = (ms: number) => {
      clearTimeout(wait)
      wait = setTimeout(now, ms)
    }
    const cancel = () => clearTimeout(wait)
    // A mouse sweeping across on its way elsewhere doesn't count.
    const enter = (e: PointerEvent) => {
      if (e.pointerType !== 'touch') later(HOVER_MS)
    }
    // A touch may be the start of a scroll (pointercancel follows) or a quick
    // tap that loads the preview anyway: only one held still counts, so
    // swiping through a list doesn't warm every row it starts on.
    const down = (e: PointerEvent) => (e.pointerType === 'touch' ? later(TOUCH_HOLD_MS) : now())

    el.addEventListener('pointerenter', enter)
    el.addEventListener('pointerleave', cancel)
    el.addEventListener('pointerdown', down)
    el.addEventListener('pointerup', cancel)
    el.addEventListener('pointercancel', cancel)
    el.addEventListener('focusin', now)
    return () => {
      cancel()
      unwatch(el)
      el.removeEventListener('pointerenter', enter)
      el.removeEventListener('pointerleave', cancel)
      el.removeEventListener('pointerdown', down)
      el.removeEventListener('pointerup', cancel)
      el.removeEventListener('pointercancel', cancel)
      el.removeEventListener('focusin', now)
    }
  }, [ref, videoId])
}
