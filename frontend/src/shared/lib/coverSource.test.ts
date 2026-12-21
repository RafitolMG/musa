import assert from 'node:assert/strict'
import { test } from 'node:test'
import { collageTileSource, coverSource, frameMissing, isSavedFile, letterboxed, sharpCards, shownCover } from './coverSource.ts'

const ID = 'vashJEQx5fE'
const frame = (name: string, id = ID) => `https://i.ytimg.com/vi/${id}/${name}.jpg`
const MQ = { src: frame('mqdefault'), zoom: false }
const HQ = { src: frame('hqdefault'), zoom: true }
const MAXRES = { src: frame('maxresdefault'), zoom: false, fallback: HQ }
const YTM = 'https://lh3.googleusercontent.com/abc=w544-h544-l90-rj'

test('rows take the small frame, never zoomed', () => {
  assert.deepEqual(coverSource(frame('maxresdefault'), 'sm'), MQ)
  assert.deepEqual(coverSource(frame('hqdefault'), 'sm', true), MQ)
})

test('cards take hqdefault past its bars unless sharp', () => {
  assert.deepEqual(coverSource(frame('maxresdefault'), 'md'), HQ)
  assert.deepEqual(coverSource(frame('hqdefault'), 'md', false), HQ)
  assert.deepEqual(coverSource(frame('mqdefault'), 'md', true), MAXRES)
})

test('headers always take maxres, with hqdefault and its zoom behind it', () => {
  assert.deepEqual(coverSource(frame('hqdefault'), 'lg'), MAXRES)
  assert.deepEqual(coverSource(frame('sddefault'), 'lg', false), MAXRES)
  // The fallback brings its own zoom: the bars only come with hqdefault.
  const lg = coverSource(frame('maxresdefault'), 'lg')
  assert.equal(lg.zoom, false)
  assert.equal(lg.fallback?.zoom, true)
})

test('the frame comes from the video id, whatever was stored', () => {
  // YouTube's cut-down list copy and the bar-free 720p one carry the same id.
  assert.deepEqual(coverSource(`${frame('hqdefault')}?sqp=-oaymwEcCNACELwBSFXyq4qpAw4IARUAAIhCGAFwAcABBg==`, 'lg'), MAXRES)
  assert.deepEqual(coverSource(`https://i.ytimg.com/vi/${ID}/hq720.jpg`, 'md', true), MAXRES)
  const odd = 'a-b_c0D9xYz'
  assert.equal(coverSource(frame('hqdefault', odd), 'lg').src, frame('maxresdefault', odd))
})

test('anything but a YouTube frame goes through as it came', () => {
  for (const url of [YTM, 'capacitor://localhost/_capacitor_file_/covers/a.jpg', 'data:image/jpeg;base64,AAAA']) {
    for (const size of ['sm', 'md', 'lg'] as const) {
      assert.deepEqual(coverSource(url, size, true), { src: url, zoom: false })
      assert.deepEqual(collageTileSource(url, size, true), { src: url, zoom: false })
    }
  }
})

test('no thumbnail, no picture', () => {
  assert.deepEqual(coverSource(null, 'lg'), { zoom: false })
  assert.deepEqual(coverSource(undefined, 'md', true), { zoom: false })
  assert.deepEqual(coverSource('', 'sm'), { zoom: false })
  assert.deepEqual(collageTileSource(null, 'lg'), { zoom: false })
})

test('collage tiles go one step down and never need a fallback', () => {
  const url = frame('maxresdefault')
  assert.deepEqual(collageTileSource(url, 'sm', true), MQ)
  assert.deepEqual(collageTileSource(url, 'md', false), MQ)
  assert.deepEqual(collageTileSource(url, 'md', true), HQ)
  assert.deepEqual(collageTileSource(url, 'lg', false), HQ)
})

test('cards go sharp past ~300 device px, and not on mobile data', () => {
  // 200 CSS px: desktops at 1 and 1.25 have enough with hqdefault's 270.
  assert.equal(sharpCards(1, false), false)
  assert.equal(sharpCards(1.25, false), false)
  assert.equal(sharpCards(1.5, false), false)
  assert.equal(sharpCards(1.6, false), true)
  assert.equal(sharpCards(2, false), true)
  assert.equal(sharpCards(3, false), true)
  assert.equal(sharpCards(3, true), false)
})

test('a frame is missing when it failed or came as the 120×90 placeholder', () => {
  assert.equal(frameMissing({ naturalWidth: 0 }), true)
  assert.equal(frameMissing({ naturalWidth: 120 }), true)
  assert.equal(frameMissing({ naturalWidth: 480 }), false)
  assert.equal(frameMissing({ naturalWidth: 1280 }), false)
})

test('a missing maxres gives way to hqdefault, and the zoom goes with it', () => {
  const lg = coverSource(frame('maxresdefault'), 'lg')
  assert.deepEqual(shownCover(lg, undefined), MAXRES)
  assert.deepEqual(shownCover(lg, frame('maxresdefault')), HQ)
  // Another cover's missing frame doesn't count.
  assert.deepEqual(shownCover(lg, frame('maxresdefault', 'otherVideo1')), MAXRES)
  // Nothing behind hqdefault or YT Music art.
  const md = coverSource(frame('hqdefault'), 'md')
  assert.deepEqual(shownCover(md, frame('hqdefault')), HQ)
  assert.deepEqual(shownCover({ src: YTM, zoom: false }, YTM), { src: YTM, zoom: false })
})

test('a cover saved on the device is told by its URL, on Android and on iOS', () => {
  assert.equal(isSavedFile('https://localhost/_capacitor_file_/data/user/0/app/files/offline/abc.jpg'), true)
  assert.equal(isSavedFile('capacitor://localhost/_capacitor_file_/var/mobile/Library/NoCloud/offline/abc.jpg'), true)
  assert.equal(isSavedFile(frame('hqdefault')), false)
  assert.equal(isSavedFile(YTM), false)
  assert.equal(isSavedFile(null), false)
})

test('the letterboxed frames are told from 16:9 ones and from square art', () => {
  assert.equal(letterboxed(480, 360), true)
  assert.equal(letterboxed(640, 480), true)
  assert.equal(letterboxed(1280, 720), false)
  assert.equal(letterboxed(544, 544), false)
  assert.equal(letterboxed(0, 0), false)
})
