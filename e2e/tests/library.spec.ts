import type { Page } from '@playwright/test'
import {
  catalogRow,
  expect,
  expectAudible,
  expectNowPlaying,
  library,
  liked,
  openFullCatalog,
  test,
  toast,
  trackRow,
} from './fixtures'

const main = (page: Page) => page.getByRole('main')
const tab = (page: Page, name: string) => page.getByRole('tab', { name, exact: true })
const filter = (page: Page) => page.getByRole('textbox', { name: 'Filter' })
const sortSelect = (page: Page) => page.getByRole('combobox', { name: 'Sort' })
const rows = (page: Page) => main(page).getByRole('button', { name: /^Play: / })
const rowTitles = (page: Page) =>
  rows(page).evaluateAll((els) => els.map((e) => (e.getAttribute('aria-label') ?? '').replace(/^Play: /, '')))
/** First line of every card link in the page body: the card's title. */
const cardTitles = (page: Page) =>
  main(page)
    .getByRole('link')
    .evaluateAll((els) => els.map((e) => (e as HTMLElement).innerText.split('\n').filter(Boolean)))
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** A library card: its name is the title (after the private badge) and subtitle. */
const card = (page: Page, title: string) =>
  main(page).getByRole('link', { name: new RegExp(`^(?:Private )?${esc(title)}\\b`) })

const base = { sensitivity: 'base' } as const
const byTitle = [...liked].sort((a, b) => a.title.localeCompare(b.title, undefined, base))
const byArtist = [...liked].sort((a, b) => a.artist.localeCompare(b.artist, undefined, base))
// Seeded in liked order, oldest first.
const byRecent = [...liked].reverse()
// The server sorts with SQLite NOCASE, i.e. ASCII case folding.
const nocase = (a: string, b: string) => (a.toLowerCase() < b.toLowerCase() ? -1 : a.toLowerCase() > b.toLowerCase() ? 1 : 0)
const catalogByTitle = [...library].sort((a, b) => nocase(a.title, b.title))
const catalogByArtist = [...library].sort((a, b) => nocase(a.artist, b.artist) || nocase(a.title, b.title))
const catalogNewest = [...library].reverse()

