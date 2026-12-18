import { test } from 'node:test'
import assert from 'node:assert/strict'
import { cssMs } from './cssMs.ts'

test('a duration reads the same as written and as the build leaves it', () => {
  assert.equal(cssMs('200ms', 1), 200)
  assert.equal(cssMs('.2s', 1), 200)
  assert.equal(cssMs(' .12s', 1), 120)
  assert.equal(cssMs('0.32s ', 1), 320)
  assert.equal(cssMs('0s', 1), 0)
})

test('without a time it falls back', () => {
  assert.equal(cssMs(undefined, 120), 120)
  assert.equal(cssMs('', 120), 120)
  assert.equal(cssMs('200', 120), 120)
  assert.equal(cssMs('auto', 120), 120)
})
