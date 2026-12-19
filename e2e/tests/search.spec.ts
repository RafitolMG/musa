import type { Page } from '@playwright/test'
import {
  catalogRow,
  expect,
  expectAudible,
  expectNowPlaying,
  openTrackMenu,
  test,
  toast,
  track,
  trackMenu,
  trackRow,
  video,
} from './fixtures'

const searchBox = (page: Page) =>
  page.getByRole('search').getByRole('textbox', { name: 'Search songs, artists, albums or paste a link' })
const tab = (page: Page, name: string) =>
  page.getByRole('tablist', { name: 'Search songs, artists, albums or paste a link' }).getByRole('tab', { name, exact: true })
const section = (page: Page, title: string) =>
  page.getByRole('main').locator('section').filter({ has: page.getByRole('heading', { name: title, exact: true }) })
/** A YouTube Music result that isn't downloaded: tapping it previews. */
const remoteButton = (page: Page, title: string) =>
  page.getByRole('button', { name: `Listen without downloading: ${title}`, exact: true })
const remoteRow = (page: Page, title: string) => page.getByRole('listitem').filter({ has: remoteButton(page, title) })
/** A YouTube video: tapping it opens the video player. */
const watchLink = (page: Page, title: string) => page.getByRole('link', { name: `Watch: ${title}`, exact: true })
const videoRow = (page: Page, title: string) => page.getByRole('listitem').filter({ has: watchLink(page, title) })
const recent = (page: Page) => section(page, 'Recent searches')

async function search(page: Page, q: string) {
  await page.goto('/search')
  await searchBox(page).fill(q)
  await expect(page).toHaveURL(new RegExp(`[?&]q=${encodeURIComponent(q).replace(/%20/g, '(\\+|%20)')}`))
}

/** The bodies the page sends to /api/download. */
async function recordDownloads(page: Page): Promise<Record<string, unknown>[]> {
  const asked: Record<string, unknown>[] = []
  await page.route('**/api/download', (route) => {
    const body = route.request().postDataJSON() as Record<string, unknown>
    asked.push(body)
    return route.continue()
  })
  return asked
}

async function jobCount(page: Page, apiURL: string) {
  const res = await page.request.get(`${apiURL}/api/jobs`)
  return ((await res.json()) as { jobs: unknown[] }).jobs.length
}

