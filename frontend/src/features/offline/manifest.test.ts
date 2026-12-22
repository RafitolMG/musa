import { test } from 'node:test'
import assert from 'node:assert/strict'
import {
  adoptRenamed,
  albumCopy,
  albumCopyIds,
  applyListCovers,
  audioRel,
  brokenCopy,
  claimUnowned,
  collectionKey,
  collectionTracks,
  dropCollections,
  failureOf,
  hasUnowned,
  isBrokenCopy,
  leftovers,
  listCoverRel,
  listCoversDue,
  listCoverStale,
  listOrder,
  mergeManifest,
  mirrorCollection,
  notFound,
  otherBytes,
  otherKeys,
  misnamed,
  parseManifest,
  pruneMissing,
  refreshFacts,
  refreshedCoverRel,
  saveable,
  serverRefused,
  trackKey,
  unusedFiles,
  userCollections,
  userKeys,
  userTracks,
  type Manifest,
  type ManifestEntry,
} from './manifest.ts'

const entry = (video_id: string, playlistIds: string[], over: Partial<ManifestEntry> = {}): ManifestEntry => ({
  video_id,
  codec: 'mp3',
  bitrate: '320',
  title: video_id,
  artist: null,
  duration_sec: null,
  thumbnail_url: null,
  source_url: '',
  audioFile: audioRel(video_id, over.codec ?? 'mp3', over.bitrate ?? '320'),
  coverFile: `offline/${video_id}.jpg`,
  bytes: 1,
  playlistIds,
  ...over,
})

test('a manifest cut short does not parse, so it is never taken for an empty one', () => {
  const m: Manifest = { tracks: [entry('a', ['k'])], playlists: { k: { name: 'K' } } }
  const text = JSON.stringify(m)
  assert.deepEqual(parseManifest(text), m)
  for (const cut of [1, 10, text.length - 1]) assert.equal(parseManifest(text.slice(0, cut)), null)
  assert.equal(parseManifest(''), null)
  assert.equal(parseManifest('[]'), null)
})

test('entries without the fields playback needs are dropped on parse', () => {
  const m = parseManifest(JSON.stringify({ tracks: [entry('a', ['k']), { video_id: 'b' }, null], playlists: {} }))
  assert.deepEqual(m?.tracks.map((e) => e.video_id), ['a'])
})

test('the downloads from before accounts go to the first account, refs and all', () => {
  const m: Manifest = {
    tracks: [entry('a', ['liked', 'pl1']), entry('b', ['pl1'])],
    playlists: { liked: { name: 'Liked' }, pl1: { name: 'Gym' } },
  }
  assert.ok(hasUnowned(m))
  assert.equal(claimUnowned(m, 'u1'), true)
  assert.equal(hasUnowned(m), false)
  assert.deepEqual(m.playlists[collectionKey('u1', 'liked')], { name: 'Liked', user: 'u1', id: 'liked' })
  assert.deepEqual(m.tracks[0].playlistIds, [collectionKey('u1', 'liked'), collectionKey('u1', 'pl1')])
  // Nothing left for the next account.
  assert.equal(claimUnowned(m, 'u2'), false)
  assert.deepEqual(userTracks(m, 'u2'), [])
})

test('one account neither sees nor removes what another saved', () => {
  const a = collectionKey('A', 'liked')
  const b = collectionKey('B', 'liked')
  const m: Manifest = {
    tracks: [entry('shared', [a, b]), entry('onlyA', [a]), entry('onlyB', [b])],
    playlists: { [a]: { name: 'Liked', user: 'A', id: 'liked' }, [b]: { name: 'Liked', user: 'B', id: 'liked' } },
  }
  assert.deepEqual(userTracks(m, 'B').map((e) => e.video_id), ['shared', 'onlyB'])
  assert.deepEqual(userCollections(m, 'B'), [{ key: b, id: 'liked', name: 'Liked', trackCount: 2 }])

  const { files } = dropCollections(m, userKeys(m, 'B'))
  assert.deepEqual(files.sort(), ['offline/onlyB.jpg', audioRel('onlyB', 'mp3', '320')])
  assert.deepEqual(userTracks(m, 'A').map((e) => e.video_id), ['shared', 'onlyA'])
  assert.deepEqual(m.tracks.find((e) => e.video_id === 'shared')?.playlistIds, [a])
})

