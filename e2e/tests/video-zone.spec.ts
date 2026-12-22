// The Videos tab: what you were watching, what's recommended from it, the
// downloads and the history, and where Library › Videos went.
import type { APIRequestContext, Page } from '@playwright/test'
import { expect, test, video, world } from './fixtures'
import { fakeNative } from './nativeFake'

const bike = video(/Bike Chain/)
const lisbon = video(/Lisbon \(Travel/)
const ocean = video(/Ocean Waves/)

/** As if watched up to `position` on another device, oldest first. */
async function watched(request: APIRequestContext, apiURL: string, list: [{ id: string; title: string; channel: string; duration: number }, number][]) {
  for (const [v, position] of list) {
    const res = await request.put(`${apiURL}/api/video/history/${v.id}`, {
      data: { title: v.title, channel: v.channel, thumbnail: `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`, duration_sec: v.duration, position_sec: position },
    })
    expect(res.status()).toBe(204)
  }
}

const section = (page: Page, name: string) => page.getByRole('main').getByRole('region', { name, exact: true })

test('with nothing watched, the tab sends you to Search › Videos @mobile', async ({ page }) => {
  await page.goto('/videos')
  await expect(page.getByRole('heading', { level: 1, name: 'Videos' })).toBeVisible()
  await expect(page.getByText('No videos yet')).toBeVisible()
  // A browser can't list its downloads: it opens a file instead.
  await expect(page.getByRole('main').getByRole('button', { name: 'Open video' })).toBeVisible()
  await expect(page.getByRole('main').getByRole('heading', { level: 2 })).toHaveCount(0)

  await page.getByRole('main').getByRole('link', { name: 'Search videos' }).last().click()
  await expect(page).toHaveURL('/search?type=videos')
  await expect(page.getByRole('textbox', { name: /^Search/ })).toBeFocused()
  await page.getByRole('textbox', { name: /^Search/ }).fill('bike chain')
  await expect(page.getByRole('link', { name: `Watch: ${bike.title}`, exact: true })).toBeVisible()
})

test('continue watching, for you, downloads and the history', async ({ page, request, apiURL }) => {
  await watched(request, apiURL, [
    [lisbon, lisbon.duration - 3],
    [ocean, 10],
    // Within the fake stream's 40 s.
    [bike, 33],
  ])
  await page.goto('/videos')

  // Started and not finished, past the first 30 s.
  const going = section(page, 'Continue watching')
  await expect(going.getByRole('link')).toHaveCount(1)
  await expect(going.getByRole('link')).toContainText(bike.title)

  // Built from the history, without what's in it.
  const forYou = section(page, 'For you')
  await expect(forYou.getByRole('link').first()).toBeVisible()
  const suggested = await forYou.getByRole('link').allInnerTexts()
  for (const v of [bike, lisbon, ocean]) expect(suggested.join('\n')).not.toContain(v.title)
  expect(suggested.join('\n')).toContain(world.related_videos[0].title)

  await expect(section(page, 'Downloaded').getByRole('button', { name: 'Open video' })).toBeVisible()

  const history = section(page, 'History')
  await expect(history.getByRole('link')).toHaveText([bike.title, ocean.title, lisbon.title].map((t) => new RegExp(t.replace(/[()]/g, '\\$&'))))

  // A card opens the video where it was.
  await going.getByRole('link').click()
  await expect(page).toHaveURL(`/video/${bike.id}`)
  await expect
    .poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => !v.paused && v.currentTime > 30), { timeout: 15_000 })
    .toBe(true)
})

test('an entry leaves the history, and Clear history empties it @mobile', async ({ page, request, apiURL }) => {
  await watched(request, apiURL, [
    [lisbon, 100],
    [bike, 120],
  ])
  await page.goto('/videos')
  const history = section(page, 'History')
  await expect(history.getByRole('listitem')).toHaveCount(2)

  await history.getByRole('listitem').filter({ hasText: lisbon.title }).getByRole('button', { name: 'Remove from history' }).click()
  await expect(history.getByRole('listitem')).toHaveCount(1)
  const left = (await (await request.get(`${apiURL}/api/video/history`)).json()) as { items: { video_id: string }[] }
  expect(left.items.map((i) => i.video_id)).toEqual([bike.id])

  // Two steps: the first only arms it.
  await history.getByRole('button', { name: 'Clear history' }).click()
  await expect(history.getByRole('listitem')).toHaveCount(1)
  await history.getByRole('button', { name: 'Clear history' }).click()
  await expect(page.getByText('No videos yet')).toBeVisible()
  const none = (await (await request.get(`${apiURL}/api/video/history`)).json()) as { items: unknown[] }
  expect(none.items).toEqual([])
})

