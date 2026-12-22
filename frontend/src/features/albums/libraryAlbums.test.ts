import { test } from 'node:test'
import assert from 'node:assert/strict'
import { groupLibraryAlbums, groupLibraryArtists } from './libraryAlbums.ts'
import type { LibraryItem } from '../../shared/api/types.ts'

const item = (video_id: string, thumbnail_url: string | null): LibraryItem => ({
  video_id,
  codec: 'mp3',
  bitrate: '320',
  title: video_id,
  artist: 'Solenne, Kairo Banks',
  album: 'Pulse',
  album_artist: null,
  release_year: null,
  duration_sec: null,
  thumbnail_url,
  source_url: '',
  file_size: null,
  added_at: '2026-12-01',
  source_playlist_title: null,
})

const split = (s: string | null) => (s ?? '').split(/\s*,\s*/).filter(Boolean)

test('albums and artists take the cover they are told to, else the thumbnail', () => {
  const items = [item('a', null), item('b', 'https://img/b')]
  assert.equal(groupLibraryAlbums(items)[0].cover, 'https://img/b')
  assert.equal(groupLibraryArtists(items, split)[0].cover, 'https://img/b')
  // The car's: the one saved on the phone.
  const saved = (it: LibraryItem) => (it.video_id === 'a' ? 'https://localhost/a.jpg' : it.thumbnail_url)
  assert.equal(groupLibraryAlbums(items, saved)[0].cover, 'https://localhost/a.jpg')
  assert.deepEqual(
    groupLibraryArtists(items, split, saved).map((a) => a.cover),
    ['https://localhost/a.jpg', 'https://localhost/a.jpg'],
  )
})