test('removing one copy of a video keeps the cover another copy still shows', () => {
  const m: Manifest = {
    tracks: [entry('v', ['p1']), entry('v', ['p2'], { codec: 'flac', bitrate: 'lossless' })],
    playlists: { p1: { name: '1' }, p2: { name: '2' } },
  }
  const { gone, files } = dropCollections(m, ['p1'])
  assert.equal(gone.length, 1)
  assert.deepEqual(files, [audioRel('v', 'mp3', '320')])
  assert.equal(m.playlists.p1, undefined)
})

test('the audio file is named after its container', () => {
  assert.match(audioRel('x', 'mp3', '320'), /\.mp3$/)
  assert.match(audioRel('x', 'm4a', '256'), /\.m4a$/)
  assert.match(audioRel('x', 'flac', 'lossless'), /\.flac$/)
  const m: Manifest = {
    tracks: [entry('a', ['k']), entry('b', ['k'], { codec: 'flac', bitrate: 'lossless', audioFile: 'offline/b__flac__lossless.mp3' })],
    playlists: {},
  }
  assert.deepEqual(misnamed(m).map((r) => r.to), ['offline/b__flac__lossless.flac'])
})

test('a file renamed by a start that was stopped before saving is taken under its new name', () => {
  const m: Manifest = {
    tracks: [
      entry('a', ['k'], { codec: 'm4a', bitrate: '256', audioFile: 'offline/a__m4a__256.mp3' }),
      entry('b', ['k'], { codec: 'flac', bitrate: 'lossless', audioFile: 'offline/b__flac__lossless.mp3' }),
    ],
    playlists: {},
  }
  const files = [
    { name: 'a__m4a__256.m4a', mtime: 1 },
    { name: 'b__flac__lossless.mp3', mtime: 1 },
  ]
  assert.equal(adoptRenamed(m, files), true)
  assert.deepEqual(m.tracks.map((e) => e.audioFile), ['offline/a__m4a__256.m4a', 'offline/b__flac__lossless.mp3'])
  assert.equal(pruneMissing(m, files), true) // only the covers, which aren't listed
  assert.equal(m.tracks.length, 2)
  assert.equal(adoptRenamed(m, files), false)
})

test('entries whose audio is gone are dropped, a missing cover just cleared', () => {
  const m: Manifest = { tracks: [entry('a', ['k']), entry('b', ['k'])], playlists: {} }
  const changed = pruneMissing(m, [
    { name: 'a__mp3__320.mp3', mtime: 1 },
    { name: 'manifest.json', mtime: 1 },
  ])
  assert.equal(changed, true)
  assert.deepEqual(m.tracks.map((e) => [e.video_id, e.coverFile]), [['a', null]])
  assert.equal(pruneMissing(m, [{ name: 'a__mp3__320.mp3', mtime: 1 }]), false)
})

test('only files written after the last save count as leftovers', () => {
  const saved = 1_000_000_000
  const m: Manifest = { tracks: [entry('kept', ['k'])], playlists: {} }
  const files = [
    { name: 'kept__mp3__320.mp3', mtime: saved + 5_000 },
    { name: 'kept.jpg', mtime: saved - 5_000 },
    { name: 'new__mp3__320.mp3', mtime: saved + 5_000 },
    { name: 'new.jpg', mtime: saved + 6_000 },
    // Recorded by a manifest that's gone: never deleted for it.
    { name: 'old__mp3__320.mp3', mtime: saved - 3_600_000 },
    { name: 'nomtime__mp3__320.mp3', mtime: null },
    { name: 'manifest.json', mtime: saved },
    { name: 'manifest.json.next', mtime: saved + 9_000 },
    { name: 'manifest.json.broken', mtime: saved + 9_000 },
  ]
  assert.deepEqual(leftovers(files, m, saved), ['offline/new__mp3__320.mp3', 'offline/new.jpg'])
  // An empty manifest frees no older file either.
  assert.deepEqual(leftovers(files, { tracks: [], playlists: {} }, saved).includes('offline/old__mp3__320.mp3'), false)
})

