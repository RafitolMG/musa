import type { APIRequestContext, Page } from '@playwright/test'
import {
  byId,
  catalogRow,
  expect,
  expectAudible,
  expectNowPlaying,
  library,
  openFullCatalog,
  nowPlaying,
  openTrackMenu,
  playerBar,
  test,
  trackMenu,
  trackRow,
  world,
} from './fixtures'

type Mix = { id: string; title: string; subtitle: string; tracks: { title: string }[]; external: { title: string }[] }

const main = (page: Page) => page.getByRole('main')

/** A titled block of a page (a home shelf, the "To discover" list…). The
 *  <section>s carry no accessible name, so find them by their heading. */
const section = (page: Page, heading: string) =>
  page.locator('section').filter({ has: page.getByRole('heading', { name: heading, exact: true }) })

const MIXES = 'Your daily mixes'
const SUGGESTIONS = 'Suggested for you'

// The lineup the home page asks for: stable within a day, so the API and the
// page agree on it.
async function dailyMixes(request: APIRequestContext, apiURL: string): Promise<Mix[]> {
  const res = await request.get(`${apiURL}/api/catalog/daily-mixes?count=6&size=40`)
  expect(res.ok()).toBeTruthy()
  return (await res.json()).mixes
}

async function firstSuggestion(request: APIRequestContext, apiURL: string): Promise<string> {
  const res = await request.get(`${apiURL}/api/catalog/suggestions?limit=18`)
  expect(res.ok()).toBeTruthy()
  return (await res.json()).external[0].title
}

/** What is playing and what comes after it. */
const queueTitles = (page: Page) => page.getByTestId('play-queue').locator('.track-title').allInnerTexts()
/** A song not downloaded yet: its row previews it. */
const previewButton = (page: Page, title: string) =>
  main(page).getByRole('button', { name: `Listen without downloading: ${title}`, exact: true })

const byTitle = [...library].sort((a, b) => a.title.localeCompare(b.title, undefined, { sensitivity: 'base' }))
const rowButtons = (page: Page) => main(page).getByRole('button', { name: /^Play: / })
const libraryTitles = new Set(library.map((t) => t.title))

test.describe('home', () => {
  test('greets the user and lays out every shelf @mobile', async ({ page }) => {
    await page.goto('/')
    await expect(page.getByRole('heading', { level: 1 })).toHaveText(/^Good (morning|afternoon|evening), dev$/)

    // Quick tiles: Liked Songs and my playlists.
    for (const name of ['Liked Songs', 'Late Night Drive', 'Gym Rotation', 'Sunday Chill']) {
      await expect(main(page).getByRole('button', { name, exact: true })).toBeVisible()
    }

    // Most recent play first.
    await expect(section(page, 'Recently played').getByRole('button', { name: /^Chrome Horizon/ })).toBeVisible()
    await expect(section(page, MIXES).getByRole('link').first()).toBeVisible()
    await expect(section(page, 'Your artists').getByRole('link').first()).toContainText('Neon Drive 84')
    await expect(section(page, 'Your top this month').getByRole('button', { name: /^Chrome Horizon/ })).toBeVisible()
    await expect(section(page, SUGGESTIONS).getByRole('button', { name: 'Download to library' }).first()).toBeVisible()
    await expect(section(page, 'Your genres').getByRole('link', { name: /lo-fi/i })).toBeVisible()
    // The crew's latest downloads, with who added them.
    await expect(trackRow(page, 'Supernova Summer')).toContainText('marta added')
  })

  test('a quick tile opens its playlist', async ({ page }) => {
    await page.goto('/')
    await main(page).getByRole('button', { name: 'Late Night Drive', exact: true }).click()
    await expect(page).toHaveURL(/\/playlists\/pl-late_night$/)
    await expect(page.getByRole('heading', { name: 'Late Night Drive', level: 1 })).toBeVisible()
  })

  test('the top of the month links to the full stats', async ({ page }) => {
    await page.goto('/')
    await section(page, 'Your top this month').getByRole('link', { name: 'Your top this month' }).click()
    await expect(page).toHaveURL(/\/stats$/)
    await expect(page.getByRole('heading', { name: 'Stats', level: 1 })).toBeVisible()
  })
})

