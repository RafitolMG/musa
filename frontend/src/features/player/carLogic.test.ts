import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  CarError,
  TimeoutError,
  beginCarRequest,
  cancelCarRequest,
  carListsFor,
  failureOf,
  findTrack,
  isGone,
  latest,
  mixSlot,
  parseMediaId,
  pickIndex,
  previewOf,
  withTimeout,
} from './carLogic.ts'

test('withTimeout passes the result through, or rejects with TimeoutError', async () => {
  assert.equal(await withTimeout(Promise.resolve(7), 50), 7)
  await assert.rejects(withTimeout(new Promise(() => {}), 10), TimeoutError)
  await assert.rejects(withTimeout(Promise.reject(new Error('boom')), 50), /boom/)
})

test('failures: 401 is auth, 404 not found, 5xx and no connection network', () => {
  assert.equal(failureOf(Object.assign(new Error('401'), { status: 401 })), 'auth')
  assert.equal(failureOf(Object.assign(new Error('404'), { status: 404 })), 'notFound')
  assert.equal(failureOf(Object.assign(new Error('502'), { status: 502 })), 'network')
  assert.equal(failureOf(Object.assign(new Error('400'), { status: 400 })), 'other')
  assert.equal(failureOf(new TypeError('Failed to fetch')), 'network')
  assert.equal(failureOf(new TypeError("Cannot read properties of undefined (reading 'x')")), 'other')
  assert.equal(failureOf(new TimeoutError()), 'network')
  assert.equal(failureOf(new CarError('notFound')), 'notFound')
  assert.equal(failureOf(undefined), 'other')
})

test('a list is gone for a 404 or a 403, never for a lost connection', () => {
  assert.equal(isGone(Object.assign(new Error('404'), { status: 404 })), true)
  assert.equal(isGone(Object.assign(new Error('403'), { status: 403 })), true)
  assert.equal(isGone(new CarError('notFound')), true)
  for (const e of [Object.assign(new Error('401'), { status: 401 }), Object.assign(new Error('502'), { status: 502 }), new TypeError('Failed to fetch'), new TimeoutError(), undefined]) {
    assert.equal(isGone(e), false)
  }
})

test('only the last request from the car stays current', () => {
  const begin = latest()
  const first = begin()
  assert.equal(first(), true)
  const second = begin()
  assert.equal(first(), false)
  assert.equal(second(), true)
})

test('a pause or stop from the session leaves no request from the car current', () => {
  const current = beginCarRequest()
  cancelCarRequest()
  assert.equal(current(), false)
  assert.equal(beginCarRequest()(), true)
})

test('media ids: lists and tracks, anything else is null', () => {
  assert.deepEqual(parseMediaId('list|liked'), { kind: 'list', list: 'liked' })
  assert.deepEqual(parseMediaId('track|pl:abc|3|vid1'), { kind: 'track', list: 'pl:abc', index: 3, videoId: 'vid1' })
  assert.deepEqual(parseMediaId('track|q:a%7Cb|x|vid1'), { kind: 'track', list: 'q:a%7Cb', index: 0, videoId: 'vid1' })
  assert.equal(parseMediaId('track|recent|2'), null)
  assert.equal(parseMediaId('home'), null)
  assert.equal(parseMediaId('exp|rock'), null)
})

test('the tapped song is found where it was, or nearest to it', () => {
  const items = ['a', 'b', 'c', 'b', 'd'].map((video_id) => ({ video_id }))
  assert.equal(pickIndex(items, 2, 'c'), 2)
  assert.equal(pickIndex(items, 0, 'c'), 2)
  assert.equal(pickIndex(items, 4, 'b'), 3)
  assert.equal(pickIndex(items, 0, 'b'), 1)
  assert.equal(pickIndex(items, 9, 'd'), 4)
})

test('a song that left the list is -1, never the first one', () => {
  assert.equal(pickIndex([{ video_id: 'a' }], 0, 'z'), -1)
  assert.equal(pickIndex([], 0, 'z'), -1)
})

test('mix slots come from dated ids only', () => {
  assert.equal(mixSlot('mix-20261214-0'), 0)
  assert.equal(mixSlot('mix-20261214-5'), 5)
  assert.equal(mixSlot('mix-178245993012-1'), null)
  assert.equal(mixSlot('liked'), null)
})

test('a copy on the server beats a preview, wherever it is cached', () => {
  const preview = { video_id: 'v', title: 'Song', artist: 'A', thumbnail_url: null, duration_sec: 200, source_url: 'u' }
  const real = { ...preview, codec: 'opus', bitrate: '160', file_size: 9, downloaded_at: '2026-01-01' }
  const mixes = { mixes: [{ id: 'm', tracks: [], external: [preview] }] }
  const explore = { songs: [{ ...preview, catalog: real }] }
  const hit = findTrack([mixes, explore], 'v')
  assert.equal(hit?.codec, 'opus')
  assert.equal(hit?.bitrate, '160')
  assert.equal(hit?.added_at, '2026-01-01')
  assert.equal(hit?.title, 'Song')
  const onlyPreview = findTrack([mixes], 'v')
  assert.equal(onlyPreview?.codec, 'preview')
  assert.equal(onlyPreview?.title, 'Song')
  assert.equal(findTrack([mixes, explore, null, 3], 'nope'), null)
})

test('a bare id plays as a preview', () => {
  const p = previewOf('abc')
  assert.equal(p.codec, 'preview')
  assert.equal(p.video_id, 'abc')
  assert.match(p.source_url, /watch\?v=abc$/)
})

test('library and own playlists map to the car lists built from them', () => {
  assert.ok(carListsFor(['library'])?.includes('list|liked'))
  assert.deepEqual(carListsFor(['playlists', 'mine']), ['home', 'playlists'])
  // Others' public lists are in the playlists folder, not on Home.
  assert.deepEqual(carListsFor(['playlists', 'all']), ['playlists'])
  assert.equal(carListsFor(['playlists', 'public']), null)
  assert.equal(carListsFor(['recent']), null)
  assert.deepEqual(carListsFor(['playlist', 'pl 1']), ['list|pl:pl%201'])
})