test("another account's downloads can be freed without touching the ones it shares", () => {
  const m: Manifest = {
    tracks: [
      entry('mine', [collectionKey('a', 'p')], { bytes: 1 }),
      entry('shared', [collectionKey('a', 'p'), collectionKey('b', 'q')], { bytes: 2 }),
      entry('theirs', [collectionKey('b', 'q')], { bytes: 4 }),
      entry('stray', ['gone'], { bytes: 8 }),
    ],
    playlists: {
      [collectionKey('a', 'p')]: { name: 'P', user: 'a', id: 'p' },
      [collectionKey('b', 'q')]: { name: 'Q', user: 'b', id: 'q' },
    },
  }
  assert.equal(otherBytes(m, 'a'), 12)
  assert.deepEqual(otherKeys(m, 'a').sort(), [collectionKey('b', 'q'), 'gone'].sort())
  const { gone } = dropCollections(m, otherKeys(m, 'a'))
  assert.deepEqual(gone.map((e) => e.video_id), ['theirs', 'stray'])
  assert.deepEqual(m.tracks.map((e) => [e.video_id, e.playlistIds]), [
    ['mine', [collectionKey('a', 'p')]],
    ['shared', [collectionKey('a', 'p')]],
  ])
  assert.equal(otherBytes(m, 'a'), 0)
})

test('a copy set aside is read back without doubling what the manifest already has', () => {
  const into: Manifest = { tracks: [entry('a', ['u/k'])], playlists: { 'u/k': { name: 'K', user: 'u', id: 'k' } } }
  const from: Manifest = {
    tracks: [entry('a', ['u/old']), entry('b', ['u/old'])],
    playlists: { 'u/old': { name: 'Old', user: 'u', id: 'old' }, 'u/k': { name: 'Renamed', user: 'u', id: 'k' } },
  }
  mergeManifest(into, from)
  mergeManifest(into, from)
  assert.deepEqual(into.tracks.map((e) => [e.video_id, e.playlistIds]), [['a', ['u/k', 'u/old']], ['b', ['u/old']]])
  assert.equal(into.playlists['u/k'].name, 'K')
  assert.equal(into.playlists['u/old'].name, 'Old')
})

test('a second copy set aside does not take the name of the first', () => {
  assert.notEqual(brokenCopy(1), brokenCopy(2))
  assert.equal(isBrokenCopy(brokenCopy(1_700_000_000_000).split('/').pop()!), true)
  assert.equal(isBrokenCopy('manifest.json.broken'), true)
  assert.equal(isBrokenCopy('manifest.json'), false)
  assert.equal(isBrokenCopy('manifest.json.next'), false)
})

test('files no download refers to count as unused whatever their age', () => {
  const m: Manifest = { tracks: [entry('kept', ['k'])], playlists: {} }
  const files = [
    { name: 'kept__mp3__320.mp3', mtime: 1, size: 100 },
    { name: 'kept.jpg', mtime: 1, size: 10 },
    { name: 'lost__m4a__256.m4a', mtime: 1, size: 200 },
    { name: 'lost.jpg', mtime: null, size: 20 },
    { name: 'manifest.json', mtime: 1, size: 5 },
    { name: 'manifest.json.next', mtime: 1, size: 5 },
    { name: 'manifest.json.1700000000000.broken', mtime: 1, size: 3 },
    { name: 'space.probe', mtime: 1, size: 1 },
  ]
  assert.deepEqual(unusedFiles(files, m), {
    paths: ['offline/lost__m4a__256.m4a', 'offline/lost.jpg', 'offline/manifest.json.1700000000000.broken'],
    bytes: 223,
  })
})

test('a full disk and a lost connection are told apart from other failures', () => {
  assert.equal(failureOf(new Error('write failed: ENOSPC (No space left on device)')), 'space')
  assert.equal(failureOf({ code: 'OS-PLUG-FLTR-0011', message: 'The operation failed with an error - No space left on device' }), 'space')
  assert.equal(failureOf({ code: 'OS-PLUG-FLTR-0008', message: 'Failed to connect to server.' }), 'network')
  assert.equal(failureOf({ code: 'OS-PLUG-FLTR-0010', message: 'HTTP 500' }), null)
  assert.equal(failureOf(undefined), null)
  // iOS, writing the file.
  assert.equal(failureOf(new Error('The file “x.m4a” couldn’t be saved because there isn’t enough space.')), 'space')
})

