import { test } from 'node:test'
import assert from 'node:assert/strict'
import { TimeoutError, withTimeout } from './carLogic.ts'

test('withTimeout passes the result through, or rejects with TimeoutError', async () => {
  assert.equal(await withTimeout(Promise.resolve(7), 50), 7)
  await assert.rejects(withTimeout(new Promise(() => {}), 10), TimeoutError)
  await assert.rejects(withTimeout(Promise.reject(new Error('boom')), 50), /boom/)
})
