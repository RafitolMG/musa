import { useEffect, useRef } from 'react'

/**
 * A LIFO stack of "close" handlers for the Android back button / back gesture.
 *
 * Open overlays (now-playing, drawers) push a close handler while visible; the
 * hardware back then dismisses the top-most overlay before it falls through to
 * route navigation (see BackButtonHandler). This mirrors what users expect from
 * the system back gesture on a native app.
 */
type Handler = () => void

const stack: Handler[] = []

/** Pop and run the top-most back handler. Returns true if one handled it. */
export function runTopBackHandler(): boolean {
  const fn = stack[stack.length - 1]
  if (!fn) return false
  fn()
  return true
}

/** Register `onClose` as the back handler while `active` (e.g. an open overlay).
 *  Auto-unregisters on close/unmount. The place in the stack is taken when the
 *  overlay opens: callers pass inline closures, and re-registering one on every
 *  render would lift an overlay above the menu opened on top of it. */
export function useBackClose(active: boolean, onClose: () => void): void {
  const latest = useRef(onClose)
  useEffect(() => {
    latest.current = onClose
  })
  useEffect(() => {
    if (!active) return
    const handler = () => latest.current()
    stack.push(handler)
    return () => {
      const i = stack.lastIndexOf(handler)
      if (i !== -1) stack.splice(i, 1)
    }
  }, [active])
}

let escInstalled = false

/** Dismiss wiring for a dialog/overlay that is mounted only while open: the
 *  hardware back gesture and Escape both close the top-most overlay only, so a
 *  menu opened over the now-playing view doesn't take the view down with it. */
export function useModalDismiss(onClose: () => void): void {
  useBackClose(true, onClose)
  useEffect(() => {
    if (escInstalled) return
    escInstalled = true
    window.addEventListener('keydown', (e) => {
      if (e.key === 'Escape' && runTopBackHandler()) e.preventDefault()
    })
  }, [])
}
