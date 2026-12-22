import type { Page } from '@playwright/test'
import { byId, catalogRow, expect, expectAudible, expectNowPlaying, openFullCatalog, playerBar, test, track, world } from './fixtures'

// The seed only has plays (no listen events), so each counts the whole song.
const seeded = world.seed.dev_plays.flatMap(([id, ago]) => ago.map(() => byId(id)))
const minutes = (sec: number) => Math.round(sec / 60)
function topBy(key: (t: ReturnType<typeof byId>) => string): [string, number] {
  const sec = new Map<string, number>()
  for (const t of seeded) sec.set(key(t), (sec.get(key(t)) ?? 0) + t.duration)
  return [...sec].sort((a, b) => b[1] - a[1])[0]
}
const totalMinutes = minutes(seeded.reduce((s, t) => s + t.duration, 0))

const main = (page: Page) => page.getByRole('main')
const chip = (page: Page, label: string) => page.getByRole('tablist', { name: 'Period' }).getByRole('tab', { name: label, exact: true })
const section = (page: Page, heading: string) =>
  main(page).locator('section').filter({ has: page.getByRole('heading', { name: heading, exact: true }) })
/** A figure of the readout panel, by the label under it. */
const reading = (page: Page, label: string) =>
  main(page).getByText(label, { exact: true }).locator('xpath=following-sibling::*[1]')
const periodTitle = (page: Page) => main(page).getByRole('heading', { level: 2 }).first()

/** Stats lives in the Profile menu: a popover on desktop, a sheet on phones. */
async function openStats(page: Page) {
  await page.getByRole('button', { name: 'Profile' }).click()
  await page.getByRole('menuitem', { name: 'Stats' }).click()
  await expect(page).toHaveURL(/\/stats$/)
  await expect(page.getByRole('heading', { name: 'Stats', level: 1 })).toBeVisible()
}

test('all time: minutes, top artists and songs, and the estimate note @mobile', async ({ page }) => {
  await page.goto('/')
  await openStats(page)
  await expect(chip(page, 'Month')).toHaveAttribute('aria-selected', 'true')
  await chip(page, 'All time').click()
  await expect(periodTitle(page)).toHaveText(/^Since /)

  await expect(reading(page, 'minutes listened')).toHaveText(totalMinutes.toLocaleString('en'))
  await expect(reading(page, 'listens')).toHaveText(String(seeded.length))
  await expect(main(page)).toContainText('Before')
  await expect(main(page)).toContainText('those plays count the whole song')

  const [artist, artistSec] = topBy((t) => t.artist)
  const card = section(page, 'Artists').getByRole('link').first()
  await expect(card).toContainText(artist)
  await expect(card).toContainText(`${minutes(artistSec)} min`)

  const [song] = topBy((t) => t.title)
  await expect(section(page, 'Your most played songs').getByRole('button', { name: /^Play: / }).first())
    .toHaveAccessibleName(`Play: ${song}`)
  // Every period starts the listening clock at zero and the chart has a table view.
  await expect(section(page, 'Over time').locator('table tr')).not.toHaveCount(0)
  await expect(section(page, 'When you listen')).toBeVisible()
  // "All time" has nothing earlier to compare with, and nothing is a discovery.
  await expect(section(page, 'Discoveries')).toHaveCount(0)
})

test('periods follow the calendar and step back one at a time', async ({ page }) => {
  const now = new Date()
  const month = new Intl.DateTimeFormat('en', { month: 'long', year: 'numeric' })
  await page.goto('/stats')
  await expect(periodTitle(page)).toHaveText(month.format(now))
  await expect(page.getByRole('button', { name: 'Next period' })).toBeDisabled()

  const back = page.waitForRequest((r) => /\/api\/me\/stats\?period=month&offset=1&tz=/.test(r.url()))
  await page.getByRole('button', { name: 'Previous period' }).click()
  await back
  await expect(periodTitle(page)).toHaveText(month.format(new Date(now.getFullYear(), now.getMonth() - 1, 15)))
  await expect(page.getByRole('button', { name: 'Next period' })).toBeEnabled()

  const week = page.waitForRequest((r) => /\/api\/me\/stats\?period=week&offset=0&tz=Europe%2FMadrid$/.test(r.url()))
  await chip(page, 'Week').click()
  await week
  await expect(periodTitle(page)).toHaveText(/ – /)
  await chip(page, 'Year').click()
  await expect(periodTitle(page)).toHaveText(String(now.getFullYear()))
})

test('a top song plays from its row', async ({ page }) => {
  await page.goto('/stats')
  await chip(page, 'All time').click()
  await catalogRow(page, 'Tea at 3am').click()
  await expectNowPlaying(page, 'Tea at 3am')
  await expectAudible(page)
})

