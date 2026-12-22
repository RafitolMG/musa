import assert from 'node:assert/strict'
import { test } from 'node:test'
import { isSquareCover, squareSide } from './coverCrop.ts'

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

test('a YouTube Music cover is square by its URL, a video frame is not', () => {
  assert.equal(isSquareCover('https://lh3.googleusercontent.com/abc=w1080-h1080-l90-rj'), true)
  assert.equal(isSquareCover('https://lh3.googleusercontent.com/abc=s544'), true)
  assert.equal(isSquareCover('https://lh3.googleusercontent.com/abc=w1280-h720'), false)
  assert.equal(isSquareCover('https://i.ytimg.com/vi/x/maxresdefault.jpg'), false)
  assert.equal(isSquareCover('https://evil.example/lh3.googleusercontent.com/abc=s544'), false)
})
