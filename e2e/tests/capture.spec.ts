import type { Page } from '@playwright/test'
import {
  catalogRow,
  expect,
  expectNowPlaying,
  holdProgressSocketUntilFinished,
  test,
  track,
  video,
  watchUrl,
  world,
} from './fixtures'

// A link pasted into the Search box opens the link panel (features/capture/LinkPanel.tsx)
// in place of the results. Its controls are unique on the page, so they are
// reached by role + name; "Play" and "Cancel" are scoped to <main> to keep the
// player bar out.
const searchBox = (page: Page) =>
  page.getByRole('search').getByRole('textbox', { name: 'Search songs, artists, albums or paste a link' })
const targets = (page: Page) => page.getByRole('radiogroup', { name: 'What to do' })
const target = (page: Page, name: RegExp) => targets(page).getByRole('radio', { name })
const chip = (page: Page, name: string | RegExp) =>
  page.getByRole('main').getByRole('button', { name, exact: typeof name === 'string' })
const startButton = (page: Page) => page.getByRole('main').getByRole('button', { name: 'Download', exact: true })
const cancelButton = (page: Page) => page.getByRole('main').getByRole('button', { name: 'Cancel', exact: true })
const finishButton = (page: Page) => page.getByRole('main').getByRole('button', { name: 'Done', exact: true })
const jobRow = (page: Page, text: string | RegExp) => page.getByTestId('job-row').filter({ hasText: text })
const jobRows = (page: Page) => page.getByTestId('job-row')
const filter = (page: Page, name: RegExp) => page.getByRole('tablist', { name: 'Downloads' }).getByRole('tab', { name })

const mmss = (sec: number) => `${Math.floor(sec / 60)}:${String(sec % 60).padStart(2, '0')}`

async function paste(page: Page, url: string) {
  await page.goto('/search')
  await searchBox(page).fill(url)
}

/** Paste a link and wait until the panel has read it. */
async function analyze(page: Page, url: string) {
  await paste(page, url)
  await expect(targets(page)).toBeVisible()
}

async function expectLiked(page: Page, titles: string[]) {
  await expect(page).toHaveURL(/\/playlists\/liked$/)
  const box = page.getByRole('textbox', { name: 'Search in playlist' })
  for (const title of titles) {
    await box.fill(title)
    await expect(catalogRow(page, title)).toBeVisible()
  }
}

/** Start the 10-hour fixture video at 144p and wait until it is running. */
async function startSlowDownload(page: Page) {
  const slow = world.videos.find((v) => v.slow)!
  await analyze(page, watchUrl(slow.id))
  await chip(page, /^144p/).click()
  await startButton(page).click()
  await expect(page.getByRole('main').getByText('Downloading', { exact: true })).toBeVisible()
  await expect(page.getByRole('main').getByText(/^\d+%$/)).toBeVisible()
  return slow
}