test('a file the server refused does not stop the rest of the download', () => {
  assert.equal(serverRefused({ code: 'OS-PLUG-FLTR-0010', message: 'HTTP 404' }), true)
  // Android reports a full disk, a dropped connection or an unknown host as this.
  assert.equal(serverRefused({ code: 'OS-PLUG-FLTR-0011', message: 'The operation failed with an error - Error during file transfer' }), false)
  assert.equal(serverRefused({ code: 'OS-PLUG-FLTR-0008' }), false)
  assert.equal(serverRefused(new Error('x')), false)
})

test('a frame size the video does not have is told apart from a refusal', () => {
  // Capacitor puts what the plugin rejected with under `data`.
  assert.equal(notFound({ code: 'OS-PLUG-FLTR-0010', data: { httpStatus: 404 } }), true)
  assert.equal(notFound({ code: 'OS-PLUG-FLTR-0010', httpStatus: 410 }), true)
  assert.equal(notFound({ code: 'OS-PLUG-FLTR-0010', data: { httpStatus: 429 } }), false)
  assert.equal(notFound({ code: 'OS-PLUG-FLTR-0010', data: { httpStatus: 503 } }), false)
  assert.equal(notFound({ code: 'OS-PLUG-FLTR-0008' }), false)
  assert.equal(notFound(null), false)
})

test('a replaced cover is cleaned up like any cover of ours', () => {
  const saved = 1_000_000_000
  const rel = refreshedCoverRel('a-B_c', saved + 5_000)
  assert.match(rel, /^offline\/a-B_c__[0-9a-z]+\.jpg$/)
  assert.notEqual(rel, refreshedCoverRel('a-B_c', saved + 6_000))
  const name = rel.slice('offline/'.length)
  const m: Manifest = { tracks: [entry('kept', ['k'], { coverFile: rel })], playlists: {} }
  const files = [
    { name: 'kept__mp3__320.mp3', mtime: 1, size: 100 },
    { name, mtime: saved + 5_000, size: 10 },
    // The one it replaced, if the app stopped between saving and deleting it.
    { name: 'kept.jpg', mtime: 1, size: 7 },
  ]
  assert.deepEqual(unusedFiles(files, m), { paths: ['offline/kept.jpg'], bytes: 7 })
  // Written but never saved in the manifest: the next start deletes it.
  const unsaved: Manifest = { tracks: [entry('kept', ['k'])], playlists: {} }
  assert.deepEqual(leftovers(files, unsaved, saved), [rel])
})

const keyOf = (e: ManifestEntry) => trackKey(e.video_id, e.codec, e.bitrate)

test('a saved list comes back in its own order, not the order its songs landed in', () => {
  const k = collectionKey('u', 'gym')
  // b was on the phone already for another list; d's transfer ended before c's.
  const m: Manifest = {
    tracks: [entry('b', ['other', k]), entry('a', [k]), entry('d', [k]), entry('c', [k])],
    playlists: { [k]: { name: 'Gym', user: 'u', id: 'gym', order: ['a', 'b', 'c', 'd'].map((v) => trackKey(v, 'mp3', '320')) } },
  }
  assert.deepEqual(collectionTracks(m, k).map((e) => e.video_id), ['a', 'b', 'c', 'd'])
  // Saved before the order was kept: as they are on disk.
  delete m.playlists[k].order
  assert.deepEqual(collectionTracks(m, k).map((e) => e.video_id), ['b', 'a', 'd', 'c'])
})

test('what one save adds goes in the list order, after what was there', () => {
  const m: Manifest = { tracks: [entry('old', ['x']), entry('c', ['k']), entry('a', ['k']), entry('b', ['k'])], playlists: {} }
  listOrder(m, 1, ['a', 'b', 'c'].map((v) => trackKey(v, 'mp3', '320')))
  assert.deepEqual(m.tracks.map((e) => e.video_id), ['old', 'a', 'b', 'c'])
})

