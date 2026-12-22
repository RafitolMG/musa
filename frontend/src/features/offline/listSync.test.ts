import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SYNC_EVERY_MS, SYNC_GAP_MS, listsToSync, syncDue, syncLists, type ServerList, type SyncIO } from './listSync.ts'
import { collectionKey, type Manifest } from './manifest.ts'

function manifest(): Manifest {
  return {
    tracks: [],
    playlists: {
      [collectionKey('u', 'gym')]: { name: 'Gym', user: 'u', id: 'gym' },
      [collectionKey('u', 'liked')]: { name: 'Liked', user: 'u', id: 'liked' },
      [collectionKey('u', 'album:x|y')]: { name: 'X', user: 'u', id: 'album:x|y' },
      [collectionKey('u', 'sunday')]: { name: 'Sunday', user: 'u', id: 'sunday' },
      [collectionKey('v', 'other')]: { name: 'Other', user: 'v', id: 'other' },
    },
  }
}

const list = (name: string): ServerList => ({ name, tracks: [], cover: null })

function fakeIO(m: Manifest, answers: Record<string, ServerList | 'gone' | 'stop'>) {
  let clock = 1_000_000
  let metered = false
  const log = { fetched: [] as { id: string; at: number }[], applied: [] as string[], dropped: [] as string[] }
  const io: SyncIO = {
    manifest: () => m,
    user: 'u',
    fetch: async (id) => {
      log.fetched.push({ id, at: clock })
      return answers[id] ?? 'stop'
    },
    apply: async (id) => {
      log.applied.push(id)
      clock += 5_000
    },
    drop: async (id) => {
      log.dropped.push(id)
      delete m.playlists[collectionKey('u', id)]
    },
    mayFetch: () => !metered,
    sleep: async (ms) => {
      clock += ms
    },
    now: () => clock,
    cancelled: () => false,
  }
  return { io, log, meter: (v: boolean) => (metered = v) }
}

test('only the playlists of the account signed in are synced, not Liked Songs nor albums', () => {
  assert.deepEqual(listsToSync(manifest(), 'u'), ['gym', 'sunday'])
  assert.deepEqual(listsToSync(manifest(), 'v'), ['other'])
})

test('each list is asked for once, a gap apart from the end of the last one', async () => {
  const f = fakeIO(manifest(), { gym: list('Gym 2'), sunday: list('Sunday') })
  assert.deepEqual(await syncLists(f.io), { synced: 2, dropped: 0, stopped: false })
  assert.deepEqual(f.log.applied, ['gym', 'sunday'])
  const [a, b] = f.log.fetched
  // The first apply took 5 s: the gap counts from its end.
  assert.ok(b.at - a.at >= 5_000 + SYNC_GAP_MS)
})

test('a list deleted or made private takes its copy with it; the rest go on', async () => {
  const m = manifest()
  const f = fakeIO(m, { gym: 'gone', sunday: list('Sunday') })
  assert.deepEqual(await syncLists(f.io), { synced: 1, dropped: 1, stopped: false })
  assert.deepEqual(f.log.dropped, ['gym'])
  assert.equal(m.playlists[collectionKey('u', 'gym')], undefined)
})

test('a lost connection stops the run and touches nothing', async () => {
  const f = fakeIO(manifest(), { gym: 'stop', sunday: list('Sunday') })
  assert.deepEqual(await syncLists(f.io), { synced: 0, dropped: 0, stopped: true })
  assert.deepEqual(f.log.fetched.map((x) => x.id), ['gym'])
  assert.deepEqual(f.log.dropped, [])
})

test('nothing is asked for on a connection the user keeps for other things', async () => {
  const f = fakeIO(manifest(), { gym: list('Gym'), sunday: list('Sunday') })
  f.meter(true)
  assert.equal((await syncLists(f.io)).stopped, true)
  assert.equal(f.log.fetched.length, 0)
})

test('a list removed while the run goes is skipped', async () => {
  const m = manifest()
  const f = fakeIO(m, { gym: list('Gym'), sunday: list('Sunday') })
  const apply = f.io.apply
  f.io.apply = async (id, l) => {
    await apply(id, l)
    delete m.playlists[collectionKey('u', 'sunday')]
  }
  assert.deepEqual(await syncLists(f.io), { synced: 1, dropped: 0, stopped: false })
})

test('a run is due on the first start and once a while has gone by', () => {
  assert.equal(syncDue(null, 1_000), true)
  assert.equal(syncDue(1_000, 1_000 + SYNC_EVERY_MS - 1), false)
  assert.equal(syncDue(1_000, 1_000 + SYNC_EVERY_MS), true)
  // A clock put back.
  assert.equal(syncDue(5_000, 1_000), true)
})