test.describe('single video', () => {
  test('a video found in Search downloads as a file at the picked resolution', async ({ page }) => {
    const bike = video(/Bike Chain/)
    await page.goto('/search')
    await searchBox(page).fill('squeaky bike')
    await page.getByRole('tab', { name: 'Videos' }).click()
    await expect(page).toHaveURL(/[?&]type=videos/)
    const row = page
      .getByRole('listitem')
      .filter({ has: page.getByRole('button', { name: `Listen without downloading: ${bike.title}` }) })
    await row.getByRole('button', { name: 'More download options' }).click()

    // Not music: only "file to device", with the video resolutions on offer.
    await expect(target(page, /^File to device/)).toBeChecked()
    await expect(target(page, /^Audio to library/)).toBeDisabled()
    await expect(page.getByText("Doesn't look like music: it can only be saved as a file.")).toBeVisible()
    for (const r of ['1080p', '720p', '360p', '144p']) await expect(chip(page, new RegExp(`^${r}\\b`)).first()).toBeVisible()
    for (const a of ['MP3 · 320', 'MP3 · 192', 'M4A', 'FLAC']) await expect(chip(page, a)).toBeVisible()
    await chip(page, /^720p/).click()

    const saved = page.waitForEvent('download')
    await startButton(page).click()
    // /api/resolutions carries no title: it arrives with the job's metadata.
    await expect(page.getByRole('main').getByRole('heading', { name: bike.title })).toBeVisible()
    await expect(page.getByText(`${bike.channel} · ${mmss(bike.duration)}`, { exact: true })).toBeVisible()
    await expect(finishButton(page)).toBeVisible()
    const file = await saved
    expect(file.suggestedFilename()).toBe('Fixing_a_Squeaky_Bike_Chain_in_5_Minutes.mp4')
    expect(await file.failure()).toBeNull()
    // A file download never lands in the library.
    await expect(page.getByRole('link', { name: 'Open Liked Songs' })).toHaveCount(0)

    await page.goto('/downloads')
    await expect(jobRow(page, bike.title)).toContainText('Done')
    await expect(jobRow(page, bike.title)).toContainText('720p')
  })

  test('a music track goes straight into the library @mobile', async ({ page }) => {
    const t = track('Calle Ocho')
    await analyze(page, watchUrl(t.id))
    await expect(target(page, /^Audio to library/)).toBeChecked()
    await expect(target(page, /^File to device/)).not.toBeChecked()
    await startButton(page).click()
    await expect(page.getByRole('main').getByRole('heading', { name: t.title })).toBeVisible()

    await expect(page.getByText("It's in your library")).toBeVisible()
    await page.getByRole('main').getByRole('button', { name: 'Play', exact: true }).click()
    await expectNowPlaying(page, t.title)

    await page.getByRole('link', { name: 'Open Liked Songs' }).click()
    await expectLiked(page, [t.title])
  })

  test('a music track can also be saved as a flac file', async ({ page }) => {
    const t = track('Driftwood')
    await analyze(page, `https://youtu.be/${t.id}`)
    await target(page, /^File to device/).click()
    await expect(target(page, /^File to device/)).toBeChecked()
    // Music only offers audio formats.
    await expect(chip(page, /^\d+p\b/)).toHaveCount(0)
    await chip(page, 'FLAC').click()

    const saved = page.waitForEvent('download')
    await startButton(page).click()
    await expect(finishButton(page)).toBeVisible()
    expect((await saved).suggestedFilename()).toMatch(/Driftwood.*\.flac$/)
    await expect(page.getByText("It's in your library")).toHaveCount(0)
    await expect(page.getByRole('link', { name: 'Open Liked Songs' })).toHaveCount(0)
  })

  test('a download that finishes before the progress socket connects still completes', async ({ page, apiURL }) => {
    await holdProgressSocketUntilFinished(page, apiURL)
    const t = track('Driftwood')
    await analyze(page, watchUrl(t.id))
    await target(page, /^File to device/).click()
    await chip(page, 'MP3 · 192').click()
    const saved = page.waitForEvent('download', { timeout: 15_000 })
    await startButton(page).click()
    await expect(finishButton(page)).toBeVisible()
    expect((await saved).suggestedFilename()).toMatch(/Driftwood.*\.mp3$/)
  })

  test('progress shows while downloading, and cancel stops the job', async ({ page }) => {
    const slow = await startSlowDownload(page)
    await expect(page.getByRole('main').getByRole('heading', { name: slow.title })).toBeVisible()
    // The panel can't be closed mid-download, only cancelled.
    await expect(page.getByRole('button', { name: 'Close download' })).toHaveCount(0)
    await expect(cancelButton(page)).toBeEnabled()
    await cancelButton(page).click()

    await expect(cancelButton(page)).toBeHidden()
    await expect(page.getByRole('button', { name: 'Close download' })).toBeVisible()
    await page.goto('/downloads')
    await expect(jobRow(page, slow.title)).toContainText('Cancelled')
  })

  // LinkPanel drops to phase 'idle' on cancel (useCapture.ts 'cancelled' case),
  // which renders only the header: no Download button, no word that it was cancelled.
  test('after cancelling, the panel offers the download again', async ({ page }) => {
    await startSlowDownload(page)
    await cancelButton(page).click()
    await expect(cancelButton(page)).toBeHidden()
    await expect(targets(page)).toBeVisible()
    await expect(startButton(page)).toBeEnabled()
  })

  // The format chips only mark the picked one with a CSS class (chip-on): no
  // aria-pressed / aria-checked, so the choice is invisible to assistive tech.
  test('the format chips expose which one is selected', async ({ page }) => {
    await analyze(page, watchUrl(video(/Bike Chain/).id))
    await chip(page, /^720p/).click()
    await expect(chip(page, /^720p/)).toHaveAttribute('aria-pressed', 'true')
    await expect(chip(page, /^1080p/)).toHaveAttribute('aria-pressed', 'false')
  })

  test('an unavailable video reports the extractor error', async ({ page }) => {
    await paste(page, watchUrl(world.unavailable[0]))
    await expect(page.getByRole('main').getByText(/Private video/)).toBeVisible()
    await expect(page.getByRole('main').getByRole('button', { name: 'Retry' })).toBeVisible()
    await expect(targets(page)).toHaveCount(0)
    await expect(startButton(page)).toHaveCount(0)
  })

  test('a URL that is not a YouTube video is rejected', async ({ page }) => {
    await paste(page, 'https://example.com/not-a-video')
    await expect(page.getByRole('main').getByText(/only youtube urls are allowed/i)).toBeVisible()
    await expect(targets(page)).toHaveCount(0)
    // The panel replaces the results: nothing is searched for.
    await expect(page.getByRole('tab', { name: 'Songs' })).toHaveCount(0)
  })

  test('closing the panel clears the box and goes back to the idle search page', async ({ page }) => {
    await analyze(page, watchUrl(track('Driftwood').id))
    // Let the debounced ?q= land first: closing inside that window is the race below.
    await expect(page).toHaveURL(/[?&]q=https/)
    await page.getByRole('button', { name: 'Close download' }).click()
    await expect(targets(page)).toHaveCount(0)
    await expect(searchBox(page)).toHaveValue('')
    await expect(page).not.toHaveURL(/[?&]q=/)
    await expect(page.getByRole('heading', { name: 'Your genres' })).toBeVisible()
  })

  // SearchPage's setText(urlQ) effect undoes a close/clear made between the
  // debounced setParams and its commit. Clicking Close from inside
  // history.replaceState hits that window ~2 runs in 3 (~1 in 10 by hand), hence the loop.
  test('closing the panel while ?q= is being written keeps it closed', async ({ page }) => {
    for (let i = 0; i < 3; i++) {
      await page.goto('/search')
      await page.evaluate(() => {
        const replace = history.replaceState.bind(history)
        history.replaceState = (...args: Parameters<History['replaceState']>) => {
          replace(...args)
          if (!location.search.includes('q=http')) return
          history.replaceState = replace
          document.querySelector<HTMLButtonElement>('button[aria-label="Close download"]')?.click()
        }
      })
      await searchBox(page).fill(watchUrl(track('Driftwood').id))
      await expect(searchBox(page)).toHaveValue('')
      await expect(page).not.toHaveURL(/[?&]q=/)
      await expect(page.getByRole('button', { name: 'Close download' })).toHaveCount(0)
    }
  })
})

