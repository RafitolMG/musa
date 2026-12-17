import { useState } from 'react'

/** How many times the song has changed since the first one this saw: 0 until
 *  then, so a mount or a restored session animate nothing. By video, so a
 *  preview landing in the catalog isn't a new song. */
export function useSongChange(videoId: string | null | undefined): number {
  const [seen, setSeen] = useState({ id: videoId, n: 0 })
  if (seen.id === videoId) return seen.n
  const n = seen.id && videoId ? seen.n + 1 : seen.n
  setSeen({ id: videoId, n })
  return n
}

/** The cyan and magenta copies that meet over a new song's cover, in a
 *  positioned box the cover's size. `n` from useSongChange. */
export function CoverSplit({ n, big = false }: { n: number; big?: boolean }) {
  if (!n) return null
  return (
    <span key={n} className={`cover-split ${big ? 'is-big' : ''}`} aria-hidden>
      <span />
      <span />
    </span>
  )
}
