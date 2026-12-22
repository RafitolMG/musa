import { test } from 'node:test'
import assert from 'node:assert/strict'
import { returnTo } from './session.ts'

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
