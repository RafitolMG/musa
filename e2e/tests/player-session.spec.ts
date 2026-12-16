// The player across sign-outs, against real sessions (the auth project): see
// auth.spec.ts for the fake HomeAuth's users.
import type { Page } from '@playwright/test'
import { audioState, byId, expect, expectAudible, expectNowPlaying, playerBar, seedPlaylist, test } from './fixtures'

// rafa has the second factor on (auth.spec.ts)
const USERS = {
  rafa: { password: 'correct-horse', code: '246810' },
  lola: { password: 'lola-pass-123', code: null },
} as const
const lateNight = seedPlaylist('late_night')
const first = byId(lateNight.track_ids[0]).title

async function login(page: Page, name: keyof typeof USERS) {
  if (!page.url().endsWith('/login')) await page.goto('/login')
  await page.getByLabel('Username or email').fill(name)
  await page.getByLabel('Password').fill(USERS[name].password)
  await page.getByRole('button', { name: 'Sign in' }).click()
  const code = USERS[name].code
  if (code) {
    await page.getByLabel('Verification code').fill(code)
    await page.getByRole('button', { name: 'Verify' }).click()
  }
  await expect(page).not.toHaveURL(/\/login/)
}

async function playLateNight(page: Page) {
  await page.goto('/playlists/pl-late_night')
  await page.getByRole('main').getByRole('button', { name: 'Play', exact: true }).click()
  await expectNowPlaying(page, first)
  await expectAudible(page)
}

test('an expired session pauses the music and keeps the queue for the next sign-in', async ({ page, context }) => {
  await login(page, 'rafa')
  await playLateNight(page)
  await page.locator('audio').evaluate((a: HTMLAudioElement) => { a.currentTime = 12 })

  // Stats is what finds the session gone, not a cover or a photo fetched meanwhile.
  await page.route('**/api/artists/images**', (route) => route.abort())
  await page.route('**/api/track/*/cover', (route) => route.abort())
  await context.clearCookies()
  await page.getByRole('button', { name: 'Profile' }).click()
  await page.getByRole('menu', { name: 'Profile' }).getByRole('menuitem', { name: 'Stats' }).click()
  await expect(page).toHaveURL(/\/login$/)
  await expect.poll(async () => (await audioState(page)).paused).toBe(true)

  await login(page, 'rafa')
  const bar = playerBar(page)
  await expectNowPlaying(page, first)
  await expect(bar.play).toBeVisible()
  await bar.play.click()
  await expectAudible(page)
  expect((await audioState(page)).time).toBeGreaterThanOrEqual(11)
})

test('another account signing in on the device gets none of the last queue', async ({ page }) => {
  await login(page, 'rafa')
  await playLateNight(page)
  await page.getByRole('button', { name: 'Profile' }).click()
  await page.getByRole('menu', { name: 'Profile' }).getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/)
  await expect.poll(async () => (await audioState(page)).paused).toBe(true)

  await login(page, 'lola')
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1, name: /Lola$/ })).toBeVisible()
  await expect(playerBar(page).root).toBeHidden()
  await expect.poll(() => page.evaluate(() => localStorage.getItem('ytdl.player.v1'))).toBeNull()
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: /Lola$/ })).toBeVisible()
  await expect(playerBar(page).root).toBeHidden()
})
