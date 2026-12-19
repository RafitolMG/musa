import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SeqFilter, afterWelcome, backoffMs, nextRepeat, shownPosition } from './logic.ts'

test('backoff goes 1, 2, 4, 8, 16 and then stays at 30 s', () => {
  assert.deepEqual([0, 1, 2, 3, 4, 5, 6, 20].map((n) => backoffMs(n, 0)), [1000, 2000, 4000, 8000, 16000, 30000, 30000, 30000])
})

test('backoff adds up to 20 % of jitter', () => {
  assert.equal(backoffMs(0, 1), 1200)
  assert.equal(backoffMs(5, 0.5), 33000)
  assert.equal(backoffMs(2, 7), 4800)
  assert.equal(backoffMs(-3, 0), 1000)
})

const anchor = { position: 80, at: 10_000, playing: true, buffering: false, track: { duration_sec: 90 } }

test('a playing device moves on from its anchor', () => {
  assert.equal(shownPosition(anchor, 12_500), 82.5)
  // A clock a little behind the anchor doesn't go back.
  assert.equal(shownPosition(anchor, 9_000), 80)
})

test('the position stops at the end of the song', () => {
  assert.equal(shownPosition(anchor, 30_000), 90)
  assert.equal(shownPosition({ ...anchor, track: { duration_sec: null } }, 30_000), 100)
})

test('paused or buffering, the position is the anchor', () => {
  assert.equal(shownPosition({ ...anchor, playing: false }, 20_000), 80)
  assert.equal(shownPosition({ ...anchor, buffering: true }, 20_000), 80)
  assert.equal(shownPosition({ ...anchor, position: -3, playing: false }, 20_000), 0)
})

test('a state not newer than the last from that connection is dropped', () => {
  const f = new SeqFilter()
  assert.equal(f.accept('d1', 'c1', 5), true)
  assert.equal(f.accept('d1', 'c1', 5), false)
  assert.equal(f.accept('d1', 'c1', 4), false)
  assert.equal(f.accept('d1', 'c1', 6), true)
  // Another connection of the same device counts on its own.
  assert.equal(f.accept('d1', 'c2', 1), true)
  assert.equal(f.accept('d2', 'c1', 1), true)
  f.reset()
  assert.equal(f.accept('d1', 'c1', 1), true)
})

test('back on the socket, a device yields to another active one', () => {
  assert.equal(afterWelcome(true, false), 'yield')
})

test('back on the socket with nobody active, a device claims', () => {
  assert.equal(afterWelcome(false, false), 'claim')
  assert.equal(afterWelcome(false, true), 'claim')
})

test('a claim the server never heard of goes out instead of yielding', () => {
  assert.equal(afterWelcome(true, true), 'claim')
})

test('repeat cycles off, all, one', () => {
  assert.equal(nextRepeat('off'), 'all')
  assert.equal(nextRepeat('all'), 'one')
  assert.equal(nextRepeat('one'), 'off')
})
