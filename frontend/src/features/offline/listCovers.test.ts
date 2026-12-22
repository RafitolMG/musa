import { test } from 'node:test'
import assert from 'node:assert/strict'
import { syncListCover, type ListCoverIO } from './listCovers.ts'
import { audioRel, collectionKey, type CollectionMeta, type Manifest } from './manifest.ts'

const COVER = 'https://musa.example/api/playlist-covers/0123456789abcdef0123456789abcdef.jpg'
const NEWER = 'https://musa.example/api/playlist-covers/fedcba9876543210fedcba9876543210.jpg'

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

function fakeIO(m: Manifest, remote: Record<string, Remote> = {}) {
  const files = new Set<string>()
  const log = { requests: [] as string[], saves: 0, removed: [] as string[], changed: 0 }
  let saveFails = false
  const io: ListCoverIO = {
    manifest: () => m,
    download: async (url, file) => {
      log.requests.push(url)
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
    now: () => 1_000_000,
  }
  return { io, files, log, failSaves: () => (saveFails = true) }
}

const meta = (m: Manifest, id: string, user = 'u') => m.playlists[collectionKey(user, id)]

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
