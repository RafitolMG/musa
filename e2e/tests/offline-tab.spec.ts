// Library → Offline, the phone app's downloads, with the plugins faked (see
// nativeFake): what the tab lists, and what it shows and plays once the
// connection is gone.
import type { Page } from '@playwright/test'
import { byId, expect, liked, openTrackMenu, seedPlaylist, test, trackMenu, trackRow } from './fixtures'
import { fakeNative } from './nativeFake'

const main = (page: Page) => page.getByRole('main')
const gym = seedPlaylist('gym').track_ids.map((id) => byId(id).title)

async function saveOffline(page: Page, path: string) {
  await page.goto(path)
  await main(page).getByRole('button', { name: /^Save offline/ }).click()
  await expect(main(page).getByRole('button', { name: 'Remove offline copy' })).toBeVisible({ timeout: 20_000 })
}

/** Library → Offline, the way there in the app (no reload: the page is the
 *  app's, and with no connection there is nothing to reload it from). */
async function openOfflineTab(page: Page) {
  await page.getByRole('link', { name: 'Library' }).first().click()
  await page.getByRole('tab', { name: 'Offline' }).click()
}

const rows = (page: Page) => main(page).locator('li.track-row')
const rowTitles = (page: Page) => rows(page).locator('.track-title')

/** A new start of the app, which hasn't asked the server for anything the
 *  library shows yet. */
async function restart(page: Page) {
  await page.goto('/settings')
  await expect(page.getByRole('heading', { name: 'Offline storage' })).toBeVisible()
}

test('the rows show the covers saved on the phone once the connection is gone', async ({ page }) => {
  const fake = await fakeNative(page)
  await saveOffline(page, '/playlists/pl-gym')
  await fake.goOffline()
  await openOfflineTab(page)
  await expect(rows(page)).toHaveCount(gym.length)
  for (const img of await rows(page).locator('.cover img').all()) {
    await expect(img).toHaveAttribute('src', /\/_capacitor_file_\/offline\//)
    await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 1)).toBe(true)
  }
})

test('a saved playlist keeps its order on the phone', async ({ page }) => {
  const fake = await fakeNative(page)
  // The first song lands last, as a slow transfer does.
  fake.delay(`/track/${seedPlaylist('gym').track_ids[0]}/stream`, 1500)
  await saveOffline(page, '/playlists/pl-gym')
  await restart(page)
  await fake.goOffline()
  await openOfflineTab(page)
  await expect(rowTitles(page)).toHaveText(gym)
  await main(page).getByRole('link', { name: /Gym Rotation/ }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Gym Rotation' })).toBeVisible()
  await expect(rowTitles(page)).toHaveText(gym)
})

test('Liked Songs saved on the phone open with no connection', async ({ page }) => {
  const fake = await fakeNative(page)
  await saveOffline(page, '/playlists/liked')
  // A song that isn't a liked one is on the phone too.
  await saveOffline(page, '/playlists/pl-gym')
  const notLiked = seedPlaylist('gym').track_ids.filter((id) => !liked.some((t) => t.id === id)).map((id) => byId(id).title)
  expect(notLiked.length).toBeGreaterThan(0)
  // The app opened with no connection at all.
  await fake.goOffline()
  await restart(page)
  await openOfflineTab(page)
  await main(page).getByRole('link', { name: /Liked Songs/ }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Liked Songs' })).toBeVisible()
  await expect(main(page).getByText(`${liked.length} songs`, { exact: true })).toBeVisible()
  await expect(main(page).getByText("Couldn't load")).toHaveCount(0)
  await expect(rows(page).first()).toBeVisible()
  await main(page).getByRole('textbox', { name: 'Search in playlist' }).fill(notLiked[0])
  await expect(rows(page)).toHaveCount(0)
})

test('a song taken out of a saved playlist leaves the copy on the phone', async ({ page }) => {
  const fake = await fakeNative(page)
  await saveOffline(page, '/playlists/pl-gym')
  const gone = gym[1]
  await openTrackMenu(trackRow(page, gone))
  await trackMenu(page).getByRole('menuitem', { name: 'Remove from this playlist' }).click()
  await expect(trackRow(page, gone)).toHaveCount(0)
  await expect(main(page).getByRole('button', { name: 'Remove offline copy' })).toBeVisible()
  await expect
    .poll(() => [...fake.files.keys()].filter((f) => f.includes(seedPlaylist('gym').track_ids[1]) && f.endsWith('.mp3')), { timeout: 10_000 })
    .toEqual([])
  await fake.goOffline()
  await openOfflineTab(page)
  await expect(rowTitles(page)).toHaveText(gym.filter((t) => t !== gone))
})
