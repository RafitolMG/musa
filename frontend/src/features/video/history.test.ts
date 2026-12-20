import { test } from 'node:test'
import assert from 'node:assert/strict'
import { addMark, canResume, continueWatching, isFinished, newer, nextUp, parseMarks, startAt, watchedRatio } from './history.ts'

test('a video is finished in its last 5 % or its last 20 s', () => {
  assert.equal(isFinished(100, 300), false)
  assert.equal(isFinished(281, 300), true)
  assert.equal(isFinished(3400, 3600), false)
  assert.equal(isFinished(3420, 3600), true)
  assert.equal(isFinished(50, null), false)
})

test('a video starts again where it was, from 30 s in and unless it was finished', () => {
  assert.equal(startAt({ position_sec: 29, finished: false }), 0)
  assert.equal(startAt({ position_sec: 30, finished: false }), 30)
  assert.equal(startAt({ position_sec: 300, finished: true }), 0)
  assert.equal(startAt(null), 0)
  assert.equal(canResume({ position_sec: 120, finished: false }), true)
})

test('"Seguir viendo" lists what was started and not finished', () => {
  const items = [
    { video_id: 'a', position_sec: 5, finished: false },
    { video_id: 'b', position_sec: 90, finished: false },
    { video_id: 'c', position_sec: 600, finished: true },
  ]
  assert.deepEqual(continueWatching(items).map((v) => v.video_id), ['b'])
})

test('the bar on a thumbnail', () => {
  assert.equal(watchedRatio({ position_sec: 50, finished: false, duration_sec: 200 }), 0.25)
  assert.equal(watchedRatio({ position_sec: 50, finished: true, duration_sec: 200 }), 1)
  assert.equal(watchedRatio({ position_sec: 50, finished: false, duration_sec: null }), 0)
  assert.equal(watchedRatio({ position_sec: 500, finished: false, duration_sec: 200 }), 1)
})

test('what plays next skips the current video and the finished ones', () => {
  const related = [{ video_id: 'now' }, { video_id: 'done' }, { video_id: 'fresh' }]
  assert.equal(nextUp(related, 'now', (id) => id === 'done')?.video_id, 'fresh')
  assert.equal(nextUp(related, 'now', () => true)?.video_id, 'done')
  assert.equal(nextUp([{ video_id: 'now' }], 'now', () => false), null)
})

test("the newer of the server's entry and this device's mark wins", () => {
  const server = { position_sec: 100, finished: false, watched_at: '2026-12-20T10:00:00+00:00' }
  const before = { position_sec: 50, finished: false, at: Date.parse('2026-12-20T09:00:00Z') }
  const after = { position_sec: 200, finished: false, at: Date.parse('2026-12-20T11:00:00Z') }
  assert.equal(newer(server, before)?.position_sec, 100)
  assert.equal(newer(server, after)?.position_sec, 200)
  assert.equal(newer(null, after)?.position_sec, 200)
  assert.equal(newer(server, null)?.position_sec, 100)
})

test('the marks kept on the device: bad ones dropped, the oldest going first', () => {
  assert.deepEqual(parseMarks('nope'), {})
  assert.deepEqual(parseMarks('{"a":{"position_sec":1,"finished":false,"at":5},"b":{"x":1}}'), {
    a: { position_sec: 1, finished: false, at: 5 },
  })
  let marks = {}
  for (let i = 0; i < 5; i++) marks = addMark(marks, `v${i}`, { position_sec: i, finished: false, at: i }, 3)
  assert.deepEqual(Object.keys(marks).sort(), ['v2', 'v3', 'v4'])
})