test('a list with the same song twice, or a preview, saves each song once', () => {
  const row = (video_id: string, codec = 'mp3') => ({ video_id, codec, bitrate: codec === 'preview' ? '' : '320' })
  assert.deepEqual(saveable([row('a'), row('b'), row('a'), row('c', 'preview'), row('a', 'm4a')]), [row('a'), row('b'), row('a', 'm4a')])
})

test('a saved list follows its list: songs taken out leave it, and the files only they used go', () => {
  const k = collectionKey('u', 'gym')
  const liked = collectionKey('u', 'liked')
  const m: Manifest = {
    tracks: [entry('a', [k]), entry('b', [k, liked]), entry('c', [k]), entry('d', [liked])],
    playlists: {
      [k]: { name: 'Gym', user: 'u', id: 'gym', order: ['a', 'b', 'c'].map((v) => trackKey(v, 'mp3', '320')) },
      [liked]: { name: 'Liked', user: 'u', id: 'liked' },
    },
  }
  const wanted = ['c', 'a', 'new'].map((v) => trackKey(v, 'mp3', '320'))
  const { changed, files } = mirrorCollection(m, k, 'Gym (2026)', wanted)
  assert.equal(changed, true)
  assert.equal(m.playlists[k].name, 'Gym (2026)')
  assert.deepEqual(collectionTracks(m, k).map((e) => e.video_id), ['c', 'a'])
  // b stays for the other list; nothing of it goes.
  assert.deepEqual(m.tracks.find((e) => e.video_id === 'b')?.playlistIds, [liked])
  assert.deepEqual(files, [])
  // Nothing new: nothing to save.
  // The song added is for saving: the copy held every song of its list.
  assert.deepEqual(mirrorCollection(m, k, 'Gym (2026)', wanted), { changed: false, files: [], missing: [trackKey('new', 'mp3', '320')] })

  const out = mirrorCollection(m, k, 'Gym (2026)', [trackKey('c', 'mp3', '320')])
  assert.equal(out.changed, true)
  assert.deepEqual(out.files.sort(), ['offline/a.jpg', audioRel('a', 'mp3', '320')])
  assert.deepEqual(m.tracks.map(keyOf), ['b', 'c', 'd'].map((v) => trackKey(v, 'mp3', '320')))
})

test('a saved song takes what the server says about it now', () => {
  const m: Manifest = {
    tracks: [entry('a', ['k'], { artist: 'Wrong', album: null }), entry('b', ['k'], { title: 'B', release_year: 2001 })],
    playlists: { k: { name: 'K' } },
  }
  const row = { video_id: 'a', codec: 'mp3', bitrate: '320', title: 'A', artist: 'Right', album: 'Album', album_artist: 'Right', release_year: 2020, duration_sec: 200 }
  // b's row leaves its year out: the saved one stays.
  assert.equal(refreshFacts(m, [row, { video_id: 'b', codec: 'mp3', bitrate: '320', title: 'B' }]), true)
  assert.deepEqual(
    m.tracks.map((e) => [e.title, e.artist, e.album, e.album_artist, e.release_year, e.duration_sec]),
    [
      ['A', 'Right', 'Album', 'Right', 2020, 200],
      ['B', null, undefined, undefined, 2001, null],
    ],
  )
  assert.equal(refreshFacts(m, [row]), false)
  // Another copy of the song (another codec) is another row.
  assert.equal(refreshFacts(m, [{ ...row, codec: 'flac', artist: 'X' }]), false)
})