test.describe('playlists', () => {
  const pl = world.playlists[0]
  const plTracks = pl.track_ids.map((id) => world.tracks.find((t) => t.id === id)!)
  const plUrl = `https://www.youtube.com/playlist?list=${pl.id}`

  test('import a playlist URL into the library @mobile', async ({ page }) => {
    await analyze(page, plUrl)
    const main = page.getByRole('main')
    await expect(main.getByText('Playlist', { exact: true })).toBeVisible()
    await expect(main.getByRole('heading', { name: pl.title })).toBeVisible()
    await expect(main.getByText(`${plTracks.length} songs`, { exact: true })).toBeVisible()
    for (const t of plTracks) await expect(main.getByText(t.title, { exact: true })).toBeVisible()
    await expect(target(page, /^Add to library/)).toBeChecked()
    await expect(target(page, /^ZIP to device/)).not.toBeChecked()

    await startButton(page).click()
    await expect(main.getByText('Playlist added to your library')).toBeVisible()
    const fresh = plTracks.filter((t) => !t.in_library).length
    await expect(main.getByText(`${fresh} new · ${plTracks.length - fresh} already there`)).toBeVisible()

    await page.getByRole('link', { name: 'Open Liked Songs' }).click()
    await expectLiked(page, plTracks.map((t) => t.title))

    // The copy keeps the original's name and description, and links back to it.
    await page.goto('/library')
    await page.getByRole('main').getByRole('link', { name: new RegExp(`^Private ${pl.title} \\d+ songs?$`) }).click()
    const header = page.getByRole('main').locator('header')
    await expect(header.getByRole('heading', { name: pl.title, level: 1 })).toBeVisible()
    await expect(header.getByText(pl.description!, { exact: true })).toBeVisible()
    await expect(header.getByRole('link', { name: 'YouTube' })).toHaveAttribute('href', plUrl)
  })

  test('download a playlist as a zip', async ({ page }) => {
    await analyze(page, plUrl)
    await target(page, /^ZIP to device/).click()
    await expect(target(page, /^ZIP to device/)).toBeChecked()
    await expect(page.getByRole('main').getByText('Quality', { exact: true })).toBeVisible()
    await chip(page, 'MP3 · 192').click()

    const saved = page.waitForEvent('download')
    await startButton(page).click()
    await expect(finishButton(page)).toBeVisible()
    expect((await saved).suggestedFilename()).toMatch(/\.zip$/)
    await expect(page.getByText('Playlist added to your library')).toHaveCount(0)
  })
})