test.describe('artwork', () => {
  // Real thumbnails come square, 16:9, 4:3 or even portrait; a shelf card must
  // not take its artwork's own size.
  const SIZES = [[120, 120], [52, 52], [640, 360], [110, 230], [480, 360], [1280, 720]]

  test('shelf cards keep one size and square covers whatever the artwork @mobile', async ({ page }) => {
    let n = 0
    await page.route(
      (url) => /\.(jpe?g|png|webp)$|ytimg|googleusercontent/.test(url.href),
      (route) => {
        const [w, h] = SIZES[n++ % SIZES.length]
        return route.fulfill({
          contentType: 'image/svg+xml',
          body: `<svg xmlns="http://www.w3.org/2000/svg" width="${w}" height="${h}"><rect width="100%" height="100%" fill="#b537f2"/></svg>`,
        })
      },
    )
    await page.goto('/')
    await expect(section(page, SUGGESTIONS).locator('.cover img').first()).toBeVisible()
    await page.waitForLoadState('networkidle')

    const shelves = await page.locator('.shelf').evaluateAll((els) =>
      els.map((el) => [...el.children].map((c) => Math.round(c.getBoundingClientRect().width))),
    )
    expect(shelves.length).toBeGreaterThan(0)
    for (const widths of shelves) expect(new Set(widths).size, `item widths ${widths.join(',')}`).toBe(1)

    const covers = await page.locator('main .cover:not(.aspect-video)').evaluateAll((els) =>
      els.map((el) => el.getBoundingClientRect()).filter((r) => r.width > 0).map((r) => Math.abs(r.width - r.height)),
    )
    expect(covers.length).toBeGreaterThan(0)
    for (const diff of covers) expect(diff).toBeLessThan(1.5)
  })
})

test.describe('daily mixes', () => {
  test('a mix opens into a playable tracklist @mobile', async ({ page, request, apiURL }) => {
    const mix = (await dailyMixes(request, apiURL)).find((m) => m.tracks.length > 0)!
    await page.goto('/')
    await section(page, MIXES).getByRole('link', { name: mix.title }).click()
    await expect(page).toHaveURL(`/mixes/${encodeURIComponent(mix.id)}`)
    await expect(page.getByRole('heading', { name: mix.title, level: 1 })).toBeVisible()
    await expect(catalogRow(page, mix.tracks[0].title)).toBeVisible()

    await main(page).getByRole('button', { name: 'Play', exact: true }).click()
    await expectNowPlaying(page, mix.tracks[0].title)
    await expectAudible(page)

    await page.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(page).toHaveURL(/\/$/)
    await expect(page.getByRole('heading', { name: MIXES })).toBeVisible()
  })

  test('the play badge plays a mix straight from its card @mobile', async ({ page, request, apiURL }) => {
    const mix = (await dailyMixes(request, apiURL)).find((m) => m.tracks.length > 0)!
    await page.goto('/')
    await section(page, MIXES).getByRole('button', { name: `Play: ${mix.title}`, exact: true }).click()
    await expect(playerBar(page).root).toBeVisible()
    await expectNowPlaying(page, mix.tracks[0].title)
    await expectAudible(page)
    await expect(page).toHaveURL(/\/$/)
  })

  test('a mix plays its songs, then the ones still on YouTube Music', async ({ page, request, apiURL }) => {
    const mix = (await dailyMixes(request, apiURL)).find((m) => m.tracks.length > 0 && m.external.length > 0)
    expect(mix, 'a mix with songs here and songs to discover').toBeTruthy()
    await page.goto(`/mixes/${encodeURIComponent(mix!.id)}`)
    await main(page).getByRole('button', { name: 'Play', exact: true }).click()
    await expectNowPlaying(page, mix!.tracks[0].title)
    await playerBar(page).queueButton.click()
    const rows = page.getByTestId('play-queue').getByRole('listitem')
    await expect(rows).toHaveCount(mix!.tracks.length + mix!.external.length)
    await expect(rows.last()).toContainText(mix!.external.at(-1)!.title)
  })

  test('a song of a mix plays the mix on from it, the ones to discover included', async ({ page, request, apiURL }) => {
    await page.route('**/api/queue/next', (r) => r.fulfill({ json: { items: [], external: [] } }))
    const mix = (await dailyMixes(request, apiURL)).find((m) => m.tracks.length > 1 && m.external.length > 1)
    expect(mix, 'a mix with songs here and songs to discover').toBeTruthy()
    const all = [...mix!.tracks, ...mix!.external].map((x) => x.title)
    await page.goto(`/mixes/${encodeURIComponent(mix!.id)}`)

    await catalogRow(page, all[1]).click()
    await expectNowPlaying(page, all[1])
    await playerBar(page).queueButton.click()
    await expect.poll(() => queueTitles(page)).toEqual(all.slice(1))

    const at = mix!.tracks.length
    await previewButton(page, all[at]).click()
    await expectNowPlaying(page, all[at])
    await expect.poll(() => queueTitles(page)).toEqual(all.slice(at))
  })

  test('re-rolling asks the server for a new set', async ({ page }) => {
    await page.goto('/')
    await expect(section(page, MIXES).getByRole('link').first()).toBeVisible()
    const reroll = page.waitForRequest((r) => /\/api\/catalog\/daily-mixes\?.*refresh=1/.test(r.url()))
    await section(page, MIXES).getByRole('button', { name: 'Another batch' }).click()
    await reroll
    await expect(section(page, MIXES).getByRole('link').first()).toBeVisible()
  })

  test('a mix that no longer exists says so and leads home', async ({ page }) => {
    await page.goto('/mixes/mix-19890101-0')
    await expect(page.getByText('This mix is gone')).toBeVisible()
    await main(page).getByRole('link', { name: 'Back home' }).click()
    await expect(page).toHaveURL(/\/$/)
  })
})