test.describe('library tabs', () => {
  test('switches between playlists, albums, artists and the catalog @mobile', async ({ page }) => {
    await page.goto('/library')
    await expect(page.getByRole('heading', { name: 'Your library', level: 1 })).toBeVisible()
    await expect(tab(page, 'Playlists')).toHaveAttribute('aria-selected', 'true')
    // Offline copies only exist in the Android app.
    await expect(tab(page, 'Offline')).toHaveCount(0)
    await expect(main(page).getByRole('link', { name: /Liked Songs/ })).toBeVisible()

    await tab(page, 'Albums').click()
    await expect(page).toHaveURL(/\/library\?tab=albums$/)
    await expect(tab(page, 'Albums')).toHaveAttribute('aria-selected', 'true')
    await expect(card(page, 'Noches de Neón')).toContainText('Luna Vega · 3 songs')

    await tab(page, 'Artists').click()
    await expect(page).toHaveURL(/\/library\?tab=artists$/)
    await expect(card(page, 'Glass Harbor')).toContainText('3 songs')

    await tab(page, 'Catalog').click()
    await expect(page).toHaveURL(/\/library\?tab=catalog$/)
    await expect(main(page).getByRole('tablist', { name: 'Sort' })).toBeVisible()
    // No note under the tab: its name says what it holds.
    await expect(main(page).getByText('Everything downloaded on the server')).toHaveCount(0)
    await expect(catalogRow(page, catalogNewest[0].title)).toBeVisible()

    // The tab survives a reload: it lives in the URL.
    await page.reload()
    await expect(tab(page, 'Catalog')).toHaveAttribute('aria-selected', 'true')
  })

  test('the old /catalog, /albums and /playlists pages land on their tab', async ({ page }) => {
    for (const [from, name] of [['/catalog', 'Catalog'], ['/albums', 'Albums'], ['/playlists', 'Playlists']]) {
      await page.goto(from)
      await expect(page).toHaveURL(/\/library(\?tab=\w+)?$/)
      await expect(tab(page, name)).toHaveAttribute('aria-selected', 'true')
    }
  })

  test('filters and sorts my playlists, and remembers the sort', async ({ page }) => {
    await page.goto('/library')
    const mine = ['Late Night Drive', 'Gym Rotation', 'Sunday Chill']
    const myOrder = async () => (await cardTitles(page)).map((l) => l[0]).filter((t) => mine.includes(t))
    // Recent first: the seed touched Late Night Drive last.
    await expect.poll(myOrder).toEqual(['Late Night Drive', 'Gym Rotation', 'Sunday Chill'])

    await sortSelect(page).selectOption({ label: 'Name' })
    await expect.poll(myOrder).toEqual(['Gym Rotation', 'Late Night Drive', 'Sunday Chill'])
    // Playlists have no "most songs" order.
    await expect(sortSelect(page).getByRole('option')).toHaveText(['Recent', 'Name'])

    await filter(page).fill('sunday')
    await expect(card(page, 'Sunday Chill')).toBeVisible()
    await expect(card(page, 'Late Night Drive')).toHaveCount(0)
    await expect(card(page, "Marta's Picks")).toHaveCount(0)
    await expect(main(page).getByRole('link', { name: /Liked Songs/ })).toHaveCount(0)

    // The description is searched too.
    await filter(page).fill('on repeat')
    await expect(card(page, "Marta's Picks")).toBeVisible()
    await expect(card(page, 'Sunday Chill')).toHaveCount(0)

    await page.getByRole('button', { name: 'Clear search' }).click()
    await expect(filter(page)).toHaveValue('')
    await expect(main(page).getByRole('link', { name: /Liked Songs/ })).toBeVisible()
    await expect(card(page, 'Late Night Drive')).toBeVisible()

    await page.reload()
    await expect(sortSelect(page)).toHaveValue('name')
    await expect.poll(myOrder).toEqual(['Gym Rotation', 'Late Night Drive', 'Sunday Chill'])
  })

  test('artists wear the photo from their own page, not an album cover', async ({ page }) => {
    await page.goto('/library?tab=artists')
    const photo = card(page, 'Mila Sato').locator('img')
    await expect(photo).toHaveAttribute('src', /e2e-artist-UC.*=w544-h544/)
    await card(page, 'Mila Sato').click()
    await expect(page.getByRole('main').locator('img').first()).toHaveAttribute('src', /e2e-artist-UC.*=w544-h544/)
  })

  test('the artists tab lists who I have saved and opens their page', async ({ page }) => {
    await page.goto('/library?tab=artists')
    await expect(card(page, 'Velvet Static')).toContainText('1 song')
    await expect(card(page, 'Mila Sato')).toContainText('3 songs')
    // Never liked anything by them: no card.
    await expect(card(page, 'The Blue Lantern Trio')).toHaveCount(0)

    await sortSelect(page).selectOption({ label: 'Name' })
    await expect.poll(async () => (await cardTitles(page)).map((l) => l[0]).slice(0, 2)).toEqual(['Aurora Lane', 'Glass Harbor'])
    await sortSelect(page).selectOption({ label: 'Most songs' })
    await expect.poll(async () => (await cardTitles(page)).map((l) => l[0]).slice(-2).sort()).toEqual(['Solenne', 'Velvet Static'])

    await filter(page).fill('mila')
    await expect.poll(async () => (await cardTitles(page)).map((l) => l[0])).toEqual(['Mila Sato'])
    await card(page, 'Mila Sato').click()
    await expect(page).toHaveURL(/\/artists\/Mila%20Sato$/)
    await expect(page.getByRole('heading', { name: 'Mila Sato', level: 1 })).toBeVisible()
    // Past the fifth, popular songs wait behind "See more".
    await page.getByRole('main').getByRole('button', { name: 'See more' }).click()
    for (const t of liked.filter((x) => x.artist === 'Mila Sato')) await expect(catalogRow(page, t.title)).toBeVisible()
  })

  test('the catalog tab sorts and searches every downloaded track', async ({ page }) => {
    await openFullCatalog(page)
    const sort = page.getByRole('tablist', { name: 'Sort' })
    await expect(sort.getByRole('tab', { name: 'Newest' })).toHaveAttribute('aria-selected', 'true')
    // The catalog sorts with chips, not with the library's select.
    await expect(sortSelect(page)).toHaveCount(0)
    await expect.poll(async () => (await rowTitles(page)).slice(0, 3)).toEqual(catalogNewest.slice(0, 3).map((t) => t.title))

    await sort.getByRole('tab', { name: 'Title A-Z' }).click()
    await expect.poll(async () => (await rowTitles(page)).slice(0, 3)).toEqual(catalogByTitle.slice(0, 3).map((t) => t.title))

    await sort.getByRole('tab', { name: 'Artist A-Z' }).click()
    await expect.poll(async () => (await rowTitles(page)).slice(0, 3)).toEqual(catalogByArtist.slice(0, 3).map((t) => t.title))

    // The choice is still there on the next visit.
    await page.goto('/')
    await openFullCatalog(page)
    await expect(sort.getByRole('tab', { name: 'Artist A-Z' })).toHaveAttribute('aria-selected', 'true')
    await expect.poll(async () => (await rowTitles(page)).slice(0, 3)).toEqual(catalogByArtist.slice(0, 3).map((t) => t.title))

    await filter(page).fill('solenne')
    const solenne = library.filter((t) => t.artist === 'Solenne')
    await expect.poll(() => rowTitles(page)).toEqual(solenne.map((t) => t.title).sort(nocase))

    await filter(page).fill('qwertyuiop')
    await expect(main(page).getByText('Nothing matches "qwertyuiop"')).toBeVisible()
    await expect(rows(page)).toHaveCount(0)
  })
})