test.describe('downloads page', () => {
  test('lists past jobs and filters them @mobile', async ({ page }) => {
    await page.goto('/downloads')
    await expect(page.getByRole('heading', { name: 'Downloads', level: 1 })).toBeVisible()
    await expect(jobRows(page)).toHaveCount(world.seed.jobs.length)
    await expect(jobRow(page, 'Starlight Diary')).toContainText('Error')
    await expect(jobRow(page, 'Starlight Diary')).toContainText('HTTP Error 403: Forbidden')
    await expect(jobRow(page, 'Road Trip Anthems 2024')).toContainText('Interrupted')
    await expect(jobRow(page, 'Road Trip Anthems 2024')).toContainText('Playlist · 4')
    await expect(jobRow(page, 'A Slow Morning in Lisbon')).toContainText('Cancelled')
    await expect(jobRow(page, 'Satellite Heart')).toContainText('Done')

    await expect(filter(page, /^All/)).toHaveAttribute('aria-selected', 'true')
    await filter(page, /^Failed/).click()
    await expect(filter(page, /^Failed/)).toHaveAttribute('aria-selected', 'true')
    await expect(jobRows(page)).toHaveCount(2)
    await expect(jobRow(page, 'Starlight Diary')).toHaveCount(1)
    await expect(jobRow(page, 'Road Trip Anthems 2024')).toHaveCount(1)
    await filter(page, /^Done/).click()
    await expect(jobRows(page)).toHaveCount(1)
    await expect(jobRows(page)).toContainText('Satellite Heart')
    await filter(page, /^Running/).click()
    await expect(jobRows(page)).toHaveCount(0)
    await expect(page.getByText('Nothing is downloading', { exact: true })).toBeVisible()
    await filter(page, /^All/).click()
    await expect(jobRows(page)).toHaveCount(world.seed.jobs.length)
  })

  test('retry a failed job', async ({ page }) => {
    await page.goto('/downloads')
    await jobRow(page, 'Starlight Diary').getByRole('button', { name: 'Retry' }).click()
    await expect(jobRows(page)).toHaveCount(world.seed.jobs.length + 1)
    await expect(jobRow(page, 'Starlight Diary').filter({ hasText: 'Done' })).toHaveCount(1, { timeout: 20_000 })
    // The failed one stays, no longer offered again.
    await expect(jobRow(page, 'Starlight Diary').getByRole('button', { name: 'Retry' })).toHaveCount(0)

    await page.goto('/playlists/liked')
    await expectLiked(page, ['Starlight Diary'])
  })

  test('delete a job', async ({ page }) => {
    await page.goto('/downloads')
    const row = jobRow(page, 'A Slow Morning in Lisbon')
    await row.getByRole('button', { name: 'Delete' }).click()
    await expect(row).toHaveCount(0)
    await expect(jobRows(page)).toHaveCount(world.seed.jobs.length - 1)
    await page.reload()
    await expect(jobRows(page)).toHaveCount(world.seed.jobs.length - 1)
  })

  test('a finished download plays from its row', async ({ page }) => {
    await page.goto('/downloads')
    await jobRow(page, 'Satellite Heart').getByRole('button', { name: 'Play', exact: true }).click()
    await expectNowPlaying(page, 'Satellite Heart')
  })

  test('clear finished removes done and cancelled jobs', async ({ page }) => {
    await page.goto('/downloads')
    await page.getByRole('button', { name: 'Clear finished' }).click()
    await expect(jobRows(page)).toHaveCount(2)
    await expect(jobRow(page, 'Starlight Diary')).toHaveCount(1)
    await expect(jobRow(page, 'Road Trip Anthems 2024')).toHaveCount(1)
    await expect(page.getByRole('button', { name: 'Clear finished' })).toHaveCount(0)
    await page.reload()
    await expect(jobRows(page)).toHaveCount(2)
  })

  test('cancel a running job from the downloads page', async ({ page }) => {
    const slow = await startSlowDownload(page)
    await page.getByRole('complementary', { name: 'Primary navigation' }).getByRole('link', { name: /Downloads$/ }).click()
    await expect(page).toHaveURL(/\/downloads$/)

    const row = jobRow(page, slow.title)
    await expect(row).toContainText('Downloading')
    await filter(page, /^Running/).click()
    await expect(jobRows(page)).toHaveCount(1)
    await row.getByRole('button', { name: 'Cancel' }).click()
    await expect(row).toBeHidden()
    await filter(page, /^All/).click()
    await expect(row).toContainText('Cancelled')
    await expect(row.getByRole('button', { name: 'Retry' })).toBeVisible()
  })
})
