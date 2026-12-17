import { test } from 'node:test'
import assert from 'node:assert/strict'
import { mergeContinuation } from './continuation.ts'

const song = (id: string) => ({ video_id: id, codec: 'opus' })
const preview = (id: string) => ({ video_id: id, codec: 'preview' })
const ids = (xs: { video_id: string }[]) => xs.map((x) => x.video_id)

test('with an order, catalog and previews play in it', () => {
  const out = mergeContinuation([song('a'), song('b')], [preview('p'), preview('q')], { order: ['p', 'a', 'q', 'b'] })
  assert.deepEqual(ids(out), ['p', 'a', 'q', 'b'])
  assert.deepEqual(out.map((x) => x.codec), ['preview', 'opus', 'preview', 'opus'])
})

test('the order wins over more of an artist', () => {
  const out = mergeContinuation([song('a')], [preview('p')], { order: ['p', 'a'], ofArtist: true })
  assert.deepEqual(ids(out), ['p', 'a'])
})

test('ids the order names twice or that came in neither list are skipped', () => {
  const out = mergeContinuation([song('a')], [preview('p')], { order: ['x', 'a', 'a', 'p'] })
  assert.deepEqual(ids(out), ['a', 'p'])
})

test('a song in both lists plays from the catalog, once', () => {
  const out = mergeContinuation([song('a')], [preview('a'), preview('p')], { order: ['a', 'p'] })
  assert.deepEqual(out, [song('a'), preview('p')])
})

test('what the order leaves out goes after it, the catalog first', () => {
  const out = mergeContinuation([song('a'), song('b')], [preview('p'), preview('q')], { order: ['q', 'b'] })
  assert.deepEqual(ids(out), ['q', 'b', 'a', 'p'])
})

test('without an order more of an artist comes catalog first', () => {
  const out = mergeContinuation([song('a'), song('b')], [preview('p')], { ofArtist: true })
  assert.deepEqual(ids(out), ['a', 'b', 'p'])
})

test("without an order the radio's previews are spread among its picks", () => {
  const catalog = ['a', 'b', 'c', 'd', 'e'].map(song)
  const out = mergeContinuation(catalog, [preview('p')], {})
  assert.deepEqual(ids(out), ['a', 'b', 'c', 'p', 'd', 'e'])
})
