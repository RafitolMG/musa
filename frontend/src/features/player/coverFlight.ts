/**
 * Opening and closing "Now playing": the sheet slides up over the page while
 * the cover flies from the player bar to its place in the sheet, and back
 * when it closes. The cover in flight is a copy laid over the sheet's own
 * (which hides meanwhile), so the sheet can move under it. It keeps the big
 * cover's box and only moves and scales: first and last rects, then
 * translate + scale towards none (FLIP). With reduced motion the sheet only
 * fades.
 */

const SLOW = 320
const MID = 200
const FAST = 120
const EASE = 'cubic-bezier(0.2, 0.8, 0.2, 1)'

/** The bar's cover, marked in PlayerBar. */
const barCover = () => document.querySelector<HTMLElement>('.np-bar-cover')

export const reducedMotion = () =>
  typeof window.matchMedia === 'function' && window.matchMedia('(prefers-reduced-motion: reduce)').matches

/** The transform that puts the box `to` over `from`. */
function flip(from: DOMRect, to: DOMRect): string {
  const dx = from.left - to.left
  const dy = from.top - to.top
  return `translate(${dx}px, ${dy}px) scale(${from.width / to.width}, ${from.height / to.height})`
}

const loaded = (img: HTMLImageElement | null | undefined) => !!img && img.complete && img.naturalWidth > 0

/** The picture `img` shows, drawn. A cloned <img> loads again, and even out of
 *  the cache the flight could start with an empty cover. */
function still(img: HTMLImageElement, side: number): HTMLCanvasElement {
  const k = Math.min(1, side / Math.min(img.naturalWidth, img.naturalHeight))
  const c = document.createElement('canvas')
  c.className = img.className
  c.width = Math.round(img.naturalWidth * k)
  c.height = Math.round(img.naturalHeight * k)
  const ctx = c.getContext('2d')
  if (ctx) {
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(img, 0, 0, c.width, c.height)
  }
  return c
}

/** A fixed copy of `layers`, stacked, in the box `at`. */
function ghost(at: DOMRect, layers: HTMLElement[]): HTMLElement {
  const g = document.createElement('div')
  g.className = 'np-ghost'
  g.setAttribute('aria-hidden', 'true')
  g.style.cssText = `left:${at.left}px;top:${at.top}px;width:${at.width}px;height:${at.height}px`
  layers.forEach((el, i) => {
    const c = el.cloneNode(true) as HTMLElement
    c.classList.remove('np-bar-cover')
    c.style.cssText = 'position:absolute;inset:0;width:auto;height:auto;margin:0;visibility:visible;box-shadow:none'
    // Until its picture loads, an upper layer lets the one below show.
    if (i > 0) c.style.background = 'transparent'
    const shown = el.querySelectorAll('img')
    c.querySelectorAll('img').forEach((img, n) => {
      if (loaded(shown[n])) img.replaceWith(still(shown[n], at.width * window.devicePixelRatio))
      else img.loading = 'eager'
    })
    g.append(c)
  })
  document.body.append(g)
  return g
}

/** Runs `fn` once, when the animation ends or a little after it should
 *  have (a hidden tab draws no frames). */
function whenDone(a: Animation, ms: number, fn: () => void): () => void {
  let done = false
  const once = () => {
    if (done) return
    done = true
    window.clearTimeout(timer)
    fn()
  }
  const timer = window.setTimeout(once, ms + 150)
  a.finished.then(once, once)
  return once
}

const visible = (r: DOMRect) => r.width > 0 && r.height > 0

/** The sheet comes up and the bar's cover flies into `art`. Returns what
 *  undoes it at once, for an unmount halfway. */
export function openNowPlaying(sheet: HTMLElement, art: HTMLElement | null): () => void {
  if (reducedMotion()) {
    const fade = sheet.animate([{ opacity: 0 }, { opacity: 1 }], { duration: MID, easing: 'linear' })
    return () => fade.cancel()
  }
  // Measured before the sheet moves away.
  const bar = barCover()
  const from = bar?.getBoundingClientRect()
  const to = art?.getBoundingClientRect()
  const sheetAnims = [
    sheet.animate([{ transform: 'translateY(100%)' }, { transform: 'none' }], { duration: SLOW, easing: EASE }),
    sheet.animate([{ opacity: 0 }, { opacity: 1 }], { duration: MID, easing: 'linear' }),
  ]
  const stopSheet = () => sheetAnims.forEach((x) => x.cancel())
  if (!bar || !art || !from || !to || !visible(from) || !visible(to)) return stopSheet
  // The bar's picture is loaded already. The big one goes over it, unless
  // it's the same.
  const small = bar.querySelector('img')
  const same = loaded(small) && small!.src === art.querySelector('img')?.src
  const g = ghost(to, same ? [bar] : [bar, art])
  art.style.visibility = 'hidden'
  bar.style.visibility = 'hidden'
  const show = () => {
    art.style.visibility = ''
    bar.style.visibility = ''
  }
  const a = g.animate([{ transform: flip(from, to) }, { transform: 'none' }], { duration: SLOW, easing: EASE })
  const land = whenDone(a, SLOW, () => {
    show()
    // Into the sheet's own cover, which may be sharper.
    const out = g.animate([{ opacity: 1 }, { opacity: 0 }], { duration: FAST, easing: 'linear' })
    out.finished.then(
      () => g.remove(),
      () => g.remove(),
    )
  })
  return () => {
    stopSheet()
    a.cancel()
    land()
    g.remove()
  }
}

/** The sheet goes down and its cover flies back into the bar. Resolves when
 *  it's over; the sheet is left hidden until then unmounted. */
export function closeNowPlaying(sheet: HTMLElement, art: HTMLElement | null): Promise<void> {
  return new Promise((resolve) => {
    const keep = { fill: 'forwards' } as const
    if (reducedMotion()) {
      const a = sheet.animate([{ opacity: 1 }, { opacity: 0 }], { duration: FAST, easing: 'linear', ...keep })
      whenDone(a, FAST, resolve)
      return
    }
    const slide = sheet.animate([{ transform: 'none' }, { transform: 'translateY(100%)' }], {
      duration: SLOW,
      easing: EASE,
      ...keep,
    })
    sheet.animate([{ opacity: 1 }, { opacity: 0 }], { duration: FAST, easing: 'linear', ...keep })
    const bar = barCover()
    const from = art?.getBoundingClientRect()
    const to = bar?.getBoundingClientRect()
    if (!bar || !art || !from || !to || !visible(from) || !visible(to)) {
      whenDone(slide, SLOW, resolve)
      return
    }
    const g = ghost(from, [art])
    art.style.visibility = 'hidden'
    bar.style.visibility = 'hidden'
    const a = g.animate([{ transform: 'none' }, { transform: flip(to, from) }], { duration: SLOW, easing: EASE, ...keep })
    whenDone(a, SLOW, () => {
      bar.style.visibility = ''
      resolve()
      g.remove()
    })
  })
}
