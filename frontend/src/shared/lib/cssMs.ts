/** A CSS time in milliseconds. The build rewrites `200ms` as `.2s`, so the
 *  unit counts: without it every duration came out a thousand times shorter. */
export function cssMs(value: string | undefined, fallback: number): number {
  const m = /^\s*([\d.]+)(ms|s)\s*$/i.exec(value ?? '')
  const n = m ? Number(m[1]) : NaN
  if (!m || !Number.isFinite(n)) return fallback
  return m[2].toLowerCase() === 's' ? Math.round(n * 1000) : n
}
