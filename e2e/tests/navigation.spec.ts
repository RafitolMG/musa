import type { Page } from '@playwright/test'
import { expect, seedPlaylist, test, toast } from './fixtures'

const sidebar = (page: Page) => page.getByRole('complementary', { name: 'Primary navigation' })
const profileMenu = (page: Page) => page.getByRole('menu', { name: 'Profile' })
const homeHeading = (page: Page) => page.getByRole('heading', { level: 1, name: /^Good (morning|afternoon|evening)/ })
const searchBox = (page: Page) => page.getByRole('textbox', { name: 'Search songs, artists, albums or paste a link' })
const libraryTab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true })

test('unknown routes render the 404 page with a way home', async ({ page }) => {
  await page.goto('/definitely/not/a/page')
  await expect(page.getByText('404', { exact: true })).toBeVisible()
  await expect(page.getByText('Lost in the void')).toBeVisible()
  await page.getByRole('link', { name: 'Back home' }).click()
  await expect(page).toHaveURL(/\/$/)
  await expect(homeHeading(page)).toBeVisible()
})

test('a page that fails to load takes only itself down', async ({ page }) => {
  // The Stats page's code can't be fetched, as after a deploy replaced it.
  await page.route(/\/src\/pages\/StatsPage\.tsx/, (route) => route.abort())
  await page.goto('/')
  await expect(homeHeading(page)).toBeVisible()
  await page.goto('/stats')
  // One automatic reload to pick up a new build; then the error, in the page.
  await expect(page.getByRole('alert').filter({ hasText: 'Something went wrong' })).toBeVisible()
  await expect(sidebar(page).getByRole('link', { name: 'Library', exact: true })).toBeVisible()

  await sidebar(page).getByRole('link', { name: 'Library', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Your library' })).toBeVisible()
  await expect(page.getByText('Something went wrong')).toHaveCount(0)
})

test('playlists that fail to load in the sidebar can be asked for again', async ({ page }) => {
  let down = true
  await page.route(/\/api\/playlists\?.*owner_id=me/, (route) =>
    down ? route.fulfill({ status: 500, json: { detail: 'boom' } }) : route.fallback())
  await page.goto('/library')
  const retry = sidebar(page).getByRole('button', { name: /Couldn't load/ })
  await expect(retry).toBeVisible()
  down = false
  await retry.click()
  await expect(retry).toHaveCount(0)
  await expect(sidebar(page).getByRole('link', { name: /^Late Night Drive/ })).toBeVisible()
})

test('Tab stays inside an open dialog', async ({ page }) => {
  await page.goto('/library')
  await sidebar(page).getByRole('button', { name: 'New playlist' }).click()
  const dialog = page.getByRole('dialog', { name: 'New playlist' })
  await expect(dialog.getByRole('textbox', { name: 'Name' })).toBeFocused()
  for (let i = 0; i < 12; i++) {
    await page.keyboard.press('Tab')
    expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true)
  }
  await page.keyboard.press('Shift+Tab')
  expect(await dialog.evaluate((d) => d.contains(document.activeElement))).toBe(true)
})

test('old URLs redirect to their new homes', async ({ page }) => {
  await page.goto('/catalog')
  await expect(page).toHaveURL(/\/library\?tab=catalog$/)
  await expect(libraryTab(page, 'Catalog')).toHaveAttribute('aria-selected', 'true')

  await page.goto('/queue')
  await expect(page).toHaveURL(/\/downloads$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Downloads' })).toBeVisible()
  await expect(page.getByTestId('job-row').first()).toBeVisible()

  await page.goto('/playlists')
  await expect(page).toHaveURL(/\/library$/)
  await expect(libraryTab(page, 'Playlists')).toHaveAttribute('aria-selected', 'true')
  await expect(page.getByRole('main').getByRole('link', { name: new RegExp(seedPlaylist('late_night').name) })).toBeVisible()

  await page.goto('/albums')
  await expect(page).toHaveURL(/\/library\?tab=albums$/)
  await expect(libraryTab(page, 'Albums')).toHaveAttribute('aria-selected', 'true')

  await page.goto('/capture')
  await expect(page).toHaveURL(/\/search$/)
  await expect(searchBox(page)).toBeVisible()

  await page.goto('/playlist/pl-late_night')
  await expect(page).toHaveURL(/\/playlists\/pl-late_night$/)
  await expect(page.getByRole('heading', { level: 1, name: seedPlaylist('late_night').name })).toBeVisible()
})

test('the sidebar moves between Home, Search, Library and Downloads', async ({ page }) => {
  await page.goto('/library')
  // The phone bottom nav is not rendered on desktop.
  await expect(page.getByRole('navigation', { name: 'Primary navigation' })).toBeHidden()

  const stops = [
    { name: 'Home', url: /\/$/, marker: homeHeading(page) },
    { name: 'Search', url: /\/search$/, marker: searchBox(page) },
    { name: 'Library', url: /\/library$/, marker: page.getByRole('heading', { level: 1, name: 'Your library' }) },
    { name: 'Downloads', url: /\/downloads$/, marker: page.getByRole('heading', { level: 1, name: 'Downloads' }) },
  ]
  for (const s of stops) {
    const link = sidebar(page).getByRole('link', { name: s.name, exact: true })
    await link.click()
    await expect(page).toHaveURL(s.url)
    await expect(s.marker).toBeVisible()
    await expect(link).toHaveAttribute('aria-current', 'page')
  }
})

test('Your playlists lists Liked Songs and your own playlists, and New playlist adds one', async ({ page }) => {
  await page.goto('/')
  const side = sidebar(page)
  await expect(side.getByText('Your playlists')).toBeVisible()
  await expect(side.getByRole('link', { name: /^Liked Songs/ })).toBeVisible()
  for (const key of ['late_night', 'gym', 'sunday']) {
    await expect(side.getByRole('link', { name: new RegExp(`^${seedPlaylist(key).name}`) })).toBeVisible()
  }
  // Someone else's public playlist isn't yours.
  await expect(side.getByRole('link', { name: new RegExp(seedPlaylist('marta_picks').name) })).toHaveCount(0)

  await side.getByRole('link', { name: /^Liked Songs/ }).click()
  await expect(page).toHaveURL(/\/playlists\/liked$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Liked Songs' })).toBeVisible()

  const gym = seedPlaylist('gym')
  await side.getByRole('link', { name: new RegExp(`^${gym.name}`) }).click()
  await expect(page).toHaveURL(/\/playlists\/pl-gym$/)
  await expect(page.getByRole('heading', { level: 1, name: gym.name })).toBeVisible()

  await side.getByRole('button', { name: 'New playlist' }).click()
  const sheet = page.getByRole('dialog', { name: 'New playlist' })
  await sheet.getByRole('textbox', { name: 'Name' }).fill('Rainy Commute')
  await sheet.getByRole('button', { name: 'Save' }).click()
  await expect(toast(page, 'Playlist created')).toBeVisible()
  await expect(sheet).toBeHidden()
  await expect(page).toHaveURL(/\/playlists\/(?!pl-)[\w-]+$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Rainy Commute' })).toBeVisible()
  const created = side.getByRole('link', { name: /^Rainy Commute/ })
  await expect(created).toBeVisible()
  await expect(created).toHaveAttribute('aria-current', 'page')
})

test('the profile menu opens secondary pages, and sub-pages go Back', async ({ page }) => {
  await page.goto('/library')
  await sidebar(page).getByRole('button', { name: 'Profile' }).click()
  const menu = profileMenu(page)
  await expect(menu.getByText('dev', { exact: true })).toBeVisible()
  for (const name of ['Stats', 'Import', 'Settings', 'Admin', 'Keyboard shortcuts', 'Sign out']) {
    await expect(menu.getByRole('menuitem', { name })).toBeVisible()
  }
  // The sidebar already has Downloads.
  await expect(menu.getByRole('menuitem', { name: 'Downloads' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()

  const stops = [
    { item: 'Stats', url: /\/stats$/, heading: 'Stats' },
    { item: 'Import', url: /\/import$/, heading: 'Import' },
    { item: 'Settings', url: /\/settings$/, heading: 'Settings' },
    { item: 'Admin', url: /\/admin$/, heading: 'Admin' },
  ]
  for (const s of stops) {
    await sidebar(page).getByRole('button', { name: 'Profile' }).click()
    await menu.getByRole('menuitem', { name: s.item }).click()
    await expect(menu).toBeHidden()
    await expect(page).toHaveURL(s.url)
    await expect(page.getByRole('heading', { level: 1, name: s.heading })).toBeVisible()
  }

  // Sub-pages carry a Back button; root tabs don't.
  const back = page.getByRole('button', { name: 'Back', exact: true })
  await back.click()
  await expect(page).toHaveURL(/\/settings$/)
  await back.click()
  await expect(page).toHaveURL(/\/import$/)
  await sidebar(page).getByRole('link', { name: 'Library', exact: true }).click()
  await expect(page).toHaveURL(/\/library$/)
  await expect(back).toHaveCount(0)
})

test('"/" and Ctrl+K on the search page keep the search', async ({ page }) => {
  await page.goto('/library')
  await page.goto('/search?q=midnight')
  await expect(searchBox(page)).toHaveValue('midnight')
  await page.locator('h1').first().click()
  await page.keyboard.press('/')
  await expect(searchBox(page)).toBeFocused()
  await expect(searchBox(page)).toHaveValue('midnight')
  await expect(page).toHaveURL(/\/search\?q=midnight$/)
  await page.keyboard.press('Control+k')
  await expect(searchBox(page)).toHaveValue('midnight')
  // No history entry of its own: back leaves search.
  await page.goBack()
  await expect(page).toHaveURL(/\/library$/)
})

test('global keys: "/" and Ctrl+K jump to search, "?" shows the shortcuts', async ({ page }) => {
  await page.goto('/library')
  await expect(page.getByRole('heading', { level: 1, name: 'Your library' })).toBeVisible()
  await page.keyboard.press('/')
  await expect(page).toHaveURL(/\/search$/)
  await expect(searchBox(page)).toBeFocused()

  await sidebar(page).getByRole('link', { name: 'Home', exact: true }).click()
  await expect(homeHeading(page)).toBeVisible()
  await page.keyboard.press('Control+k')
  await expect(page).toHaveURL(/\/search$/)
  await expect(searchBox(page)).toBeFocused()
  // Typing a "/" or "?" in the box is just text.
  await page.keyboard.type('a/b?')
  await expect(searchBox(page)).toHaveValue('a/b?')
  await expect(page.getByRole('dialog', { name: 'Keyboard shortcuts' })).toHaveCount(0)

  await sidebar(page).getByRole('link', { name: 'Library', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Your library' })).toBeVisible()
  await page.keyboard.press('?')
  const help = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
  await expect(help).toBeVisible()
  for (const label of ['Play / pause', 'Like the current song', 'Search', 'Show this help']) {
    await expect(help.getByText(label, { exact: true })).toBeVisible()
  }
  await help.getByRole('button', { name: 'Close' }).click()
  await expect(help).toBeHidden()

  // Also reachable from the profile menu.
  await sidebar(page).getByRole('button', { name: 'Profile' }).click()
  await profileMenu(page).getByRole('menuitem', { name: 'Keyboard shortcuts' }).click()
  await expect(help).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(help).toBeHidden()
})