test('the songs added to a list saved whole are for saving, and only then', () => {
  const k = collectionKey('u', 'gym')
  const key = (v: string) => trackKey(v, 'mp3', '320')
  const whole: Manifest = {
    tracks: [entry('a', [k]), entry('b', [k])],
    playlists: { [k]: { name: 'Gym', user: 'u', id: 'gym', order: [key('a'), key('b')], whole: true } },
  }
  assert.deepEqual(mirrorCollection(whole, k, 'Gym', [key('a'), key('n'), key('b')]).missing, [key('n')])
  // Still to save the next time, whatever the order says by then.
  assert.deepEqual(mirrorCollection(whole, k, 'Gym', [key('n'), key('a'), key('b')]).missing, [key('n')])

  // A save that left songs out: what the list gains stays out too.
  const partial: Manifest = {
    tracks: [entry('a', [k])],
    playlists: { [k]: { name: 'Gym', user: 'u', id: 'gym', order: [key('a'), key('b')], whole: false } },
  }
  assert.deepEqual(mirrorCollection(partial, k, 'Gym', [key('a'), key('b'), key('n')]).missing, [])

  // A copy from before this was kept counts as whole when it holds its order.
  const old: Manifest = {
    tracks: [entry('a', [k]), entry('b', [k])],
    playlists: { [k]: { name: 'Gym', user: 'u', id: 'gym', order: [key('a'), key('b')] } },
  }
  const out = mirrorCollection(old, k, 'Gym', [key('a'), key('b'), key('n')])
  assert.deepEqual(out.missing, [key('n')])
  assert.equal(out.changed, true)
  assert.equal(old.playlists[k].whole, true)
  const unsure: Manifest = {
    tracks: [entry('a', [k])],
    playlists: { [k]: { name: 'Gym', user: 'u', id: 'gym', order: [key('a'), key('b')] } },
  }
  assert.deepEqual(mirrorCollection(unsure, k, 'Gym', [key('a'), key('b'), key('n')]).missing, [])
  assert.equal(unsure.playlists[k].whole, undefined)
})

test('a list never saved, or another account\'s, is not touched by following one', () => {
  const mine = collectionKey('u', 'gym')
  const m: Manifest = { tracks: [entry('a', [collectionKey('v', 'gym')])], playlists: { [collectionKey('v', 'gym')]: { name: 'Gym', user: 'v', id: 'gym' } } }
  assert.deepEqual(mirrorCollection(m, mine, 'Gym', []), { changed: false, files: [], missing: [] })
  assert.equal(m.tracks.length, 1)
})

test('a list left with none of what was saved goes from the device', () => {
  const k = collectionKey('u', 'gym')
  const m: Manifest = { tracks: [entry('a', [k])], playlists: { [k]: { name: 'Gym', user: 'u', id: 'gym' } } }
  const { changed, files } = mirrorCollection(m, k, 'Gym', [trackKey('z', 'mp3', '320')])
  assert.equal(changed, true)
  assert.equal(m.playlists[k], undefined)
  assert.deepEqual(files.sort(), ['offline/a.jpg', audioRel('a', 'mp3', '320')])
})

test('a file written since this start is not unused: it can be a cover on its way in', () => {
  const m: Manifest = { tracks: [], playlists: {} }
  const files = [
    { name: 'old.jpg', mtime: 1_000, size: 10 },
    { name: 'new__k1.jpg', mtime: 5_000, size: 20 },
    { name: 'unknown.jpg', mtime: null, size: 30 },
  ]
  assert.deepEqual(unusedFiles(files, m, 5_000), { paths: ['offline/old.jpg', 'offline/unknown.jpg'], bytes: 40 })
  assert.deepEqual(unusedFiles(files, m).bytes, 60)
})

// ── A playlist's own cover ───────────────────────────────────────────────────

const COVER = 'https://musa.example/api/playlist-covers/0123456789abcdef0123456789abcdef.jpg'
const NEWER = 'https://musa.example/api/playlist-covers/fedcba9876543210fedcba9876543210.jpg'

/** Gym saved by `user`, with its cover saved as `file` when given. */
function savedGym(user = 'u', file?: string): Manifest {
  const k = collectionKey(user, 'gym')
  return {
    tracks: [entry('a', [k])],
    playlists: { [k]: { name: 'Gym', user, id: 'gym', ...(file ? { coverUrl: COVER, coverFile: file } : {}) } },
  }
}

test('a manifest from before playlist covers were kept loads, and its playlists are due for one', () => {
  const songs = ['u/gym', 'u/liked', 'u/album:x', 'v/gym'].map((k, i) => entry(`s${i}`, [k]))
  const old = `{"tracks":${JSON.stringify(songs)},"playlists":{"u/gym":{"name":"Gym","user":"u","id":"gym"},"u/liked":{"name":"Liked","user":"u","id":"liked"},"u/album:x":{"name":"X","user":"u","id":"album:x"},"v/gym":{"name":"Gym","user":"v","id":"gym"},"u/empty":{"name":"Empty","user":"u","id":"empty"}}}`
  const m = parseManifest(old)!
  assert.equal(m.playlists['u/gym'].coverUrl, undefined)
  // Liked Songs and albums have no cover of their own; another account's waits
  // for it; one with no songs left doesn't show.
  assert.deepEqual(listCoversDue(m, 'u'), ['u/gym'])
  // Looked at and found without one: not due again.
  m.playlists['u/gym'].coverUrl = null
  assert.deepEqual(listCoversDue(m, 'u'), [])
})

