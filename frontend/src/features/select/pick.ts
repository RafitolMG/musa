/** What a selection of songs is made of, apart from the store and the screen
 *  (selection.ts) so it can be tested. */

export type SongKey = { video_id: string; codec: string; bitrate: string }

export const keyOf = (k: SongKey) => `${k.video_id}/${k.codec}/${k.bitrate}`

/** The songs picked, by key. */
export type Picked<T extends SongKey> = ReadonlyMap<string, T>

/** The songs from one row to another, both included, whichever comes first.
 *  Only the second when the first isn't in the list. */
export function between<T extends SongKey>(list: readonly T[], from: string | null, to: string): T[] {
  const b = list.findIndex((x) => keyOf(x) === to)
  if (b < 0) return []
  const a = from === null ? -1 : list.findIndex((x) => keyOf(x) === from)
  if (a < 0) return [list[b]]
  return list.slice(Math.min(a, b), Math.max(a, b) + 1)
}

/** What is still picked once the list has changed: a song that left it leaves
 *  the selection, and one downloaded meanwhile stays under its new key. `keep`
 *  spares the ones the list no longer has. The same map when nothing changed. */
export function follow<T extends SongKey>(picked: Picked<T>, list: readonly T[], keep = false): Picked<T> {
  if (picked.size === 0) return picked
  const byKey = new Map(list.map((x) => [keyOf(x), x]))
  if ([...picked.keys()].every((k) => byKey.has(k))) return picked
  const byVideo = new Map(list.map((x) => [x.video_id, x]))
  const next = new Map<string, T>()
  for (const [key, song] of picked) {
    const now = byKey.get(key) ?? (song.codec === 'preview' ? byVideo.get(song.video_id) : undefined)
    if (now) next.set(keyOf(now), now)
    else if (keep) next.set(key, song)
  }
  return next.size === picked.size && [...next.keys()].every((k) => picked.has(k)) ? picked : next
}

/** The songs picked, each once and in the list's order; the ones it isn't
 *  showing (a filter the server applies) go after, as they were picked. */
export function inOrder<T extends SongKey>(picked: Picked<T>, list: readonly T[]): T[] {
  const out = new Map<string, T>()
  for (const x of list) {
    const k = keyOf(x)
    if (picked.has(k)) out.set(k, x)
  }
  for (const [k, x] of picked) if (!out.has(k)) out.set(k, x)
  return [...out.values()]
}

/** `songs`, taken out of `before`, back in `now`: each one after the song it
 *  used to follow, whatever else has changed since. */
export function putBack<T extends SongKey>(before: readonly T[], now: readonly T[], songs: readonly SongKey[]): T[] {
  const back = new Set(songs.map(keyOf))
  const out = [...now]
  const here = new Set(out.map(keyOf))
  before.forEach((x, i) => {
    const k = keyOf(x)
    if (!back.has(k) || here.has(k)) return
    let at = 0
    for (let j = i - 1; j >= 0; j--) {
      const prev = keyOf(before[j])
      if (!here.has(prev)) continue
      at = out.findIndex((y) => keyOf(y) === prev) + 1
      break
    }
    out.splice(at, 0, x)
    here.add(k)
  })
  return out
}
