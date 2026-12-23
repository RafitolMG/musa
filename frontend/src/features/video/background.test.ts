import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createPlayHold, pictureBox, type PlayState } from './background.ts'

test('the picture of a 16:9 video fills a 16:9 player', () => {
  const box = { x: 0, y: 56, width: 400, height: 225 }
  assert.deepEqual(pictureBox(box, 1280, 720), box)
})

test('a narrower video sits in the middle, with bars on its sides', () => {
  assert.deepEqual(pictureBox({ x: 0, y: 0, width: 400, height: 225 }, 1080, 1920), { x: 136.71875, y: 0, width: 126.5625, height: 225 })
  assert.deepEqual(pictureBox({ x: 10, y: 0, width: 400, height: 400 }, 1600, 900), { x: 10, y: 87.5, width: 400, height: 225 })
})

test('before the video says its size, the whole player', () => {
  const box = { x: 0, y: 0, width: 400, height: 225 }
  assert.deepEqual(pictureBox(box, 0, 0), box)
})

function hold() {
  const sent: PlayState[] = []
  let now = 0
  let timers: { at: number; fn: () => void }[] = []
  const h = createPlayHold((s) => sent.push(s), (fn, ms) => timers.push({ at: now + ms, fn }))
  /** Time goes on by `ms`, running what was due. */
  const tick = (ms = 0) => {
    now += ms
    const due = timers.filter((t) => t.at <= now)
    timers = timers.filter((t) => t.at > now)
    due.forEach((t) => t.fn())
    if (timers.some((t) => t.at <= now)) tick()
  }
  return { h, sent, tick }
}

test('only the last say of a tick goes out', () => {
  const { h, sent, tick } = hold()
  const a = {}
  h.set(a, { playing: true, width: 16, height: 9 })
  h.set(a, { playing: false })
  h.set(a, { playing: true, width: 1280, height: 720 })
  tick()
  assert.deepEqual(sent, [{ playing: true, width: 1280, height: 720 }])
})

test('one video ending and the next one starting: the app hears nothing', () => {
  const { h, sent, tick } = hold()
  const first = {}
  const next = {}
  h.set(first, { playing: true, width: 16, height: 9 })
  tick()
  h.set(first, null)
  h.set(next, { playing: true, width: 16, height: 9 })
  tick()
  assert.deepEqual(sent, [{ playing: true, width: 16, height: 9 }])
})

test('a player that has gone lets go of nothing the next one holds', () => {
  const { h, sent, tick } = hold()
  const first = {}
  const next = {}
  h.set(first, { playing: true })
  h.set(next, { playing: true, width: 4, height: 3 })
  tick()
  h.set(first, null)
  tick()
  assert.deepEqual(sent, [{ playing: true, width: 4, height: 3 }])
  h.set(next, null)
  tick()
  assert.deepEqual(sent.at(-1), { playing: false })
})

test('going to the next video, the app waits for it while it loads', () => {
  const { h, sent, tick } = hold()
  const first = {}
  h.set(first, { playing: true, width: 16, height: 9 })
  tick()
  h.set(first, null, 15_000)
  tick(3_000)
  const next = {}
  h.set(next, { playing: true, width: 4, height: 3 })
  tick(20_000)
  assert.deepEqual(sent, [
    { playing: true, width: 16, height: 9 },
    { playing: true, width: 4, height: 3 },
  ])
})

test('a next video that never comes lets the app go once the wait is over', () => {
  const { h, sent, tick } = hold()
  const first = {}
  h.set(first, { playing: true })
  tick()
  h.set(first, null, 15_000)
  tick(14_000)
  assert.equal(sent.length, 1)
  tick(1_000)
  assert.deepEqual(sent.at(-1), { playing: false })
})

test('nothing to wait for when it was not playing', () => {
  const { h, sent, tick } = hold()
  const first = {}
  h.set(first, { playing: true })
  tick()
  h.set(first, { playing: false })
  h.set(first, null, 15_000)
  tick()
  assert.deepEqual(sent.at(-1), { playing: false })
})