const genre = (name: string) => world.tracks.filter((t) => t.genre === name)
/** One item of an entity header's meta line, after its "·" separator. */
const meta = (page: Page, text: string) => main(page).getByText(new RegExp(`^(?:·\\s*)?${text}$`))
const owned = new Set(world.seed.liked)

test.describe('explore', () => {
  test('Search lists your genres, then the rest and the moods; a genre opens its page @mobile', async ({ page }) => {
    await page.goto('/search')
    // Three liked tracks in each of six genres: those are "yours", best first.
    const yours = section(page, 'Your genres')
    for (const name of [/lo-fi/i, /latin/i, /hip-hop/i]) await expect(yours.getByRole('link', { name })).toBeVisible()
    const more = section(page, 'More genres')
    for (const name of ['Rock', 'Dance & Electronic', 'Jazz']) await expect(more.getByRole('button', { name, exact: true })).toBeVisible()
    await expect(more.getByRole('button', { name: 'Lo-Fi', exact: true })).toHaveCount(0)
    for (const name of ['Chill', 'Workout', 'Party']) await expect(section(page, 'Moods').getByRole('button', { name, exact: true })).toBeVisible()

    await yours.getByRole('link', { name: /lo-fi/i }).click()
    await expect(page).toHaveURL(/\/explore\/lo-fi$/)
    await expect(page.getByRole('heading', { name: 'Lo-Fi', level: 1 })).toBeVisible()
    await expect(meta(page, '3 of your songs')).toBeVisible()
    // Your own tracks of the genre, then what is popular on YouTube Music.
    const mine = genre('lofi').filter((t) => owned.has(t.id))
    for (const t of mine) await expect(section(page, 'From your library').getByRole('button', { name: `Play: ${t.title}`, exact: true })).toBeVisible()
    await expect(section(page, 'Popular right now').getByRole('button', { name: 'Listen without downloading: Paper Moon Beat' })).toBeVisible()

    await section(page, 'From your library').getByRole('button', { name: `Play: ${mine[0].title}`, exact: true }).click()
    await expectNowPlaying(page, mine[0].title)
    await expectAudible(page)

    await page.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(page).toHaveURL(/\/search$/)
  })

  test('a genre with nothing of yours still offers what is popular', async ({ page }) => {
    await page.goto('/explore/jazz')
    await expect(page.getByRole('heading', { name: 'Jazz', level: 1 })).toBeVisible()
    await expect(section(page, 'From your library')).toHaveCount(0)
    // With nothing downloaded the header button previews instead of playing.
    await expect(main(page).getByRole('button', { name: 'Listen without downloading', exact: true })).toBeVisible()

    const row = page.locator('li.track-row').filter({ hasText: 'Blue Lantern Waltz' })
    await row.getByRole('button', { name: 'Download to library' }).click()
    // Once downloaded it plays from the catalog, and the genre is now yours too.
    await expect(section(page, 'Popular right now').getByRole('button', { name: 'Play: Blue Lantern Waltz', exact: true })).toBeVisible({ timeout: 20_000 })
    await expect(section(page, 'From your library').getByRole('button', { name: 'Play: Blue Lantern Waltz', exact: true })).toBeVisible()
    await page.getByRole('link', { name: 'Downloads', exact: true }).click()
    await expect(page.getByTestId('job-row').filter({ hasText: 'Blue Lantern Waltz' })).toBeVisible()
  })

  test('a featured playlist shows what is already here and imports the rest', async ({ page }) => {
    await page.goto('/explore/lo-fi')
    await section(page, 'Featured playlists').getByRole('link', { name: /Lo-Fi Essentials/ }).click()
    await expect(page).toHaveURL(/\/explore\/playlists\/RDCLAK5uy_e2elofi$/)
    await expect(page.getByRole('heading', { name: 'Lo-Fi Essentials', level: 1 })).toBeVisible()
    const tracks = genre('lofi')
    const here = tracks.filter((t) => t.in_library)
    await expect(meta(page, `${here.length} of ${tracks.length}`)).toBeVisible()
    await expect(catalogRow(page, here[0].title)).toBeVisible()
    await expect(main(page).getByRole('button', { name: 'Listen without downloading: Paper Moon Beat' })).toBeVisible()

    await main(page).getByRole('button', { name: 'Import playlist' }).click()
    await expect(page.getByRole('status').filter({ hasText: 'Importing “Lo-Fi Essentials”' })).toBeVisible()
    await page.getByRole('button', { name: 'Downloads', exact: true }).click()
    await expect(page.getByTestId('job-row').filter({ hasText: 'Lo-Fi Essentials' })).toBeVisible()
  })

  test('a genre lists its albums and a mood its playlist shelves', async ({ page }) => {
    await page.goto('/explore/lo-fi')
    await section(page, 'Albums').getByRole('link', { name: /Rainy Window Tapes/ }).click()
    await expect(page.getByRole('heading', { name: 'Rainy Window Tapes', level: 1 })).toBeVisible()

    await page.goto('/explore/workout')
    await expect(page.getByRole('heading', { name: 'Workout', level: 1 })).toBeVisible()
    await expect(section(page, 'From your library')).toHaveCount(0)
    await expect(section(page, 'Gym power').getByRole('link', { name: /Hip-Hop Essentials/ })).toBeVisible()
    await expect(section(page, 'Running').getByRole('link', { name: /Dance & Electronic Essentials/ })).toBeVisible()
  })

  test('a failure reads as one, in the app\'s words', async ({ page }) => {
    await page.route(/\/api\/explore\/playlists\/RDCLAK5uy_broken$/, (route) =>
      route.fulfill({ status: 502, json: { detail: 'youtube music unavailable: boom' } }))
    await page.goto('/explore/playlists/RDCLAK5uy_broken')
    await expect(main(page).getByText("Couldn't load")).toBeVisible()
    await expect(main(page).getByText("YouTube Music isn't answering. Try again in a moment.")).toBeVisible()
    await expect(main(page).getByRole('button', { name: 'Retry' })).toBeVisible()
    await expect(main(page).getByText(/unavailable|boom/)).toHaveCount(0)

    // A malformed id is just not there.
    await page.goto('/explore/playlists/nope')
    await expect(main(page).getByText('Not found')).toBeVisible()

    await page.route('**/api/download-playlist', (route) =>
      route.fulfill({ status: 429, json: { detail: 'too many requests — slow down a moment' } }))
    await page.goto('/explore/playlists/RDCLAK5uy_e2elofi')
    await main(page).getByRole('button', { name: 'Import playlist' }).click()
    await expect(page.getByText('Too many requests. Wait a moment.')).toBeVisible()
  })

  test('a song of a featured playlist or of a genre plays the list on from it, downloaded or not', async ({ page }) => {
    // Just the list: near the tail the player would top it up.
    await page.route('**/api/queue/next', (r) => r.fulfill({ json: { items: [], external: [] } }))
    type Song = { title: string; catalog: unknown }
    const fromHere = (songs: Song[]) => songs.findIndex((x, i) => !x.catalog && i < songs.length - 1)

    const playlist = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/explore/playlists/RDCLAK5uy_e2elofi' && r.ok())
    await page.goto('/explore/playlists/RDCLAK5uy_e2elofi')
    const { tracks } = (await (await playlist).json()) as { tracks: Song[] }
    const at = fromHere(tracks)
    expect(tracks.slice(0, at).some((x) => x.catalog), 'downloaded songs before it').toBe(true)
    await previewButton(page, tracks[at].title).click()
    await expectNowPlaying(page, tracks[at].title)
    await playerBar(page).queueButton.click()
    await expect.poll(() => queueTitles(page)).toEqual(tracks.slice(at).map((x) => x.title))
    await playerBar(page).next.click()
    await expectNowPlaying(page, tracks[at + 1].title)
    await expectAudible(page)

    const genre = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/explore/jazz' && r.ok())
    await page.goto('/explore/jazz')
    const { songs } = (await (await genre).json()) as { songs: Song[] }
    const from = fromHere(songs)
    await previewButton(page, songs[from].title).click()
    await expectNowPlaying(page, songs[from].title)
    await playerBar(page).queueButton.click()
    await expect.poll(() => queueTitles(page)).toEqual(songs.slice(from).map((x) => x.title))
  })

  test('an old genre link lands on Search', async ({ page }) => {
    await page.goto('/categories/lofi')
    await expect(page).toHaveURL(/\/search$/)
  })
})

