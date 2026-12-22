import type { Page } from '@playwright/test'
import { catalogRow, expect, library, openFullCatalog, test, world } from './fixtures'

// world.json's seed also lists the crew; the shared World type leaves it out.
const crew = (world.seed as unknown as { other_users: { id: string; username: string; owns: string[] }[] }).other_users
const OTHER_USERS = crew.map((u) => u.username)
// Each seeded crew member has four plays on top of the dev user's history.
const totalPlays = world.seed.dev_plays.reduce((n, [, ago]) => n + ago.length, 0) + OTHER_USERS.length * 4
const TABS = ['Overview', 'Users', 'Jobs', 'Storage', 'System'] as const

const main = (page: Page) => page.getByRole('main')
const tab = (page: Page, name: (typeof TABS)[number]) => page.getByRole('tab', { name, exact: true })

/** Reach the console the way an admin does: Profile → Admin (a popover on
 *  desktop, a bottom sheet on phones). */
async function openAdmin(page: Page, name?: (typeof TABS)[number]) {
  await page.goto('/')
  await page.getByRole('button', { name: 'Profile' }).click()
  await page.getByRole('menuitem', { name: 'Admin' }).click()
  await expect(page).toHaveURL(/\/admin$/)
  await expect(page.getByRole('heading', { name: 'Admin', level: 1 })).toBeVisible()
  if (name) {
    await tab(page, name).click()
    await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true')
  }
}

/** The figure under one of the overview's labelled tiles. */
const statValue = (page: Page, label: string) =>
  main(page).locator(`xpath=.//dt[normalize-space()="${label}"]/following-sibling::dd[1]`)
/** A key/value line of a settings-style card. */
const infoValue = (page: Page, label: string) =>
  main(page).locator(`xpath=.//span[normalize-space()="${label}"]/following-sibling::span[1]`)
const listRow = (page: Page, text: string) => main(page).getByRole('listitem').filter({ hasText: text })
const jobRow = (page: Page, text: string) => page.getByTestId('job-row').filter({ hasText: text })

test('the tabs switch between every section of the console @mobile', async ({ page }) => {
  await openAdmin(page)
  await expect(tab(page, 'Overview')).toHaveAttribute('aria-selected', 'true')
  const marker = {
    Overview: statValue(page, 'Active jobs'),
    Users: listRow(page, 'marta'),
    Jobs: jobRow(page, 'Starlight Diary'),
    Storage: main(page).getByRole('heading', { name: 'Maintenance' }),
    System: main(page).getByRole('heading', { name: 'Library disk' }),
  }
  for (const name of [...TABS.slice(1), TABS[0]]) {
    await tab(page, name).click()
    await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true')
    await expect(marker[name]).toBeVisible()
    for (const other of TABS.filter((t) => t !== name)) {
      await expect(tab(page, other)).toHaveAttribute('aria-selected', 'false')
    }
  }
})

// "Users" are people who have signed in (a session row). Under DEV_AUTH_BYPASS
// the dev user never does, so only the seeded crew count.
test('overview counts what is in the system', async ({ page }) => {
  await openAdmin(page)
  await expect(statValue(page, 'Users')).toHaveText(String(OTHER_USERS.length))
  await expect(statValue(page, 'Songs')).toHaveText(String(library.length))
  await expect(statValue(page, 'Plays')).toHaveText(String(totalPlays))
  await expect(statValue(page, 'Playlists')).toHaveText(String(world.seed.playlists.length))
  await expect(statValue(page, 'Active jobs')).toHaveText('0')
  await expect(statValue(page, 'Storage')).toHaveText(/^\d+(\.\d+)? (KB|MB)$/)
  await expect(infoValue(page, 'Schema version')).toHaveText(/^\d+$/)
  await expect(infoValue(page, 'yt-dlp')).not.toBeEmpty()
})

