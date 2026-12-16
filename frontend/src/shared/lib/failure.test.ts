import { test } from 'node:test'
import assert from 'node:assert/strict'
import { failureOf } from './failure.ts'

test('a bad or missing id is not found', () => {
  assert.equal(failureOf(400), 'notFound')
  assert.equal(failureOf(404), 'notFound')
})

test('rate limits and upstream outages have their own reading', () => {
  assert.equal(failureOf(429), 'tooMany')
  for (const s of [502, 503, 504]) assert.equal(failureOf(s), 'unavailable')
})

test('anything else, network errors included, is a plain failure', () => {
  assert.equal(failureOf(500), 'other')
  assert.equal(failureOf(undefined), 'other')
})
