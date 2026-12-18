import { test } from 'node:test'
import assert from 'node:assert/strict'
import { ListeningSession, classifyListen } from './listeningSession.ts'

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

test('a session moved to another device goes on there', () => {
  const a = new ListeningSession()
  a.record('x', 'complete')
  a.record('y', 'skip')
  const b = new ListeningSession()
  b.record('mine', 'complete')
  b.adopt(a.snapshot())
  assert.equal(b.id, a.id)
  assert.deepEqual(b.context('z'), [
    { video_id: 'x', skipped: false },
    { video_id: 'y', skipped: true },
    { video_id: 'z', skipped: false },
  ])
  // The copy is its own: what plays here doesn't rewrite the other.
  b.record('z', 'complete')
  assert.equal(a.playedIds().length, 2)
})
