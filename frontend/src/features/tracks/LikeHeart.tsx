import { useState } from 'react'
import { Heart } from 'lucide-react'

/** The last tap on a ♥ and which way it went, counted so each one animates
 *  anew. */
export type LikeTap = { n: number; on: boolean } | null

export function useLikeTap() {
  const [tap, setTap] = useState<LikeTap>(null)
  const mark = (on: boolean) => setTap((t) => ({ n: (t?.n ?? 0) + 1, on }))
  return [tap, mark] as const
}

/** The heart inside a ♥ button (a `relative` one). Liked with a tap, it
 *  lights up like a neon tube and lets a ring go, in the voice; unliked, it
 *  only goes out. Waits for `liked` to follow the tap, which comes a moment
 *  later. */
export function LikeHeart({ liked, tap, className }: { liked: boolean; tap: LikeTap; className: string }) {
  const fx = tap && tap.on === liked ? (liked ? 'like-on' : 'like-off') : ''
  return (
    <>
      {fx === 'like-on' && <span key={tap!.n} className="like-ring" aria-hidden />}
      <Heart key={tap?.n ?? 0} className={`${className} ${liked ? 'fill-current' : ''} ${fx}`} />
    </>
  )
}
