import { test } from 'node:test'
import assert from 'node:assert/strict'
import { spreadPreviews } from './spreadPreviews.ts'

test('previews spread evenly through the tracks, both in their own order', () => {
  const items = Array.from({ length: 11 }, (_, i) => `c${i}`)
  const out = spreadPreviews(items, ['p0', 'p1', 'p2', 'p3'])
  assert.equal(out.length, 15)
  assert.deepEqual(out.filter((x) => x.startsWith('c')), items)
  assert.deepEqual(out.filter((x) => x.startsWith('p')), ['p0', 'p1', 'p2', 'p3'])
  assert.deepEqual(
    out.flatMap((x, i) => (x.startsWith('p') ? [i] : [])),
    [3, 6, 9, 12],
  )
})

test('with one side empty the other comes back as it was', () => {
  assert.deepEqual(spreadPreviews(['a', 'b'], []), ['a', 'b'])
  assert.deepEqual(spreadPreviews([], ['p']), ['p'])
})

test('more previews than tracks keeps every one', () => {
  const out = spreadPreviews(['a'], ['p0', 'p1', 'p2'])
  assert.deepEqual([...out].sort(), ['a', 'p0', 'p1', 'p2'])
  assert.equal(out.length, 4)
})
