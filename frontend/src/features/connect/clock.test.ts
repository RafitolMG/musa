import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ServerClock } from './clock.ts'

test('a pong gives the offset at the middle of the trip', () => {
  const c = new ServerClock()
  // Sent at 1000 here, answered at 5050 there, back at 1100: the server read
  // its clock at 1050 local, so it runs 4000 ahead.
  c.pong(1000, 5050, 1100)
  assert.equal(c.offset(), 4000)
  assert.equal(c.now(2000), 6000)
  assert.equal(c.until(6500, 2000), 500)
})

test('the sample with the shortest trip wins', () => {
  const c = new ServerClock()
  c.pong(0, 4300, 400) // slow trip: 4100
  c.pong(1000, 5010, 1020) // fast trip: 4000
  c.pong(2000, 6250, 2300)
  assert.equal(c.offset(), 4000)
})

test('only the last 8 samples count', () => {
  const c = new ServerClock()
  c.pong(0, 100, 0) // a perfect trip, offset 100
  for (let i = 1; i <= 8; i++) c.pong(i * 1000, i * 1000 + 50 + 20, i * 1000 + 40)
  assert.equal(c.offset(), 50)
})

test('before any pong the welcome is the estimate, and before that nothing', () => {
  const c = new ServerClock()
  assert.equal(c.offset(), 0)
  c.seed(10_000, 9_000)
  assert.equal(c.offset(), 1000)
  c.pong(9_100, 10_150, 9_200)
  assert.equal(c.offset(), 1000)
  c.reset()
  assert.equal(c.offset(), 0)
})

test('a pong from the past or with junk is ignored', () => {
  const c = new ServerClock()
  c.seed(500, 0)
  c.pong(2000, 9999, 1000)
  c.pong(0, Number.NaN, 10)
  assert.equal(c.offset(), 500)
})
