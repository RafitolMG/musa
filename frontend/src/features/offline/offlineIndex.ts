/**
 * In-memory index of tracks downloaded to the device, read SYNCHRONOUSLY by the
 * audio player so playback can prefer a local file without any async hop or
 * React-context ordering coupling. The OfflineProvider is the sole writer (it
 * fills this with the signed-in account's downloads from the on-disk manifest
 * and keeps it in step as downloads come and go); everything else only reads.
 *
 * Always empty on the web (the provider never populates it there), so the
 * offline-first checks downstream are transparent no-ops off-native.
 */

/** A downloaded cover: the URL an <img> loads and its path in the offline
 *  directory, for reading the bytes. */
export type LocalCover = { url: string; file: string }

type Entry = { audioUrl: string; cover: LocalCover | null }

const byTrack = new Map<string, Entry>()
// videoId → a downloaded cover for it. getCover is called per-row per-render
// (PlayerBar/queue/rows), so keep it O(1) here instead of scanning byTrack each
// time. The cover is per-video (same across a video's codec/bitrate copies).
const coverByVideo = new Map<string, LocalCover>()
const subscribers = new Set<() => void>()
// The songs (see key) of the account's saved Liked Songs.
let liked = new Set<string>()

function key(videoId: string, codec: string, bitrate: string): string {
  return `${videoId}|${codec}|${bitrate}`
}

function emit(): void {
  for (const cb of subscribers) cb()
}

export const offlineIndex = {
  /** Local `convertFileSrc` audio URL for a track, or null if not downloaded. */
  get(videoId: string, codec: string, bitrate: string): string | null {
    return byTrack.get(key(videoId, codec, bitrate))?.audioUrl ?? null
  },

  /** Local cover URL for any downloaded copy of this video, or null. O(1). */
  getCover(videoId: string): string | null {
    return coverByVideo.get(videoId)?.url ?? null
  },

  /** Where that cover is in the offline directory, or null. A cover that was
   *  replaced by a bigger one has a name of its own (see refreshedCoverRel). */
  getCoverFile(videoId: string): string | null {
    return coverByVideo.get(videoId)?.file ?? null
  },

  has(videoId: string, codec: string, bitrate: string): boolean {
    return byTrack.has(key(videoId, codec, bitrate))
  },

  set(
    videoId: string,
    codec: string,
    bitrate: string,
    audioUrl: string,
    cover: LocalCover | null,
  ): void {
    byTrack.set(key(videoId, codec, bitrate), { audioUrl, cover })
    if (cover) coverByVideo.set(videoId, cover)
    emit()
  },

  remove(videoId: string, codec: string, bitrate: string): void {
    if (!byTrack.delete(key(videoId, codec, bitrate))) return
    // Rebuild this video's cover from any remaining copy (remove is rare, so the
    // scan over the few same-video entries is fine — the hot path is getCover).
    const prefix = `${videoId}|`
    let cover: LocalCover | null = null
    for (const [k, v] of byTrack) {
      if (k.startsWith(prefix) && v.cover) {
        cover = v.cover
        break
      }
    }
    if (cover) coverByVideo.set(videoId, cover)
    else coverByVideo.delete(videoId)
    emit()
  },

  clear(): void {
    byTrack.clear()
    coverByVideo.clear()
    emit()
  },

  /** Replace everything at once, with a single notification. */
  reset(entries: { videoId: string; codec: string; bitrate: string; audioUrl: string; cover: LocalCover | null }[]): void {
    byTrack.clear()
    coverByVideo.clear()
    for (const e of entries) {
      byTrack.set(key(e.videoId, e.codec, e.bitrate), { audioUrl: e.audioUrl, cover: e.cover })
      if (e.cover) coverByVideo.set(e.videoId, e.cover)
    }
    emit()
  },

  /** Whether this song is in the signed-in account's Liked Songs as saved on
   *  the device: what a ♥ goes by with no library from the server. */
  isLiked(videoId: string, codec: string, bitrate: string): boolean {
    return liked.has(key(videoId, codec, bitrate))
  },

  /** Replace the saved Liked Songs, keys as trackKey makes them. */
  setLiked(keys: Iterable<string>): void {
    const next = new Set(keys)
    if (next.size === liked.size && [...next].every((k) => liked.has(k))) return
    liked = next
    emit()
  },

  /** Subscribe to any mutation; returns an unsubscribe fn. */
  subscribe(cb: () => void): () => void {
    subscribers.add(cb)
    return () => {
      subscribers.delete(cb)
    }
  },
}
