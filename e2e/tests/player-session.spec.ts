// The player across sign-outs, against real sessions (the auth project): see
// auth.spec.ts for the fake HomeAuth's users.
import type { Page } from '@playwright/test'
import { audioState, byId, expect, expectAudible, expectNowPlaying, playerBar, seedPlaylist, test } from './fixtures'
import { fakeNative } from './nativeFake'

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

  // Stats is what finds the session gone, not a cover, a photo or a preview
  // warmed meanwhile.
  for (const url of ['**/api/artists/images**', '**/api/track/*/cover', '**/api/preview/warm']) {
    await page.route(url, (route) => route.abort())
  }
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

test('signed out, the media keys play nothing and leave the queue where it was', async ({ page }) => {
  // The handlers the page gives the browser's media session, to press its keys.
  await page.addInitScript(() => {
    const keys: Record<string, MediaSessionActionHandler> = {}
    ;(window as unknown as { mediaKeys: typeof keys }).mediaKeys = keys
    const set = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession)
    navigator.mediaSession.setActionHandler = (action, handler) => {
      if (handler) keys[action] = handler
      else delete keys[action]
      set(action, handler)
    }
  })
  await login(page, 'rafa')
  await playLateNight(page)
  const src = (await audioState(page)).src
  await page.getByRole('button', { name: 'Profile' }).click()
  await page.getByRole('menu', { name: 'Profile' }).getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/)
  await expect.poll(async () => (await audioState(page)).paused).toBe(true)
  // Nor does the lock screen keep showing the song.
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata)).toBeNull()

  const press = (key: string) =>
    page.evaluate((k) => (window as unknown as { mediaKeys: Record<string, MediaSessionActionHandler> }).mediaKeys[k]({ action: k as MediaSessionAction }), key)
  await press('play')
  await page.waitForTimeout(1_500)
  expect((await audioState(page)).paused).toBe(true)
  await press('nexttrack')
  await page.waitForTimeout(1_500)
  expect((await audioState(page)).src).toBe(src)

  await login(page, 'rafa')
  await expectNowPlaying(page, first)
  await expect.poll(() => page.evaluate(() => navigator.mediaSession.metadata?.title)).toBe(first)
})

test('a song refused because the session ended goes to the login instead of skipping on', async ({ page, context }) => {
  await login(page, 'rafa')
  await playLateNight(page)
  // Nothing else finds the session gone first: only the next song's stream.
  for (const url of ['**/api/artists/images**', '**/api/track/*/cover', '**/api/track/listen', '**/api/track/play', '**/api/queue/next', '**/api/preview/warm']) {
    await page.route(url, (route) => route.abort())
  }
  await context.clearCookies()
  await playerBar(page).next.click()
  await expect(page).toHaveURL(/\/login$/)
  await expect.poll(async () => (await audioState(page)).paused).toBe(true)
  expect((await audioState(page)).src).toContain(lateNight.track_ids[1])

  await login(page, 'rafa')
  await expectNowPlaying(page, byId(lateNight.track_ids[1]).title)
})

test('the next account starts a listening session of its own', async ({ page }) => {
  const sessions: string[] = []
  await page.route('**/api/track/listen', async (route) => {
    sessions.push(JSON.parse(route.request().postData() ?? '{}').session_id)
    await route.continue()
  })
  await login(page, 'rafa')
  await playLateNight(page)
  await playerBar(page).next.click()
  await expect.poll(() => sessions.length).toBe(1)
  await page.getByRole('button', { name: 'Profile' }).click()
  await page.getByRole('menu', { name: 'Profile' }).getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/)

  // Within the app: a reload would start a session of its own anyway.
  await login(page, 'lola')
  await page.getByRole('link', { name: 'Library' }).first().click()
  await page.getByRole('main').getByRole('link', { name: /Gym Rotation/ }).click()
  await page.getByRole('main').getByRole('button', { name: 'Play', exact: true }).click()
  await expectAudible(page)
  await playerBar(page).next.click()
  await expect.poll(() => sessions.length).toBe(2)
  expect(sessions[1]).not.toBe(sessions[0])
})

// The phone app (nativeFake): what it saved outlives the session, not a sign-out.
const gym = seedPlaylist('gym').track_ids.map((id) => byId(id).title)

async function saveGym(page: Page) {
  await page.goto('/playlists/pl-gym')
  await page.getByRole('main').getByRole('button', { name: /^Save offline/ }).click()
  await expect(page.getByRole('main').getByRole('button', { name: 'Remove offline copy' })).toBeVisible({ timeout: 20_000 })
}

test('an expired session leaves the phone its downloads, and the rest asks to sign in', async ({ page, context }) => {
  const fake = await fakeNative(page)
  await login(page, 'rafa')
  await saveGym(page)
  for (const url of ['**/api/artists/images**', '**/api/track/*/cover', '**/api/preview/warm']) {
    await page.route(url, (route) => route.abort())
  }
  await context.clearCookies()
  await page.goto('/stats')
  await expect(page).toHaveURL(/\/login$/)
  // The account whose session ended is the one asked for.
  await expect(page.getByLabel('Username or email')).toHaveValue('rafa')
  await expect(page.getByLabel('Password')).toBeFocused()

  await page.getByRole('link', { name: 'Listen offline' }).click()
  await expect(page).toHaveURL(/\/library\?tab=offline$/)
  await page.getByRole('main').getByRole('button', { name: `Play: ${gym[0]}`, exact: true }).click()
  await expectNowPlaying(page, gym[0])
  await expectAudible(page)
  expect((await audioState(page)).src).toContain('/_capacitor_file_/')

  await page.getByRole('link', { name: 'Home' }).first().click()
  await expect(page).toHaveURL(/\/login$/)
  // A start with no connection still finds them.
  await fake.goOffline()
  await page.reload()
  await page.getByRole('link', { name: 'Listen offline' }).click()
  await expect(page.getByRole('main').getByRole('button', { name: `Play: ${gym[0]}`, exact: true })).toBeVisible()
})

test('signing out by hand on the phone ends it all, with no connection too', async ({ page }) => {
  const fake = await fakeNative(page)
  await login(page, 'rafa')
  await saveGym(page)
  await page.goto('/library?tab=offline')
  await page.getByRole('main').getByRole('button', { name: `Play: ${gym[0]}`, exact: true }).click()
  await expectAudible(page)
  await expect.poll(() => fake.sessionArt()).not.toBeNull()

  await page.route('**/api/auth/logout', (route) => route.abort('internetdisconnected'))
  await page.getByRole('button', { name: 'Profile' }).click()
  await page.getByRole('menu', { name: 'Profile' }).getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/)
  await expect.poll(async () => (await audioState(page)).paused).toBe(true)
  await expect.poll(() => fake.sessionArt()).toBeNull()
  // The app's own jar drops the cookie, whatever the server heard.
  expect(fake.cookiesDeleted).toContain('ytdl_session')
  expect((await page.context().cookies()).map((c) => c.name)).not.toContain('ytdl_session')
  await expect(page.getByRole('link', { name: 'Listen offline' })).toHaveCount(0)
  await page.goto('/library?tab=offline')
  await expect(page).toHaveURL(/\/login$/)
})
