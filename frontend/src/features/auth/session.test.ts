import { test } from 'node:test'
import assert from 'node:assert/strict'
import { lastAccountOf, opensWithoutSession, returnTo, sessionChange } from './session.ts'

const a = { user_id: 'u-a' }
const b = { user_id: 'u-b' }

test('another tab signing in, out or as someone else', () => {
  assert.equal(sessionChange(null, null), 'same')
  assert.equal(sessionChange(null, a), 'in')
  assert.equal(sessionChange(a, null), 'out')
  assert.equal(sessionChange(a, { ...a }), 'same')
  assert.equal(sessionChange(a, b), 'other')
})

test('only the account whose session ended goes back to its page', () => {
  const state = { from: '/playlists/pl-a?x=1', uid: 'u-a' }
  assert.equal(returnTo(state, 'u-a'), '/playlists/pl-a?x=1')
  assert.equal(returnTo(state, 'u-b'), '/')
})

test('a deep link opened signed out goes back for anyone', () => {
  assert.equal(returnTo({ from: '/library?tab=catalog' }, 'u-b'), '/library?tab=catalog')
  assert.equal(returnTo(null, 'u-a'), '/')
  assert.equal(returnTo({}, 'u-a'), '/')
})

test('nothing but a page of this app is a place to go back to', () => {
  assert.equal(returnTo({ from: 'https://elsewhere.test/' }, 'u-a'), '/')
  assert.equal(returnTo({ from: '/login' }, 'u-a'), '/')
  assert.equal(returnTo({ from: 42 }, 'u-a'), '/')
})

test('without a session only what is saved on the phone opens', () => {
  const saved = (id: string) => id === 'pl-gym' || id === 'liked' || id === 'album:x y'
  assert.equal(opensWithoutSession('/library', '?tab=offline', saved), true)
  assert.equal(opensWithoutSession('/library', '?tab=playlists', saved), false)
  assert.equal(opensWithoutSession('/library', '', saved), false)
  assert.equal(opensWithoutSession('/playlists/pl-gym', '', saved), true)
  assert.equal(opensWithoutSession('/playlists/liked', '', saved), true)
  assert.equal(opensWithoutSession('/playlists/album%3Ax%20y', '', saved), true)
  assert.equal(opensWithoutSession('/playlists/pl-other', '', saved), false)
  assert.equal(opensWithoutSession('/playlists/%E0%A4%A', '', saved), false)
  assert.equal(opensWithoutSession('/', '', saved), false)
  assert.equal(opensWithoutSession('/stats', '', saved), false)
})

test('the account kept is only who it was', () => {
  const kept = lastAccountOf({ user_id: 'u-a', username: 'ana', name: 'Ana', email: 'ana@x.test', role: 'USER' } as never)
  assert.deepEqual(kept, { user_id: 'u-a', username: 'ana', name: 'Ana', surname: null })
})
