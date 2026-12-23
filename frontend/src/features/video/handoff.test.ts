import { test } from 'node:test'
import assert from 'node:assert/strict'
import { AudioHandoff, type Media } from './handoff.ts'

/** A media element: plays when told, loads when given a source. */
class FakeMedia implements Media {
  currentTime = 0
  paused = true
  readyState = 0
  playbackRate = 1
  src = ''
  plays = 0
  private listeners = new Map<string, Set<() => void>>()
  play() {
    this.paused = false
    this.plays++
    return Promise.resolve()
  }
  pause() {
    this.paused = true
  }
  load() {
    this.readyState = 0
  }
  removeAttribute(name: string) {
    if (name === 'src') this.src = ''
  }
  addEventListener(type: string, fn: () => void) {
    if (!this.listeners.has(type)) this.listeners.set(type, new Set())
    this.listeners.get(type)!.add(fn)
  }
  removeEventListener(type: string, fn: () => void) {
    this.listeners.get(type)?.delete(fn)
  }
  /** The source has loaded, starting where `at` says. */
  loaded(at: number) {
    this.readyState = 4
    this.currentTime = at
    for (const fn of [...(this.listeners.get('loadedmetadata') ?? [])]) {
      this.listeners.get('loadedmetadata')!.delete(fn)
      fn()
    }
  }
}

function playing(at: number) {
  const video = new FakeMedia()
  video.readyState = 4
  video.currentTime = at
  video.paused = false
  const audio = new FakeMedia()
  return { video, audio, h: new AudioHandoff(video, audio) }
}

test('the sound goes on alone from where the video was, at its speed', () => {
  const { video, audio, h } = playing(83.4)
  video.playbackRate = 1.5
  h.start('https://musa.test/api/video/x/p/vt/234.m3u8')
  assert.equal(h.active, true)
  assert.equal(video.paused, true)
  assert.equal(audio.paused, false)
  assert.equal(audio.src, 'https://musa.test/api/video/x/p/vt/234.m3u8#t=83.40')
  assert.equal(audio.playbackRate, 1.5)
  assert.equal(h.media, audio)
  // Until it loads, it is where it was asked to start.
  assert.equal(h.position, 83.4)
})

test('a player that ignores the #t= start is put in its place once loaded', () => {
  const { audio, h } = playing(83.4)
  h.start('a.m3u8')
  audio.loaded(0)
  assert.equal(audio.currentTime, 83.4)
  const other = playing(40)
  other.h.start('a.m3u8')
  other.audio.loaded(40.2)
  assert.equal(other.audio.currentTime, 40.2)
})

test('back to the video where the audio got to, playing on if asked', () => {
  const { video, audio, h } = playing(10)
  h.start('a.m3u8')
  audio.loaded(10)
  audio.currentTime = 95.5
  assert.equal(h.position, 95.5)
  assert.equal(h.stop(true), 95.5)
  assert.equal(h.active, false)
  assert.equal(video.currentTime, 95.5)
  assert.equal(video.paused, false)
  assert.equal(audio.paused, true)
  assert.equal(audio.src, '')
  assert.equal(h.media, video)
})

test('paused from the lock screen, the video comes back paused there', () => {
  const { video, audio, h } = playing(10)
  h.start('a.m3u8')
  audio.loaded(10)
  audio.currentTime = 30
  audio.pause()
  h.stop(false)
  assert.equal(video.currentTime, 30)
  assert.equal(video.paused, true)
})

test('back before the audio loaded, the video goes on from where it was', () => {
  const { video, audio, h } = playing(52)
  h.start('a.m3u8')
  assert.equal(h.stop(true), 52)
  assert.equal(video.currentTime, 52)
  // A late load seeks nothing.
  audio.loaded(0)
  assert.equal(audio.currentTime, 0)
})

test('starting twice, or stopping when it never started, does nothing', () => {
  const { video, audio, h } = playing(5)
  assert.equal(h.stop(true), null)
  assert.equal(video.plays, 0)
  h.start('a.m3u8')
  h.start('b.m3u8')
  assert.equal(audio.plays, 1)
  assert.equal(audio.src, 'a.m3u8#t=5.00')
})
