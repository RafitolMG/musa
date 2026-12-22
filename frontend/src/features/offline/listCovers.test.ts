import { test } from 'node:test'
import assert from 'node:assert/strict'
import { FETCH_GAP_MS } from './coverRefresh.ts'
import { backfillListCovers, syncListCover, type BackfillIO, type VisibleLists } from './listCovers.ts'
import { audioRel, collectionKey, type CollectionMeta, type Manifest } from './manifest.ts'

const COVER = 'https://musa.example/api/playlist-covers/0123456789abcdef0123456789abcdef.jpg'
const NEWER = 'https://musa.example/api/playlist-covers/fedcba9876543210fedcba9876543210.jpg'
const cover = (n: number) => `https://musa.example/api/playlist-covers/${String(n).padStart(32, '0')}.jpg`

type Remote = 'ok' | 404 | 'offline'

/** `user`'s saved lists by id, each with one song. */
function manifest(lists: Record<string, Partial<CollectionMeta>>, user = 'u'): Manifest {
  const m: Manifest = { tracks: [], playlists: {} }
  for (const [id, meta] of Object.entries(lists)) {
    const key = collectionKey(user, id)
    m.playlists[key] = { name: id, user, id, ...meta }
    m.tracks.push({
      video_id: `v-${id}`,
      codec: 'mp3',
      bitrate: '320',
      title: null,
      artist: null,
      duration_sec: null,
      thumbnail_url: null,
      source_url: '',
      audioFile: audioRel(`v-${id}`, 'mp3', '320'),
      coverFile: null,
      bytes: 1,
      playlistIds: [key],
    })
  }
  return m
}

function fakeIO(m: Manifest, remote: Record<string, Remote> = {}, lists: VisibleLists | null = null) {
  const files = new Set<string>()
  let clock = 1_000_000
  const log = { requests: [] as { url: string; at: number }[], listings: 0, saves: 0, removed: [] as string[], changed: 0 }
  let metered = false
  let cancelAfter = Infinity
  let saveFails = false
  const io: BackfillIO = {
    user: 'u',
    manifest: () => m,
    download: async (url, file) => {
      log.requests.push({ url, at: clock })
      if (log.requests.length >= cancelAfter) cancelAfter = -1
      const r = remote[url] ?? 'ok'
      if (r === 'offline') throw Object.assign(new Error('Failed to connect'), { code: 'OS-PLUG-FLTR-0008' })
      files.add(file)
      if (r === 404) throw Object.assign(new Error('HTTP error'), { code: 'OS-PLUG-FLTR-0010', data: { httpStatus: 404 } })
    },
    remove: async (paths) => {
      for (const p of paths) {
        files.delete(p)
        log.removed.push(p)
      }
    },
    exclusive: (fn) => fn(),
    save: async () => {
      if (saveFails) throw new Error('ENOSPC')
      log.saves++
    },
    changed: () => {
      log.changed++
    },
    now: () => clock,
    lists: async () => {
      log.listings++
      return lists
    },
    mayFetch: () => !metered,
    sleep: async (ms) => {
      clock += ms
    },
    cancelled: () => cancelAfter < 0,
  }
  return {
    io,
    files,
    log,
    meter: (v: boolean) => (metered = v),
    cancelAfterRequests: (n: number) => (cancelAfter = n),
    failSaves: () => (saveFails = true),
  }
}

const meta = (m: Manifest, id: string, user = 'u') => m.playlists[collectionKey(user, id)]
const visible = (covers: Record<string, string | null>, complete = true): VisibleLists => ({ covers: new Map(Object.entries(covers)), complete })

// ── Following the list ───────────────────────────────────────────────────────

test('a changed cover is fetched under a new name and the old file goes after the save', async () => {
  const m = manifest({ gym: { coverUrl: COVER, coverFile: 'offline/old.jpg' } })
  const f = fakeIO(m)
  f.files.add('offline/old.jpg')
  await syncListCover(f.io, collectionKey('u', 'gym'), NEWER)
  const now = meta(m, 'gym')
  assert.equal(now.coverUrl, NEWER)
  assert.match(now.coverFile!, /^offline\/list__u_gym__[0-9a-z]+\.jpg$/)
  assert.deepEqual([...f.files], [now.coverFile])
  assert.deepEqual([f.log.saves, f.log.changed], [1, 1])
  assert.deepEqual(f.log.removed, ['offline/old.jpg'])
})

test('an unchanged cover, or a list not saved, asks for nothing', async () => {
  const m = manifest({ gym: { coverUrl: COVER, coverFile: 'offline/old.jpg' } })
  const f = fakeIO(m)
  await syncListCover(f.io, collectionKey('u', 'gym'), COVER)
  await syncListCover(f.io, collectionKey('u', 'other'), COVER)
  await syncListCover(f.io, collectionKey('v', 'gym'), NEWER)
  assert.deepEqual([f.log.requests.length, f.log.saves, f.log.changed], [0, 0, 0])
})

test('a cover taken off the list takes its file with it', async () => {
  const m = manifest({ gym: { coverUrl: COVER, coverFile: 'offline/old.jpg' } })
  const f = fakeIO(m)
  await syncListCover(f.io, collectionKey('u', 'gym'), null)
  assert.deepEqual([meta(m, 'gym').coverUrl, meta(m, 'gym').coverFile], [null, null])
  assert.equal(f.log.requests.length, 0)
  assert.deepEqual(f.log.removed, ['offline/old.jpg'])
})

