import { test } from 'node:test'
import assert from 'node:assert/strict'
import { sessionPosition } from './sessionSync.ts'

test('a track the element does not hold yet starts at 0 with its own length', () => {
  const previous = { duration: 210, currentTime: 90 }
  assert.deepEqual(sessionPosition(false, previous, 185), { duration: 185, position: 0 })
  assert.deepEqual(sessionPosition(false, previous, null), { duration: 0, position: 0 })
})

test('the element is read once it holds the track', () => {
  assert.deepEqual(sessionPosition(true, { duration: 200.5, currentTime: 12 }, 201), {
    duration: 200.5,
    position: 12,
  })
})

test('the known length stands in until the metadata arrives', () => {
  assert.deepEqual(sessionPosition(true, { duration: NaN, currentTime: 0 }, 185), {
    duration: 185,
    position: 0,
  })
  assert.deepEqual(sessionPosition(true, { duration: Infinity, currentTime: 30 }, 0), {
    duration: 0,
    position: 30,
  })
})
