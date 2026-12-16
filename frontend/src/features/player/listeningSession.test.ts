import { test } from 'node:test'
import assert from 'node:assert/strict'
import { classifyListen } from './listeningSession.ts'

test('leaving early is a skip, later a partial listen, near the end complete', () => {
  assert.equal(classifyListen(10, 200, false), 'skip')
  assert.equal(classifyListen(60, 200, false), 'partial')
  assert.equal(classifyListen(185, 200, false), 'complete')
  assert.equal(classifyListen(5, 200, true), 'complete')
})

test('a listen cut short by the app is never a skip', () => {
  assert.equal(classifyListen(10, 200, false, true), 'partial')
  assert.equal(classifyListen(190, 200, false, true), 'complete')
})
