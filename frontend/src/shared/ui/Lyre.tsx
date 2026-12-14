import { useId } from 'react'

// The lyre's frame: both arms, the crossbar and the base.
const FRAME = [
  'M34 104C14 92 12 60 26 44C34 35 30 22 20 14',
  'M86 104C106 92 108 60 94 44C86 35 90 22 100 14',
  'M29.8 29H90.2',
  'M34 104H86',
]

/** useId() is not safe inside url(#…): keep the word characters. */
function useSvgId() {
  return useId().replace(/[^\w-]/g, '')
}

function Frame({ stroke, width }: { stroke: string; width: number }) {
  return (
    <g fill="none" stroke={stroke} strokeWidth={width} strokeLinecap="round" strokeLinejoin="round">
      {FRAME.map((d) => (
        <path key={d} d={d} />
      ))}
    </g>
  )
}

/** The strings fade from the voice's colour into its lighter ink. */
function StringGradient({ id, y1, y2 }: { id: string; y1: number; y2: number }) {
  return (
    <linearGradient id={id} gradientUnits="userSpaceOnUse" x1="0" y1={y1} x2="0" y2={y2}>
      <stop offset="0" style={{ stopColor: 'var(--color-hot)' }} />
      <stop offset="1" style={{ stopColor: 'var(--color-hot-ink)' }} />
    </linearGradient>
  )
}

/** The logo's lyre for sizes up to 64px: the frame with the logo's
 *  magenta/cyan split and three strings in the user's voice. */
export function LyreMark({ className = '' }: { className?: string }) {
  const id = useSvgId()
  return (
    <svg viewBox="0 0 120 120" aria-hidden className={className}>
      <g transform="translate(2.5 0)">
        <Frame stroke="#ff2975" width={10} />
      </g>
      <g transform="translate(-2.5 0)">
        <Frame stroke="#00f0ff" width={10} />
      </g>
      <Frame stroke="#fdf4ff" width={10} />
      <defs>
        <StringGradient id={`st${id}`} y1={84} y2={40} />
      </defs>
      <g stroke={`url(#st${id})`} strokeWidth={9} strokeLinecap="round">
        <line x1="45" y1="84" x2="45" y2="62" />
        <line x1="60" y1="84" x2="60" y2="46" />
        <line x1="75" y1="84" x2="75" y2="62" />
      </g>
    </svg>
  )
}

const HERO_STRINGS = (
  <>
    <line className="lyre-string" x1="40" y1="90" x2="40" y2="64" />
    <line className="lyre-string" x1="50" y1="90" x2="50" y2="52" />
    <line className="lyre-string" x1="60" y1="90" x2="60" y2="43" />
    <line className="lyre-string" x1="70" y1="90" x2="70" y2="52" />
    <line className="lyre-string" x1="80" y1="90" x2="80" y2="64" />
  </>
)

/** The big lyre above the wordmark on the login screen: a double neon tube
 *  for a frame and five strings that play (see .lyre-hero in index.css). */
export function LyreHero({ className = '' }: { className?: string }) {
  const id = useSvgId()
  const tube = `url(#mk${id})`
  return (
    <svg viewBox="0 0 120 120" aria-hidden className={`lyre-hero ${className}`}>
      <defs>
        <mask id={`mk${id}`} maskUnits="userSpaceOnUse" x="-20" y="-20" width="160" height="160">
          <Frame stroke="#fff" width={13} />
          <Frame stroke="#000" width={9.5} />
          <Frame stroke="#fff" width={6} />
          <Frame stroke="#000" width={2.5} />
        </mask>
        <filter id={`fg${id}`} x="-30%" y="-30%" width="160%" height="160%">
          <feGaussianBlur stdDeviation="2.5" />
        </filter>
        <StringGradient id={`st${id}`} y1={90} y2={40} />
        <filter id={`bl${id}`} x="-50%" y="-50%" width="200%" height="200%">
          <feGaussianBlur stdDeviation="2.2" />
        </filter>
      </defs>
      <g filter={`url(#fg${id})`} opacity="0.55">
        <rect x="-20" y="-20" width="160" height="160" fill="#ff2975" mask={tube} />
      </g>
      <g transform="translate(2 0)">
        <rect x="-20" y="-20" width="160" height="160" fill="#ff2975" mask={tube} />
      </g>
      <g transform="translate(-2 0)">
        <rect x="-20" y="-20" width="160" height="160" fill="#00f0ff" mask={tube} />
      </g>
      <rect x="-20" y="-20" width="160" height="160" fill="#fdf4ff" mask={tube} />
      <g style={{ stroke: 'var(--color-hot)' }} strokeWidth={5.5} strokeLinecap="round" opacity="0.6" filter={`url(#bl${id})`}>
        {HERO_STRINGS}
      </g>
      <g stroke={`url(#st${id})`} strokeWidth={5.5} strokeLinecap="round">
        {HERO_STRINGS}
      </g>
    </svg>
  )
}

// x, y, width, height of the 16x16 lyre's frame, one rect per run of pixels.
const PIXEL_FRAME = [
  [1, 2, 2, 1],
  [13, 2, 2, 1],
  [3, 3, 1, 1],
  [12, 3, 1, 1],
  [3, 4, 10, 1],
  [3, 5, 1, 1],
  [12, 5, 1, 1],
  [2, 6, 1, 5],
  [13, 6, 1, 5],
  [3, 11, 1, 1],
  [12, 11, 1, 1],
  [4, 12, 8, 1],
]

/** The lyre drawn on a 16x16 grid. Keep it at 16px or a whole multiple so
 *  every square lands on a pixel. */
export function PixelLyre({ className = '' }: { className?: string }) {
  const id = useSvgId()
  const fill = `url(#px${id})`
  return (
    <svg viewBox="0 0 16 16" shapeRendering="crispEdges" aria-hidden className={className}>
      <defs>
        <linearGradient id={`px${id}`} x1="0" y1="1" x2="0" y2="0">
          <stop offset="0" style={{ stopColor: 'var(--color-hot)' }} />
          <stop offset="1" style={{ stopColor: 'var(--color-hot-ink)' }} />
        </linearGradient>
      </defs>
      {PIXEL_FRAME.map(([x, y, width, height]) => (
        <rect key={`${x}/${y}`} x={x} y={y} width={width} height={height} fill="#fdf4ff" />
      ))}
      <g>
        <rect className="lyre-string" x="5" y="8" width="1" height="3" fill={fill} />
        <rect className="lyre-string" x="7" y="6" width="2" height="5" fill={fill} />
        <rect className="lyre-string" x="10" y="8" width="1" height="3" fill={fill} />
      </g>
    </svg>
  )
}
