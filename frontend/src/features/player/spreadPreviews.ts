/**
 * Previews spread evenly through a list of downloaded tracks, each part kept
 * in its own order, so a queue doesn't bunch them at one end. No app imports:
 * the tests run on plain Node.
 */
export function spreadPreviews<T>(items: T[], previews: T[]): T[] {
  if (!previews.length) return items
  if (!items.length) return previews
  const total = items.length + previews.length
  const out: T[] = []
  let i = 0
  let j = 0
  for (let n = 0; n < total; n++) {
    // preview j belongs (j + 1) / (previews + 1) of the way along
    const due = (n + 1) * (previews.length + 1) >= (j + 1) * (total + 1)
    if (j < previews.length && (due || i >= items.length)) out.push(previews[j++])
    else out.push(items[i++])
  }
  return out
}
