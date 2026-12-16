import { test } from 'node:test'
import assert from 'node:assert/strict'
import { detailText, errorKey } from './errors.ts'

test('a validation error reads as its fields and problems', () => {
  const detail = [
    { loc: ['body', 'source'], msg: 'String should have at most 262144 characters', type: 'string_too_long' },
    { loc: ['query', 'limit'], msg: 'Input should be a valid integer' },
  ]
  assert.equal(
    detailText(detail),
    'source: String should have at most 262144 characters; query.limit: Input should be a valid integer',
  )
})

test('plain and missing details stay readable', () => {
  assert.equal(detailText('not your playlist'), 'not your playlist')
  assert.equal(detailText(null), '')
  assert.equal(detailText({ code: 'x' }), '{"code":"x"}')
})

test('known failures get their own message, the rest by status', () => {
  assert.deepEqual(errorKey(409, 'playlist limit reached (500)'), { key: 'apiError.playlistLimit', params: { n: 500 } })
  assert.deepEqual(errorKey(409, "this import can't be retried — paste the list again"), { key: 'apiError.cantRetry' })
  assert.deepEqual(errorKey(409, 'Job is not active (status=done).'), { key: 'apiError.conflict' })
  assert.deepEqual(errorKey(429, 'too many requests — slow down a moment'), { key: 'apiError.tooMany' })
  assert.deepEqual(errorKey(502, ''), { key: 'apiError.server' })
  assert.equal(errorKey(400, 'invalid url'), null)
})