test('a failed history says so and asks again', async ({ page }) => {
  let fail = true
  await page.route('**/api/video/history?**', (route) => (fail ? route.fulfill({ status: 500, json: { detail: 'boom' } }) : route.continue()))
  await page.goto('/videos')
  await expect(page.getByText("Couldn't load")).toBeVisible({ timeout: 15_000 })
  fail = false
  await page.getByRole('button', { name: 'Retry' }).click()
  await expect(page.getByText('No videos yet')).toBeVisible()
})

test('Library › Videos is now the Videos tab', async ({ page }) => {
  await page.goto('/library?tab=videos')
  await expect(page).toHaveURL('/videos')
  await expect(page.getByRole('heading', { level: 1, name: 'Videos' })).toBeVisible()
  await page.goto('/library')
  await expect(page.getByRole('tab', { name: 'Playlists' })).toBeVisible()
  await expect(page.getByRole('tab', { name: 'Videos' })).toHaveCount(0)

  const sidebar = page.getByRole('complementary', { name: 'Primary navigation' })
  await sidebar.getByRole('link', { name: 'Videos', exact: true }).click()
  await expect(page).toHaveURL('/videos')
  await expect(sidebar.getByRole('link', { name: 'Videos', exact: true })).toHaveAttribute('aria-current', 'page')
})

test('the videos this phone saved before are the first account\'s to sign in, kept as theirs', async ({ page }) => {
  const fake = await fakeNative(page, 'ios')
  fake.files.set('MUSA/Bike Chain.mp4', { data: Buffer.from('mp4'), mtime: Date.now() })
  // The list as the app kept it before, one for the device.
  await page.addInitScript((entry) => {
    if (sessionStorage.getItem('seeded')) return
    sessionStorage.setItem('seeded', '1')
    localStorage.setItem('ytdl.videos.saved', JSON.stringify([entry]))
  }, {
    id: 'v1',
    video_id: bike.id,
    title: bike.title,
    channel: bike.channel,
    thumbnail: null,
    duration_sec: bike.duration,
    filename: 'Bike Chain.mp4',
    file: { platform: 'ios', path: 'MUSA/Bike Chain.mp4' },
    size: null,
    saved_at: '2026-12-01T10:00:00Z',
  })
  await page.goto('/videos')
  const saved = page.getByRole('region', { name: 'Downloaded' })
  await expect(saved.getByText(bike.title)).toBeVisible()
  const keys = await page.evaluate(() => Object.keys(localStorage).filter((k) => k.startsWith('ytdl.videos.saved')))
  expect(keys).toHaveLength(1)
  expect(keys[0]).toMatch(/^ytdl\.videos\.saved\./)
  await page.reload()
  await expect(saved.getByText(bike.title)).toBeVisible()
})

test('a video opened cold goes back to Videos @mobile', async ({ page }) => {
  await page.goto(`/video/${bike.id}`)
  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(page).toHaveURL('/videos')
})

test.describe('phone @mobile', () => {
  test.use({ viewport: { width: 360, height: 740 } })

  test('four tabs fit a narrow phone', async ({ page }) => {
    await page.goto('/videos')
    const nav = page.getByRole('navigation', { name: 'Primary navigation' })
    const tabs = nav.getByRole('link')
    await expect(tabs).toHaveText(['Home', 'Search', 'Library', 'Videos'])
    await expect(nav.getByRole('link', { name: 'Videos' })).toHaveAttribute('aria-current', 'page')
    for (const tab of await tabs.all()) {
      const box = (await tab.boundingBox())!
      expect(box.x).toBeGreaterThanOrEqual(0)
      expect(box.x + box.width).toBeLessThanOrEqual(360)
      // No label cut short.
      expect(await tab.locator('span').evaluate((s) => s.scrollWidth <= s.clientWidth)).toBe(true)
    }
  })
})
