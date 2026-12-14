/** A duration in whole seconds, rounded down: m:ss under an hour, h:mm:ss
 *  from an hour up. NaN and negatives read as 0:00 (live playback time can be
 *  NaN before the metadata arrives). */
export function fmtDuration(sec: number): string {
  const total = Number.isFinite(sec) && sec > 0 ? Math.floor(sec) : 0
  const h = Math.floor(total / 3600)
  const m = Math.floor((total % 3600) / 60)
  const s = total % 60
  const ss = String(s).padStart(2, '0')
  return h > 0 ? `${h}:${String(m).padStart(2, '0')}:${ss}` : `${m}:${ss}`
}

/** Same as fmtDuration; kept for the player's live position. */
export const fmtTime = fmtDuration

/** A 0–100 value as a whole percentage: "45 %" in Spanish (no-break space),
 *  "45%" in English. */
export function percent(value: number, lang: 'es' | 'en'): string {
  const n = Number.isFinite(value) ? Math.round(value) : 0
  const num = new Intl.NumberFormat(lang === 'es' ? 'es-ES' : 'en-US').format(n)
  return lang === 'es' ? `${num} %` : `${num}%`
}