test('with no connection the old cover stays, and the next look tries again', async () => {
  const m = manifest({ gym: { coverUrl: COVER, coverFile: 'offline/old.jpg' } })
  const f = fakeIO(m, { [NEWER]: 'offline' })
  await syncListCover(f.io, collectionKey('u', 'gym'), NEWER)
  assert.deepEqual([meta(m, 'gym').coverUrl, meta(m, 'gym').coverFile], [COVER, 'offline/old.jpg'])
  assert.deepEqual([f.log.saves, f.files.size], [0, 0])
  f.io.download = async (_url, file) => void f.files.add(file)
  await syncListCover(f.io, collectionKey('u', 'gym'), NEWER)
  assert.equal(meta(m, 'gym').coverUrl, NEWER)
})

test('a cover the server has no file for is remembered without one', async () => {
  const m = manifest({ gym: {} })
  const f = fakeIO(m, { [COVER]: 404 })
  await syncListCover(f.io, collectionKey('u', 'gym'), COVER)
  assert.deepEqual([meta(m, 'gym').coverUrl, meta(m, 'gym').coverFile], [COVER, null])
  assert.equal(f.files.size, 0)
  await syncListCover(f.io, collectionKey('u', 'gym'), COVER)
  assert.equal(f.log.requests.length, 1)
})

test('a list removed while its cover was on the way does not keep it', async () => {
  const m = manifest({ gym: {} })
  const f = fakeIO(m)
  const download = f.io.download
  f.io.download = async (url, file) => {
    await download(url, file)
    delete m.playlists[collectionKey('u', 'gym')]
  }
  await syncListCover(f.io, collectionKey('u', 'gym'), COVER)
  assert.equal(f.files.size, 0)
  assert.equal(f.log.saves, 0)
})

test('a save that fails leaves the old file for the manifest on disk', async () => {
  const m = manifest({ gym: { coverUrl: COVER, coverFile: 'offline/old.jpg' } })
  const f = fakeIO(m)
  f.failSaves()
  await syncListCover(f.io, collectionKey('u', 'gym'), NEWER)
  assert.deepEqual(f.log.removed, [])
})

// ── Lists saved before covers were kept ─────────────────────────────────────

test('the lists saved before covers were kept get theirs from one listing, a second apart', async () => {
  const m = manifest({ gym: {}, chill: {}, plain: {}, gone: {}, done: { coverUrl: COVER, coverFile: 'offline/done.jpg' }, liked: {}, 'album:x': {} })
  const f = fakeIO(m, {}, visible({ gym: cover(1), chill: cover(2), plain: null, done: NEWER }))
  await backfillListCovers(f.io)
  assert.equal(f.log.listings, 1)
  assert.deepEqual(f.log.requests.map((r) => r.url), [cover(1), cover(2)])
  assert.equal(f.log.requests[1].at - f.log.requests[0].at, FETCH_GAP_MS)
  assert.equal(meta(m, 'gym').coverUrl, cover(1))
  assert.equal(meta(m, 'chill').coverUrl, cover(2))
  assert.deepEqual([...f.files].sort(), [meta(m, 'chill').coverFile, meta(m, 'gym').coverFile].sort())
  // No cover, or no longer to be seen: looked at all the same, so not asked about again.
  assert.equal(meta(m, 'plain').coverUrl, null)
  assert.equal(meta(m, 'gone').coverUrl, null)
  // One already saved is followed when its list is seen, not here.
  assert.equal(meta(m, 'done').coverUrl, COVER)
  // Liked Songs and albums have no cover of their own.
  assert.equal(meta(m, 'liked').coverUrl, undefined)
  assert.equal(meta(m, 'album:x').coverUrl, undefined)
  assert.equal(f.log.saves, 1)

  await backfillListCovers(f.io)
  assert.deepEqual([f.log.listings, f.log.requests.length], [1, 2])
})

test('nothing is asked for on mobile data, or for another account', async () => {
  const m = manifest({ gym: {} })
  const f = fakeIO(m, {}, visible({ gym: COVER }))
  f.meter(true)
  await backfillListCovers(f.io)
  f.meter(false)
  f.io.user = 'v'
  await backfillListCovers(f.io)
  assert.deepEqual([f.log.listings, f.log.requests.length], [0, 0])
})

test('a list the server cut short leaves the ones it did not show for later', async () => {
  const m = manifest({ gym: {}, chill: {} })
  const f = fakeIO(m, {}, visible({ gym: COVER }, false))
  await backfillListCovers(f.io)
  assert.equal(meta(m, 'gym').coverUrl, COVER)
  assert.equal(meta(m, 'chill').coverUrl, undefined)
})

test('a lost connection stops there; what came is kept and the rest waits', async () => {
  const m = manifest({ a: {}, b: {}, c: {} })
  const f = fakeIO(m, { [cover(2)]: 'offline' }, visible({ a: cover(1), b: cover(2), c: cover(3) }))
  await backfillListCovers(f.io)
  assert.deepEqual(f.log.requests.map((r) => r.url), [cover(1), cover(2)])
  assert.equal(meta(m, 'a').coverUrl, cover(1))
  assert.equal(meta(m, 'b').coverUrl, undefined)
  assert.equal(meta(m, 'c').coverUrl, undefined)
})

test('a failed listing asks for no cover', async () => {
  const m = manifest({ gym: {} })
  const f = fakeIO(m, {}, null)
  await backfillListCovers(f.io)
  assert.deepEqual([f.log.listings, f.log.requests.length, f.log.saves], [1, 0, 0])
  assert.equal(meta(m, 'gym').coverUrl, undefined)
})

test('the app going away stops it before the manifest is touched', async () => {
  const m = manifest({ a: {}, b: {} })
  const f = fakeIO(m, {}, visible({ a: cover(1), b: cover(2) }))
  f.cancelAfterRequests(1)
  await backfillListCovers(f.io)
  assert.equal(f.log.requests.length, 1)
  assert.equal(f.log.saves, 0)
  assert.equal(meta(m, 'a').coverUrl, undefined)
})
