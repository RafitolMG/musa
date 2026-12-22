// Relative: the tests run on plain Node.
import type { LibraryItem } from '../../shared/api/types.ts'

/** Comparison key for a track title: accents dropped, bracketed asides removed,
 *  punctuation flattened, non-Latin scripts kept. Mirrors
 *  `search.normalize_title` on the backend, which uses the same key to pick the
 *  right edition in the first place — they have to agree exactly. */
export function normalizeTitle(title: string | null | undefined): string {
  return (title ?? '')
    .normalize('NFKD')
    .replace(/[̀-ͯ]/g, '')
    .toLowerCase()
    .replace(/\(.*?\)|\[.*?\]/g, ' ')
    .replace(/[^\p{L}\p{N} ]/gu, ' ')
    .split(/\s+/)
    .filter(Boolean)
    .join(' ')
}

/** The user's owned tracks grouped under one album title. */
export type LibraryAlbum = {
  key: string
  title: string
  artist: string | null
  cover: string | null
  year: number | null
  latest: string
  tracks: LibraryItem[]
}

export const albumKey = (title: string) => title.trim().toLowerCase()

type CoverOf = (it: LibraryItem) => string | null

const thumbnail: CoverOf = (it) => it.thumbnail_url ?? null

/** Group the library into albums; tracks without an album are singles and stay
 *  out. `coverOf`: a track's cover, its thumbnail unless told otherwise (the
 *  car goes by the one saved on the phone). */
export function groupLibraryAlbums(items: LibraryItem[], coverOf: CoverOf = thumbnail): LibraryAlbum[] {
  const byAlbum = new Map<string, LibraryAlbum>()
  for (const it of items) {
    const album = (it.album ?? '').trim()
    if (!album) continue
    const key = albumKey(album)
    let g = byAlbum.get(key)
    if (!g) {
      g = {
        key,
        title: album,
        artist: it.album_artist ?? it.artist ?? null,
        cover: coverOf(it),
        year: it.release_year ?? null,
        latest: it.added_at,
        tracks: [],
      }
      byAlbum.set(key, g)
    }
    if (!g.cover) g.cover = coverOf(it)
    if (!g.year && it.release_year) g.year = it.release_year
    if (it.added_at > g.latest) g.latest = it.added_at
    g.tracks.push(it)
  }
  return [...byAlbum.values()].sort((a, b) => b.tracks.length - a.tracks.length)
}

export type LibraryArtist = { name: string; cover: string | null; count: number; latest: string }

export function groupLibraryArtists(items: LibraryItem[], split: (s: string | null) => string[], coverOf: CoverOf = thumbnail): LibraryArtist[] {
  const m = new Map<string, LibraryArtist>()
  for (const it of items) {
    for (const name of split(it.artist)) {
      const k = name.toLowerCase()
      const g = m.get(k)
      if (g) {
        g.count++
        if (!g.cover) g.cover = coverOf(it)
        if (it.added_at > g.latest) g.latest = it.added_at
      } else m.set(k, { name, cover: coverOf(it), count: 1, latest: it.added_at })
    }
  }
  return [...m.values()].sort((a, b) => b.count - a.count)
}