test.describe('suggestions', () => {
  test('are YouTube Music tracks that are not in the library yet', async ({ page }) => {
    await page.goto('/')
    const shelf = section(page, SUGGESTIONS)
    await expect(shelf.getByText('Close to what you have · not downloaded')).toBeVisible()
    await expect(shelf.getByRole('button', { name: 'Download to library' }).first()).toBeVisible()

    const notDownloaded = world.tracks.filter((t) => !libraryTitles.has(t.title)).map((t) => t.title)
    let shown = 0
    for (const title of notDownloaded) shown += await shelf.getByText(title, { exact: true }).count()
    expect(shown).toBeGreaterThan(0)
    for (const title of libraryTitles) await expect(shelf.getByText(title, { exact: true })).toHaveCount(0)
  })

  test('re-rolling asks for a different set', async ({ page }) => {
    await page.goto('/')
    const shelf = section(page, SUGGESTIONS)
    await expect(shelf.getByRole('button', { name: 'Download to library' }).first()).toBeVisible()
    const again = page.waitForResponse((r) => /\/api\/catalog\/suggestions\?.*refresh=1/.test(r.url()) && r.ok())
    await shelf.getByRole('button', { name: 'Another batch' }).click()
    await again
    await expect(shelf.getByRole('button', { name: 'Download to library' }).first()).toBeVisible()
  })

  test('the download button adds a suggestion to the catalog', async ({ page, request, apiURL }) => {
    const title = await firstSuggestion(request, apiURL)
    expect(libraryTitles).not.toContain(title)
    await page.goto('/')
    const shelf = section(page, SUGGESTIONS)
    await shelf.getByRole('button', { name: 'Download to library' }).first().click()
    // From then on its card is any downloaded song's.
    await expect(shelf.getByRole('button', { name: `Play: ${title}`, exact: true })).toHaveCount(1, { timeout: 20_000 })
    await expect(shelf.getByRole('button', { name: `Download to library: ${title}` })).toHaveCount(0)

    await openFullCatalog(page)
    await page.getByRole('textbox', { name: 'Filter' }).fill(title)
    await expect(catalogRow(page, title)).toBeVisible()
  })

  test('tapping a suggestion previews it without downloading', async ({ page, request, apiURL }) => {
    const title = await firstSuggestion(request, apiURL)
    await page.goto('/')
    const stream = page.waitForResponse((r) => r.url().includes('/api/preview/') && r.status() < 300)
    await section(page, SUGGESTIONS).getByRole('button', { name: new RegExp(`^${title.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')}`) }).click()
    await stream
    await expectNowPlaying(page, title)
    await expectAudible(page)
  })

  test('a suggestion plays the rest of them after it', async ({ page }) => {
    await page.route('**/api/queue/next', (r) => r.fulfill({ json: { items: [], external: [] } }))
    const shown = page.waitForResponse((r) => new URL(r.url()).pathname === '/api/catalog/suggestions' && r.ok())
    await page.goto('/')
    const titles = ((await (await shown).json()) as { external: { title: string }[] }).external.map((x) => x.title)
    expect(titles.length).toBeGreaterThan(2)
    await section(page, SUGGESTIONS).getByRole('button', { name: `Listen without downloading: ${titles[1]}`, exact: true }).click()
    await expectNowPlaying(page, titles[1])
    await playerBar(page).queueButton.click()
    await expect.poll(() => queueTitles(page)).toEqual(titles.slice(1))
    await playerBar(page).next.click()
    await expectNowPlaying(page, titles[2])
  })
})

