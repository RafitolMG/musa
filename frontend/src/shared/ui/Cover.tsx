import { memo, useState, type SyntheticEvent } from 'react'
import {
  collageTileSource,
  coverSource,
  frameMissing,
  isSavedFile,
  letterboxed,
  sharpCards,
  shownCover,
  type CoverSize,
} from '@/shared/lib/coverSource'
import { listThumbnail } from '@/shared/lib/thumbnail'
import { onMeteredConnection } from '@/shared/lib/network'

// A dead thumbnail leaves the cover's own background instead of a broken-image icon.
const hideBroken = (e: SyntheticEvent<HTMLImageElement>) => {
  e.currentTarget.style.visibility = 'hidden'
}

const cardsSharp = () => sharpCards(window.devicePixelRatio || 1, onMeteredConnection())

/** The picture for a square cover slot (see coverSource), and the way back to
 *  hqdefault when its maxres frame is missing: a 404 (`fallBack` on error) or
 *  the 120×90 grey placeholder YouTube sends as a 200 (`onLoad`). The zoom
 *  comes with whichever picture is showing, and with a saved cover that turns
 *  out to be a letterboxed frame. */
export function useCoverSource(url: string | null | undefined, size: CoverSize) {
  const picked = coverSource(url, size, size === 'md' && cardsSharp())
  const [missing, setMissing] = useState<string>()
  const [boxed, setBoxed] = useState<string>()
  const shown = shownCover(picked, missing)
  // false when there's nothing left to go back to.
  const fallBack = () => {
    if (shown !== picked || !picked.fallback) return false
    setMissing(picked.src)
    return true
  }
  const onLoad = (e: SyntheticEvent<HTMLImageElement>) => {
    const img = e.currentTarget
    if (frameMissing(img)) fallBack()
    else if (isSavedFile(shown.src) && letterboxed(img.naturalWidth, img.naturalHeight)) setBoxed(shown.src)
  }
  return { src: shown.src, zoom: shown.zoom || (!!shown.src && boxed === shown.src), onLoad, fallBack }
}

export const Cover = memo(function Cover({
  src,
  size = 'md',
  shape = 'square',
  className = '',
  alt = '',
  eager = false,
}: {
  src: string | null | undefined
  /** sm ≤ 56px rows · md cards · lg headers */
  size?: CoverSize
  shape?: 'square' | 'round' | 'video'
  className?: string
  alt?: string
  eager?: boolean
}) {
  const square = useCoverSource(shape === 'video' ? null : src, size)
  const { src: url, zoom } = shape === 'video' ? { src: listThumbnail(src), zoom: false } : square
  const radius = shape === 'round' ? 'rounded-full' : size === 'sm' ? 'rounded-xs' : 'rounded-sm'
  const aspect = shape === 'video' ? 'aspect-video' : 'aspect-square'
  return (
    <div className={`cover relative ${aspect} overflow-hidden ${radius} bg-page-mid ${className}`}>
      {url ? (
        <img
          key={url}
          src={url}
          alt={alt}
          className={`absolute inset-0 size-full object-cover ${zoom ? 'cover-zoom' : ''}`}
          loading={eager ? 'eager' : 'lazy'}
          decoding="async"
          referrerPolicy="no-referrer"
          draggable={false}
          onLoad={square.onLoad}
          onError={(e) => {
            if (!square.fallBack()) hideBroken(e)
          }}
        />
      ) : (
        <div className="absolute inset-0 cover-placeholder" />
      )}
    </div>
  )
})

/** 2×2 collage for mixes and playlists without their own art. */
export function CoverCollage({
  urls,
  className = '',
  size = 'md',
}: {
  urls: (string | null | undefined)[]
  className?: string
  size?: CoverSize
}) {
  const list = urls.filter(Boolean)
  if (list.length < 4) return <Cover src={list[0]} size={size} className={className} />
  const sharp = size === 'md' && cardsSharp()
  return (
    <div className={`relative aspect-square overflow-hidden rounded-sm grid grid-cols-2 grid-rows-2 bg-page-mid ${className}`}>
      {list.slice(0, 4).map((u, i) => {
        const tile = collageTileSource(u, size, sharp)
        // Each tile clips its own zoom, or it would spill over its neighbours.
        return (
          <div key={`${i}-${u}`} className="relative overflow-hidden">
            <img
              src={tile.src}
              alt=""
              className={`absolute inset-0 size-full object-cover ${tile.zoom ? 'cover-zoom' : ''}`}
              loading="lazy"
              decoding="async"
              referrerPolicy="no-referrer"
              draggable={false}
              onError={hideBroken}
            />
          </div>
        )
      })}
    </div>
  )
}
