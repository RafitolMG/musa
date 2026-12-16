import { test } from 'node:test'
import assert from 'node:assert/strict'
import { loginFailure } from './loginError.ts'

test('the second factor is told apart from a wrong password', () => {
  assert.equal(loginFailure(401, '401: mfa_required'), 'mfaRequired')
  assert.equal(loginFailure(401, '401: mfa_invalid'), 'mfaInvalid')
  assert.equal(loginFailure(401, '401: invalid credentials'), 'badCredentials')
  assert.equal(loginFailure(401, '401: not authenticated'), 'badCredentials')
})

test('throttling and a sign-in service that is down get their own message', () => {
  assert.equal(loginFailure(429, '429: too many login attempts — try again in a moment'), 'tooMany')
  assert.equal(loginFailure(503, '503: auth service unreachable'), 'unreachable')
  assert.equal(loginFailure(502, '502: auth service error: 500'), 'unreachable')
  assert.equal(loginFailure(500, '500: Internal Server Error'), 'other')
})