test('users tab lists everyone with their role and library', async ({ page }) => {
  await openAdmin(page, 'Users')
  for (const u of crew) {
    await expect(listRow(page, u.username)).toContainText(`${u.owns.length} in library`)
    await expect(listRow(page, u.username)).toContainText('4 plays')
  }
  // Only admins carry a badge.
  await expect(listRow(page, 'sofia').getByText('Administrator', { exact: true })).toBeVisible()
  await expect(listRow(page, 'marta').getByText('Administrator', { exact: true })).toHaveCount(0)
  await expect(listRow(page, 'javi').getByText('Administrator', { exact: true })).toHaveCount(0)
})

test('jobs tab retries and deletes any job', async ({ page }) => {
  await openAdmin(page, 'Jobs')
  const failed = jobRow(page, 'Starlight Diary')
  await expect(failed).toContainText('Error')
  await expect(failed).toContainText('HTTP Error 403: Forbidden')
  await failed.getByRole('button', { name: 'Retry' }).click()
  // A retry is a new job with the same parameters; the failed one stays.
  const done = jobRow(page, 'Starlight Diary').filter({ has: page.getByText('Done', { exact: true }) })
  await expect(done).toHaveCount(1, { timeout: 20_000 })
  await expect(failed.filter({ has: page.getByText('Error', { exact: true }) })).toHaveCount(1)

  const cancelled = jobRow(page, 'A Slow Morning in Lisbon')
  await expect(cancelled).toContainText('Cancelled')
  await cancelled.getByRole('button', { name: 'Delete' }).click()
  await expect(cancelled).toHaveCount(0)
})

test("retrying someone else's job puts the song in their library, not the admin's", async ({ page }) => {
  const marta = crew.find((u) => u.username === 'marta')!
  const song = 'Lighthouse Keeper'
  await openAdmin(page, 'Users')
  await expect(listRow(page, 'marta')).toContainText(`${marta.owns.length} in library`)

  await tab(page, 'Jobs').click()
  const failed = jobRow(page, song)
  await expect(failed).toContainText(marta.id)
  await failed.getByRole('button', { name: 'Retry' }).click()
  const done = jobRow(page, song).filter({ has: page.getByText('Done', { exact: true }) })
  await expect(done).toHaveCount(1, { timeout: 20_000 })
  await expect(done).toContainText(marta.id)

  await openAdmin(page, 'Users')
  await expect(listRow(page, 'marta')).toContainText(`${marta.owns.length + 1} in library`)
  await page.goto('/playlists/liked')
  const box = page.getByRole('textbox', { name: 'Search in playlist' })
  await box.fill('Satellite Heart')
  await expect(catalogRow(page, 'Satellite Heart')).toBeVisible()
  await box.fill(song)
  await expect(catalogRow(page, song)).toHaveCount(0)
})

test('jobs tab cancels a running job', async ({ page, request, apiURL }) => {
  const slow = world.videos.find((v) => v.slow)!
  const res = await request.post(`${apiURL}/api/download`, {
    data: { url: `https://www.youtube.com/watch?v=${slow.id}`, format_code: '160', resolution: '144p', ext: 'mp4' },
  })
  expect(res.ok()).toBeTruthy()

  await openAdmin(page, 'Jobs')
  const row = jobRow(page, slow.title)
  await expect(row).toContainText('Downloading')
  await row.getByRole('button', { name: 'Cancel' }).click()
  await expect(row).toContainText('Cancelled')
  await expect(row.getByRole('button', { name: 'Retry' })).toBeVisible()
})