test.describe('liked songs', () => {
  test('lists every saved track with a count @mobile', async ({ page }) => {
    await page.goto('/playlists/liked')
    await expect(page.getByRole('heading', { name: 'Liked Songs', level: 1 })).toBeVisible()
    await expect(main(page).getByText(`${liked.length} songs`, { exact: true })).toBeVisible()
    await page.getByRole('tab', { name: 'Title A-Z' }).click()
    for (const t of byTitle.slice(0, 5)) await expect(catalogRow(page, t.title)).toBeVisible()
    // The list is virtualised: the tail renders once scrolled to.
    const last = catalogRow(page, byTitle.at(-1)!.title)
    await page.evaluate(() => window.scrollTo(0, document.body.scrollHeight))
    await expect(last).toBeVisible()
  })

  test('sorts by recent, title and artist, and remembers the choice', async ({ page }) => {
    await page.goto('/playlists/liked')
    await expect(page.getByRole('tab', { name: 'Recent' })).toHaveAttribute('aria-selected', 'true')
    await expect.poll(async () => (await rowTitles(page)).slice(0, 3)).toEqual(byRecent.slice(0, 3).map((t) => t.title))

    await page.getByRole('tab', { name: 'Title A-Z' }).click()
    await expect.poll(async () => (await rowTitles(page)).slice(0, 2)).toEqual(byTitle.slice(0, 2).map((t) => t.title))

    await page.getByRole('tab', { name: 'Artist A-Z' }).click()
    await expect(rows(page).first()).toContainText(byArtist[0].artist)

    await page.reload()
    await expect(page.getByRole('tab', { name: 'Artist A-Z' })).toHaveAttribute('aria-selected', 'true')
    await expect(rows(page).first()).toContainText(byArtist[0].artist)
    expect(await page.evaluate(() => localStorage.getItem('ytdl.liked.sort'))).toBe('artist')
  })

  test('filters by title or artist @mobile', async ({ page }) => {
    await page.goto('/playlists/liked')
    const search = page.getByRole('textbox', { name: 'Search in playlist' })
    await search.fill('mila')
    const mila = liked.filter((t) => t.artist === 'Mila Sato')
    await expect(rows(page)).toHaveCount(mila.length)
    await search.fill('saltwater')
    await expect(rows(page)).toHaveCount(1)
    await expect(catalogRow(page, 'Saltwater Hymn')).toBeVisible()
    await search.fill('qwertyuiop')
    await expect(main(page).getByText('Nothing matches "qwertyuiop"')).toBeVisible()
    await page.getByRole('button', { name: 'Clear search' }).click()
    await expect(search).toHaveValue('')
    await expect(rows(page).first()).toHaveAccessibleName(`Play: ${byRecent[0].title}`)
  })

  test('play starts the list from the top, shuffle plays from it', async ({ page }) => {
    await page.goto('/playlists/liked')
    await page.getByRole('tab', { name: 'Title A-Z' }).click()
    await expect(rows(page).first()).toHaveAccessibleName(`Play: ${byTitle[0].title}`)
    await main(page).getByRole('button', { name: 'Play', exact: true }).click()
    await expectNowPlaying(page, byTitle[0].title)
    await expectAudible(page)

    await main(page).getByRole('button', { name: 'Shuffle', exact: true }).click()
    await expect(page.getByTestId('player-bar').getByText(`1/${liked.length}`)).toBeVisible()
    await expectAudible(page)
  })

  test('a song liked on another device shows up once this one is back in front', async ({ page, request, apiURL }) => {
    await page.clock.install()
    await page.goto('/playlists/liked')
    await expect(main(page).getByText(`${liked.length} songs`, { exact: true })).toBeVisible()
    const other = library.find((t) => !liked.some((l) => l.id === t.id))!
    expect((await request.post(`${apiURL}/api/catalog/tracks/${other.id}/mp3/320/own`)).ok()).toBe(true)
    await page.clock.fastForward(31_000)
    await page.evaluate(() => window.dispatchEvent(new Event('focus')))
    await expect(main(page).getByText(`${liked.length + 1} songs`, { exact: true })).toBeVisible()
    await expect(catalogRow(page, other.title)).toBeVisible()
  })

  test('clicking a row plays that track', async ({ page }) => {
    await page.goto('/playlists/liked')
    await catalogRow(page, 'Night Runner').click()
    await expectNowPlaying(page, 'Night Runner')
    await expectAudible(page)
  })

  test('♥ on a row takes the track out of Liked Songs', async ({ page }) => {
    await page.goto('/playlists/liked')
    const row = trackRow(page, 'Saltwater Hymn')
    await row.getByRole('button', { name: 'Remove from Liked Songs' }).click()
    await expect(toast(page, 'Removed from Liked Songs')).toBeVisible()
    await expect(row).toHaveCount(0)
    await expect(main(page).getByText(`${liked.length - 1} songs`, { exact: true })).toBeVisible()

    await page.reload()
    await expect(main(page).getByText(`${liked.length - 1} songs`, { exact: true })).toBeVisible()
    await expect(catalogRow(page, 'Saltwater Hymn')).toHaveCount(0)
  })
})

