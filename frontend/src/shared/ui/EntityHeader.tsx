import type { ReactNode } from 'react'
import type { CatalogAccent } from '@/shared/api/types'

// Tints of the page's own colour: 'hot' is magenta whatever the voice, 'voice'
// follows it (liked songs, whose tile and hearts are in the voice).
const TINT: Record<CatalogAccent | 'voice', string> = {
  hot: 'from-magenta/35',
  cool: 'from-cool/25',
  violet: 'from-violet/40',
  voice: 'from-hot/35',
}

/** Header shared by every collection page — album, playlist, artist, mix,
 *  radio, genre: art, kicker, big title, a meta line, then the action row. */
export function EntityHeader({
  art,
  kicker,
  title,
  meta,
  description,
  actions,
  accent = 'violet',
  round = false,
}: {
  art: ReactNode
  kicker?: ReactNode
  title: ReactNode
  meta?: ReactNode[]
  description?: ReactNode
  actions?: ReactNode
  accent?: CatalogAccent | 'voice'
  round?: boolean
}) {
  const parts = (meta ?? []).filter((m) => m != null && m !== false && m !== '')
  return (
    <header className="relative mb-6 -mx-4 md:-mx-8 xl:-mx-11 -mt-2 md:-mt-8 px-4 md:px-8 xl:px-11 pt-4 md:pt-10 pb-5">
      <div className={`pointer-events-none absolute inset-0 bg-gradient-to-b ${TINT[accent]} via-transparent to-transparent`} aria-hidden />
      <div className="relative flex flex-col items-center gap-5 text-center md:flex-row md:items-end md:text-left">
        <div className={`w-48 shrink-0 sm:w-52 md:w-56 ${round ? 'rounded-full' : 'rounded-md'} shadow-[0_18px_50px_rgba(0,0,0,0.55)]`}>{art}</div>
        <div className="min-w-0 flex-1">
          {kicker && <div className="page-kicker mb-1">{kicker}</div>}
          <h1 className="page-title text-[2rem] sm:text-5xl lg:text-6xl break-words line-clamp-3">{title}</h1>
          {description && <p className="mt-2 text-sm text-ink-mid line-clamp-2">{description}</p>}
          {parts.length > 0 && (
            <div className="mt-2 flex flex-wrap items-center justify-center gap-x-1.5 text-sm text-ink-mid md:justify-start">
              {parts.map((p, i) => (
                <span key={i} className="inline-flex items-center gap-1.5">
                  {i > 0 && <span className="text-ink-lo" aria-hidden>·</span>}
                  {p}
                </span>
              ))}
            </div>
          )}
        </div>
      </div>
      {actions && <div className="relative mt-5 flex flex-wrap items-center justify-center gap-2 md:justify-start">{actions}</div>}
    </header>
  )
}

/** Total length of a list of tracks: "47 min" / "1 h 12 min". */
export function totalDuration(secs: (number | null | undefined)[]): { h: number; m: number } | null {
  const total = secs.reduce<number>((a, s) => a + (s ?? 0), 0)
  if (total <= 0) return null
  return { h: Math.floor(total / 3600), m: Math.round((total % 3600) / 60) }
}