test.describe('full catalog', () => {
  test('lists every downloaded track and sorts it', async ({ page }) => {
    await openFullCatalog(page)
    await expect(page.getByRole('tab', { name: 'Newest' })).toHaveAttribute('aria-selected', 'true')
    await expect(rowButtons(page).first()).toHaveAccessibleName(`Play: ${library.at(-1)!.title}`)

    await page.getByRole('tab', { name: 'Title A-Z' }).click()
    await expect(rowButtons(page).first()).toHaveAccessibleName(`Play: ${byTitle[0].title}`)
    // The list is virtualised: the last track only mounts once scrolled to.
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
    await expect(catalogRow(page, byTitle.at(-1)!.title)).toBeVisible()
    await page.evaluate(() => window.scrollTo(0, 0))

    await page.getByRole('tab', { name: 'Artist A-Z' }).click()
    await expect(main(page).getByRole('listitem').first()).toContainText('Aurora Lane')

    await page.getByRole('tab', { name: 'Most saved' }).click()
    // Fuego Lento is in four libraries in the seed, more than any other track.
    await expect(rowButtons(page).first()).toHaveAccessibleName('Play: Fuego Lento')
  })

  test('playing a row queues the whole catalog', async ({ page }) => {
    await openFullCatalog(page)
    await page.getByRole('tab', { name: 'Title A-Z' }).click()
    await expect(rowButtons(page).first()).toHaveAccessibleName(`Play: ${byTitle[0].title}`)
    await rowButtons(page).first().click()
    await expectNowPlaying(page, byTitle[0].title)
    await playerBar(page).queueButton.click()
    await expect(page.getByTestId('play-queue').getByRole('listitem')).toHaveCount(library.length)
  })

  test('"Song radio" opens a radio seeded from a track @mobile', async ({ page }) => {
    await openFullCatalog(page)
    await page.getByRole('tab', { name: 'Title A-Z' }).click()
    const seed = byTitle[0]
    await expect(rowButtons(page).first()).toHaveAccessibleName(`Play: ${seed.title}`)
    await openTrackMenu(trackRow(page, seed.title))
    await trackMenu(page).getByRole('menuitem', { name: 'Song radio' }).click()

    await expect(page).toHaveURL(`/radio/${seed.id}`)
    await expect(page.getByRole('heading', { name: seed.title, level: 1 })).toBeVisible()
    await expect(main(page).getByText(`Based on ${byId(seed.id).artist}`)).toBeVisible()
    await expect(rowButtons(page).first()).toBeVisible()
    const first = (await rowButtons(page).first().getAttribute('aria-label'))!.replace(/^Play: /, '')

    await main(page).getByRole('button', { name: 'Play', exact: true }).click()
    await expectNowPlaying(page, first)
    await expectAudible(page)
  })

  test('"Playing from" a radio opens the batch that plays', async ({ page }) => {
    const seed = byTitle[0]
    await page.goto(`/radio/${seed.id}`)
    await expect(rowButtons(page).first()).toBeVisible()
    await main(page).getByRole('button', { name: 'Another batch' }).click()
    await expect(page).toHaveURL(`/radio/${seed.id}?roll=1`)
    await main(page).getByRole('button', { name: 'Play', exact: true }).click()
    await expectAudible(page)

    await page.getByRole('complementary', { name: 'Primary navigation' }).getByRole('link', { name: 'Home', exact: true }).click()
    await expect(page).toHaveURL('/')
    await playerBar(page).open.click()
    await nowPlaying(page).root.getByRole('link', { name: /^Radio: / }).click()
    await expect(page).toHaveURL(`/radio/${seed.id}?roll=1`)
    // Its play button knows it's the one playing.
    await expect(main(page).getByRole('button', { name: 'Pause', exact: true })).toBeVisible()
  })

  test('a radio whose next batch fails keeps the one on screen', async ({ page }) => {
    const seed = byTitle[0]
    await page.goto(`/radio/${seed.id}`)
    await expect(rowButtons(page).first()).toBeVisible()
    const before = await rowButtons(page).count()
    await page.route(/\/api\/catalog\/radio\/.*refresh=1/, (route) =>
      route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ detail: 'bad gateway' }) }),
    )
    await main(page).getByRole('button', { name: 'Another batch' }).click()
    await expect(page.getByText('The server failed. Try again.')).toBeVisible()
    await expect(rowButtons(page)).toHaveCount(before)
    await expect(main(page).getByText("Couldn't load")).toHaveCount(0)
  })
})
