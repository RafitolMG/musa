import { test } from 'node:test'
import assert from 'node:assert/strict'
import { between, follow, inOrder, keyOf, putBack } from './pick.ts'

const song = (id: string, codec = 'mp3') => ({ video_id: id, codec, bitrate: codec === 'preview' ? '0' : '320' })
const list = (...ids: string[]) => ids.map((id) => song(id))
const pick = (...ids: string[]) => new Map(list(...ids).map((x) => [keyOf(x), x]))
const ids = (songs: Iterable<{ video_id: string }>) => [...songs].map((x) => x.video_id)

test('a range takes both ends, in either direction', () => {
  const l = list('a', 'b', 'c', 'd')
  assert.deepEqual(ids(between(l, keyOf(song('b')), keyOf(song('d')))), ['b', 'c', 'd'])
  assert.deepEqual(ids(between(l, keyOf(song('d')), keyOf(song('b')))), ['b', 'c', 'd'])
})

test('a range from a song the list does not show is just the other end', () => {
  const l = list('a', 'b')
  assert.deepEqual(ids(between(l, keyOf(song('z')), keyOf(song('b')))), ['b'])
  assert.deepEqual(ids(between(l, null, keyOf(song('a')))), ['a'])
  assert.deepEqual(between(l, null, keyOf(song('z'))), [])
})

test('a song that leaves the list leaves the selection', () => {
  const picked = pick('a', 'c')
  assert.deepEqual(ids(follow(picked, list('a', 'b')).values()), ['a'])
  assert.equal(follow(picked, list('c', 'b', 'a')), picked)
})

test('nothing leaves it while the list is only part of what there is', () => {
  const picked = pick('a', 'c')
  assert.equal(follow(picked, list('b'), true), picked)
})

test('a preview that lands in the catalog stays selected', () => {
  const p = song('a', 'preview')
  const next = follow(new Map([[keyOf(p), p]]), list('a', 'b'))
  assert.deepEqual([...next.keys()], [keyOf(song('a'))])
})

test("the songs go in the list's order, whatever order they were picked in", () => {
  assert.deepEqual(ids(inOrder(pick('d', 'a', 'c'), list('a', 'b', 'c', 'd'))), ['a', 'c', 'd'])
  // Out of the filter, after the rest; a song listed twice, once.
  assert.deepEqual(ids(inOrder(pick('z', 'b'), list('b', 'a', 'b'))), ['b', 'z'])
})

test('songs put back go where they were', () => {
  const before = list('a', 'b', 'c', 'd', 'e')
  assert.deepEqual(ids(putBack(before, list('a', 'c', 'e'), list('b', 'd'))), ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(ids(putBack(before, list('d', 'e'), list('c', 'a', 'b'))), ['a', 'b', 'c', 'd', 'e'])
  assert.deepEqual(ids(putBack(before, [], before)), ['a', 'b', 'c', 'd', 'e'])
})

test('putting songs back leaves alone what changed meanwhile', () => {
  const before = list('a', 'b', 'c', 'd')
  // d went away and x came in; only b goes back.
  assert.deepEqual(ids(putBack(before, list('x', 'c', 'a'), list('b'))), ['x', 'c', 'a', 'b'])
  assert.deepEqual(ids(putBack(before, list('a', 'b', 'c'), list('b'))), ['a', 'b', 'c'])
})
