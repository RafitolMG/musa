import { test } from 'node:test'
import assert from 'node:assert/strict'
import { bufferedEnd, mayRefresh, pickEngine, refreshAt, REFRESH_MIN_GAP_MS, type Engine, type EngineEnv } from './playback.ts'

const chromium: EngineEnv = { apple: false, nativeHls: true, mse: true }
const safari: EngineEnv = { apple: true, nativeHls: true, mse: true }
const iphone: EngineEnv = { apple: true, nativeHls: true, mse: false }
const both = { hls: true, progressive: true }

test('Chromium uses hls.js even though it answers "maybe" to HLS', () => {
  assert.equal(pickEngine(chromium, both), 'hlsjs')
})

test("WebKit plays HLS with its own player, hls.js only if that fails", () => {
  assert.equal(pickEngine(safari, both), 'native')
  assert.equal(pickEngine(safari, both, new Set<Engine>(['native'])), 'hlsjs')
  assert.equal(pickEngine(iphone, both), 'native')
  assert.equal(pickEngine(iphone, both, new Set<Engine>(['native'])), 'progressive')
})

test('the progressive MP4 is the last resort, then nothing', () => {
  assert.equal(pickEngine(chromium, both, new Set<Engine>(['hlsjs'])), 'progressive')
  assert.equal(pickEngine(chromium, both, new Set<Engine>(['hlsjs', 'progressive'])), null)
  assert.equal(pickEngine({ apple: false, nativeHls: false, mse: false }, both), 'progressive')
})

test('a browser without MSE but with HLS of its own plays it natively', () => {
  assert.equal(pickEngine({ apple: false, nativeHls: true, mse: false }, both), 'native')
})

test('what the server has decides too', () => {
  assert.equal(pickEngine(chromium, { hls: false, progressive: true }), 'progressive')
  assert.equal(pickEngine(chromium, { hls: true, progressive: false }, new Set<Engine>(['hlsjs'])), null)
  assert.equal(pickEngine(chromium, { hls: false, progressive: false }), null)
})

test('fresh URLs are asked for a while before the token runs out', () => {
  const t0 = 1_000_000
  // 6 h: ten minutes ahead.
  assert.equal(refreshAt(t0, 6 * 3600), t0 + 6 * 3600_000 - 10 * 60_000)
  // 2 min: half a minute ahead, never less.
  assert.equal(refreshAt(t0, 120), t0 + 90_000)
  // 20 s: right away.
  assert.equal(refreshAt(t0, 20), t0)
  assert.equal(refreshAt(t0, -5), t0)
})

test('a second refresh too soon is refused', () => {
  assert.equal(mayRefresh(null, 5), true)
  assert.equal(mayRefresh(1000, 1000 + REFRESH_MIN_GAP_MS - 1), false)
  assert.equal(mayRefresh(1000, 1000 + REFRESH_MIN_GAP_MS), true)
})

test('the buffered stretch is the one holding the position', () => {
  const ranges = (...r: [number, number][]) => ({ length: r.length, start: (i: number) => r[i][0], end: (i: number) => r[i][1] })
  assert.equal(bufferedEnd(ranges([0, 12], [30, 50]), 5), 12)
  assert.equal(bufferedEnd(ranges([0, 12], [30, 50]), 31), 50)
  assert.equal(bufferedEnd(ranges([0, 12], [30, 50]), 20), 0)
  // Landed a hair before the range after a seek.
  assert.equal(bufferedEnd(ranges([30, 50]), 29.8), 50)
  assert.equal(bufferedEnd(ranges(), 3), 0)
})
