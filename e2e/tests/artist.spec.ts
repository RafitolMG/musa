import type { Page } from '@playwright/test'
import { expect, expectAudible, expectNowPlaying, library, playerBar, test, world, type Track } from './fixtures'

const main = (page: Page) => page.getByRole('main')
const section = (page: Page, title: string) =>
  main(page).locator('section').filter({ has: page.getByRole('heading', { name: title, exact: true }) })
const titles = (scope: ReturnType<typeof section>) => scope.locator('.track-title').allInnerTexts()
const queueTitles = (page: Page) => page.getByTestId('play-queue').locator('.track-title').allInnerTexts()
/** Downloaded songs play, the others play as previews. */
const rowButton = (page: Page, t: Track) =>
  main(page).getByRole('button', { name: `${t.in_library ? 'Play' : 'Listen without downloading'}: ${t.title}`, exact: true })

/** The artist's "Songs" list in the fake YouTube Music (server/world.py
 *  artist_songs): their 7 longest songs, longest first. */
const popular = (artist: string) =>
  world.tracks
    .filter((t) => t.artist === artist)
    .sort((a, b) => b.duration - a.duration)
    .slice(0, 7)
const restOfCatalog = (artist: string) => {
  const top = new Set(popular(artist).map((t) => t.id))
  return library.filter((t) => t.artist === artist && !top.has(t.id)).map((t) => t.title)
}

test('an artist shows their popular songs, the rest of the catalog and their discography @mobile', async ({ page }) => {
  const top = popular('Glass Harbor')
  await page.goto('/artists/Glass%20Harbor')
  await expect(page.getByRole('heading', { name: 'Glass Harbor', level: 1 })).toBeVisible()

  const pop = section(page, 'Popular')
  await expect.poll(() => titles(pop)).toEqual(top.slice(0, 5).map((t) => t.title))
  await pop.getByRole('button', { name: 'See more' }).click()
  await expect.poll(() => titles(pop)).toEqual(top.map((t) => t.title))
  for (const t of top) await expect(rowButton(page, t)).toBeVisible()

  await expect.poll(async () => (await titles(section(page, 'In the catalog'))).sort()).toEqual(restOfCatalog('Glass Harbor').sort())

  const disc = section(page, 'Discography')
  await expect(disc.getByRole('link', { name: /^Low Tide Letters/ })).toBeVisible()
  await disc.getByRole('tab', { name: 'Singles and EPs' }).click()
  await expect(disc.getByRole('link', { name: /^Northern Static/ })).toBeVisible()
  await disc.getByRole('link', { name: /^Northern Static/ }).click()
  await expect(page).toHaveURL(/\/albums\/MPREb_s[\w-]+$/)
  await expect(page.getByRole('heading', { name: 'Northern Static', level: 1 })).toBeVisible()
})

test('"See all" brings the whole discography, and only when asked @mobile', async ({ page }) => {
  // The fake page shows one release of each kind (server/fakes.py RELEASE_SHELF).
  const singles = world.tracks.filter((t) => t.artist === 'Glass Harbor' && !t.album)
  let asked = 0
  page.on('request', (r) => {
    if (r.url().includes('/api/artists/discography')) asked++
  })
  await page.goto('/artists/Glass%20Harbor')
  const disc = section(page, 'Discography')
  await expect(disc.getByRole('link', { name: /^Low Tide Letters/ })).toBeVisible()
  // Their one album is all there is.
  await expect(disc.getByRole('button', { name: 'See all' })).toHaveCount(0)

  await disc.getByRole('tab', { name: 'Singles and EPs' }).click()
  await expect(disc.getByRole('link')).toHaveCount(1)
  expect(asked).toBe(0)
  await disc.getByRole('button', { name: 'See all' }).click()
  for (const t of singles) await expect(disc.getByRole('link', { name: new RegExp(`^${t.title.replace(/[()]/g, '\\$&')}`) })).toBeVisible()
  await expect(disc.getByRole('link')).toHaveCount(singles.length)
  expect(asked).toBe(1)

  await disc.getByRole('button', { name: 'Show less' }).click()
  await expect(disc.getByRole('link')).toHaveCount(1)
})

