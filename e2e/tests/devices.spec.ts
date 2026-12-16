// A device is a signed-in session, so this runs on the auth stack: under
// DEV_AUTH_BYPASS there's no session for the browser to report on.
import { request as playwrightRequest, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import path from 'node:path'
import { expect, test } from './fixtures'

// What the web build reports: frontend/package.json's version.
const WEB_VERSION: string = JSON.parse(readFileSync(path.join(__dirname, '../../frontend/package.json'), 'utf8')).version

const PASSWORDS = { rafa: 'correct-horse', lola: 'lola-pass-123' } as const

const main = (page: Page) => page.getByRole('main')
const table = (page: Page) => main(page).getByRole('table')
const row = (page: Page, username: string) => table(page).getByRole('row').filter({ hasText: username })
const reported = (page: Page) =>
  page.waitForResponse((r) => r.url().endsWith('/api/app/client') && r.request().method() === 'POST')

// rafa has two-step verification on (server/fakes.py).
const CODES: Partial<Record<keyof typeof PASSWORDS, string>> = { rafa: '246810' }

async function login(page: Page, name: keyof typeof PASSWORDS) {
  await page.goto('/login')
  await page.getByLabel('Username or email').fill(name)
  await page.getByLabel('Password').fill(PASSWORDS[name])
  await page.getByRole('button', { name: 'Sign in' }).click()
  const code = CODES[name]
  if (code) {
    await page.getByLabel('Verification code').fill(code)
    await page.getByRole('button', { name: 'Verify' }).click()
  }
  await expect(page).toHaveURL(/\/$/)
}

async function openDevices(page: Page) {
  await page.getByRole('button', { name: 'Profile' }).click()
  await page.getByRole('menuitem', { name: 'Admin' }).click()
  await expect(page).toHaveURL(/\/admin$/)
  await page.getByRole('tab', { name: 'Devices' }).click()
  await expect(page.getByRole('tab', { name: 'Devices' })).toHaveAttribute('aria-selected', 'true')
}

/** Another device of lola's: its own session, reporting through the API. */
async function lolaOn(apiURL: string, client: { platform: string; version: string; variant?: string }) {
  const ctx = await playwrightRequest.newContext({ baseURL: apiURL })
  expect((await ctx.post('/api/auth/login', { data: { usernameOrEmail: 'lola', password: PASSWORDS.lola } })).ok()).toBeTruthy()
  expect((await ctx.post('/api/app/client', { data: client })).status()).toBe(204)
  await ctx.dispose()
}

test('the admin sees this browser among the devices, with its version', async ({ page }) => {
  const report = reported(page)
  await login(page, 'rafa')
  expect((await report).status()).toBe(204)

  await openDevices(page)
  await expect(table(page).getByRole('columnheader')).toHaveText(['User', 'Device', 'Version', 'Last seen'])
  await expect(row(page, 'rafa')).toHaveCount(1)
  await expect(row(page, 'rafa').getByRole('cell')).toHaveText(['rafa', 'Browser', WEB_VERSION, /now|ago/])
  // Nothing to compare a browser with.
  await expect(row(page, 'rafa').getByText('Outdated')).toHaveCount(0)
})

test('an app that never said what it is shows as unknown, and nobody notices the failed report', async ({ page, context }) => {
  await page.route('**/api/app/client', (route) => route.abort())
  const report = page.waitForRequest((r) => r.url().endsWith('/api/app/client'))
  await login(page, 'lola')
  await report
  await expect(page.getByRole('heading', { level: 1, name: /, Lola$/ })).toBeVisible()
  await expect(page.getByRole('alert')).toHaveCount(0)
  await page.unroute('**/api/app/client')

  // Leave lola's session behind, as an old build would, and sign in as rafa.
  await context.clearCookies()
  await page.evaluate(() => localStorage.clear())
  await login(page, 'rafa')
  await openDevices(page)
  await expect(row(page, 'lola').getByRole('cell')).toHaveText(['lola', 'Unknown', '—', /now|ago/])
  await expect(row(page, 'rafa').getByRole('cell').nth(1)).toHaveText('Browser')
})

test('a phone or desktop app behind its newest release is marked outdated', async ({ page, apiURL }) => {
  await lolaOn(apiURL, { platform: 'android', version: '1.0.2' })
  await lolaOn(apiURL, { platform: 'ios', version: '1.0.3' })
  await lolaOn(apiURL, { platform: 'desktop', version: '1.0.8', variant: 'linux-appimage' })
  await lolaOn(apiURL, { platform: 'desktop', version: '1.0.10', variant: 'windows' })
  await lolaOn(apiURL, { platform: 'desktop', version: 'dev', variant: 'linux' })
  await lolaOn(apiURL, { platform: 'web', version: '0.0.1' })
  // GitHub is out of reach here, so the newest releases are put in on the way.
  await page.route('**/api/admin/devices', async (route) => {
    const response = await route.fetch()
    const body = await response.json()
    await route.fulfill({ response, json: { ...body, latest: { desktop: '1.0.9', mobile: '1.0.3' } } })
  })
  await login(page, 'rafa')
  await openDevices(page)

  const device = (label: string) => table(page).getByRole('row').filter({ has: page.getByRole('cell', { name: label, exact: true }) })
  const expected = [
    ['Android', '1.0.2', true],
    ['iPhone', '1.0.3', false],
    ['Linux (AppImage)', '1.0.8', true],
    ['Windows', '1.0.10', false],
    ['Linux', 'dev', false],
  ] as const
  for (const [label, version, outdated] of expected) {
    await expect(device(label)).toHaveCount(1)
    await expect(device(label)).toContainText(version)
    await expect(device(label).getByText('Outdated', { exact: true })).toHaveCount(outdated ? 1 : 0)
  }
  const browsers = device('Browser')
  await expect(browsers).toHaveCount(2)
  await expect(browsers.filter({ hasText: '0.0.1' }).getByText('Outdated', { exact: true })).toHaveCount(0)
})
