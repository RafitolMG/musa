/**
 * Bringing the saved queue back after a reload. Apart from the provider so it
 * can be tested on plain Node: no app imports here.
 */

type Track = { video_id: string; codec: string; bitrate: string }

export function trackKey(t: Track): string {
  return `${t.video_id}/${t.codec}/${t.bitrate}`
}

/** The saved queue position: `{pos, key}`, a bare number from older versions,
 *  or, older still, `pos` inside the queue snapshot (`legacy`). */
export function readQueuePos(raw: string | null, legacy?: unknown): { pos: number; key: string | null } {
  try {
    const v: unknown = raw == null ? null : JSON.parse(raw)
    if (typeof v === 'number') return { pos: v, key: null }
    if (v && typeof v === 'object') {
      const { pos, key } = v as { pos?: unknown; key?: unknown }
      return { pos: typeof pos === 'number' ? pos : -1, key: typeof key === 'string' ? key : null }
    }
  } catch {
    /* ignore */
  }
  return { pos: typeof legacy === 'number' ? legacy : -1, key: null }
}

export type RestoredQueue<T> = {
  queue: T[]
  order: number[]
  pos: number
  /** The song at `pos` is the one that was playing, so its resume point applies. */
  same: boolean
}

/**
 * The saved queue without its previews (they stream a YouTube URL that
 * expires), in the same play order, on the song that was playing. If that was
 * a preview, on the next song left, with `same` false. `savedKey` is the key
 * of the song that was playing; null for a position saved without one.
 */
export function restoreQueue<T extends Track>(
  saved: unknown,
  savedOrder: unknown,
  savedPos: number,
  savedKey: string | null,
): RestoredQueue<T> | null {
  if (!Array.isArray(saved)) return null
  const n = saved.length
  const kept = new Map<number, number>()
  const queue: T[] = []
  saved.forEach((t: unknown, i) => {
    const codec = t && typeof t === 'object' ? (t as Track).codec : null
    if (!codec || codec === 'preview') return
    kept.set(i, queue.length)
    queue.push(t as T)
  })
  if (queue.length === 0) return null

  const isOrder =
    Array.isArray(savedOrder) &&
    savedOrder.length === n &&
    new Set(savedOrder).size === n &&
    savedOrder.every((i) => Number.isInteger(i) && i >= 0 && i < n)
  const fullOrder: number[] = isOrder ? (savedOrder as number[]) : saved.map((_, i) => i)
  const order: number[] = []
  // Position in the saved order → position in the new one, or -1 if dropped.
  const moved = fullOrder.map((qi) => {
    const to = kept.get(qi)
    if (to === undefined) return -1
    order.push(to)
    return order.length - 1
  })

  const at = Number.isInteger(savedPos) && savedPos >= 0 && savedPos < n ? savedPos : -1
  const keyAt = (p: number) => trackKey(queue[order[p]])
  let pos = -1
  if (at >= 0 && moved[at] >= 0 && (savedKey === null || keyAt(moved[at]) === savedKey)) {
    pos = moved[at]
  } else if (savedKey !== null) {
    // The position and the queue were saved apart: look for the song itself.
    pos = order.findIndex((_, p) => keyAt(p) === savedKey)
  }
  if (pos >= 0) return { queue, order, pos, same: true }

  const after = at >= 0 ? moved.slice(at).find((p) => p >= 0) : undefined
  return { queue, order, pos: after ?? (at >= 0 ? order.length - 1 : 0), same: false }
}

/** Where to resume the song: only a point saved for that same song counts. */
export function resumePoint(saved: string | null, key: string, same: boolean): number | null {
  if (saved == null) return null
  let at: unknown
  let savedKey: unknown = null
  try {
    const v: unknown = JSON.parse(saved)
    if (v && typeof v === 'object') {
      at = (v as { at?: unknown }).at
      savedKey = (v as { key?: unknown }).key
    } else {
      // Saved by an older version: a bare number, for whatever was current.
      at = v
      savedKey = same ? key : null
    }
  } catch {
    return null
  }
  if (savedKey !== key || typeof at !== 'number' || !Number.isFinite(at) || at <= 1) return null
  return at
}
