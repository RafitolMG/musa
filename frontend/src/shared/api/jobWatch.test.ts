import { test } from 'node:test'
import assert from 'node:assert/strict'
import { finishedJobs } from './jobWatch.ts'
import type { JobRow, JobStatus } from './types.ts'

const job = (id: string, status: JobStatus) => ({ id, status }) as JobRow
const ids = (jobs: JobRow[]) => jobs.map((j) => j.id)

test('nothing has finished on the first look', () => {
  assert.deepEqual(finishedJobs(undefined, [job('a', 'done')]), [])
})

test('a job that was running and is done now has finished', () => {
  const prev = [job('a', 'downloading'), job('b', 'queued'), job('c', 'done')]
  const next = [job('a', 'done'), job('b', 'transcoding'), job('c', 'done')]
  assert.deepEqual(ids(finishedJobs(prev, next)), ['a'])
})

test('a job that started and ended between two looks has finished', () => {
  assert.deepEqual(ids(finishedJobs([job('a', 'done')], [job('n', 'done'), job('a', 'done')])), ['n'])
})

test('failed, cancelled and old jobs are not news', () => {
  const prev = [job('a', 'downloading'), job('b', 'queued'), job('c', 'error')]
  const next = [job('a', 'error'), job('b', 'cancelled'), job('c', 'done'), job('d', 'error')]
  assert.deepEqual(finishedJobs(prev, next), [])
})
