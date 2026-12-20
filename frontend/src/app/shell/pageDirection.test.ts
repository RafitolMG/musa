import { test } from 'node:test'
import assert from 'node:assert/strict'
import { pageDirection } from './pageDirection.ts'

test('history pops go back, whatever the pages', () => {
  assert.equal(pageDirection('/playlists/a', '/library', true), 'back')
  assert.equal(pageDirection('/', '/settings', true), 'back')
})

test('opening a page goes forward', () => {
  assert.equal(pageDirection('/library', '/playlists/a', false), 'forward')
  assert.equal(pageDirection('/', '/mixes/m1', false), 'forward')
  assert.equal(pageDirection('/playlists/a', '/artists/X', false), 'forward')
})

test('tabs go the way they sit in the bar', () => {
  assert.equal(pageDirection('/', '/search', false), 'forward')
  assert.equal(pageDirection('/search', '/library', false), 'forward')
  assert.equal(pageDirection('/library', '/', false), 'back')
  assert.equal(pageDirection('/artists/X', '/', false), 'back')
})

test('Vídeos is the last tab', () => {
  assert.equal(pageDirection('/library', '/videos', false), 'forward')
  assert.equal(pageDirection('/videos', '/library', false), 'back')
  assert.equal(pageDirection('/video/abcDEF12345', '/videos', false), 'back')
})

test('up from a page to its own tab goes back', () => {
  assert.equal(pageDirection('/playlists/a', '/library', false), 'back')
  assert.equal(pageDirection('/downloads', '/library', false), 'back')
  assert.equal(pageDirection('/explore/pop', '/search', false), 'back')
})

test('a tab from a page outside the tabs goes forward', () => {
  assert.equal(pageDirection('/settings', '/', false), 'forward')
  assert.equal(pageDirection('/mixes/m1', '/library', false), 'forward')
})
