import { test } from 'node:test'
import assert from 'node:assert/strict'
import { contextOut, fitQueue, fitSnapshot, isOrder, parseSnapshot, playContextOf, toContext, toTrack, toTracks } from './snapshot.ts'

const song = (id: string, extra: Record<string, unknown> = {}) => ({ video_id: id, codec: 'mp3', bitrate: '320', title: id, ...extra })

const wire = (over: Record<string, unknown> = {}) => ({
  queue: [song('a'), song('b'), song('c')],
  order: [2, 0, 1],
  pos: 1,
  position: 83.25,
  at: 1797600001234,
  playing: true,
  shuffle: true,
  repeat: 'all',
  label: 'Daily Mix 1',
  context: { kind: 'artist', id: 'UC1', to: '/artists/Rels%20B?id=UC1' },
  listen: { sec: 81.9, played: true, session: { id: 's1', history: [{ video_id: 'z', skipped: false }] } },
  ...over,
})

test('a good snapshot comes through with every field', () => {
  const s = parseSnapshot(wire())!
  assert.deepEqual(s.order, [2, 0, 1])
  assert.equal(s.pos, 1)
  assert.equal(s.queue[s.order[s.pos]].video_id, 'a')
  assert.equal(s.position, 83.25)
  assert.equal(s.playing, true)
  assert.equal(s.shuffle, true)
  assert.equal(s.repeat, 'all')
  assert.equal(s.label, 'Daily Mix 1')
  assert.deepEqual(s.context, { kind: 'artist', id: 'UC1', to: '/artists/Rels%20B?id=UC1' })
  assert.deepEqual(s.listen, { sec: 81.9, played: true, session: { id: 's1', history: [{ video_id: 'z', skipped: false }] } })
})

test('a wrong queue, order or pos is refused', () => {
  assert.equal(parseSnapshot(wire({ order: [0, 1] })), null)
  assert.equal(parseSnapshot(wire({ order: [0, 1, 1] })), null)
  assert.equal(parseSnapshot(wire({ order: [0, 1, 3] })), null)
  assert.equal(parseSnapshot(wire({ order: [0, 1, 2.5] })), null)
  assert.equal(parseSnapshot(wire({ pos: 3 })), null)
  assert.equal(parseSnapshot(wire({ pos: -1 })), null)
  assert.equal(parseSnapshot(wire({ pos: '1' })), null)
  assert.equal(parseSnapshot(wire({ queue: [], order: [], pos: 0 })), null)
  assert.equal(parseSnapshot(wire({ queue: [song('a'), { title: 'no id' }, song('c')] })), null)
  assert.equal(parseSnapshot(null), null)
})

test('the rest falls back to defaults instead of failing', () => {
  const s = parseSnapshot(wire({ position: 'x', repeat: 'twice', shuffle: 1, label: 7, listen: { sec: -1 } }))!
  assert.equal(s.position, 0)
  assert.equal(s.repeat, 'off')
  assert.equal(s.shuffle, false)
  assert.equal(s.label, null)
  assert.equal(s.listen, null)
  assert.deepEqual(parseSnapshot(wire({ listen: { sec: 3 } }))!.listen, { sec: 3, played: false, session: null })
})

test('a track from another client gets the app shape', () => {
  const t = toTrack({ video_id: 'v', codec: 'preview', bitrate: '', title: 'T', duration_sec: 200, junk: 1 })!
  assert.equal(t.codec, 'preview')
  assert.equal(t.bitrate, '')
  assert.equal(t.artist, null)
  assert.equal(t.duration_sec, 200)
  assert.match(t.source_url, /watch\?v=v$/)
  assert.equal('junk' in t, false)
  assert.equal(toTrack({ video_id: '', codec: 'mp3', bitrate: '1' }), null)
  assert.equal(toTracks([]), null)
  assert.equal(toTracks([song('a'), 3]), null)
})

test('a preview that is never kept stays so on the other device', () => {
  const video = { video_id: 'v', codec: 'preview', bitrate: '0', no_keep: true }
  assert.equal(toTrack(video)!.no_keep, true)
  assert.equal(parseSnapshot(wire({ queue: [song('a'), video], order: [0, 1], pos: 1 }))!.queue[1].no_keep, true)
  // Only a plain true counts, and a song doesn't grow the field.
  assert.equal('no_keep' in toTrack({ ...video, no_keep: 'yes' })!, false)
  assert.equal('no_keep' in toTrack(song('a'))!, false)
})

test('an order is a permutation of the queue', () => {
  assert.equal(isOrder([1, 0, 2], 3), true)
  assert.equal(isOrder([1, 0], 3), false)
  assert.equal(isOrder('012', 3), false)
})

test('a snapshot too big for a frame keeps the current song and what follows', () => {
  const big = 'x'.repeat(1000)
  const queue = Array.from({ length: 40 }, (_, i) => song(`v${i}`, { title: big }))
  const order = queue.map((_, i) => 39 - i)
  const s = parseSnapshot(wire({ queue, order, pos: 10 }))!
  assert.equal(fitSnapshot(s), s)
  const cut = fitSnapshot(s, 10_000)
  assert.equal(cut.pos, 0)
  assert.equal(cut.queue[0].video_id, 'v29')
  assert.equal(cut.queue[1].video_id, 'v28')
  assert.ok(cut.queue.length >= 1 && cut.queue.length < 10)
  assert.deepEqual(cut.order, cut.queue.map((_, i) => i))
})

test('a queue too big to load is cut from where it starts', () => {
  const queue = Array.from({ length: 40 }, (_, i) => ({ id: i, pad: 'y'.repeat(500) }))
  assert.deepEqual(fitQueue(queue, 5), { queue, start: 5 })
  const cut = fitQueue(queue, 5, 4_000)
  assert.equal(cut.start, 0)
  assert.equal(cut.queue[0].id, 5)
  assert.ok(cut.queue.length < 8)
})

test('a queue from an older client has no context, and keeps its label', () => {
  const s = parseSnapshot(wire({ context: undefined }))!
  assert.equal(s.context, null)
  assert.deepEqual(playContextOf(s.label, s.context), { label: 'Daily Mix 1' })
  assert.equal(playContextOf('', { kind: 'mix' }), null)
  assert.equal(playContextOf(undefined, undefined), null)
})

test('the context comes back as the play context, with what it needs to go on', () => {
  assert.deepEqual(playContextOf('Rels B', { kind: 'artist', id: 'UC1', to: '/artists/Rels%20B' }), {
    label: 'Rels B',
    kind: 'artist',
    id: 'UC1',
    to: '/artists/Rels%20B',
  })
  assert.deepEqual(contextOut({ label: 'Recomendadas', kind: 'playlist-recs', id: 'p1', to: '/playlists/p1' }), {
    kind: 'playlist-recs',
    id: 'p1',
    to: '/playlists/p1',
  })
  assert.equal(contextOut({ label: 'Búsqueda' }), null)
  assert.equal(contextOut(null), null)
})

test('a context link never leaves the app', () => {
  assert.equal(toContext({ to: 'https://example.com' }), null)
  assert.equal(toContext({ to: '//example.com/x' }), null)
  assert.equal(toContext({ to: '/\\example.com' }), null)
  assert.equal(toContext({ to: 'stats' }), null)
  assert.deepEqual(toContext({ to: '/stats', kind: 3, id: '' }), { to: '/stats' })
  assert.equal(toContext('artist'), null)
})
