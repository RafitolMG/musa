// Offline downloads live in the native (Capacitor) build only; on the web the
// testable part is how the app behaves when the network goes away: the badge,
// error states and how they recover, and audio that is already buffered.
import type { Page } from '@playwright/test'
import { catalogRow, expect, expectAudible, openFullCatalog, playerBar, test, trackRow } from './fixtures'

// Only the native app keeps songs offline, so only it says they still play.
const HINT = 'Songs saved offline still play'
const main = (page: Page) => page.getByRole('main')

/** The "Offline" badge: at the foot of the sidebar on desktop, in the top bar
 *  on phones. Only one of the two is ever on screen on a root page. */
const offlineBadge = (page: Page) => page.getByText('Offline', { exact: true }).filter({ visible: true })
/** The same badge as assistive tech sees it: a live status. */
const offlineStatus = (page: Page) => page.getByRole('status').filter({ hasText: /^Offline$/ })
const loadError = (page: Page) => main(page).getByText("Couldn't load", { exact: true })

test('an offline badge shows while the connection is down @mobile', async ({ page, context }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await expect(offlineBadge(page)).toHaveCount(0)
  await context.setOffline(true)
  await expect(offlineBadge(page)).toBeVisible()
  await expect(page.getByTitle(HINT)).toHaveCount(0)
  await context.setOffline(false)
  await expect(offlineBadge(page)).toHaveCount(0)
})

test('the offline badge is announced as a status @mobile', async ({ page, context, isMobile }) => {
  await page.goto('/')
  await expect(page.getByRole('heading', { level: 1 })).toBeVisible()
  await context.setOffline(true)
  await expect(offlineStatus(page)).toBeVisible()
  await context.setOffline(false)
  await expect(offlineStatus(page)).toHaveCount(0)
})

test('the catalog explains a failed load and recovers once the connection is back', async ({ page, context }) => {
  await page.route(/\/api\/catalog\/tracks\?/, (route) => route.abort('internetdisconnected'))
  await openFullCatalog(page)
  await expect(loadError(page)).toBeVisible()

  await page.unroute(/\/api\/catalog\/tracks\?/)
  await context.setOffline(true)
  await expect(offlineBadge(page)).toBeVisible()
  await context.setOffline(false)
  // Coming back online refetches what failed.
  await expect(loadError(page)).toHaveCount(0)
  await expect(main(page).getByRole('button', { name: /^Play: / }).first()).toBeVisible()
})

test('playlists that cannot load recover when the tab is opened again', async ({ page }) => {
  await page.route(/\/api\/playlists(\?|$)/, (route) => route.abort('internetdisconnected'))
  await page.goto('/library')
  await expect(loadError(page)).toBeVisible()

  await page.unroute(/\/api\/playlists(\?|$)/)
  await page.getByRole('tab', { name: 'Albums' }).click()
  await page.getByRole('tab', { name: 'Playlists' }).click()
  await expect(main(page).getByRole('link', { name: /Late Night Drive/ })).toBeVisible()
  await expect(loadError(page)).toHaveCount(0)
})

test('two quick tab switches still ask again for the playlists that failed', async ({ page }) => {
  await page.route(/\/api\/playlists(\?|$)/, (route) => route.abort('internetdisconnected'))
  await page.goto('/library')
  await expect(loadError(page)).toBeVisible()

  await page.unroute(/\/api\/playlists(\?|$)/)
  // Both clicks in one go: the router's transitions merge and the Playlists
  // tab never leaves the screen, so no remount asks again.
  await page.getByRole('tablist', { name: 'Your library' }).evaluate((list) => {
    for (const name of ['Albums', 'Playlists']) {
      ;[...list.querySelectorAll<HTMLElement>('[role="tab"]')].find((b) => b.textContent === name)!.click()
    }
  })
  await expect(main(page).getByRole('link', { name: /Late Night Drive/ })).toBeVisible()
  await expect(loadError(page)).toHaveCount(0)
})

test('a playlist that cannot load links back to the library', async ({ page }) => {
  await page.route(/\/api\/playlists\/pl-gym$/, (route) => route.abort('internetdisconnected'))
  await page.goto('/playlists/pl-gym')
  await expect(loadError(page)).toBeVisible()
  await main(page).getByRole('link', { name: 'Library', exact: true }).click()
  await expect(page).toHaveURL(/\/library$/)
})

test('a track that is already buffered keeps playing offline @mobile', async ({ page, context }) => {
  await openFullCatalog(page)
  await page.getByRole('textbox', { name: 'Filter' }).fill('weathervane')
  await catalogRow(page, 'Weathervane').click()
  await expectAudible(page)
  await expect
    .poll(() => page.locator('audio').evaluate((a: HTMLAudioElement) =>
      a.buffered.length > 0 && a.buffered.end(a.buffered.length - 1) >= a.duration - 0.5))
    .toBe(true)

  await context.setOffline(true)
  await expect(offlineBadge(page)).toBeVisible()
  const before = await page.locator('audio').evaluate((a: HTMLAudioElement) => a.currentTime)
  await expect.poll(() => page.locator('audio').evaluate((a: HTMLAudioElement) => a.currentTime)).toBeGreaterThan(before + 1)
  await expect(playerBar(page).pause).toBeVisible()
})

test('a like that cannot reach the server is undone and reported', async ({ page }) => {
  await openFullCatalog(page)
  await page.getByRole('textbox', { name: 'Filter' }).fill('weathervane')
  const like = trackRow(page, 'Weathervane').getByRole('button', { name: 'Save to Liked Songs' })
  await expect(like).toHaveAttribute('aria-pressed', 'false')
  await page.route(/\/api\/catalog\/tracks\/.+\/own$/, (route) => route.abort('internetdisconnected'))
  await like.click()
  await expect(page.getByRole('alert').filter({ hasText: "Couldn't update Liked Songs" })).toBeVisible()
  await expect(like).toHaveAttribute('aria-pressed', 'false')
})

test('a like made while offline fails loudly instead of being held', async ({ page, context }) => {
  await openFullCatalog(page)
  await page.getByRole('textbox', { name: 'Filter' }).fill('weathervane')
  const like = trackRow(page, 'Weathervane').getByRole('button', { name: /Liked Songs$/ })
  await expect(like).toHaveAttribute('aria-pressed', 'false')
  await context.setOffline(true)
  await like.click()
  await expect(page.getByRole('alert').filter({ hasText: "Couldn't update Liked Songs" })).toBeVisible()
  await expect(like).toHaveAttribute('aria-pressed', 'false')
})

test('the Offline tab of the library is the phone app\'s: on the web it opens the playlists', async ({ page }) => {
  await page.goto('/library?tab=offline')
  await expect(page.getByRole('tab', { name: 'Playlists' })).toHaveAttribute('aria-selected', 'true')
  await expect(main(page).getByRole('link', { name: /Late Night Drive/ })).toBeVisible()
  await expect(main(page).getByText('Nothing saved offline')).toHaveCount(0)
})