test.describe('catalog ♥', () => {
  test('♥ saves a catalog track to Liked Songs without re-downloading', async ({ page }) => {
    const downloads: string[] = []
    page.on('request', (r) => {
      if (r.method() === 'POST' && /\/api\/(download|jobs|capture)/.test(r.url())) downloads.push(r.url())
    })
    await openFullCatalog(page)
    await filter(page).fill('Weathervane')
    const like = trackRow(page, 'Weathervane').getByRole('button', { name: /Liked Songs$/ })
    await expect(like).toHaveAccessibleName('Save to Liked Songs')
    await expect(like).toHaveAttribute('aria-pressed', 'false')
    await like.click()
    await expect(toast(page, 'Saved to Liked Songs')).toBeVisible()
    await expect(like).toHaveAccessibleName('Remove from Liked Songs')
    await expect(like).toHaveAttribute('aria-pressed', 'true')

    await page.goto('/playlists/liked')
    await expect(main(page).getByText(`${liked.length + 1} songs`, { exact: true })).toBeVisible()
    await expect(catalogRow(page, 'Weathervane')).toBeVisible()
    expect(downloads).toEqual([])
  })

  test('♥ removes a liked track from Liked Songs @mobile', async ({ page }) => {
    await openFullCatalog(page)
    await filter(page).fill('Paper Lanterns')
    const row = trackRow(page, 'Paper Lanterns')
    await row.getByRole('button', { name: 'Remove from Liked Songs' }).click()
    await expect(toast(page, 'Removed from Liked Songs')).toBeVisible()
    // Phones only show the ♥ on liked tracks; desktop keeps an empty one for hover.
    await expect(row.getByRole('button', { name: 'Remove from Liked Songs' })).toHaveCount(0)

    await page.goto('/playlists/liked')
    await expect(main(page).getByText(`${liked.length - 1} songs`, { exact: true })).toBeVisible()
    await expect(catalogRow(page, 'Paper Lanterns')).toHaveCount(0)
  })
})