test('a related artist opens on their own page @mobile', async ({ page }) => {
  await page.goto('/artists/Glass%20Harbor')
  await section(page, 'Fans also like').getByRole('link', { name: 'Neon Drive 84' }).click()
  await expect(page).toHaveURL(/\/artists\/Neon%20Drive%2084\?id=UCneondrive84$/)
  await expect(page.getByRole('heading', { name: 'Neon Drive 84', level: 1 })).toBeVisible()
  await expect(rowButton(page, popular('Neon Drive 84')[0])).toBeVisible()
})

test.describe('playing an artist', () => {
  test('Play queues the popular songs, previews included, then the rest of the catalog', async ({ page }) => {
    // Just the page's own queue: near the tail the player tops it up.
    await page.route('**/api/queue/next', (r) => r.fulfill({ json: { items: [], external: [] } }))
    const top = popular('Glass Harbor')
    await page.goto('/artists/Glass%20Harbor')
    await main(page).getByRole('button', { name: 'Play', exact: true }).click()
    await expectNowPlaying(page, top[0].title)
    await expectAudible(page)

    await playerBar(page).queueButton.click()
    await expect.poll(async () => (await queueTitles(page)).slice(0, top.length)).toEqual(top.map((t) => t.title))
    await expect.poll(async () => (await queueTitles(page)).slice(top.length).sort()).toEqual(restOfCatalog('Glass Harbor').sort())
  })

  test('a popular song not downloaded plays on through the artist', async ({ page }) => {
    await page.route('**/api/queue/next', (r) => r.fulfill({ json: { items: [], external: [] } }))
    const top = popular('Glass Harbor')
    const at = top.findIndex((t, i) => i < 5 && !t.in_library && i > 0)
    await page.goto('/artists/Glass%20Harbor')
    await rowButton(page, top[at]).click()
    await expectNowPlaying(page, top[at].title)
    await playerBar(page).next.click()
    await expectNowPlaying(page, top[at + 1].title)
    await expectAudible(page)
  })

  test('when the artist runs out it goes on with more of theirs before the radio', async ({ page }) => {
    // YouTube Music didn't answer when the page loaded: it has the catalog only.
    await page.route('**/api/artists/page**', async (route) => {
      const res = await route.fetch()
      const body = await res.json()
      const catalog = [...body.top.flatMap((s: { db: unknown }) => (s.db ? [s.db] : [])), ...body.catalog]
      await route.fulfill({ response: res, json: { ...body, ytm: 'failed', top: [], albums: [], singles: [], related: [], catalog } })
    })
    const mine = library.filter((t) => t.artist === 'Luna Vega')
    const more = popular('Luna Vega').filter((t) => !t.in_library)

    await page.goto('/artists/Luna%20Vega')
    await expect(main(page).getByText("YouTube Music isn't answering: showing the catalog only.")).toBeVisible()
    const asks: { artist?: string; reasons: string[] }[] = []
    page.on('response', async (res) => {
      if (!res.url().endsWith('/api/queue/next')) return
      const body = await res.json()
      asks.push({ artist: res.request().postDataJSON().artist, reasons: body.items.map((i: { reason: string }) => i.reason) })
    })
    await main(page).getByRole('button', { name: 'Play', exact: true }).click()
    await expectAudible(page)
    await playerBar(page).queueButton.click()
    await expect.poll(async () => (await queueTitles(page)).length).toBe(mine.length)

    // A few songs from the end, the player asks for what follows: their songs
    // on YouTube Music, right after the catalog ones.
    const bar = playerBar(page)
    for (let i = 0; i < mine.length - 3; i++) await bar.next.click()
    await expect.poll(() => asks.length).toBe(1)
    expect(asks[0].artist).toBe('Luna Vega')
    await expect.poll(async () => (await queueTitles(page)).length).toBe(3 + more.length)
    const upcoming = await queueTitles(page)
    const last = Math.max(...mine.map((t) => upcoming.indexOf(t.title)))
    expect(upcoming.slice(last + 1)).toEqual(more.map((t) => t.title))

    // With nothing of theirs left, the radio goes on.
    for (let i = 0; i < more.length; i++) await bar.next.click()
    await expect.poll(() => asks.length).toBe(2)
    expect(asks[1].artist).toBe('Luna Vega')
    expect(asks[1].reasons.length).toBeGreaterThan(0)
    expect(asks[1].reasons).not.toContain('artist')

    await page.getByTestId('play-queue').getByRole('button').filter({ hasText: more[0].title }).click()
    await expectNowPlaying(page, more[0].title)
    await expectAudible(page)
  })
})
