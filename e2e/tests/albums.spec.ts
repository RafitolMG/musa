import type { Page } from '@playwright/test'
import {
  catalogRow,
  expect,
  expectAudible,
  expectNowPlaying,
  liked,
  openTrackMenu,
  playerBar,
  test,
  toast,
  trackMenu,
  trackRow,
  world,
} from './fixtures'

const albumTracks = (title: string) => world.tracks.filter((t) => t.album === title)
const albumId = (title: string) => world.albums.find((a) => a.title === title)!.id
const main = (page: Page) => page.getByRole('main')
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** An album card in Library › Albums: named "<title> <artist> · <n> songs". */
const albumCard = (page: Page, title: string) => main(page).getByRole('link', { name: new RegExp(`^${esc(title)} `) })
const cardTitles = (page: Page) =>
  main(page)
    .getByRole('link')
    .evaluateAll((els) => els.map((e) => (e as HTMLElement).innerText.split('\n').filter(Boolean)[0]))
const filter = (page: Page) => page.getByRole('textbox', { name: 'Filter' })
const sortSelect = (page: Page) => page.getByRole('combobox', { name: 'Sort' })
/** One item of an entity header's kicker or meta line ("Album", "2023", "5 of 7"…), after its "·" separator. */
const meta = (page: Page, text: string) => main(page).getByText(new RegExp(`^(?:·\\s*)?${esc(text)}$`))
const previewRow = (page: Page, title: string) =>
  main(page).getByRole('button', { name: `Listen without downloading: ${title}`, exact: true })
/** What is playing and what comes after it. */
const queueTitles = (page: Page) => page.getByTestId('play-queue').locator('.track-title').allInnerTexts()

// Library › Albums groups liked tracks by album. Liked songs were seeded oldest first.
const likedAlbums = [...new Set(liked.flatMap((t) => (t.album ? [t.album] : [])))]
const likedOn = (album: string) => liked.filter((t) => t.album === album)
const lastLiked = (album: string) => Math.max(...likedOn(album).map((t) => liked.indexOf(t)))
const albumsByRecent = [...likedAlbums].sort((a, b) => lastLiked(b) - lastLiked(a))
const albumsByName = [...likedAlbums].sort((a, b) => a.localeCompare(b, undefined, { sensitivity: 'base' }))

async function openLibraryAlbums(page: Page) {
  await page.goto('/library?tab=albums')
  await expect(page.getByRole('tab', { name: 'Albums' })).toHaveAttribute('aria-selected', 'true')
}

test.describe('Library › Albums', () => {
  test('my albums are grouped from my library, fullest first', async ({ page }) => {
    await openLibraryAlbums(page)
    await sortSelect(page).selectOption({ label: 'Most songs' })
    const noches = likedOn('Noches de Neón')
    await expect(albumCard(page, 'Noches de Neón')).toContainText(`Luna Vega · ${noches.length} songs`)
    await expect(albumCard(page, 'Feedback Season')).toContainText('Velvet Static · 1 song')
    // A non-library album never shows up here.
    await expect(albumCard(page, 'Smoke & Brass')).toHaveCount(0)
    const singles = likedAlbums.filter((a) => likedOn(a).length === 1).sort()
    await expect.poll(async () => (await cardTitles(page)).slice(-singles.length).sort()).toEqual(singles)

    await main(page).getByRole('button', { name: 'Play: Noches de Neón', exact: true }).click()
    // The album's tracks lead the queue (endless radio tops it up behind them).
    const fromNoches = new RegExp(`^(?:${noches.map((t) => esc(t.title)).join('|')})$`)
    await expect(playerBar(page).title).toHaveText(fromNoches)
    await expect(playerBar(page).root.getByText(/^1\/\d+$/)).toBeVisible()
    await expectAudible(page)
    const first = await playerBar(page).title.innerText()
    await playerBar(page).next.click()
    await expect(playerBar(page).title).not.toHaveText(first)
    await expect(playerBar(page).title).toHaveText(fromNoches)
  })

  test('sorts by recent or name and filters by title or artist', async ({ page }) => {
    await openLibraryAlbums(page)
    await expect(sortSelect(page)).toHaveValue('recent')
    await expect.poll(() => cardTitles(page)).toEqual(albumsByRecent)
    await sortSelect(page).selectOption({ label: 'Name' })
    await expect.poll(() => cardTitles(page)).toEqual(albumsByName)

    await filter(page).fill('glass')
    await expect.poll(() => cardTitles(page)).toEqual(['Low Tide Letters'])
    // Accents don't matter: "neon" finds Noches de Neón and Neon Drive 84's album.
    await filter(page).fill('neon')
    await expect.poll(() => cardTitles(page)).toEqual(['Midnight Interstate', 'Noches de Neón'])
  })

  // LibraryPage's Albums/Artists/Playlists tabs render an empty grid when the filter matches nothing.
  test('filtering my albums down to nothing says so', async ({ page }) => {
    await openLibraryAlbums(page)
    await filter(page).fill('qwertyuiop')
    await expect(main(page).getByText('Nothing matches "qwertyuiop"')).toBeVisible()
  })
})

