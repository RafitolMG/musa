import { test } from 'node:test'
import assert from 'node:assert/strict'
import type { JobRow, JobStatus } from '../../shared/api/types.ts'
import { eventStep, rowStep } from './videoJob.ts'

const job = (status: JobStatus, over: Partial<JobRow> = {}): JobRow => ({
  id: 'j1',
  url: 'https://www.youtube.com/watch?v=v1',
  title: 'A video',
  uploader: null,
  thumbnail_url: null,
  duration_sec: 3600,
  format_code: 'video',
  resolution: null,
  ext: null,
  size_bytes: null,
  status,
  progress_pct: 40,
  error_message: null,
  is_playlist: 0,
  playlist_title: null,
  playlist_count: null,
  created_at: '2026-12-19T10:00:00Z',
  started_at: null,
  completed_at: null,
  ...over,
})

test('progress, from the events and from the snapshot of a job under way', () => {
  assert.deepEqual(eventStep({ type: 'progress', value: 12.5 }), { kind: 'progress', pct: 12.5 })
  assert.deepEqual(eventStep({ type: 'snapshot', job: job('downloading') }), { kind: 'progress', pct: 40 })
  assert.deepEqual(eventStep({ type: 'snapshot', job: job('queued', { progress_pct: 0 }) }), { kind: 'progress', pct: 0 })
})

test('the snapshot of a job already over waits for its end to be told', () => {
  for (const s of ['done', 'error', 'cancelled', 'interrupted'] as const) {
    assert.equal(eventStep({ type: 'snapshot', job: job(s) }), null)
  }
})

test('done with a file asks to fetch it; done without one has nothing to fetch', () => {
  assert.deepEqual(eventStep({ type: 'done', filename: 'A_video.mp4' }), { kind: 'file', filename: 'A_video.mp4' })
  assert.deepEqual(eventStep({ type: 'done', filename: null }), { kind: 'done' })
})

test('errors and cancels end it; the rest changes nothing', () => {
  assert.deepEqual(eventStep({ type: 'error', message: 'Video unavailable' }), { kind: 'failed', message: 'Video unavailable' })
  assert.deepEqual(eventStep({ type: 'error', message: '' }), { kind: 'failed', message: null })
  assert.deepEqual(eventStep({ type: 'cancelled' }), { kind: 'cancelled' })
  assert.equal(eventStep({ type: 'status', value: 'merging' }), null)
  assert.equal(eventStep({ type: 'metadata', title: 'A video' }), null)
})

test('the job list tells how a job ended when the socket did not', () => {
  for (const s of ['queued', 'downloading', 'merging', 'transcoding'] as const) assert.equal(rowStep(job(s)), 'running')
  assert.deepEqual(rowStep(job('done', { file_name: 'A_video.mp4' })), { kind: 'file', filename: 'A_video.mp4' })
  // Fetched already, from Downloads say.
  assert.deepEqual(rowStep(job('done', { file_name: null })), { kind: 'done' })
  assert.deepEqual(rowStep(job('cancelled')), { kind: 'cancelled' })
  assert.deepEqual(rowStep(job('error', { error_message: 'boom' })), { kind: 'failed', message: 'boom' })
  assert.deepEqual(rowStep(job('interrupted')), { kind: 'failed', message: null })
  assert.deepEqual(rowStep(undefined), { kind: 'failed', message: null })
})
