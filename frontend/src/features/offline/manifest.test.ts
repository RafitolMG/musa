import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  audioRel,
  dropCollections,
  leftovers,
  misnamed,
  parseManifest,
  pruneMissing,
  type Manifest,
  type ManifestEntry,
} from './manifest.ts'

const entry = (video_id: string, playlistIds: string[], over: Partial<ManifestEntry> = {}): ManifestEntry => ({
  video_id,
  codec: 'mp3',
  bitrate: '320',
  title: video_id,
  artist: null,
  duration_sec: null,
  thumbnail_url: null,
  source_url: '',
  audioFile: audioRel(video_id, over.codec ?? 'mp3', over.bitrate ?? '320'),
  coverFile: `offline/${video_id}.jpg`,
  bytes: 1,
  playlistIds,
  ...over,
})

test('a manifest cut short does not parse, so it is never taken for an empty one', () => {
  const m: Manifest = { tracks: [entry('a', ['k'])], playlists: { k: { name: 'K' } } }
  const text = JSON.stringify(m)
  assert.deepEqual(parseManifest(text), m)
  for (const cut of [1, 10, text.length - 1]) assert.equal(parseManifest(text.slice(0, cut)), null)
  assert.equal(parseManifest(''), null)
  assert.equal(parseManifest('[]'), null)
})

test('entries without the fields playback needs are dropped on parse', () => {
  const m = parseManifest(JSON.stringify({ tracks: [entry('a', ['k']), { video_id: 'b' }, null], playlists: {} }))
  assert.deepEqual(m?.tracks.map((e) => e.video_id), ['a'])
})

test('removing one copy of a video keeps the cover another copy still shows', () => {
  const m: Manifest = {
    tracks: [entry('v', ['p1']), entry('v', ['p2'], { codec: 'flac', bitrate: 'lossless' })],
    playlists: { p1: { name: '1' }, p2: { name: '2' } },
  }
  const { gone, files } = dropCollections(m, ['p1'])
  assert.equal(gone.length, 1)
  assert.deepEqual(files, [audioRel('v', 'mp3', '320')])
  assert.equal(m.playlists.p1, undefined)
})

test('the audio file is named after its container', () => {
  assert.match(audioRel('x', 'mp3', '320'), /\.mp3$/)
  assert.match(audioRel('x', 'm4a', '256'), /\.m4a$/)
  assert.match(audioRel('x', 'flac', 'lossless'), /\.flac$/)
  const m: Manifest = {
    tracks: [entry('a', ['k']), entry('b', ['k'], { codec: 'flac', bitrate: 'lossless', audioFile: 'offline/b__flac__lossless.mp3' })],
    playlists: {},
  }
  assert.deepEqual(misnamed(m).map((r) => r.to), ['offline/b__flac__lossless.flac'])
})

test('entries whose audio is gone are dropped, a missing cover just cleared', () => {
  const m: Manifest = { tracks: [entry('a', ['k']), entry('b', ['k'])], playlists: {} }
  const changed = pruneMissing(m, [
    { name: 'a__mp3__320.mp3', mtime: 1 },
    { name: 'manifest.json', mtime: 1 },
  ])
  assert.equal(changed, true)
  assert.deepEqual(m.tracks.map((e) => [e.video_id, e.coverFile]), [['a', null]])
  assert.equal(pruneMissing(m, [{ name: 'a__mp3__320.mp3', mtime: 1 }]), false)
})

test('only files written after the last save count as leftovers', () => {
  const saved = 1_000_000_000
  const m: Manifest = { tracks: [entry('kept', ['k'])], playlists: {} }
  const files = [
    { name: 'kept__mp3__320.mp3', mtime: saved + 5_000 },
    { name: 'kept.jpg', mtime: saved - 5_000 },
    { name: 'new__mp3__320.mp3', mtime: saved + 5_000 },
    { name: 'new.jpg', mtime: saved + 6_000 },
    // Recorded by a manifest that's gone: never deleted for it.
    { name: 'old__mp3__320.mp3', mtime: saved - 3_600_000 },
    { name: 'nomtime__mp3__320.mp3', mtime: null },
    { name: 'manifest.json', mtime: saved },
    { name: 'manifest.json.next', mtime: saved + 9_000 },
    { name: 'manifest.json.broken', mtime: saved + 9_000 },
  ]
  assert.deepEqual(leftovers(files, m, saved), ['offline/new__mp3__320.mp3', 'offline/new.jpg'])
  // An empty manifest frees no older file either.
  assert.deepEqual(leftovers(files, { tracks: [], playlists: {} }, saved).includes('offline/old__mp3__320.mp3'), false)
})
