import { test } from 'node:test'
import assert from 'node:assert/strict'
import { createOutbox, type Sent } from './outbox.ts'

function memory() {
  const m = new Map<string, string>()
  return { getItem: (k: string) => m.get(k) ?? null, setItem: (k: string, v: string) => void m.set(k, v), m }
}

function box(opts: { max?: number; maxAgeMs?: number } = {}) {
  const store = memory()
  let t = 1_000_000
  const clock = { now: () => t, go: (ms: number) => (t += ms) }
  const ob = createOutbox<{ v: string }>({ name: 'test', max: opts.max ?? 10, maxAgeMs: opts.maxAgeMs ?? 60_000, store: () => store, now: clock.now })
  return { ob, store, clock }
}

test('what is kept goes out oldest first, with how long ago it was', async () => {
  const { ob, clock } = box()
  ob.add('u1', { v: 'b' }, clock.now() - 5_000)
  ob.add('u1', { v: 'a' }, clock.now() - 9_000)
  clock.go(1_000)
  const seen: [string, number][] = []
  const n = await ob.flush('u1', async (b, ago) => {
    seen.push([b.v, ago])
    return 'sent'
  })
  assert.equal(n, 2)
  assert.deepEqual(seen, [['a', 10], ['b', 6]])
  assert.deepEqual(ob.list('u1'), [])
})

test('each account keeps its own', async () => {
  const { ob } = box()
  ob.add('u1', { v: 'mine' })
  ob.add('u2', { v: 'theirs' })
  const sent: string[] = []
  await ob.flush('u2', async (b) => (sent.push(b.v), 'sent'))
  assert.deepEqual(sent, ['theirs'])
  assert.deepEqual(ob.list('u1').map((e) => e.body.v), ['mine'])
})

test('one that has to wait stops the rest, and stays', async () => {
  const { ob } = box()
  ob.add('u1', { v: 'a' })
  ob.add('u1', { v: 'b' })
  const tried: string[] = []
  assert.equal(await ob.flush('u1', async (b) => (tried.push(b.v), 'retry')), 0)
  assert.deepEqual(tried, ['a'])
  assert.equal(ob.list('u1').length, 2)
  // A throw is a wait too; one refused for good is dropped.
  await ob.flush('u1', async () => {
    throw new Error('offline')
  })
  assert.equal(ob.list('u1').length, 2)
  const results: Sent[] = ['drop', 'sent']
  assert.equal(await ob.flush('u1', async () => results.shift()!), 1)
  assert.equal(ob.list('u1').length, 0)
})

test('it keeps so many and so old at most', () => {
  const { ob, clock } = box({ max: 3, maxAgeMs: 10_000 })
  for (const v of ['a', 'b', 'c', 'd']) ob.add('u1', { v })
  assert.deepEqual(ob.list('u1').map((e) => e.body.v), ['b', 'c', 'd'])
  ob.add('u1', { v: 'old' }, clock.now() - 20_000)
  assert.deepEqual(ob.list('u1').map((e) => e.body.v), ['b', 'c', 'd'])
  clock.go(11_000)
  assert.deepEqual(ob.list('u1'), [])
})

test('a key keeps only the last of its kind', () => {
  const { ob } = box()
  ob.add('u1', { v: 'at 10' }, undefined, 'video1')
  ob.add('u1', { v: 'other' }, undefined, 'video2')
  ob.add('u1', { v: 'at 20' }, undefined, 'video1')
  assert.deepEqual(ob.list('u1').map((e) => e.body.v), ['other', 'at 20'])
  ob.drop('u1', 'video1')
  assert.deepEqual(ob.list('u1').map((e) => e.body.v), ['other'])
})

test('what is kept meanwhile goes out in the same round', async () => {
  const { ob } = box()
  ob.add('u1', { v: 'a' })
  const sent: string[] = []
  await ob.flush('u1', async (b) => {
    sent.push(b.v)
    if (b.v === 'a') ob.add('u1', { v: 'b' })
    return 'sent'
  })
  assert.deepEqual(sent, ['a', 'b'])
})

test('a garbled store reads as empty', () => {
  const { ob, store } = box()
  store.setItem('musa.outbox.test.u1', '{nope')
  assert.deepEqual(ob.list('u1'), [])
  store.setItem('musa.outbox.test.u1', JSON.stringify([{ at: 'x' }, null, 3]))
  assert.deepEqual(ob.list('u1'), [])
})
