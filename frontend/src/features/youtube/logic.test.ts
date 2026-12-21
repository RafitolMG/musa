import { test } from 'node:test'
import assert from 'node:assert/strict'
import { linkMoved, readReturn, syncedJustNow, uploadAge } from './logic.ts'

const NOW = Date.parse('2026-12-20T12:00:00Z')
const ago = (ms: number) => new Date(NOW - ms).toISOString()
const MIN = 60_000
const H = 60 * MIN
const D = 24 * H

test('the upload age takes the largest unit that fits', () => {
  assert.deepEqual(uploadAge(ago(20_000), NOW), { unit: 'now', n: 0 })
  assert.deepEqual(uploadAge(ago(5 * MIN), NOW), { unit: 'min', n: 5 })
  assert.deepEqual(uploadAge(ago(59 * MIN), NOW), { unit: 'min', n: 59 })
  assert.deepEqual(uploadAge(ago(3 * H + 20 * MIN), NOW), { unit: 'h', n: 3 })
  assert.deepEqual(uploadAge(ago(D), NOW), { unit: 'd', n: 1 })
  assert.deepEqual(uploadAge(ago(6 * D), NOW), { unit: 'd', n: 6 })
  assert.deepEqual(uploadAge(ago(15 * D), NOW), { unit: 'wk', n: 2 })
  assert.deepEqual(uploadAge(ago(45 * D), NOW), { unit: 'mo', n: 1 })
  assert.deepEqual(uploadAge(ago(800 * D), NOW), { unit: 'yr', n: 2 })
})

test('an upload in the future is new, and a bad date has no age', () => {
  assert.deepEqual(uploadAge(new Date(NOW + 5 * MIN).toISOString(), NOW), { unit: 'now', n: 0 })
  assert.equal(uploadAge('yesterday', NOW), null)
})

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

test('the return from HomeAuth is read and taken off the query', () => {
  assert.equal(readReturn(''), null)
  assert.equal(readReturn('?type=videos'), null)
  assert.deepEqual(readReturn('?google=connected'), { result: 'linked', rest: '' })
  assert.deepEqual(readReturn('?a=1&google=error'), { result: 'error', rest: '?a=1' })
  // Cancelled, or anything else: not connected.
  assert.deepEqual(readReturn('?google=denied'), { result: 'error', rest: '' })
  assert.deepEqual(readReturn('?google=whatever'), { result: 'error', rest: '' })
  assert.equal(readReturn('?youtube=linked'), null)
})
