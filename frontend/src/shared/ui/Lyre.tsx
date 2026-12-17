import { useId } from 'react'

// The lyre's frame, as scripts/icons.py draws it: both arms, meeting at the
// bottom of the bowl, and the crossbar.
const FRAME = [
  'M22 13C31 19 36 30 32 42C28 54 16 63 18 80C20 97 41 105 60 105',
  'M98 13C89 19 84 30 88 42C92 54 104 63 102 80C100 97 79 105 60 105',
  'M24 30H96',
]

/** useId() is not safe inside url(#…): keep the word characters. */
function useSvgId() {
  return useId().replace(/[^\w-]/g, '')
}

function Frame({ stroke, width, dx = 0 }: { stroke: string; width: number; dx?: number }) {
  return (
    <g
      transform={dx ? `translate(${dx} 0)` : undefined}
      fill="none"
      stroke={stroke}
      strokeWidth={width}
      strokeLinecap="round"
      strokeLinejoin="round"
    >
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

/** The logo's lyre for sizes up to 64px: a white frame cut in cyan and
 *  magenta like the wordmark, and three strings from the crossbar into the
 *  bowl, in the user's voice. */
export function LyreMark({ className = '' }: { className?: string }) {
  return (
    <svg viewBox="0 0 120 120" aria-hidden className={className}>
      <Frame stroke="#00f0ff" width={11} dx={-4} />
      <Frame stroke="#ff2975" width={11} dx={4} />
      <g style={{ stroke: 'var(--color-hot)' }} strokeWidth={8.5} strokeLinecap="round">
        <line x1="46" y1="30" x2="46" y2="103.5" />
        <line x1="60" y1="30" x2="60" y2="105" />
        <line x1="74" y1="30" x2="74" y2="103.5" />
      </g>
      <Frame stroke="#fdf4ff" width={11} />
    </svg>
  )
}

const HERO_STRINGS = (
  <>
    <line className="lyre-string" x1="45" y1="94" x2="45" y2="40" />
    <line className="lyre-string" x1="52.5" y1="95.5" x2="52.5" y2="40" />
    <line className="lyre-string" x1="60" y1="96" x2="60" y2="40" />
    <line className="lyre-string" x1="67.5" y1="95.5" x2="67.5" y2="40" />
    <line className="lyre-string" x1="75" y1="94" x2="75" y2="40" />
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
        <StringGradient id={`st${id}`} y1={96} y2={40} />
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

// x, y, width, height of the 16x16 lyre's frame, one rect per run of pixels
// (PIXEL_FRAME in scripts/icons.py).
const PIXEL_FRAME = [
  [2, 2, 1, 1],
  [13, 2, 1, 1],
  [3, 3, 1, 1],
  [12, 3, 1, 1],
  [1, 4, 14, 1],
  [3, 5, 1, 2],
  [12, 5, 1, 2],
  [2, 7, 1, 5],
  [13, 7, 1, 5],
  [3, 12, 1, 1],
  [12, 12, 1, 1],
  [4, 13, 2, 1],
  [10, 13, 2, 1],
  [6, 14, 4, 1],
]

/** The lyre drawn on a 16x16 grid. Keep it at 16px or a whole multiple so
 *  every square lands on a pixel. */
export function PixelLyre({ className = '' }: { className?: string }) {
  return (
    <svg viewBox="0 0 16 16" shapeRendering="crispEdges" aria-hidden className={className}>
      {PIXEL_FRAME.map(([x, y, width, height]) => (
        <rect key={`${x}/${y}`} x={x} y={y} width={width} height={height} fill="#fdf4ff" />
      ))}
      <g style={{ fill: 'var(--color-hot)' }}>
        <rect className="lyre-string" x="5" y="5" width="1" height="8" />
        <rect className="lyre-string" x="7" y="5" width="2" height="9" />
        <rect className="lyre-string" x="10" y="5" width="1" height="8" />
      </g>
    </svg>
  )
}

/** The splash's lyre (scripts/icons.py), as the app starts: the regular
 *  weight, as for anything over 64px, in groups that light up one after the
 *  other (.boot in index.css). Its twin in index.html is the first frame. */
export function LyreBoot({ className = '' }: { className?: string }) {
  return (
    <svg viewBox="0 0 120 120" aria-hidden className={className}>
      <g className="boot-cool">
        <Frame stroke="#00f0ff" width={9} dx={-4} />
      </g>
      <g className="boot-hot">
        <Frame stroke="#ff2975" width={9} dx={4} />
      </g>
      <g className="boot-strings" style={{ stroke: 'var(--color-hot)' }} strokeWidth={6} strokeLinecap="round">
        <line x1="46" y1="30" x2="46" y2="103.5" />
        <line x1="60" y1="30" x2="60" y2="105" />
        <line x1="74" y1="30" x2="74" y2="103.5" />
      </g>
      <g className="boot-frame">
        <Frame stroke="#fdf4ff" width={9} />
      </g>
    </svg>
  )
}
