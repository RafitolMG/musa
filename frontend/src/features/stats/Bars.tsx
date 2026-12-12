export type Bar = {
  key: string
  value: number
  /** What the bar is ("3 dic", "18 h"), for the tooltip and the table. */
  label: string
  /** The reading ("107 min"). */
  reading: string
  /** Axis label under the bar; null leaves the slot empty. */
  tick?: string | null
}

/**
 * One series of bars in the cyan of the deck readouts. Hovering (or tapping)
 * a bar shows its label and reading; screen readers get the same as a table.
 */
export function Bars({ bars, caption, height = 132 }: { bars: Bar[]; caption: string; height?: number }) {
  const max = Math.max(1, ...bars.map((b) => b.value))
  const n = bars.length
  return (
    <figure className="stats-panel">
      <div className="flex items-end gap-[2px]" style={{ height }} aria-hidden>
        {bars.map((b, i) => {
          const pct = b.value > 0 ? Math.max(2, (b.value / max) * 100) : 0
          // Centred only in the middle third: a long label ("octubre de 2026 13 min")
          // centred nearer the edge poked out of a phone screen, hidden or not.
          const at = (i + 0.5) / n
          const align = at < 1 / 3 ? 'left-0' : at > 2 / 3 ? 'right-0' : 'left-1/2 -translate-x-1/2'
          return (
            <div key={b.key} className="group relative flex h-full min-w-0 flex-1 items-end">
              {pct > 0 && <div className="stats-bar w-full" style={{ height: `${pct}%` }} />}
              <div className={`stats-tip ${align}`} style={{ bottom: `calc(${pct}% + 6px)` }}>
                <span className="text-ink-mid">{b.label}</span> {b.reading}
              </div>
            </div>
          )
        })}
      </div>
      <div className="mt-1.5 flex gap-[2px] border-t border-border/50 pt-1.5" aria-hidden>
        {bars.map((b) => (
          <div key={b.key} className="min-w-0 flex-1 overflow-visible whitespace-nowrap text-center font-pixel text-sm leading-none text-ink-lo">
            {b.tick ?? ''}
          </div>
        ))}
      </div>
      <table className="sr-only">
        <caption>{caption}</caption>
        <tbody>
          {bars.map((b) => (
            <tr key={b.key}>
              <th scope="row">{b.label}</th>
              <td>{b.reading}</td>
            </tr>
          ))}
        </tbody>
      </table>
    </figure>
  )
}
