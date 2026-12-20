import { test } from 'node:test'
import assert from 'node:assert/strict'
import { NO_TAPS, tap, tapSide, type TapOutcome, type TapSide, type TapState } from './taps.ts'

function run(taps: [TapSide | null, number][]): TapOutcome[] {
  let s: TapState = NO_TAPS
  return taps.map(([side, at]) => {
    const [next, out] = tap(s, side, at)
    s = next
    return out
  })
}

test('the stage is cut in thirds', () => {
  assert.equal(tapSide(10, 300), 'back')
  assert.equal(tapSide(150, 300), null)
  assert.equal(tapSide(290, 300), 'fwd')
})

test('a double tap on a side seeks 10 s', () => {
  const out = run([['back', 0], ['back', 200]])
  assert.deepEqual(out, [{ kind: 'wait' }, { kind: 'seek', side: 'back', step: -10, total: -10 }])
})

test('the taps that follow quickly add up', () => {
  const out = run([['fwd', 0], ['fwd', 150], ['fwd', 600], ['fwd', 1200]])
  assert.deepEqual(
    out.map((o) => (o.kind === 'seek' ? o.total : o.kind)),
    ['wait', 10, 20, 30],
  )
})

test('too slow, or the other side, starts over', () => {
  assert.deepEqual(run([['fwd', 0], ['fwd', 500]]).map((o) => o.kind), ['wait', 'wait'])
  const out = run([['fwd', 0], ['fwd', 100], ['back', 300], ['back', 400]])
  assert.deepEqual(out.map((o) => (o.kind === 'seek' ? o.total : o.kind)), ['wait', 10, 'wait', -10])
  // The run is over once it has gone quiet.
  assert.deepEqual(run([['fwd', 0], ['fwd', 100], ['fwd', 2000]]).map((o) => o.kind), ['wait', 'seek', 'wait'])
})

test('the middle third is a plain tap', () => {
  assert.deepEqual(run([[null, 0], [null, 100]]), [{ kind: 'tap' }, { kind: 'tap' }])
})