test.describe('album page', () => {
  test('a library album shows its full tracklist and what is missing @mobile', async ({ page, isMobile }) => {
    const tracks = albumTracks('Noches de Neón')
    const inCatalog = tracks.filter((t) => t.in_library)
    const missing = tracks.filter((t) => !t.in_library)

    await openLibraryAlbums(page)
    await albumCard(page, 'Noches de Neón').click()
    await expect(page).toHaveURL(/\/albums\/find\?title=Noches\+de\+Ne%C3%B3n&artist=Luna\+Vega$/)
    await expect(page.getByRole('heading', { name: 'Noches de Neón', level: 1 })).toBeVisible()
    await expect(meta(page, 'Album')).toBeVisible()
    await expect(main(page).getByRole('link', { name: 'Luna Vega', exact: true })).toBeVisible()
    await expect(meta(page, '2023')).toBeVisible()
    await expect(meta(page, `${inCatalog.length} of ${tracks.length}`)).toBeVisible()
    await expect(meta(page, `${missing.length} not downloaded`)).toBeVisible()
    await expect(main(page).getByText('Looking for the missing songs…')).toBeHidden()

    // Downloaded tracks play; ♥ marks the ones I saved. The rest can only be previewed or fetched.
    for (const t of inCatalog) {
      await expect(catalogRow(page, t.title)).toBeVisible()
      await expect(trackRow(page, t.title).getByRole('button', { name: 'Remove from Liked Songs' })).toHaveCount(
        liked.includes(t) ? 1 : 0,
      )
    }
    for (const t of missing) {
      await expect(previewRow(page, t.title)).toBeVisible()
      await expect(catalogRow(page, t.title)).toHaveCount(0)
    }
    await expect(main(page).getByRole('button', { name: 'Download to library' })).toHaveCount(missing.length)

    // The whole album, the songs not downloaded as previews.
    await main(page).getByRole('button', { name: 'Play', exact: true }).click()
    await expectNowPlaying(page, tracks[0].title)
    if (!isMobile) await expect(playerBar(page).root.getByText(`1/${tracks.length}`)).toBeVisible()

    await main(page).getByRole('button', { name: `Download missing (${missing.length})` }).click()
    await expect(toast(page, `${missing.length} queued`)).toBeVisible()
    await expect(main(page).getByRole('button', { name: 'All downloaded' })).toBeVisible({ timeout: 20_000 })
    // Once downloaded they become ordinary rows.
    for (const t of missing) await expect(catalogRow(page, t.title)).toBeVisible()
    await expect(meta(page, `${tracks.length} of ${tracks.length}`)).toBeVisible()

    await page.getByRole('button', { name: 'Back' }).click()
    await expect(page).toHaveURL(/\/library\?tab=albums$/)
    await expect(albumCard(page, 'Noches de Neón')).toBeVisible()
  })

  test('Go to artist from a track menu, then one of their albums from YouTube Music @mobile', async ({ page }) => {
    const tracks = albumTracks('Midnight Interstate')
    const inCatalog = tracks.filter((t) => t.in_library)
    const mine = liked.filter((t) => t.artist === 'Neon Drive 84')

    await page.goto('/playlists/liked')
    await openTrackMenu(trackRow(page, 'Night Runner'))
    await trackMenu(page).getByRole('menuitem', { name: 'Go to artist · Neon Drive 84' }).click()
    await expect(page).toHaveURL(/\/artists\/Neon%20Drive%2084$/)
    await expect(page.getByRole('heading', { name: 'Neon Drive 84', level: 1 })).toBeVisible()
    await expect(meta(page, 'Artist')).toBeVisible()
    const catalogByThem = world.tracks.filter((t) => t.artist === 'Neon Drive 84' && t.in_library)
    await expect(meta(page, `${catalogByThem.length} songs`)).toBeVisible()
    await expect(meta(page, `${mine.length} liked`)).toBeVisible()
    for (const t of catalogByThem) await expect(catalogRow(page, t.title)).toBeVisible()
    // Their most played songs on YouTube Music, downloaded or not.
    await expect(main(page).getByRole('heading', { name: 'Popular' })).toBeVisible()
    await expect(previewRow(page, 'Last Exit')).toBeVisible()

    await main(page).getByRole('link', { name: /^Midnight Interstate/ }).click()
    await expect(page).toHaveURL(new RegExp(`/albums/${albumId('Midnight Interstate')}$`))
    await expect(page.getByRole('heading', { name: 'Midnight Interstate', level: 1 })).toBeVisible()
    await expect(meta(page, `${inCatalog.length} of ${tracks.length}`)).toBeVisible()
    for (const t of inCatalog) await expect(catalogRow(page, t.title)).toBeVisible()
    await expect(main(page).getByRole('button', { name: 'Download to library' })).toHaveCount(tracks.length - inCatalog.length)

    await main(page).getByRole('button', { name: 'Play', exact: true }).click()
    await expectNowPlaying(page, tracks[0].title)
    await expectAudible(page)
  })

  test('a song of the album plays the rest of it on, downloaded or not', async ({ page }) => {
    // Just the album: near the tail the player would top it up.
    await page.route('**/api/queue/next', (r) => r.fulfill({ json: { items: [], external: [] } }))
    const tracks = albumTracks('Midnight Interstate')
    const preview = tracks.findIndex((t, i) => !t.in_library && i < tracks.length - 1)
    const song = tracks.findIndex((t, i) => t.in_library && i < preview)
    expect(preview, 'a song still to download with another after it').toBeGreaterThan(0)
    await page.goto(`/albums/${albumId('Midnight Interstate')}`)

    await catalogRow(page, tracks[song].title).click()
    await expectNowPlaying(page, tracks[song].title)
    await expectAudible(page)
    await playerBar(page).queueButton.click()
    await expect.poll(() => queueTitles(page)).toEqual(tracks.slice(song).map((t) => t.title))

    await previewRow(page, tracks[preview].title).click()
    await expectNowPlaying(page, tracks[preview].title)
    await expect.poll(() => queueTitles(page)).toEqual(tracks.slice(preview).map((t) => t.title))
    await playerBar(page).next.click()
    await expectNowPlaying(page, tracks[preview + 1].title)
    await expectAudible(page)
  })

  test('download a whole album I have nothing of', async ({ page }) => {
    const tracks = albumTracks('Smoke & Brass')
    await page.goto(`/albums/${albumId('Smoke & Brass')}`)
    await expect(page.getByRole('heading', { name: 'Smoke & Brass', level: 1 })).toBeVisible()
    await expect(meta(page, `0 of ${tracks.length}`)).toBeVisible()
    for (const t of tracks) await expect(previewRow(page, t.title)).toBeVisible()
    await expect(main(page).getByRole('button', { name: /^Play: / })).toHaveCount(0)

    await main(page).getByRole('button', { name: `Download all (${tracks.length})` }).click()
    await expect(toast(page, `${tracks.length} queued`)).toBeVisible()
    await expect(main(page).getByRole('button', { name: 'All downloaded' })).toBeVisible({ timeout: 20_000 })
    for (const t of tracks) await expect(catalogRow(page, t.title)).toBeVisible()

    // And they are in my library now.
    await openLibraryAlbums(page)
    await expect(albumCard(page, 'Smoke & Brass')).toContainText(`The Blue Lantern Trio · ${tracks.length} songs`)
  })

  test('a download-all over the rate limit waits it out and gets every song', async ({ page }) => {
    const tracks = albumTracks('Smoke & Brass')
    // The server lets two through, then asks to wait a second.
    let calls = 0
    await page.route('**/api/download', async (route) => {
      if (++calls === 3) {
        await route.fulfill({
          status: 429,
          headers: { 'Retry-After': '1' },
          contentType: 'application/json',
          body: JSON.stringify({ detail: 'too many requests — slow down a moment' }),
        })
      } else await route.continue()
    })
    await page.goto(`/albums/${albumId('Smoke & Brass')}`)
    await main(page).getByRole('button', { name: `Download all (${tracks.length})` }).click()
    await expect(toast(page, `${tracks.length} queued`)).toBeVisible()
    await expect(main(page).getByRole('button', { name: 'All downloaded' })).toBeVisible({ timeout: 30_000 })
    for (const t of tracks) await expect(catalogRow(page, t.title)).toBeVisible()
    await expect(main(page).getByText(/429|too many/i)).toHaveCount(0)
  })

  // AlbumPage.tsx keeps a "Play" button that does nothing when no track is downloaded.
  test('an album with nothing downloaded previews it instead of a dead Play button', async ({ page }) => {
    const tracks = albumTracks('Smoke & Brass')
    await page.goto(`/albums/${albumId('Smoke & Brass')}`)
    await expect(page.getByRole('heading', { name: 'Smoke & Brass', level: 1 })).toBeVisible()
    await expect(main(page).getByRole('button', { name: 'Play', exact: true })).toHaveCount(0)
    await main(page).getByRole('button', { name: 'Listen without downloading', exact: true }).click()
    await expectNowPlaying(page, tracks[0].title)
  })
})
