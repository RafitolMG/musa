import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  BATCH,
  BATCH_MS,
  FETCH_GAP_MS,
  applyCoverResults,
  coversToCheck,
  framesToTry,
  refreshCovers,
  type RefreshIO,
  type Size,
} from './coverRefresh.ts'
import { audioRel, coverRel, trackKey, type Manifest, type ManifestEntry } from './manifest.ts'

const entry = (video_id: string, over: Partial<ManifestEntry> = {}): ManifestEntry => ({
  video_id,
  codec: 'mp3',
  bitrate: '320',
  title: video_id,
  artist: null,
  duration_sec: null,
  thumbnail_url: null,
  source_url: '',
  audioFile: audioRel(video_id, over.codec ?? 'mp3', over.bitrate ?? '320'),
  coverFile: coverRel(video_id),
  bytes: 1,
  playlistIds: ['u/pl'],
  ...over,
})

const manifest = (...tracks: ManifestEntry[]): Manifest => ({ tracks, playlists: { 'u/pl': { name: 'pl', user: 'u', id: 'pl' } } })

const frame = (id: string, name: string) => `https://i.ytimg.com/vi/${id}/${name}.jpg`

const MAXRES = { w: 1280, h: 720 }
const SD = { w: 640, h: 480 }
const HQ = { w: 480, h: 360 }
const CUT = { w: 336, h: 188 }
const SQUARE = { w: 1080, h: 1080 }
const GREY = { w: 120, h: 90 }

// ── Which covers, and what to ask for ────────────────────────────────────────

test('square art and full frames are left alone', () => {
  assert.deepEqual(framesToTry('a', SQUARE), [])
  assert.deepEqual(framesToTry('a', { w: 544, h: 544 }), [])
  assert.deepEqual(framesToTry('a', MAXRES), [])
})

test('a smaller frame asks for the bigger ones, best first', () => {
  assert.deepEqual(framesToTry('a', HQ), [frame('a', 'maxresdefault'), frame('a', 'sddefault')])
  assert.deepEqual(framesToTry('a', SD), [frame('a', 'maxresdefault')])
  // The cut-down copy loses to plain hqdefault too: 270 of picture against 188.
  assert.deepEqual(framesToTry('a', CUT), [
    frame('a', 'maxresdefault'),
    frame('a', 'sddefault'),
    frame('a', 'hqdefault'),
  ])
})

test('each cover file is checked once for every download that uses it', () => {
  const m = manifest(
    entry('a'),
    entry('a', { codec: 'flac', bitrate: 'lossless' }),
    entry('b', { coverChecked: true }),
    entry('c', { coverFile: null }),
    entry('d', { coverChecked: true }),
    entry('d', { codec: 'm4a', bitrate: '256' }),
  )
  assert.deepEqual(coversToCheck(m), [
    { videoId: 'a', file: coverRel('a'), keys: [trackKey('a', 'mp3', '320'), trackKey('a', 'flac', 'lossless')] },
    // One copy still unchecked is enough, and the checked one moves with it.
    { videoId: 'd', file: coverRel('d'), keys: [trackKey('d', 'mp3', '320'), trackKey('d', 'm4a', '256')] },
  ])
})

test('results move the downloads to the new cover and free the old one', () => {
  const m = manifest(entry('a'), entry('a', { codec: 'flac', bitrate: 'lossless' }), entry('b'))
  const [a, b] = coversToCheck(m)
  const unused = applyCoverResults(m, [
    { ...a, to: 'offline/a__x.jpg' },
    { ...b, to: null },
  ])
  assert.deepEqual(
    m.tracks.map((e) => [e.coverFile, e.coverChecked]),
    [
      ['offline/a__x.jpg', true],
      ['offline/a__x.jpg', true],
      [coverRel('b'), true],
    ],
  )
  assert.deepEqual(unused, [coverRel('a')])
})

test('what changed meanwhile wins over a result', () => {
  const m = manifest(entry('a'), entry('b'))
  const [a, b] = coversToCheck(m)
  // A copy of `a` downloaded meanwhile saved its own cover under the old name.
  m.tracks.push(entry('a', { codec: 'flac', bitrate: 'lossless' }))
  // `b` was removed meanwhile.
  m.tracks = m.tracks.filter((e) => e.video_id !== 'b')
  const unused = applyCoverResults(m, [
    { ...a, to: 'offline/a__x.jpg' },
    { ...b, to: 'offline/b__x.jpg' },
  ])
  assert.deepEqual(
    m.tracks.map((e) => [e.codec, e.coverFile, e.coverChecked]),
    [
      ['mp3', 'offline/a__x.jpg', true],
      ['flac', coverRel('a'), undefined],
    ],
  )
  // The old name is still used; the new file for `b` isn't.
  assert.deepEqual(unused.sort(), [coverRel('b'), 'offline/b__x.jpg'])
})