test('a play is recorded after 20 seconds of listening', async ({ page }) => {
  await page.clock.install()
  await openFullCatalog(page)
  await page.getByRole('textbox', { name: 'Filter' }).fill('weathervane')
  await catalogRow(page, 'Weathervane').click()
  await expectNowPlaying(page, 'Weathervane')
  await expectAudible(page)

  const recorded = page.waitForRequest((r) => r.url().endsWith('/api/track/play') && r.method() === 'POST')
  await page.clock.fastForward(21_000)
  expect((await recorded).postDataJSON()).toMatchObject({ video_id: track('Weathervane').id })

  await openStats(page)
  await chip(page, 'All time').click()
  await expect(reading(page, 'listens')).toHaveText(String(seeded.length + 1))
})

test('a play that could not be sent counts once the network is back, dated when it was heard', async ({ page }) => {
  await page.clock.install()
  const out: { ago_sec?: number }[] = []
  await page.route('**/api/track/play', (route) => route.abort('internetdisconnected'))
  await openFullCatalog(page)
  await page.getByRole('textbox', { name: 'Filter' }).fill('weathervane')
  await catalogRow(page, 'Weathervane').click()
  await expectNowPlaying(page, 'Weathervane')
  await expectAudible(page)
  const failed = page.waitForEvent('requestfailed', (r) => r.url().endsWith('/api/track/play'))
  await page.clock.fastForward(21_000)
  await failed
  await playerBar(page).pause.click()
  await page.clock.fastForward(30_000)

  await page.unroute('**/api/track/play')
  page.on('request', (r) => {
    if (r.method() === 'POST' && r.url().endsWith('/api/track/play')) out.push(r.postDataJSON())
  })
  const sent = page.waitForResponse((r) => r.url().endsWith('/api/track/play') && r.ok())
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await sent
  expect(out).toHaveLength(1)
  expect(out[0].ago_sec).toBeGreaterThanOrEqual(30)

  await openStats(page)
  await chip(page, 'All time').click()
  await expect(reading(page, 'listens')).toHaveText(String(seeded.length + 1))
  // Gone once sent: a later round sends nothing.
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await page.clock.fastForward(61_000)
  expect(out).toHaveLength(1)
})

async function previewHarborLights(page: Page) {
  // Harbor Lights is only on YouTube Music: the Indie genre offers it as a preview.
  await page.goto('/explore/indie-alternative')
  await expect(page.getByRole('heading', { name: 'Indie & Alternative', level: 1 })).toBeVisible()
  await main(page).getByRole('button', { name: 'Listen without downloading: Harbor Lights' }).click()
  await expectNowPlaying(page, 'Harbor Lights')
  await expectAudible(page)
}

test('a preview heard for less than 20 s is no play', async ({ page }) => {
  await page.clock.install()
  let asked = 0
  page.on('request', (r) => {
    const path = new URL(r.url()).pathname
    if (path === '/api/track/play' || path.endsWith('/keep')) asked++
  })
  await previewHarborLights(page)
  await page.clock.fastForward(15_000)
  await playerBar(page).pause.click()
  await page.clock.fastForward(25_000)
  // Visiting stats round-trips the API, so a stray request would have landed by now.
  await openStats(page)
  await chip(page, 'All time').click()
  await expect(reading(page, 'listens')).toHaveText(String(seeded.length))
  expect(asked).toBe(0)
})

test('a preview heard for 20 s counts once, when the server has it in the catalog', async ({ page }) => {
  await page.clock.install()
  let recorded = 0
  page.on('request', (r) => {
    if (new URL(r.url()).pathname === '/api/track/play') recorded++
  })
  await previewHarborLights(page)
  const kept = page.waitForResponse((r) => new URL(r.url()).pathname.endsWith('/keep') && r.request().method() === 'POST')
  await page.clock.fastForward(21_000)
  expect((await kept).ok()).toBe(true)
  // Liking it is there once it's in the catalog.
  await expect(playerBar(page).like).toBeVisible({ timeout: 20_000 })

  await openStats(page)
  await chip(page, 'All time').click()
  await expect(reading(page, 'listens')).toHaveText(String(seeded.length + 1))
  // The server logs it, not the page.
  expect(recorded).toBe(0)
})

test('a preview cut off by a reload is not logged as a late listen', async ({ page }) => {
  await page.goto('/explore/lo-fi')
  const popular = main(page)
    .locator('section')
    .filter({ has: page.getByRole('heading', { name: 'Popular right now', exact: true }) })
  // Cat Nap is downloaded, and the list plays on into its previews.
  await popular.getByRole('button', { name: 'Play: Cat Nap', exact: true }).click()
  await expectNowPlaying(page, 'Cat Nap')
  await expectAudible(page)
  await page.locator('audio').evaluate((a: HTMLAudioElement) => { a.currentTime = a.duration - 1 })
  await expectNowPlaying(page, 'Polaroid Afternoon')
  await expectAudible(page)
  await page.waitForTimeout(3_000)

  const listens: string[] = []
  page.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/track/listen') listens.push(r.postData() ?? '')
  })
  await page.reload()
  await expectNowPlaying(page, 'Cat Nap')
  await page.waitForTimeout(1_500)
  expect(listens).toEqual([])
})