test('a playlist cover is saved under a name of its own, which the sweeps keep', () => {
  const k = collectionKey('u', 'gym')
  const file = listCoverRel(k, 1_000)
  assert.notEqual(listCoverRel(k, 1_001), file)
  assert.notEqual(listCoverRel(collectionKey('v', 'gym'), 1_000), file)
  const m = savedGym('u', file)
  const name = file.split('/').pop()!
  const files = [
    { name: 'a__mp3__320.mp3', mtime: 5_000, size: 1 },
    { name: 'a.jpg', mtime: 5_000, size: 1 },
    { name, mtime: 5_000, size: 7 },
  ]
  assert.deepEqual(leftovers(files, m, 5_000), [])
  assert.deepEqual(unusedFiles(files, m), { paths: [], bytes: 0 })
  // Written but never recorded (the app was stopped first): a leftover.
  assert.deepEqual(leftovers(files, savedGym(), 5_000), [file])
  assert.deepEqual(unusedFiles(files, savedGym()).paths, [file])
})

test('a saved playlist cover is fetched again when it changes or goes, and not otherwise', () => {
  const k = collectionKey('u', 'gym')
  const m = savedGym('u', listCoverRel(k, 1))
  assert.equal(listCoverStale(m, k, COVER), false)
  assert.equal(listCoverStale(m, k, NEWER), true)
  assert.equal(listCoverStale(m, k, null), true)
  // Not saved: nothing to keep up to date.
  assert.equal(listCoverStale(m, collectionKey('v', 'gym'), COVER), false)
})

test('a new playlist cover takes the place of the old one, whose file goes', () => {
  const k = collectionKey('u', 'gym')
  const old = listCoverRel(k, 1)
  const m = savedGym('u', old)
  const next = listCoverRel(k, 2)
  assert.deepEqual(applyListCovers(m, [{ key: k, url: NEWER, file: next }]), { changed: true, files: [old] })
  assert.deepEqual([m.playlists[k].coverUrl, m.playlists[k].coverFile], [NEWER, next])
  // The same again (a second fetch that got there late): only its file goes.
  const dup = listCoverRel(k, 3)
  assert.deepEqual(applyListCovers(m, [{ key: k, url: NEWER, file: dup }]), { changed: false, files: [dup] })
  // Removed from the list: no cover, no file.
  assert.deepEqual(applyListCovers(m, [{ key: k, url: null, file: null }]), { changed: true, files: [next] })
  assert.deepEqual([m.playlists[k].coverUrl, m.playlists[k].coverFile], [null, null])
})

test('a playlist cover fetched for a list removed meanwhile is not kept', () => {
  const k = collectionKey('u', 'gym')
  const m: Manifest = { tracks: [], playlists: {} }
  const file = listCoverRel(k, 1)
  assert.deepEqual(applyListCovers(m, [{ key: k, url: COVER, file }]), { changed: false, files: [file] })
  assert.deepEqual(m.playlists, {})
})

test('removing a saved playlist, or all of one account, removes its cover', () => {
  const k = collectionKey('u', 'gym')
  const file = listCoverRel(k, 1)
  const one = savedGym('u', file)
  assert.equal(dropCollections(one, [k]).files.includes(file), true)
  const all = savedGym('u', file)
  assert.equal(dropCollections(all, userKeys(all, 'u')).files.includes(file), true)
  // Every song taken out of the list on the server: the copy goes, cover and all.
  const mirrored = savedGym('u', file)
  assert.equal(mirrorCollection(mirrored, k, 'Gym', []).files.includes(file), true)
  // Songs taken out but some left: the cover stays.
  const kept = savedGym('u', file)
  kept.tracks.push(entry('b', [k]))
  assert.equal(mirrorCollection(kept, k, 'Gym', [trackKey('b', 'mp3', '320')]).files.includes(file), false)
})