test.describe('results', () => {
  test('finds downloaded tracks and YouTube Music tracks not downloaded yet @mobile', async ({ page }) => {
    await search(page, 'glass harbor')
    await expect(tab(page, 'All')).toHaveAttribute('aria-selected', 'true')
    // The artist's own name tops the results.
    await expect(section(page, 'Top result').getByRole('link', { name: /Glass Harbor/ })).toBeVisible()
    for (const t of ['Paper Lanterns', 'Saltwater Hymn']) await expect(catalogRow(page, t)).toBeVisible()
    await expect(section(page, 'On YouTube Music')).toContainText('Not downloaded: listen or download')
    await expect(remoteButton(page, 'Driftwood')).toBeVisible()
    await expect(remoteRow(page, 'Driftwood').getByRole('button', { name: 'Download to library' })).toBeVisible()
    await expect(catalogRow(page, 'Driftwood')).toHaveCount(0)
    await expect(section(page, 'Albums').getByRole('link', { name: /Low Tide Letters/ })).toBeVisible()
    await expect(page.getByRole('button', { name: 'Search YouTube for “glass harbor”' })).toBeVisible()
    // The idle page (genres) is replaced while searching.
    await expect(page.getByRole('heading', { name: 'Your genres' })).toHaveCount(0)

    await page.getByRole('button', { name: 'Clear search' }).click()
    await expect(searchBox(page)).toHaveValue('')
    await expect(page).not.toHaveURL(/[?&]q=/)
    await expect(page.getByRole('heading', { name: 'Your genres' })).toBeVisible()
  })

  test('the tabs split the results by kind and live in the URL', async ({ page }) => {
    await search(page, 'glass harbor')

    await section(page, 'Songs').getByRole('button', { name: 'See all' }).click()
    await expect(page).toHaveURL(/[?&]type=songs/)
    await expect(tab(page, 'Songs')).toHaveAttribute('aria-selected', 'true')
    const owned = ['Paper Lanterns', 'Saltwater Hymn', 'The Long Way Home', 'Lighthouse Keeper', 'Weathervane']
    for (const t of owned) await expect(section(page, 'In the catalog').getByRole('button', { name: `Play: ${t}` })).toBeVisible()
    for (const t of ['Driftwood', 'Harbor Lights']) await expect(section(page, 'On YouTube Music').getByRole('button', { name: `Listen without downloading: ${t}` })).toBeVisible()

    await tab(page, 'Albums').click()
    await expect(page).toHaveURL(/[?&]type=albums/)
    await expect(page.getByRole('main').getByRole('link', { name: /Low Tide Letters/ })).toBeVisible()
    await expect(catalogRow(page, 'Paper Lanterns')).toHaveCount(0)

    await tab(page, 'Artists').click()
    await expect(page).toHaveURL(/[?&]type=artists/)
    await expect(page.getByRole('main').getByRole('link', { name: /Glass Harbor/ })).toBeVisible()

    await tab(page, 'Videos').click()
    await expect(page).toHaveURL(/[?&]type=videos/)
    await expect(watchLink(page, 'Driftwood')).toBeVisible()
    await expect(page.getByRole('button', { name: 'More download options' }).first()).toBeVisible()

    await tab(page, 'All').click()
    await expect(page).not.toHaveURL(/[?&]type=/)
    await expect(section(page, 'Top result')).toBeVisible()

    // The chip under "Videos" is a shortcut to the same tab.
    await page.getByRole('button', { name: 'Search YouTube for “glass harbor”' }).click()
    await expect(tab(page, 'Videos')).toHaveAttribute('aria-selected', 'true')

    // A shared link opens on the same tab with the box filled in.
    await page.goto('/search?q=glass%20harbor&type=albums')
    await expect(searchBox(page)).toHaveValue('glass harbor')
    await expect(tab(page, 'Albums')).toHaveAttribute('aria-selected', 'true')
    await expect(page.getByRole('main').getByRole('link', { name: /Low Tide Letters/ })).toBeVisible()
  })

  test('plays a library result', async ({ page }) => {
    await search(page, 'lighthouse')
    await catalogRow(page, 'Lighthouse Keeper').click()
    await expectNowPlaying(page, 'Lighthouse Keeper')
    await expectAudible(page)
    expect(await page.locator('audio').getAttribute('src')).toContain(`/api/track/${track('Lighthouse Keeper').id}/stream`)
  })

  test('previews a YouTube Music result without downloading it', async ({ page, apiURL }) => {
    const t = track('Harbor Lights')
    const jobsBefore = await jobCount(page, apiURL)
    await search(page, 'harbor lights')
    const preview = page.waitForResponse((r) => r.url().includes(`/api/preview/${t.id}`) && r.status() < 300)
    await remoteButton(page, t.title).click()
    await preview
    await expectAudible(page)
    await expectNowPlaying(page, t.title)
    // Still offered for download, and nothing was queued.
    await expect(remoteRow(page, t.title).getByRole('button', { name: 'Download to library' })).toBeVisible()
    expect(await jobCount(page, apiURL)).toBe(jobsBefore)
  })

  test('downloads a YouTube Music result into the library', async ({ page }) => {
    const t = track('Harbor Lights')
    await search(page, 'harbor lights')
    await remoteRow(page, t.title).getByRole('button', { name: 'Download to library' }).click()
    // Once downloaded it re-renders as a regular, playable library row.
    await expect(catalogRow(page, t.title)).toBeVisible({ timeout: 20_000 })
    await expect(remoteButton(page, t.title)).toHaveCount(0)
    await expect(trackRow(page, t.title).getByRole('button', { name: 'Remove from Liked Songs' })).toBeVisible()
    await catalogRow(page, t.title).click()
    await expectNowPlaying(page, t.title)
    await expectAudible(page)
  })

  test('search results offer the same track menu @mobile', async ({ page }) => {
    await search(page, 'weathervane')
    await openTrackMenu(trackRow(page, 'Weathervane'))
    const menu = trackMenu(page)
    await expect(menu).toHaveAccessibleName('Options for "Weathervane"')
    await expect(menu.getByRole('menuitem', { name: 'Add to playlist' })).toBeVisible()
    await menu.getByRole('menuitem', { name: 'Play next' }).click()
    await expectNowPlaying(page, 'Weathervane')
  })

  test('the arrow keys move between the tabs', async ({ page }) => {
    await search(page, 'midnight')
    await tab(page, 'All').focus()
    await page.keyboard.press('ArrowRight')
    await expect(tab(page, 'Songs')).toHaveAttribute('aria-selected', 'true')
    await expect(tab(page, 'Songs')).toBeFocused()
    await page.keyboard.press('ArrowLeft')
    await page.keyboard.press('ArrowLeft')
    await expect(tab(page, 'Videos')).toHaveAttribute('aria-selected', 'true')
    await expect(page).toHaveURL(/type=videos/)
  })

  test('a song on top is labelled as one song', async ({ page }) => {
    await search(page, 'weathervane')
    await expect(section(page, 'Top result').getByText('Song', { exact: true })).toBeVisible()
  })

  test('queueing a YouTube Music result says so @mobile', async ({ page }) => {
    await search(page, 'harbor lights')
    await openTrackMenu(remoteRow(page, 'Harbor Lights'))
    await trackMenu(page).getByRole('menuitem', { name: 'Add to queue' }).click()
    await expect(toast(page, 'Added to queue')).toBeVisible()
  })

  test('without songs there is no empty Songs block', async ({ page }) => {
    await page.route(/\/api\/catalog\/discover\?/, (route) => route.fulfill({ json: { db: [], external: [] } }))
    await search(page, 'glass harbor')
    await expect(section(page, 'Albums').getByRole('link', { name: /Low Tide Letters/ })).toBeVisible()
    await expect(section(page, 'Songs')).toHaveCount(0)
    await expect(section(page, 'Top result')).toHaveCount(0)
    await tab(page, 'Songs').click()
    await expect(page.getByText('Nothing matches "glass harbor"')).toBeVisible()
  })

  test('the Videos tab lists YouTube videos and opens one in the video player', async ({ page }) => {
    const bike = video(/Bike Chain/)
    await search(page, 'bike chain')
    await tab(page, 'Videos').click()
    const row = videoRow(page, bike.title)
    await expect(row).toContainText(bike.channel)
    await expect(row).toContainText(/views/)
    // Not a song: no audio preview.
    await expect(remoteButton(page, bike.title)).toHaveCount(0)
    await watchLink(page, bike.title).click()
    await expect(page).toHaveURL(`/video/${bike.id}`)
    await expect(page.getByRole('heading', { name: bike.title })).toBeVisible()
  })

  test('a video from the Videos tab downloads to the device, not to the library', async ({ page, apiURL }) => {
    const bike = video(/Bike Chain/)
    const asked = await recordDownloads(page)
    const keeps: string[] = []
    page.on('request', (r) => {
      if (r.url().includes('/keep')) keeps.push(r.url())
    })
    await search(page, 'bike chain')
    await tab(page, 'Videos').click()
    const row = videoRow(page, bike.title)
    const saved = page.waitForEvent('download')
    await row.getByRole('button', { name: 'Download video' }).click()
    const file = await saved
    expect(file.suggestedFilename()).toBe('Fixing_a_Squeaky_Bike_Chain_in_5_Minutes.mp4')
    expect(await file.failure()).toBeNull()
    await expect(row.getByLabel('Saved to your device')).toBeVisible()
    expect(asked.map((b) => [b.format_code, b.ext, b.resolution, b.as_file])).toEqual([['video', 'mp4', 'MP4', undefined]])

    // Not in my library, nor in the catalog.
    const library = (await (await page.request.get(`${apiURL}/api/library`)).json()) as { items: { video_id: string }[] }
    expect(library.items.map((i) => i.video_id)).not.toContain(bike.id)
    const state = (await (await page.request.get(`${apiURL}/api/preview/${bike.id}/keep`)).json()) as { status: string }
    expect(state.status).toBe('none')
    expect(keeps).toEqual([])
  })

  test('a video download shows its progress, and once cancelled it is offered again', async ({ page, apiURL }) => {
    const waves = video(/Ocean Waves/)
    await recordDownloads(page)
    await search(page, 'ocean waves')
    await tab(page, 'Videos').click()
    const row = videoRow(page, waves.title)
    await row.getByRole('button', { name: 'Download video' }).click()
    await expect(row.getByRole('progressbar', { name: 'Downloading…' })).toBeVisible()
    await expect(row.getByText(/^Downloading… \d+%$/)).toBeVisible()

    const { jobs } = (await (await page.request.get(`${apiURL}/api/jobs`)).json()) as { jobs: { id: string; url: string }[] }
    const job = jobs.find((j) => j.url.includes(waves.id))!
    expect((await page.request.post(`${apiURL}/api/jobs/${job.id}/cancel`)).ok()).toBe(true)
    await expect(row.getByRole('button', { name: 'Download video' })).toBeVisible()
    await expect(row).toContainText(waves.channel)
  })

  test('a video download that fails says why in its row', async ({ page }) => {
    const bike = video(/Bike Chain/)
    await page.route('**/api/download', (route) => route.fulfill({ status: 502, json: { detail: 'upstream unavailable' } }))
    await search(page, 'bike chain')
    await tab(page, 'Videos').click()
    const row = videoRow(page, bike.title)
    await row.getByRole('button', { name: 'Download video' }).click()
    await expect(row).toContainText('The server failed. Try again.')
    // It can be tried again.
    await expect(row.getByRole('button', { name: 'Download video' })).toBeVisible()
  })

  test('nothing matching says so', async ({ page }) => {
    await search(page, 'qqqzzzxxx')
    await expect(page.getByText('Nothing matches "qqqzzzxxx"')).toBeVisible()
    await expect(page.getByText('Try other words or paste the link directly.')).toBeVisible()
    await expect(section(page, 'Top result')).toHaveCount(0)
  })
})

