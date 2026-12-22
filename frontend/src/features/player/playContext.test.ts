import { test } from 'node:test'
import assert from 'node:assert/strict'
import { restorePlayContext, setPlayContext, setPlayingDevice, setSentPlayContext, shownPlayContext, takeRemotePlayContext } from './playContext.ts'

const mine = { label: 'Mine', to: '/playlists/a', kind: 'playlist' }
const sentOne = { label: 'Rels B', to: '/artists/Rels%20B', kind: 'artist', id: 'UC1' }

test('a queue sent to the device that plays is what the pages see', () => {
  restorePlayContext(mine)
  setPlayingDevice('here')
  setPlayContext(sentOne)
  const ctx = takeRemotePlayContext()
  assert.deepEqual(ctx, sentOne)
  setSentPlayContext('B', ctx)
  setPlayingDevice('B')
  assert.deepEqual(shownPlayContext(), sentOne)
  // Another device plays: its queue didn't go from here.
  setPlayingDevice('C')
  assert.equal(shownPlayContext(), null)
  // Back here: this device's own queue.
  setPlayingDevice('here')
  assert.deepEqual(shownPlayContext(), mine)
  setPlayingDevice('B')
  assert.equal(shownPlayContext(), null)
})

test('the queue handed over at a switch goes with the device it made active', () => {
  setPlayingDevice('here')
  restorePlayContext(mine)
  setSentPlayContext(null, mine)
  setPlayingDevice('B')
  assert.deepEqual(shownPlayContext(), mine)
  // Nothing known about who plays: the queue here.
  setPlayingDevice(null)
  assert.deepEqual(shownPlayContext(), mine)
})
