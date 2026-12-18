import { useEffect, useRef } from 'react'
import { thumbnailFallback } from '@/shared/lib/thumbnail'

/** The canvas the glow is painted in, stretched over the whole sheet. */
const W = 64
const H = 96
/** Cells across the smallest copy: what is left of the picture. */
const CELLS = 5

/** The cover blurred behind "Now playing". Blurred once, by shrinking it to a
 *  few cells and growing it back in steps: a CSS blur this wide is worked out
 *  again on every frame the sheet moves, too much for a phone. */
export function CoverGlow({ src, original }: { src: string; original: string | null }) {
  const ref = useRef<HTMLCanvasElement>(null)
  useEffect(() => {
    const img = new Image()
    img.referrerPolicy = 'no-referrer'
    img.onerror = () => thumbnailFallback({ currentTarget: img }, original)
    img.onload = () => {
      const before = img.src
      thumbnailFallback({ currentTarget: img }, original)
      // Not the placeholder: the original is on its way.
      if (img.src !== before) return
      const ctx = ref.current?.getContext('2d')
      if (ctx) paint(ctx, img)
    }
    img.src = src
    return () => {
      img.onload = img.onerror = null
    }
  }, [src, original])
  return (
    <div className="now-playing-bg" aria-hidden>
      <canvas ref={ref} width={W} height={H} />
    </div>
  )
}

function paint(out: CanvasRenderingContext2D, img: HTMLImageElement) {
  // object-fit: cover
  const k = Math.max(W / img.naturalWidth, H / img.naturalHeight)
  const sw = W / k
  const sh = H / k
  let from: CanvasImageSource = img
  let box = [(img.naturalWidth - sw) / 2, (img.naturalHeight - sh) / 2, sw, sh]
  const step = (w: number, h: number) => {
    const c = document.createElement('canvas')
    c.width = w
    c.height = h
    const ctx = c.getContext('2d')
    if (!ctx) return
    ctx.imageSmoothingQuality = 'high'
    ctx.drawImage(from, box[0], box[1], box[2], box[3], 0, 0, w, h)
    from = c
    box = [0, 0, w, h]
  }
  // Halves on the way down, so that every pixel counts; doubles on the way up.
  const sizes: number[] = []
  for (let w = CELLS; w < W; w *= 2) sizes.push(w)
  const tall = (w: number) => Math.round((w * H) / W)
  step(W, H)
  for (const w of [...sizes].reverse()) step(w, tall(w))
  for (const w of sizes.slice(1)) step(w, tall(w))
  out.imageSmoothingQuality = 'high'
  out.drawImage(from, 0, 0, W, H)
}