test('two accounts that saved the same playlist keep each their own cover', () => {
  const a = collectionKey('a', 'gym')
  const b = collectionKey('b', 'gym')
  const fileA = listCoverRel(a, 1)
  const fileB = listCoverRel(b, 1)
  const m: Manifest = {
    tracks: [entry('x', [a, b])],
    playlists: {
      [a]: { name: 'Gym', user: 'a', id: 'gym', coverUrl: COVER, coverFile: fileA },
      [b]: { name: 'Gym', user: 'b', id: 'gym', coverUrl: COVER, coverFile: fileB },
    },
  }
  assert.deepEqual(dropCollections(m, otherKeys(m, 'a')).files, [fileB])
  assert.equal(m.playlists[a].coverFile, fileA)
  // Even pointed at one file (a copy set aside read back), it goes only with the last of them.
  const shared: Manifest = {
    tracks: [],
    playlists: {
      [a]: { name: 'Gym', user: 'a', id: 'gym', coverUrl: COVER, coverFile: fileA },
      [b]: { name: 'Gym', user: 'b', id: 'gym', coverUrl: COVER, coverFile: fileA },
    },
  }
  assert.deepEqual(dropCollections(shared, [b]).files, [])
  assert.deepEqual(applyListCovers(shared, [{ key: a, url: null, file: null }]).files, [fileA])
})

test('a playlist cover whose file is gone is fetched again', () => {
  const k = collectionKey('u', 'gym')
  const m = savedGym('u', listCoverRel(k, 1))
  assert.equal(pruneMissing(m, [{ name: 'a__mp3__320.mp3', mtime: 1 }, { name: 'a.jpg', mtime: 1 }]), true)
  assert.equal(m.playlists[k].coverFile, undefined)
  assert.deepEqual(listCoversDue(m, 'u'), [k])
  // One the server had no file for stays as it is: asking again wouldn't change it.
  m.playlists[k].coverUrl = COVER
  m.playlists[k].coverFile = null
  assert.equal(pruneMissing(m, [{ name: 'a__mp3__320.mp3', mtime: 1 }, { name: 'a.jpg', mtime: 1 }]), false)
  assert.deepEqual(listCoversDue(m, 'u'), [])
})

test('the downloads from before accounts keep their playlist cover when claimed', () => {
  const file = listCoverRel('gym', 1)
  const m: Manifest = { tracks: [entry('a', ['gym'])], playlists: { gym: { name: 'Gym', coverUrl: COVER, coverFile: file } } }
  claimUnowned(m, 'u')
  assert.deepEqual(m.playlists[collectionKey('u', 'gym')], { name: 'Gym', user: 'u', id: 'gym', coverUrl: COVER, coverFile: file })
})

test("an album's copy is found by its title and first artist, or by its YouTube Music id", () => {
  assert.deepEqual(albumCopyIds(' Midnight Interstate ', 'Neon Rider'), ['album:midnight interstate|neon rider'])
  // YouTube Music credits two: the first is what the copy goes by, and the
  // name copies were saved under before still counts.
  assert.deepEqual(albumCopyIds('Midnight Interstate', 'Neon Rider, Guest'), [
    'album:midnight interstate|neon rider',
    'album:midnight interstate|neon rider, guest',
  ])
  const k = (id: string) => collectionKey('u', id)
  const m: Manifest = {
    tracks: [],
    playlists: {
      [k('album:a|x, y')]: { name: 'A', user: 'u', id: 'album:a|x, y' },
      [k('album:b|z')]: { name: 'B', user: 'u', id: 'album:b|z', ytmId: 'MPREb_b' },
      [collectionKey('v', 'album:c|z')]: { name: 'C', user: 'v', id: 'album:c|z', ytmId: 'MPREb_c' },
    },
  }
  assert.equal(albumCopy(m, 'u', albumCopyIds('A', 'X, Y')), 'album:a|x, y')
  assert.equal(albumCopy(m, 'u', albumCopyIds('', null), 'MPREb_b'), 'album:b|z')
  // Another account's copy isn't this one's.
  assert.equal(albumCopy(m, 'u', [], 'MPREb_c'), null)
  assert.equal(albumCopy(m, 'u', albumCopyIds('Nope', 'X')), null)
})
