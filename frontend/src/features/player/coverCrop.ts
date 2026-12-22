/**
 * Side of the centred square to keep from a cover. YouTube frames are 16:9, or
 * 4:3 (hqdefault, sddefault) with the 16:9 picture between black bars, so only
 * that middle band counts, as `.cover-zoom` does in the app.
 */
export function squareSide(width: number, height: number): number {
  const side = Math.min(width, height)
  const fourThree = Math.abs(width * 3 - height * 4) <= width / 40
  return fourThree ? Math.min(side, Math.round((width * 9) / 16)) : side
}

/** A cover its URL says is square: YouTube Music's, sized `=wN-hN` with both
 *  the same, or `=sN`. A YouTube frame (i.ytimg.com) isn't. */
export function isSquareCover(url: string): boolean {
  if (!/^https:\/\/[^/]*\.googleusercontent\.com\//.test(url)) return false
  const m = /=w(\d+)-h(\d+)/.exec(url)
  return m ? m[1] === m[2] : /=s\d+(?:-|$)/.test(url)
}
