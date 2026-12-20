import { memo, type ReactNode } from 'react'
import { Link } from 'react-router-dom'
import { Pause, Play } from 'lucide-react'

/** Cover-first card for shelves and grids: albums, playlists, mixes, artists,
 *  tracks. The whole card navigates (`to`) or acts (`onOpen`); the play button
 *  floating on the art starts playback without navigating. */
export const MediaCard = memo(function MediaCard({
  art,
  title,
  subtitle,
  to,
  onOpen,
  onPlay,
  playing = false,
  playLabel,
  badge,
  round = false,
  inGrid = false,
  wide = false,
  linkState,
  corner,
  onContextMenu,
}: {
  art: ReactNode
  title: ReactNode
  subtitle?: ReactNode
  to?: string
  onOpen?: () => void
  onPlay?: () => void
  playing?: boolean
  playLabel?: string
  badge?: ReactNode
  round?: boolean
  /** Grids size the card by their column; shelves give it a fixed width. */
  inGrid?: boolean
  /** A 16:9 picture (a video) instead of a square one: a wider card. */
  wide?: boolean
  /** Navigation state for `to`. */
  linkState?: unknown
  /** A control over the art's top-left corner, outside the link (a button
   *  can't go inside one), that lifts with the card. */
  corner?: ReactNode
  onContextMenu?: (e: React.MouseEvent) => void
}) {
  const body = (
    <>
      <div className={`relative ${round ? 'rounded-full' : 'rounded-sm'} shadow-[0_8px_24px_rgba(0,0,0,0.45)]`}>
        {art}
        {badge && <div className="absolute left-1.5 top-1.5">{badge}</div>}
      </div>
      <div className={`mt-2 min-w-0 ${round ? 'text-center' : ''}`}>
        <div className="truncate font-sans text-sm font-semibold text-ink-hi">{title}</div>
        {subtitle && <div className="mt-0.5 truncate text-[13px] text-ink-lo">{subtitle}</div>}
      </div>
    </>
  )
  // Hover and keyboard focus: .media-card in index.css.
  const cls = 'media-card block rounded-md p-2 -m-2'
  // The fixed shelf width goes on the wrapper: on the inner element a width
  // utility would beat it and the card would take the artwork's own size.
  return (
    <div className={`group/card media-card-wrap relative ${inGrid ? '' : `media-card-w ${wide ? 'is-wide' : ''}`}`} onContextMenu={onContextMenu}>
      {to ? (
        <Link to={to} state={linkState} className={cls} draggable={false}>
          {body}
        </Link>
      ) : (
        <button type="button" onClick={onOpen} className={`${cls} w-[calc(100%+1rem)] text-left`}>
          {body}
        </button>
      )}
      {onPlay && (
        // Sits over the square art but outside the link: a button inside an
        // <a> is invalid and would swallow the navigation.
        <div className="pointer-events-none absolute inset-x-0 top-0 aspect-square">
          <button
            type="button"
            onClick={(e) => {
              e.preventDefault()
              e.stopPropagation()
              onPlay()
            }}
            aria-label={playLabel}
            title={playLabel}
            className={`play-fab card-play focus-vis pointer-events-auto absolute bottom-2 right-2 size-11 rounded-full inline-flex items-center justify-center text-page ${
              playing ? 'card-play-on' : ''
            }`}
          >
            {playing ? <Pause className="size-5 fill-current" /> : <Play className="size-5 fill-current translate-x-[1px]" />}
          </button>
        </div>
      )}
      {corner}
    </div>
  )
})

/** Responsive grid for MediaCards (library, search albums, artist albums). */
export function CardGrid({ children }: { children: ReactNode }) {
  return (
    <div className="grid grid-cols-2 gap-x-3 gap-y-5 min-[520px]:grid-cols-3 md:grid-cols-4 lg:grid-cols-5 xl:grid-cols-6">
      {children}
    </div>
  )
}
