import { test } from 'node:test'
import assert from 'node:assert/strict'
import { CarError, TimeoutError, failureOf, latest, withTimeout } from './carLogic.ts'

test('withTimeout passes the result through, or rejects with TimeoutError', async () => {
  assert.equal(await withTimeout(Promise.resolve(7), 50), 7)
  await assert.rejects(withTimeout(new Promise(() => {}), 10), TimeoutError)
  await assert.rejects(withTimeout(Promise.reject(new Error('boom')), 50), /boom/)
})

test('failures: 401 is auth, 404 not found, 5xx and no connection network', () => {
  assert.equal(failureOf(Object.assign(new Error('401'), { status: 401 })), 'auth')
  assert.equal(failureOf(Object.assign(new Error('404'), { status: 404 })), 'notFound')
  assert.equal(failureOf(Object.assign(new Error('502'), { status: 502 })), 'network')
  assert.equal(failureOf(Object.assign(new Error('400'), { status: 400 })), 'other')
  assert.equal(failureOf(new TypeError('Failed to fetch')), 'network')
  assert.equal(failureOf(new TypeError("Cannot read properties of undefined (reading 'x')")), 'other')
  assert.equal(failureOf(new TimeoutError()), 'network')
  assert.equal(failureOf(new CarError('notFound')), 'notFound')
  assert.equal(failureOf(undefined), 'other')
})

test('only the last request from the car stays current', () => {
  const begin = latest()
  const first = begin()
  assert.equal(first(), true)
  const second = begin()
  assert.equal(first(), false)
  assert.equal(second(), true)
})
