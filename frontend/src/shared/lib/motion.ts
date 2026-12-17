/** The motion tokens of index.css (--motion-*), for what is animated from
 *  script: page changes, overlays on their way out, rows coming in. Read once
 *  from the stylesheet so the two can't drift apart. */
type Tokens = { fast: number; mid: number; slow: number; ease: string }

let tokens: Tokens | null = null

export function motion(): Tokens {
  if (tokens) return tokens
  const css = typeof document !== 'undefined' ? getComputedStyle(document.documentElement) : null
  const ms = (name: string, fallback: number) => {
    const v = parseFloat(css?.getPropertyValue(name) ?? '')
    return Number.isFinite(v) ? v : fallback
  }
  const read = {
    fast: ms('--motion-fast', 120),
    mid: ms('--motion-mid', 200),
    slow: ms('--motion-slow', 320),
    ease: css?.getPropertyValue('--motion-ease').trim() || 'cubic-bezier(0.2, 0.8, 0.2, 1)',
  }
  // Before the stylesheet is in (dev server) the fallbacks stand in; only keep
  // what came from it.
  if (css?.getPropertyValue('--motion-mid')) tokens = read
  return read
}

const reduceMq =
  typeof window !== 'undefined' && typeof window.matchMedia === 'function'
    ? window.matchMedia('(prefers-reduced-motion: reduce)')
    : null

/** With reduced motion there are only fades, and nothing loops. */
export function reducedMotion(): boolean {
  return reduceMq?.matches ?? false
}

/** Whether `el` is at least partly on screen. */
export function onScreen(el: Element): boolean {
  const r = el.getBoundingClientRect()
  return r.bottom > 0 && r.top < window.innerHeight && r.width > 0
}