test('storage tab sorts tracks and deletes one everywhere', async ({ page }) => {
  await openAdmin(page, 'Storage')
  const popular = page.getByRole('tab', { name: 'Most popular' })
  await popular.click()
  await expect(popular).toHaveAttribute('aria-selected', 'true')
  // Fuego Lento is in four libraries in the seed, more than any other track.
  await expect(main(page).getByRole('listitem').first()).toContainText('Fuego Lento')

  // Someone owns Basement Show, so deleting it needs the forceful variant.
  const row = listRow(page, 'Basement Show')
  await expect(row).toContainText('1 user')
  await row.getByRole('button', { name: 'Delete everywhere' }).click()
  await row.getByRole('button', { name: 'Delete anyway' }).click()
  await expect(row).toHaveCount(0)

  await openFullCatalog(page)
  await page.getByRole('textbox', { name: 'Filter' }).fill('basement show')
  await expect(page.getByText('Nothing matches "basement show"')).toBeVisible()
  await expect(catalogRow(page, 'Basement Show')).toHaveCount(0)
})

test('storage delete asks first and can be called off', async ({ page }) => {
  await openAdmin(page, 'Storage')
  // Nobody owns Weathervane or has it in a playlist: a plain delete.
  const row = listRow(page, 'Weathervane')
  await expect(row).toContainText('0 users')
  await row.getByRole('button', { name: 'Delete', exact: true }).click()
  await row.getByRole('button', { name: 'Cancel' }).click()
  await expect(row.getByRole('button', { name: 'Delete', exact: true })).toBeVisible()
  await expect(row).toHaveCount(1)

  await row.getByRole('button', { name: 'Delete', exact: true }).click()
  await row.getByRole('button', { name: 'Delete', exact: true }).click()
  await expect(row).toHaveCount(0)
})

test('every maintenance action reports what it touched', async ({ page }) => {
  await openAdmin(page, 'Storage')
  const maintenance = main(page).getByRole('heading', { name: 'Maintenance' })
  await expect(maintenance).toBeVisible()
  const run = main(page).getByRole('button', { name: /^Run: / })
  const reports = main(page).getByRole('status').filter({ hasText: /^\d+ of \d+ updated$/ })
  await expect(run).toHaveCount(3)
  for (let i = 0; i < 3; i++) {
    // The first tap only asks.
    await run.nth(i).click()
    await expect(reports).toHaveCount(i)
    await main(page).getByRole('button', { name: /^Confirm: / }).click()
    await expect(reports).toHaveCount(i + 1, { timeout: 20_000 })
  }
  // Refetching artists asks YouTube Music about every downloaded song.
  await expect(reports.filter({ hasText: ` of ${library.length} updated` }).first()).toBeVisible()
})

test('each maintenance action names what it runs', async ({ page }) => {
  await openAdmin(page, 'Storage')
  for (const action of ['Backfill metadata', 'Tidy artists', 'Refetch artists']) {
    const run = main(page).getByRole('button', { name: `Run: ${action}` })
    await run.click()
    await main(page).getByRole('button', { name: `Confirm: ${action}` }).click()
    await expect(run).toBeEnabled({ timeout: 20_000 })
  }
})

test('system tab shows extraction, cookies, database and disk', async ({ page }) => {
  await openAdmin(page, 'System')
  for (const heading of ['Extraction', 'Cookies', 'Database', 'Library disk']) {
    await expect(main(page).getByRole('heading', { name: heading })).toBeVisible()
  }
  await expect(infoValue(page, 'yt-dlp')).not.toBeEmpty()
  await expect(infoValue(page, 'Configured')).toHaveText('No')
  // Without cookies nothing is asked again with them.
  await expect(infoValue(page, 'Retried with cookies')).toHaveText('0')
  for (const label of ['Size', 'Used', 'Free', 'Total']) {
    await expect(infoValue(page, label)).toHaveText(/^\d+(\.\d+)? (B|KB|MB|GB|TB)$/)
  }
  await expect(main(page).getByRole('progressbar')).toBeVisible()
})

test('a tab that fails to load says so in the app language', async ({ page }) => {
  await page.route('**/api/admin/system', (route) =>
    route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'boom' }) }),
  )
  await openAdmin(page, 'System')
  await expect(main(page).getByText('The server failed. Try again.')).toBeVisible()
  await expect(main(page).getByText(/500:/)).toHaveCount(0)
})
