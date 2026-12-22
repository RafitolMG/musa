import assert from 'node:assert/strict'
import { test } from 'node:test'
import { coverSource, frameUrl, sharpCards } from './coverSource.ts'
import { backgroundAllowed, isMetered, parseBackgroundNet, trackConnection, type ConnectionType } from './metered.ts'

test('iOS on mobile data is metered, though its WebView says nothing', () => {
  assert.equal(isMetered('cellular', undefined), true)
  assert.equal(isMetered('wifi', undefined), false)
  assert.equal(isMetered('none', undefined), false)
})

test('the plugin has the say over navigator.connection when it knows', () => {
  assert.equal(isMetered('wifi', { type: 'cellular' }), false)
  assert.equal(isMetered('cellular', { type: 'wifi' }), true)
})

test('until the plugin answers, or when it does not know, navigator.connection does', () => {
  assert.equal(isMetered(undefined, { type: 'cellular' }), true)
  assert.equal(isMetered('unknown', { type: 'cellular' }), true)
  assert.equal(isMetered(undefined, { type: 'wifi' }), false)
  assert.equal(isMetered('unknown', undefined), false)
  // The web, and iOS before the first answer.
  assert.equal(isMetered(undefined, undefined), false)
})

test('data saver is metered whatever the connection', () => {
  assert.equal(isMetered('wifi', { type: 'wifi', saveData: true }), true)
  assert.equal(isMetered(undefined, { saveData: true }), true)
})

test('an iPhone on mobile data gets the light frame on cards', () => {
  const card = (metered: boolean) => coverSource(frameUrl('vashJEQx5fE', 'hqdefault'), 'md', sharpCards(3, metered)).src
  assert.equal(card(isMetered('cellular', undefined)), frameUrl('vashJEQx5fE', 'hqdefault'))
  assert.equal(card(isMetered('wifi', undefined)), frameUrl('vashJEQx5fE', 'maxresdefault'))
})

/** A stand-in for the Network plugin: answers getStatus when told to, and
 *  fires change events on demand. */
function fakeNetwork() {
  const asked: ((type: ConnectionType) => void)[] = []
  let listener: ((s: { connectionType: ConnectionType }) => void) | undefined
  return {
    source: {
      getStatus: () => new Promise<{ connectionType: ConnectionType }>((resolve) => {
        asked.push((connectionType) => resolve({ connectionType }))
      }),
      addListener: async (_: 'networkStatusChange', fn: (s: { connectionType: ConnectionType }) => void) => {
        listener = fn
        return { remove: async () => undefined }
      },
    },
    answer: (i: number, type: ConnectionType) => asked[i](type),
    change: (type: ConnectionType) => listener!({ connectionType: type }),
    get questions() {
      return asked.length
    },
  }
}

const settle = () => new Promise((r) => setTimeout(r, 0))

test('the tracker keeps the first answer', async () => {
  const net = fakeNetwork()
  const t = trackConnection(net.source)
  assert.equal(t.type(), undefined)
  net.answer(0, 'cellular')
  await settle()
  assert.equal(t.type(), 'cellular')
})

test('a change event wins over an answer asked for before it', async () => {
  const net = fakeNetwork()
  const t = trackConnection(net.source)
  await settle()
  net.change('wifi')
  net.answer(0, 'cellular')
  await settle()
  assert.equal(t.type(), 'wifi')
  net.change('cellular')
  assert.equal(t.type(), 'cellular')
})

test('refresh asks again, and only the latest question counts', async () => {
  const net = fakeNetwork()
  const t = trackConnection(net.source)
  t.refresh()
  assert.equal(net.questions, 2)
  net.answer(1, 'cellular')
  net.answer(0, 'wifi')
  await settle()
  assert.equal(t.type(), 'cellular')
})

test('a plugin that fails leaves it to navigator.connection', async () => {
  const t = trackConnection({
    getStatus: () => Promise.reject(new Error('not implemented')),
    addListener: () => Promise.reject(new Error('not implemented')),
  })
  await settle()
  assert.equal(t.type(), undefined)
  assert.equal(isMetered(t.type(), { type: 'cellular' }), true)
})

test('downloads made on their own wait for Wi-Fi unless mobile data is allowed too', () => {
  assert.equal(parseBackgroundNet(null), 'wifi')
  assert.equal(parseBackgroundNet('something old'), 'wifi')
  assert.equal(parseBackgroundNet('any'), 'any')
  assert.equal(backgroundAllowed('wifi', true, false), true)
  assert.equal(backgroundAllowed('wifi', true, true), false)
  assert.equal(backgroundAllowed('any', true, true), true)
  // Nothing at all with no connection.
  assert.equal(backgroundAllowed('any', false, false), false)
  assert.equal(backgroundAllowed('wifi', false, false), false)
})
