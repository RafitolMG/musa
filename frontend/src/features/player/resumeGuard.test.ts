import { test } from 'node:test'
import assert from 'node:assert/strict'
import { afterLoadError, ARMED_LOAD_MS, ResumeGuard, REPLAY_WINDOW_MS, SUSPEND_AFTER_MS } from './resumeGuard.ts'

const fine = { error: null, networkState: 1, readyState: 4 }

/** Played, then paused at `at` (visible unless said otherwise). */
function pausedAt(at: number, hidden = false) {
  const g = new ResumeGuard()
  g.loaded(0, false)
  g.playing()
  g.willPause()
  assert.equal(g.paused(at, hidden, false), 'ours')
  return g
}

test('a song paused and resumed in the foreground plays as it is', () => {
  assert.equal(pausedAt(1_000).mustReload(fine, 60_000), false)
})

test('a song paused from the lock screen loads again before it plays', () => {
  assert.equal(pausedAt(1_000, true).mustReload(fine, 1_500), true)
})

test('paused in the app, then a while in the background: loads again', () => {
  const g = pausedAt(1_000)
  g.visibility(true, 2_000)
  assert.equal(g.mustReload(fine, 2_000 + SUSPEND_AFTER_MS - 1), false)
  assert.equal(g.mustReload(fine, 2_000 + SUSPEND_AFTER_MS), true)
  // Back in the app, the stale connection is still there.
  g.visibility(false, 2_000 + SUSPEND_AFTER_MS + 500)
  assert.equal(g.mustReload(fine, 30_000), true)
})

test('a short trip to another app leaves it as it is', () => {
  const g = pausedAt(1_000)
  g.visibility(true, 2_000)
  g.visibility(false, 3_000)
  assert.equal(g.mustReload(fine, 30_000), false)
})

test('a broken element loads again, whatever the page did', () => {
  const g = pausedAt(1_000)
  assert.equal(g.mustReload({ ...fine, error: { code: 2 } }, 1_100), true)
  assert.equal(g.mustReload({ ...fine, networkState: 3 }, 1_100), true)
  assert.equal(g.mustReload({ ...fine, readyState: 0, networkState: 1 }, 1_100), true)
  // Still loading is not broken.
  assert.equal(g.mustReload({ ...fine, readyState: 0, networkState: 2 }, 1_100), false)
  g.markStale()
  assert.equal(g.mustReload(fine, 1_100), true)
  g.loaded(1_200, false)
  assert.equal(g.mustReload(fine, 1_300), false)
})

test('playing again forgets the background', () => {
  const g = pausedAt(1_000, true)
  g.playing()
  assert.equal(g.mustReload(fine, 60_000), false)
})

test('a pause the app asked for, or the end of the song, is ours', () => {
  const g = new ResumeGuard()
  g.begin(0)
  g.willPause()
  assert.equal(g.paused(100, false, false), 'ours')
  const h = new ResumeGuard()
  h.begin(0)
  assert.equal(h.paused(100, false, true), 'ours')
})

test('a pause nobody asked for right after a resume is undone once', () => {
  const g = new ResumeGuard()
  g.begin(1_000)
  assert.equal(g.paused(1_000 + REPLAY_WINDOW_MS, true, false), 'replay')
  assert.equal(g.paused(1_000 + REPLAY_WINDOW_MS, true, false), 'theirs')
})

test('a pause nobody asked for later on stays', () => {
  const g = new ResumeGuard()
  g.begin(1_000)
  assert.equal(g.paused(1_001 + REPLAY_WINDOW_MS, false, false), 'theirs')
  // Without a resume first (not an iPhone, a song that started on its own).
  assert.equal(new ResumeGuard().paused(5, false, false), 'theirs')
})

test('a resume forgets the pause asked for before it', () => {
  const g = new ResumeGuard()
  g.willPause()
  g.begin(0)
  assert.equal(g.paused(10, false, false), 'replay')
})

test('a refused play is tried once more, then given up', () => {
  const g = new ResumeGuard()
  const id = g.begin(0)
  assert.equal(g.refused(id), 'retry')
  assert.equal(g.refused(id), 'giveUp')
  g.gaveUp(10, true)
  assert.equal(g.mustReload(fine, 20), true)
})

test('one more try in all: a play undone after a pause can only be given up', () => {
  const g = new ResumeGuard()
  const id = g.begin(0)
  assert.equal(g.paused(10, false, false), 'replay')
  assert.equal(g.refused(id), 'giveUp')
})

test('a refusal of an earlier resume, or after a pause, is left alone', () => {
  const g = new ResumeGuard()
  const first = g.begin(0)
  g.begin(10)
  assert.equal(g.refused(first), 'ignore')
  const h = new ResumeGuard()
  const id = h.begin(0)
  h.willPause()
  assert.equal(h.refused(id), 'ignore')
})

test('the song a skip from the lock screen starts is watched, once', () => {
  const g = new ResumeGuard()
  g.armLoad(1_000)
  assert.equal(g.takeArmed(1_000 + ARMED_LOAD_MS), true)
  assert.equal(g.takeArmed(1_000 + ARMED_LOAD_MS), false)
})

test('a skip that started nothing for a while arms nothing', () => {
  const g = new ResumeGuard()
  g.armLoad(1_000)
  assert.equal(g.takeArmed(1_001 + ARMED_LOAD_MS), false)
  assert.equal(new ResumeGuard().takeArmed(0), false)
})

test('a skip that started its song at once leaves nothing armed', () => {
  const g = new ResumeGuard()
  g.armLoad(1_000)
  const id = g.begin(1_000)
  assert.equal(g.takeArmed(1_500), false)
  // The song it started has the same second chance as a resume.
  assert.equal(g.paused(1_500, true, false), 'replay')
  assert.equal(g.refused(id), 'giveUp')
})

const err = { playing: false, hadPlayed: true, retryLeft: true, fromApi: true, at: 42, online: true }

test('an error while paused after playing waits for the resume, retry kept', () => {
  assert.equal(afterLoadError(err), 'stale')
  assert.equal(afterLoadError({ ...err, fromApi: false }), 'stale')
  assert.equal(afterLoadError({ ...err, retryLeft: false }), 'stale')
})

test('a song that never played tries its retry as before', () => {
  assert.equal(afterLoadError({ ...err, hadPlayed: false }), 'retry')
  assert.equal(afterLoadError({ ...err, hadPlayed: false, retryLeft: false }), 'fail')
  assert.equal(afterLoadError({ ...err, hadPlayed: false, fromApi: false }), 'fail')
})

test('an error while playing retries once, then fails', () => {
  const playing = { ...err, playing: true }
  assert.equal(afterLoadError(playing), 'retry')
  assert.equal(afterLoadError({ ...playing, fromApi: false }), 'retry')
  assert.equal(afterLoadError({ ...playing, fromApi: false, at: 0 }), 'fail')
  assert.equal(afterLoadError({ ...playing, retryLeft: false }), 'fail')
  assert.equal(afterLoadError({ ...playing, online: false }), 'fail')
})
