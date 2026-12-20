import type { Page } from '@playwright/test'
import {
  byId,
  catalogRow,
  expect,
  expectAudible,
  expectNowPlaying,
  nowPlaying,
  playerBar,
  playlistRows,
  seedPlaylist,
  test,
} from './fixtures'

const lateNight = seedPlaylist('late_night')
const lateNightTitles = lateNight.track_ids.map((id) => byId(id).title)

const bottomNav = (page: Page) => page.getByRole('navigation', { name: 'Primary navigation' })
const logo = (page: Page) => page.getByRole('link', { name: 'MUSA', exact: true })
const backButton = (page: Page) => page.getByRole('button', { name: 'Back', exact: true })
const profileButton = (page: Page) => page.getByRole('button', { name: 'Profile' })

async function playLateNight(page: Page) {
  await page.goto('/playlists/pl-late_night')
  await page.getByRole('main').getByRole('button', { name: 'Play', exact: true }).click()
  await expectNowPlaying(page, lateNightTitles[0])
  await expectAudible(page)
}

test.describe('phone layout @mobile', () => {
  test('the bottom nav moves between Home, Search, Library and Videos', async ({ page }) => {
    await page.goto('/')
    await expect(bottomNav(page)).toBeVisible()
    // No desktop sidebar on phones.
    await expect(page.getByRole('complementary', { name: 'Primary navigation' })).toBeHidden()

    const stops = [
      { name: 'Search', url: /\/search$/, marker: page.getByRole('textbox', { name: 'Search songs, artists, albums or paste a link' }) },
      { name: 'Library', url: /\/library$/, marker: page.getByRole('heading', { level: 1, name: 'Your library' }) },
      { name: 'Videos', url: /\/videos$/, marker: page.getByRole('heading', { level: 1, name: 'Videos' }) },
      { name: 'Home', url: /\/$/, marker: page.getByRole('heading', { level: 1, name: /^Good (morning|afternoon|evening)/ }) },
    ]
    for (const s of stops) {
      const link = bottomNav(page).getByRole('link', { name: s.name, exact: true })
      await link.click()
      await expect(page).toHaveURL(s.url)
      await expect(s.marker).toBeVisible()
      await expect(link).toHaveAttribute('aria-current', 'page')
      // Root tabs: the logo in the top bar, no back button.
      await expect(logo(page)).toBeVisible()
      await expect(backButton(page)).toHaveCount(0)
      await expect(profileButton(page)).toBeVisible()
    }
  })

  test('sub-pages swap the logo for a Back button', async ({ page }) => {
    await page.goto('/library')
    await page.getByRole('main').getByRole('link', { name: new RegExp(lateNight.name) }).click()
    await expect(page).toHaveURL(/\/playlists\/pl-late_night$/)
    await expect(page.getByRole('heading', { level: 1, name: lateNight.name })).toBeVisible()
    await expect(logo(page)).toBeHidden()
    await expect(profileButton(page)).toBeVisible()
    await expect(bottomNav(page)).toBeVisible()

    await backButton(page).click()
    await expect(page).toHaveURL(/\/library$/)
    await expect(logo(page)).toBeVisible()
  })

  test('the profile sheet reaches the secondary pages', async ({ page }) => {
    await page.goto('/')
    await profileButton(page).click()
    const items = ['Downloads', 'Stats', 'Import', 'Settings', 'Admin', 'Sign out']
    for (const name of items) await expect(page.getByRole('menuitem', { name })).toBeVisible()
    // The shortcuts cheat sheet is desktop-only.
    await expect(page.getByRole('menuitem', { name: 'Keyboard shortcuts' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menuitem', { name: 'Stats' })).toBeHidden()

    const stops = [
      { item: 'Stats', url: /\/stats$/, heading: 'Stats' },
      { item: 'Import', url: /\/import$/, heading: 'Import' },
      { item: 'Settings', url: /\/settings$/, heading: 'Settings' },
      { item: 'Downloads', url: /\/downloads$/, heading: 'Downloads' },
    ]
    for (const s of stops) {
      await profileButton(page).click()
      await page.getByRole('menuitem', { name: s.item }).click()
      await expect(page).toHaveURL(s.url)
      await expect(page.getByRole('heading', { level: 1, name: s.heading })).toBeVisible()
      await expect(page.getByRole('menuitem', { name: s.item })).toBeHidden()
      await expect(backButton(page)).toBeVisible()
    }
    await expect(page.getByTestId('job-row').first()).toBeVisible()
  })

  test('the profile sheet is a dialog named "Profile"', async ({ page }) => {
    // ProfileMenu passes a JSX header as the Sheet title and no `label`, so the
    // phone sheet's role=dialog has no accessible name (the desktop popover does).
    await page.goto('/')
    await profileButton(page).click()
    const sheet = page.getByRole('dialog', { name: 'Profile' })
    await expect(sheet).toBeVisible()
    await expect(sheet.getByRole('menuitem', { name: 'Settings' })).toBeVisible()
  })

  test('the mini player opens now playing, which skips and closes', async ({ page }) => {
    await playLateNight(page)
    const mini = playerBar(page)

    // Floats above the bottom nav.
    const bar = (await mini.root.boundingBox())!
    const nav = (await bottomNav(page).boundingBox())!
    expect(bar.y + bar.height).toBeLessThanOrEqual(nav.y + 1)

    // Only play/pause, like and the thin scrubber live in the mini player.
    await expect(mini.pause).toBeVisible()
    await expect(mini.like).toBeVisible()
    await expect(mini.seek).toHaveCount(1)
    await expect(mini.next).toHaveCount(0)
    await expect(mini.prev).toHaveCount(0)
    await expect(mini.shuffle).toHaveCount(0)
    await expect(mini.queueButton).toHaveCount(0)

    await mini.open.click()
    const np = nowPlaying(page)
    await expect(np.root).toBeVisible()
    await expect(np.root.getByRole('heading', { name: lateNightTitles[0] })).toBeVisible()

    // Shuffle and repeat live here on phones. (Shuffle is toggled on the first
    // track: mid-queue it swaps the current track, see player.spec.ts.)
    await np.shuffle.click()
    await expect(np.shuffle).toHaveAccessibleName('Shuffle on')
    await expect(np.root.getByRole('heading', { name: lateNightTitles[0] })).toBeVisible()
    await np.shuffle.click()
    await expect(np.shuffle).toHaveAccessibleName('Shuffle off')
    await np.repeat.click()
    await expect(np.repeat).toHaveAccessibleName('Repeat: all')

    await np.next.click()
    await expect(np.root.getByRole('heading', { name: lateNightTitles[1] })).toBeVisible()
    await np.next.click()
    await expect(np.root.getByRole('heading', { name: lateNightTitles[2] })).toBeVisible()
    await np.prev.click()
    await expect(np.root.getByRole('heading', { name: lateNightTitles[1] })).toBeVisible()
    await expectAudible(page)

    await np.close.click()
    await expect(np.root).toBeHidden()
    await expectNowPlaying(page, lateNightTitles[1])
    await expect(mini.shuffle).toHaveCount(0)
  })

  test('the now-playing queue lists the playlist and jumps', async ({ page }) => {
    await playLateNight(page)
    await playerBar(page).open.click()
    const np = nowPlaying(page)
    await expect(np.queue.getByRole('heading', { name: 'Up next' })).toBeVisible()
    await expect(np.queue.getByRole('listitem')).toHaveCount(lateNightTitles.length)

    await np.queue.getByRole('button').filter({ hasText: lateNightTitles[2] }).click()
    await expect(np.root.getByRole('heading', { name: lateNightTitles[2] })).toBeVisible()
    await np.close.click()
    await expectNowPlaying(page, lateNightTitles[2])
  })

  test('▲ / ▼ reorder a playlist without drag and drop', async ({ page }) => {
    await page.goto('/playlists/pl-late_night')
    await page.getByRole('main').getByRole('button', { name: 'More options' }).click()
    await page.getByRole('dialog', { name: lateNight.name }).getByRole('menuitem', { name: 'Drag to reorder' }).click()

    const list = page.getByRole('list', { name: 'Drag to reorder' })
    const row = (title: string) => list.getByRole('listitem').filter({ hasText: title })
    const saved = () => page.waitForResponse((r) => r.url().endsWith('/api/playlists/pl-late_night/order') && r.ok())

    await expect(row(lateNightTitles[0]).getByRole('button', { name: 'Move up' })).toBeDisabled()
    await expect(row(lateNightTitles[5]).getByRole('button', { name: 'Move down' })).toBeDisabled()
    let done = saved()
    await row(lateNightTitles[0]).getByRole('button', { name: 'Move down' }).click()
    await done
    done = saved()
    await row(lateNightTitles[5]).getByRole('button', { name: 'Move up' }).click()
    await done
    await page.getByRole('main').getByRole('button', { name: 'Done' }).click()
    await expect(list).toBeHidden()

    const expected = [lateNightTitles[1], lateNightTitles[0], lateNightTitles[2], lateNightTitles[3], lateNightTitles[5], lateNightTitles[4]]
    await page.reload()
    await expect(catalogRow(page, expected[0])).toBeVisible()
    await expect
      .poll(() => playlistRows(page).evaluateAll((els) => els.map((e) => e.getAttribute('aria-label'))))
      .toEqual(expected.map((t) => `Play: ${t}`))
  })
})
