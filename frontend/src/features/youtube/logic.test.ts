import { test } from 'node:test'
import assert from 'node:assert/strict'
import { linkMoved, readReturn, syncedJustNow } from './logic.ts'

const NOW = Date.parse('2026-12-20T12:00:00Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()

test('the lists are asked again when the link or its sync changes', () => {
  const ok = { available: true, linked: true, state: 'ok', synced_at: '2026-12-20T10:00:00Z' }
  assert.equal(linkMoved(undefined, ok), false)
  assert.equal(linkMoved(ok, { ...ok }), false)
  assert.equal(linkMoved({ ...ok, state: 'syncing' }, ok), true)
  assert.equal(linkMoved(ok, { ...ok, synced_at: '2026-12-20T11:00:00Z' }), true)
  assert.equal(linkMoved({ available: true, linked: false }, ok), true)
  assert.equal(linkMoved(ok, { available: true, linked: false }), true)
  // Revoked keeps what was synced: nothing to ask again.
  assert.equal(linkMoved(ok, { ...ok, state: 'revoked' }), false)
})

test('a sync within the last minute is still fresh', () => {
  assert.equal(syncedJustNow(null, NOW), false)
  assert.equal(syncedJustNow(ago(20_000), NOW), true)
  assert.equal(syncedJustNow(ago(61_000), NOW), false)
  assert.equal(syncedJustNow('nonsense', NOW), false)
})

test('the return from Google is read and taken off the query', () => {
  assert.equal(readReturn(''), null)
  assert.equal(readReturn('?type=videos'), null)
  assert.deepEqual(readReturn('?youtube=linked'), { result: 'linked', rest: '' })
  assert.deepEqual(readReturn('?a=1&youtube=error'), { result: 'error', rest: '?a=1' })
  // Anything else is not a success.
  assert.deepEqual(readReturn('?youtube=whatever'), { result: 'error', rest: '' })
})
