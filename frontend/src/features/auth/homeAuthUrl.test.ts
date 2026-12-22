import { test } from 'node:test'
import assert from 'node:assert/strict'
import { forUser } from './homeAuthUrl.ts'

test("HomeAuth's account page names the user it is opened for", () => {
  assert.equal(forUser('https://auth.example/account', '01J0000000000000000000000A'),
    'https://auth.example/account?user=01J0000000000000000000000A')
})

test('a query it already has stays, and the id is encoded', () => {
  assert.equal(forUser('https://auth.example/account?tab=a', 'a b&c'), 'https://auth.example/account?tab=a&user=a+b%26c')
  assert.equal(forUser('https://auth.example/account?user=old', 'new'), 'https://auth.example/account?user=new')
})

test('something that is not a URL is left alone', () => {
  assert.equal(forUser('/account', 'x'), '/account')
})