// ── The loop ─────────────────────────────────────────────────────────────────

type Remote = Size | 404 | 429 | 'offline'

function fakeIO(m: Manifest, disk: Record<string, Size | null>, remote: Record<string, Remote> = {}) {
  const files = new Map(Object.entries(disk))
  let clock = 1_000_000
  const log = {
    requests: [] as { url: string; at: number }[],
    saves: [] as string[][],
    removed: [] as string[],
    changed: 0,
  }
  let metered = false
  let cancelAfter = Infinity
  let saveFails = false
  const io: RefreshIO = {
    manifest: () => m,
    measure: async (file) => files.get(file) ?? null,
    download: async (url, file) => {
      log.requests.push({ url, at: clock })
      if (log.requests.length > cancelAfter) cancelAfter = -1
      const r = remote[url] ?? 404
      if (r === 'offline') throw Object.assign(new Error('Failed to connect'), { code: 'OS-PLUG-FLTR-0008' })
      if (typeof r === 'number') {
        // The 404 body is the grey image, written like any other.
        files.set(file, GREY)
        throw Object.assign(new Error('HTTP error'), { code: 'OS-PLUG-FLTR-0010', data: { httpStatus: r } })
      }
      files.set(file, r)
    },
    remove: async (paths) => {
      for (const p of paths) {
        files.delete(p)
        log.removed.push(p)
      }
    },
    mayFetch: () => !metered,
    exclusive: (fn) => fn(),
    save: async () => {
      if (saveFails) throw new Error('ENOSPC')
      log.saves.push(m.tracks.map((e) => `${e.video_id}:${e.coverFile}:${e.coverChecked ?? false}`))
    },
    changed: () => {
      log.changed++
    },
    sleep: async (ms) => {
      clock += ms
    },
    now: () => clock,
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

test('a small frame is replaced by maxres; good covers are only marked', async () => {
  const m = manifest(entry('a'), entry('b'), entry('c'))
  const f = fakeIO(
    m,
    { [coverRel('a')]: HQ, [coverRel('b')]: SQUARE, [coverRel('c')]: MAXRES },
    { [frame('a', 'maxresdefault')]: MAXRES },
  )
  const out = await refreshCovers(f.io)
  assert.deepEqual(out, { checked: 3, replaced: 1, requests: 1, stopped: false })
  const a = m.tracks[0]
  assert.match(a.coverFile!, /^offline\/a__[0-9a-z]+\.jpg$/)
  assert.equal(f.files.get(a.coverFile!), MAXRES)
  assert.ok(m.tracks.every((e) => e.coverChecked))
  // The old file goes once the manifest pointing elsewhere is saved, not before.
  assert.equal(f.log.saves.length, 1)
  assert.deepEqual(f.log.removed, [coverRel('a')])
  assert.equal(f.files.has(coverRel('a')), false)
  assert.equal(f.log.changed, 1)
})

test('down the frames past a missing maxres and its grey stand-in', async () => {
  const m = manifest(entry('a'), entry('b'))
  const f = fakeIO(
    m,
    { [coverRel('a')]: CUT, [coverRel('b')]: HQ },
    {
      [frame('a', 'maxresdefault')]: 404,
      [frame('a', 'sddefault')]: SD,
      // Served as 200 by some edges: the size gives it away.
      [frame('b', 'maxresdefault')]: GREY,
      [frame('b', 'sddefault')]: 404,
    },
  )
  const out = await refreshCovers(f.io)
  assert.deepEqual(out, { checked: 2, replaced: 1, requests: 4, stopped: false })
  assert.equal(f.files.get(m.tracks[0].coverFile!), SD)
  // Nothing beats b's hqdefault: it stays, and isn't asked about again.
  assert.equal(m.tracks[1].coverFile, coverRel('b'))
  assert.equal(m.tracks[1].coverChecked, true)
  // No new file is left behind for what didn't make it.
  assert.deepEqual([...f.files.keys()].sort(), [coverRel('b'), m.tracks[0].coverFile].sort())
  const again = await refreshCovers(f.io)
  assert.deepEqual(again, { checked: 0, replaced: 0, requests: 0, stopped: false })
})

test('requests go one at a time, a second apart', async () => {
  const ids = ['a', 'b', 'c', 'd']
  const m = manifest(...ids.map((id) => entry(id)))
  const f = fakeIO(
    m,
    Object.fromEntries(ids.map((id) => [coverRel(id), HQ])),
    Object.fromEntries(ids.map((id) => [frame(id, 'maxresdefault'), MAXRES])),
  )
  await refreshCovers(f.io)
  const at = f.log.requests.map((r) => r.at)
  assert.equal(at.length, 4)
  for (let i = 1; i < at.length; i++) assert.ok(at[i] - at[i - 1] >= FETCH_GAP_MS)
  assert.ok(f.log.requests.every((r) => r.url.startsWith('https://i.ytimg.com/')))
})

test('a refusal stops the requests; what is on disk is still looked at', async () => {
  const m = manifest(entry('a'), entry('b'), entry('c'))
  const f = fakeIO(
    m,
    { [coverRel('a')]: HQ, [coverRel('b')]: HQ, [coverRel('c')]: SQUARE },
    { [frame('a', 'maxresdefault')]: 429, [frame('b', 'maxresdefault')]: MAXRES },
  )
  const out = await refreshCovers(f.io)
  assert.deepEqual(out, { checked: 1, replaced: 0, requests: 1, stopped: true })
  // a and b wait for the next start, untouched; c is done.
  assert.deepEqual(
    m.tracks.map((e) => [e.coverFile, e.coverChecked]),
    [
      [coverRel('a'), undefined],
      [coverRel('b'), undefined],
      [coverRel('c'), true],
    ],
  )
  assert.deepEqual([...f.files.keys()].sort(), [coverRel('a'), coverRel('b'), coverRel('c')])
})

test('a dropped connection is the same', async () => {
  const m = manifest(entry('a'))
  const f = fakeIO(m, { [coverRel('a')]: HQ }, { [frame('a', 'maxresdefault')]: 'offline' })
  const out = await refreshCovers(f.io)
  assert.equal(out.stopped, true)
  assert.equal(m.tracks[0].coverChecked, undefined)
  assert.equal(f.log.saves.length, 0)
})

test('nothing goes out on mobile data', async () => {
  const m = manifest(entry('a'), entry('b'))
  const f = fakeIO(m, { [coverRel('a')]: HQ, [coverRel('b')]: SQUARE }, { [frame('a', 'maxresdefault')]: MAXRES })
  f.meter(true)
  const out = await refreshCovers(f.io)
  assert.deepEqual(out, { checked: 1, replaced: 0, requests: 0, stopped: true })
  assert.equal(m.tracks[0].coverChecked, undefined)
  f.meter(false)
  assert.deepEqual(await refreshCovers(f.io), { checked: 1, replaced: 1, requests: 1, stopped: false })
})

test('a cover that cannot be read now waits for the next start', async () => {
  const m = manifest(entry('a'), entry('b'))
  const f = fakeIO(m, { [coverRel('b')]: SQUARE })
  await refreshCovers(f.io)
  assert.equal(m.tracks[0].coverChecked, undefined)
  assert.equal(m.tracks[1].coverChecked, true)
})

test('the manifest is saved every few new covers, not after each one', async () => {
  const ids = Array.from({ length: BATCH * 2 + 3 }, (_, i) => `v${i}`)
  const m = manifest(...ids.map((id) => entry(id)))
  const f = fakeIO(
    m,
    Object.fromEntries(ids.map((id) => [coverRel(id), HQ])),
    Object.fromEntries(ids.map((id) => [frame(id, 'maxresdefault'), MAXRES])),
  )
  const out = await refreshCovers(f.io)
  assert.equal(out.replaced, ids.length)
  // Every BATCH new files, or BATCH_MS, whichever comes first, and the rest at the end.
  assert.ok(BATCH * FETCH_GAP_MS < BATCH_MS)
  assert.equal(f.log.saves.length, 3)
  assert.equal(f.log.removed.length, ids.length)
})

test('covers only marked as checked wait for the time limit', async () => {
  const ids = Array.from({ length: 50 }, (_, i) => `v${i}`)
  const m = manifest(...ids.map((id) => entry(id)))
  const f = fakeIO(m, Object.fromEntries(ids.map((id) => [coverRel(id), SQUARE])))
  await refreshCovers(f.io)
  // 50 looks at 20 ms are a second: one save at the end.
  assert.equal(f.log.saves.length, 1)
  assert.ok(m.tracks.every((e) => e.coverChecked))
})

test('closing the app stops without saving; the next start cleans up', async () => {
  const m = manifest(entry('a'), entry('b'))
  const f = fakeIO(
    m,
    { [coverRel('a')]: HQ, [coverRel('b')]: HQ },
    { [frame('a', 'maxresdefault')]: MAXRES, [frame('b', 'maxresdefault')]: MAXRES },
  )
  f.cancelAfterRequests(1)
  const out = await refreshCovers(f.io)
  assert.equal(out.stopped, true)
  assert.equal(f.log.saves.length, 0)
  // The old covers are still there for the manifest on disk.
  assert.ok(f.files.has(coverRel('a')) && f.files.has(coverRel('b')))
})

test('a failed save deletes nothing', async () => {
  const m = manifest(entry('a'))
  const f = fakeIO(m, { [coverRel('a')]: HQ }, { [frame('a', 'maxresdefault')]: MAXRES })
  f.failSaves()
  const out = await refreshCovers(f.io)
  assert.equal(out.stopped, true)
  assert.deepEqual(f.log.removed, [])
  assert.ok(f.files.has(coverRel('a')))
})
