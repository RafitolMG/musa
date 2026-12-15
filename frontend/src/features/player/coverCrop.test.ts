import assert from 'node:assert/strict'
import { test } from 'node:test'
import { squareSide } from './coverCrop.ts'

test('a square cover keeps its size', () => {
  assert.equal(squareSide(1080, 1080), 1080)
})

test('16:9 keeps the full height', () => {
  assert.equal(squareSide(1280, 720), 720)
})

test('4:3 drops the black bars first', () => {
  assert.equal(squareSide(480, 360), 270)
  assert.equal(squareSide(640, 480), 360)
})
