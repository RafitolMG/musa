import { spreadPreviews } from './spreadPreviews.ts'

/**
 * The songs a queue continuation appends, in the order they play. With
 * `order` (more recommendations of a playlist, catalog and YouTube Music
 * mixed) the server's; more of an artist, the catalog's first; otherwise the
 * previews spread among the catalog's picks. No app imports: the tests run on
 * plain Node.
 */
export function mergeContinuation<T extends { video_id: string }>(
  catalog: T[],
  previews: T[],
  { order, ofArtist = false }: { order?: string[]; ofArtist?: boolean },
): T[] {
  if (!order) return ofArtist ? [...catalog, ...previews] : spreadPreviews(catalog, previews)
  // A song in both comes from the catalog: it plays whole.
  const left = new Map<string, T>()
  for (const t of [...catalog, ...previews]) if (!left.has(t.video_id)) left.set(t.video_id, t)
  const out: T[] = []
  for (const id of order) {
    const t = left.get(id)
    if (!t) continue
    out.push(t)
    left.delete(id)
  }
  // Whatever `order` leaves out still plays, after it.
  return [...out, ...left.values()]
}
