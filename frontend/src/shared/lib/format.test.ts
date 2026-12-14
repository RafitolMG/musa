import { test } from 'node:test'
import assert from 'node:assert/strict'
import { fmtDuration, fmtTime, percent } from './format.ts'

test('durations are whole seconds, rounded down', () => {
  assert.equal(fmtDuration(0), '0:00')
  assert.equal(fmtDuration(5), '0:05')
  assert.equal(fmtDuration(65), '1:05')
  assert.equal(fmtDuration(65.9), '1:05')
  assert.equal(fmtDuration(59.999), '0:59')
  assert.equal(fmtDuration(605), '10:05')
})

test('m:ss under an hour, h:mm:ss from an hour up', () => {
  assert.equal(fmtDuration(3599.9), '59:59')
  assert.equal(fmtDuration(3600), '1:00:00')
  assert.equal(fmtDuration(3725), '1:02:05')
  assert.equal(fmtDuration(36125.4), '10:02:05')
})

test('NaN, infinities and negatives read as 0:00', () => {
  assert.equal(fmtDuration(Number.NaN), '0:00')
  assert.equal(fmtDuration(Number.POSITIVE_INFINITY), '0:00')
  assert.equal(fmtDuration(-3), '0:00')
  assert.equal(fmtTime(Number.NaN), '0:00')
  assert.equal(fmtTime(4000.7), '1:06:40')
})

test('percentages: "45 %" in Spanish, "45%" in English', () => {
  assert.equal(percent(45, 'es'), '45 %')
  assert.equal(percent(45, 'en'), '45%')
  assert.equal(percent(44.6, 'en'), '45%')
  assert.equal(percent(0, 'es'), '0 %')
  assert.equal(percent(100, 'en'), '100%')
  assert.equal(percent(12500, 'en'), '12,500%')
  assert.equal(percent(Number.NaN, 'es'), '0 %')
})