test.describe('recent searches', () => {
  test('the genres that fail to load say so', async ({ page }) => {
    await page.route(/\/api\/explore$/, (route) => route.fulfill({ status: 504, json: { detail: 'explore timed out' } }))
    await page.goto('/search')
    await expect(section(page, 'Genres').getByText("Couldn't load")).toBeVisible()
    await page.unroute(/\/api\/explore$/)
    await section(page, 'Genres').getByRole('button', { name: 'Retry' }).click()
    await expect(page.getByRole('main').getByRole('link', { name: /lo-fi/i }).first()).toBeVisible()
  })

  test('YouTube Music failing is not "nothing matches"', async ({ page }) => {
    const down = { status: 502, json: { detail: 'youtube music unavailable' } }
    await page.route(/\/api\/catalog\/discover\?.*scope=external/, (route) => route.fulfill(down))
    await page.route(/\/api\/albums\/search\?/, (route) => route.fulfill(down))
    await search(page, 'qqqzzzxxx')
    await expect(page.getByText("YouTube Music isn't answering: showing the catalog only.")).toBeVisible()
    await expect(page.getByText('Nothing matches "qqqzzzxxx"')).toHaveCount(0)
    await expect(section(page, 'Albums').getByRole('button', { name: 'Retry' })).toBeVisible()

    await tab(page, 'Albums').click()
    await expect(page.getByText("Couldn't load")).toBeVisible()
    await expect(page.getByText('Nothing matches "qqqzzzxxx"')).toHaveCount(0)

    await page.route('**/api/artists/page**', (route) => route.fulfill(down))
    await page.goto('/artists/Nobody%20Known')
    await expect(page.getByText("Couldn't load")).toBeVisible()
    await expect(page.getByText('Nothing by Nobody Known yet')).toHaveCount(0)
  })

  test('a submitted search is remembered and can be run again @mobile', async ({ page }) => {
    await search(page, 'lighthouse')
    await searchBox(page).press('Enter')
    await page.getByRole('button', { name: 'Clear search' }).click()

    await expect(recent(page).getByRole('button', { name: 'lighthouse', exact: true })).toBeVisible()
    // It survives a reload (localStorage).
    await page.reload()
    await recent(page).getByRole('button', { name: 'lighthouse', exact: true }).click()
    await expect(searchBox(page)).toHaveValue('lighthouse')
    await expect(catalogRow(page, 'Lighthouse Keeper')).toBeVisible()
  })

  test('recent searches can be removed one by one or all at once', async ({ page }) => {
    for (const q of ['lighthouse', 'weathervane', 'harbor lights']) {
      await search(page, q)
      await searchBox(page).press('Enter')
    }
    await page.getByRole('button', { name: 'Clear search' }).click()
    // Newest first.
    await expect(recent(page).getByRole('listitem')).toHaveText(['harbor lights', 'weathervane', 'lighthouse'])

    await recent(page).getByRole('button', { name: 'Delete: weathervane' }).click()
    await expect(recent(page).getByRole('listitem')).toHaveText(['harbor lights', 'lighthouse'])

    await recent(page).getByRole('button', { name: 'Clear history' }).click()
    await expect(recent(page)).toHaveCount(0)
    await page.reload()
    await expect(page.getByRole('heading', { name: 'Your genres' })).toBeVisible()
    await expect(recent(page)).toHaveCount(0)
  })
})
