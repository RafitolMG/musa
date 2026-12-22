import { test } from 'node:test'
import assert from 'node:assert/strict'
import { SHARED_KEY, addSaved, applyChecks, fileKey, parseSaved, removeSaved, savedKey, storedFor, type FileCheck, type SavedVideo } from './savedList.ts'

const entry = (id: string, savedAt: string, over: Partial<SavedVideo> = {}): SavedVideo => ({
  id,
  video_id: 'p5ox0geGc4j',
  title: `Video ${id}`,
  channel: 'Pedal Garage',
  thumbnail: null,
  duration_sec: 312,
  filename: `Video_${id}.mp4`,
  file: { platform: 'android', id: Number(id.replace(/\D/g, '')) || 1 },
  size: null,
  saved_at: savedAt,
  ...over,
})

test('the stored list reads back newest first', () => {
  const a = entry('a1', '2026-12-18T10:00:00Z')
  const b = entry('b2', '2026-12-19T10:00:00Z')
  assert.deepEqual(parseSaved(JSON.stringify([a, b])), [b, a])
})

test('what cannot be read is left out, not the whole list', () => {
  const a = entry('a1', '2026-12-18T10:00:00Z')
  const broken = [{ ...a, id: 'x', file: { platform: 'android' } }, { ...a, id: 'y', title: 3 }, null, 'nope', a]
  assert.deepEqual(parseSaved(JSON.stringify(broken)), [a])
  assert.deepEqual(parseSaved('{not json'), [])
  assert.deepEqual(parseSaved('{"a":1}'), [])
  assert.deepEqual(parseSaved(null), [])
})

test('both platforms are kept', () => {
  const ios = entry('i1', '2026-12-19T10:00:00Z', { file: { platform: 'ios', path: 'Video (1).mp4' } })
  const android = entry('a2', '2026-12-18T10:00:00Z', { file: { platform: 'android', id: 7, uri: 'content://downloads/my_downloads/7' } })
  assert.deepEqual(parseSaved(JSON.stringify([android, ios])), [ios, android])
  assert.equal(fileKey(ios.file), 'i:Video (1).mp4')
  assert.equal(fileKey(android.file), 'a:7')
})

test('a new one goes on top; the same file recorded again replaces it', () => {
  const a = entry('a1', '2026-12-18T10:00:00Z')
  const b = entry('b2', '2026-12-18T11:00:00Z')
  let list = addSaved([], a)
  list = addSaved(list, b)
  assert.deepEqual(list.map((v) => v.id), ['b2', 'a1'])
  const again = entry('c3', '2026-12-18T12:00:00Z', { file: { platform: 'android', id: 1 } })
  assert.deepEqual(addSaved(list, again).map((v) => v.id), ['c3', 'b2'])
})

test('the list keeps the newest ones only', () => {
  let list: SavedVideo[] = []
  for (let i = 1; i <= 5; i++) list = addSaved(list, entry(`v${i}`, `2026-12-1${i}T00:00:00Z`), 3)
  assert.deepEqual(list.map((v) => v.id), ['v5', 'v4', 'v3'])
})

test('an entry can be removed', () => {
  const list = [entry('a1', '2026-12-18T10:00:00Z'), entry('b2', '2026-12-17T10:00:00Z')]
  assert.deepEqual(removeSaved(list, 'a1').map((v) => v.id), ['b2'])
  assert.deepEqual(removeSaved(list, 'zz').map((v) => v.id), ['a1', 'b2'])
})

test('files the user deleted or moved drop out; the rest learn their URI and size', () => {
  const a = entry('a1', '2026-12-19T10:00:00Z')
  const b = entry('b2', '2026-12-18T10:00:00Z')
  const c = entry('c3', '2026-12-17T10:00:00Z')
  const checks = new Map<string, FileCheck>([
    ['a1', { state: 'done', uri: 'content://downloads/my_downloads/1', size: 1234 }],
    ['b2', { state: 'gone' }],
    ['c3', { state: 'running', pct: 40 }],
  ])
  const out = applyChecks([a, b, c], checks)
  assert.deepEqual(out.map((v) => v.id), ['a1', 'c3'])
  assert.deepEqual(out[0].file, { platform: 'android', id: 1, uri: 'content://downloads/my_downloads/1' })
  assert.equal(out[0].size, 1234)
  assert.equal(out[1], c)
})

test('nothing new: the same list comes back', () => {
  const a = entry('a1', '2026-12-19T10:00:00Z', { size: 10, file: { platform: 'android', id: 1, uri: 'content://x/1' } })
  const list = [a]
  assert.equal(applyChecks(list, new Map([['a1', { state: 'done', uri: 'content://x/1', size: 10 }]])), list)
  assert.equal(applyChecks(list, new Map()), list)
})

test("each account has its own list; the one from before goes to the first to sign in", () => {
  const store = new Map<string, string>([[SHARED_KEY, '[1]']])
  const read = (k: string) => store.get(k) ?? null
  assert.deepEqual(storedFor(read, 'ana'), { raw: '[1]', shared: true })
  store.set(savedKey('ana'), '[1]')
  store.delete(SHARED_KEY)
  assert.deepEqual(storedFor(read, 'ana'), { raw: '[1]', shared: false })
  // Someone else on the same phone starts with theirs, empty.
  assert.deepEqual(storedFor(read, 'bea'), { raw: null, shared: false })
  assert.notEqual(savedKey('a/b'), savedKey('a'))
})
