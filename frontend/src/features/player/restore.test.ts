import { test } from 'node:test'
import assert from 'node:assert/strict'
import { readQueuePos, restoreQueue, resumePoint, trackKey } from './restore.ts'

const song = (id: string) => ({ video_id: id, codec: 'mp3', bitrate: '320' })
const preview = (id: string) => ({ video_id: id, codec: 'preview', bitrate: '' })
const ids = (r: ReturnType<typeof restoreQueue>) => r!.order.map((i) => r!.queue[i].video_id)

test('dropping the previews keeps the song that was playing', () => {
  const saved = [song('a'), preview('p1'), song('b'), preview('p2'), song('c')]
  const r = restoreQueue(saved, [0, 1, 2, 3, 4], 2, trackKey(song('b')))
  assert.deepEqual(ids(r), ['a', 'b', 'c'])
  assert.equal(r!.queue[r!.order[r!.pos]].video_id, 'b')
  assert.equal(r!.same, true)
})

test('a shuffled order survives, minus the previews', () => {
  const saved = [song('a'), preview('p'), song('b'), song('c')]
  const r = restoreQueue(saved, [3, 1, 0, 2], 2, trackKey(song('a')))
  assert.deepEqual(ids(r), ['c', 'a', 'b'])
  assert.equal(r!.pos, 1)
})

test('a preview that was playing gives way to the next song, without its resume point', () => {
  const saved = [song('a'), preview('p'), song('b')]
  const r = restoreQueue(saved, [0, 1, 2], 1, trackKey(preview('p')))
  assert.equal(r!.queue[r!.order[r!.pos]].video_id, 'b')
  assert.equal(r!.same, false)
})

test('a position saved apart from the queue finds the song by its key', () => {
  const saved = [song('a'), song('b'), song('c')]
  const r = restoreQueue(saved, [0, 1, 2], 0, trackKey(song('c')))
  assert.equal(r!.pos, 2)
  assert.equal(r!.same, true)
})

test('nothing to restore when only previews were queued', () => {
  assert.equal(restoreQueue([preview('p')], [0], 0, null), null)
  assert.equal(restoreQueue('junk', null, 0, null), null)
})

test('the resume point is only for the song it was saved for', () => {
  const k = trackKey(song('a'))
  assert.equal(resumePoint(JSON.stringify({ key: k, at: 42 }), k, true), 42)
  assert.equal(resumePoint(JSON.stringify({ key: trackKey(song('b')), at: 42 }), k, true), null)
  assert.equal(resumePoint('42', k, true), 42)
  assert.equal(resumePoint('42', k, false), null)
  assert.equal(resumePoint(JSON.stringify({ key: k, at: 0.5 }), k, true), null)
  assert.equal(resumePoint('{', k, true), null)
})

test('the queue position reads every saved shape, the oldest from the snapshot', () => {
  assert.deepEqual(readQueuePos('{"pos":3,"key":"a/m4a/128"}', 1), { pos: 3, key: 'a/m4a/128' })
  assert.deepEqual(readQueuePos('2', 1), { pos: 2, key: null })
  assert.deepEqual(readQueuePos(null, 4), { pos: 4, key: null })
  assert.deepEqual(readQueuePos(null), { pos: -1, key: null })
  assert.deepEqual(readQueuePos('not json', 4), { pos: 4, key: null })
})
