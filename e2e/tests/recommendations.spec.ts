import type { Page, Response } from '@playwright/test'
import { byId, expect, expectAudible, expectNowPlaying, playerBar, playlistRows, seedPlaylist, test, toast } from './fixtures'

type Rec = { video_id: string; title: string; source: 'catalog' | 'external' }

const gym = seedPlaylist('gym')
const gymTitles = gym.track_ids.map((id) => byId(id).title)

const main = (page: Page) => page.getByRole('main')
const recs = (page: Page) => main(page).getByRole('region', { name: 'Recommended' })
const addButton = (page: Page, title: string) => recs(page).getByRole('button', { name: `Add ${title} to the playlist`, exact: true })
const songCount = (page: Page, n: number) => main(page).getByText(new RegExp(`^(?:·\\s*)?${n} songs$`))
const isRecs = (id: string) => (r: Response) => r.url().includes(`/api/playlists/${id}/recommendations`) && r.ok()
/** A recommendation's row: downloaded ones play, the others are previewed. */
const recRow = (page: Page, r: Rec) =>
  recs(page).getByRole('button', { name: `${r.source === 'catalog' ? 'Play' : 'Listen without downloading'}: ${r.title}`, exact: true })
/** What is playing and what comes after it. */
const queueTitles = (page: Page) => page.getByTestId('play-queue').locator('.track-title').allInnerTexts()

/** Open Gym Rotation and return the recommendations the page asked for. */
async function openGym(page: Page): Promise<Rec[]> {
  const res = page.waitForResponse(isRecs('pl-gym'))
  await page.goto('/playlists/pl-gym')
  await expect(page.getByRole('heading', { name: gym.name, level: 1 })).toBeVisible()
  const { items } = (await (await res).json()) as { items: Rec[] }
  await expect(recs(page)).toBeVisible()
  return items
}

/** The recommendations on screen, in order, by title. */
const shownTitles = (page: Page) =>
  recs(page)
    .getByRole('button', { name: /^Add .+ to the playlist$/ })
    .evaluateAll((els) => els.map((e) => (e.getAttribute('aria-label') ?? '').replace(/^Add (.+) to the playlist$/, '$1')))

test('a playlist of yours recommends songs, downloaded or not @mobile', async ({ page }) => {
  const items = await openGym(page)
  const catalog = items.filter((x) => x.source === 'catalog')
  const external = items.filter((x) => x.source === 'external')
  expect(catalog.length).toBeGreaterThan(0)
  expect(external.length).toBeGreaterThan(0)

  await expect(recs(page).getByText("Based on what's in this playlist")).toBeVisible()
  expect(await shownTitles(page)).toEqual(items.map((x) => x.title))
  // Downloaded ones play, the others are previewed and say where they're from.
  for (const c of catalog) await expect(recs(page).getByRole('button', { name: `Play: ${c.title}`, exact: true })).toBeVisible()
  for (const e of external) {
    await expect(recs(page).getByRole('button', { name: `Listen without downloading: ${e.title}`, exact: true })).toBeVisible()
  }
  // Nothing that's already in it, and the playlist itself is untouched.
  for (const title of gymTitles) await expect(recs(page).getByText(title, { exact: true })).toHaveCount(0)
  await expect(songCount(page, gymTitles.length)).toBeVisible()
  await expect(playlistRows(page)).toHaveCount(gymTitles.length)

  await recs(page).getByRole('button', { name: `Play: ${catalog[0].title}`, exact: true }).click()
  await expectNowPlaying(page, catalog[0].title)
})

test('adding a downloaded one puts it in the playlist and takes it off the list @mobile', async ({ page }) => {
  let asked = 0
  page.on('request', (r) => void (r.url().includes('/recommendations') && asked++))
  const items = await openGym(page)
  const pick = items.find((x) => x.source === 'catalog')!

  await addButton(page, pick.title).click()
  await expect(toast(page, `Added to ${gym.name}`)).toBeVisible()
  await expect(addButton(page, pick.title)).toHaveCount(0)
  await expect(songCount(page, gymTitles.length + 1)).toBeVisible()
  await expect(playlistRows(page).last()).toHaveAccessibleName(`Play: ${pick.title}`)
  // The rest stay put: the list isn't fetched again under your finger.
  expect(await shownTitles(page)).toEqual(items.filter((x) => x !== pick).map((x) => x.title))
  expect(asked).toBe(1)

  await page.reload()
  await expect(playlistRows(page).last()).toHaveAccessibleName(`Play: ${pick.title}`)
  await expect(addButton(page, pick.title)).toHaveCount(0)
})

test('adding one from YouTube Music downloads it into the playlist @mobile', async ({ page, request, apiURL }) => {
  const items = await openGym(page)
  const pick = items.find((x) => x.source === 'external')!

  await addButton(page, pick.title).click()
  await expect(toast(page, `Added to ${gym.name}`)).toBeVisible({ timeout: 20_000 })
  await expect(recs(page).getByRole('button', { name: `Listen without downloading: ${pick.title}` })).toHaveCount(0)
  await expect(songCount(page, gymTitles.length + 1)).toBeVisible()
  await expect(playlistRows(page).last()).toHaveAccessibleName(`Play: ${pick.title}`)

  const saved = await (await request.get(`${apiURL}/api/playlists/pl-gym`)).json()
  expect(saved.tracks.map((x: { video_id: string }) => x.video_id)).toContain(pick.video_id)
  // Like adding a song that's already on the server: into the playlist, not into Liked Songs.
  const res = await request.get(`${apiURL}/api/library`)
  expect((await res.json()).items.map((x: { video_id: string }) => x.video_id)).not.toContain(pick.video_id)
})

test('"Other recommendations" brings another batch', async ({ page }) => {
  const first = await openGym(page)
  const next = page.waitForResponse((r) => isRecs('pl-gym')(r) && new URL(r.url()).searchParams.get('refresh') === '1')
  await recs(page).getByRole('button', { name: 'Other recommendations' }).click()
  const { items } = (await (await next).json()) as { items: Rec[] }
  expect(items.map((x) => x.video_id)).not.toEqual(first.map((x) => x.video_id))
  await expect.poll(() => shownTitles(page)).toEqual(items.map((x) => x.title))
})

test('the recommendations step aside while reordering', async ({ page }) => {
  const items = await openGym(page)
  await main(page).getByRole('button', { name: 'More options', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Drag to reorder' }).click()
  await expect(recs(page)).toHaveCount(0)
  await main(page).getByRole('button', { name: 'Done' }).click()
  await expect.poll(() => shownTitles(page)).toEqual(items.map((x) => x.title))
})

test("no recommendations on someone else's playlist or an empty one", async ({ page, request, apiURL }) => {
  let asked = 0
  page.on('request', (r) => void (r.url().includes('/recommendations') && asked++))
  await page.goto('/library')
  await main(page).getByRole('link', { name: /^Marta's Picks/ }).click()
  await expect(page.getByRole('heading', { name: "Marta's Picks", level: 1 })).toBeVisible()
  await expect(playlistRows(page).first()).toBeVisible()
  await expect(recs(page)).toHaveCount(0)

  const { id } = await (await request.post(`${apiURL}/api/playlists`, { data: { name: 'Blank Slate' } })).json()
  await page.goto(`/playlists/${id}`)
  await expect(main(page).getByText('This playlist is empty')).toBeVisible()
  await expect(recs(page)).toHaveCount(0)
  expect(asked).toBe(0)
})

test('a recommendation from YouTube Music plays the batch on from there', async ({ page }) => {
  // Just the batch: near the tail the player would top it up.
  await page.route('**/api/queue/next', (r) => r.fulfill({ json: { items: [], external: [] } }))
  const items = await openGym(page)
  const at = items.findIndex((x, i) => x.source === 'external' && i < items.length - 1)
  expect(at, 'a YouTube Music recommendation with more after it').toBeGreaterThanOrEqual(0)

  await recRow(page, items[at]).click()
  await expectNowPlaying(page, items[at].title)
  await expectAudible(page)
  await playerBar(page).queueButton.click()
  await expect.poll(() => queueTitles(page)).toEqual(items.slice(at).map((x) => x.title))
  await playerBar(page).next.click()
  await expectNowPlaying(page, items[at + 1].title)

  // A downloaded one takes the previews along too.
  const from = items.findIndex((x, i) => x.source === 'catalog' && items.slice(i).some((y) => y.source === 'external'))
  await recRow(page, items[from]).click()
  await expectNowPlaying(page, items[from].title)
  await expect.poll(() => queueTitles(page)).toEqual(items.slice(from).map((x) => x.title))
})

test('at the end of the batch the queue goes on with more recommendations, in their order', async ({ page }) => {
  const items = await openGym(page)
  const asked: { body: { playlist_id?: string; exclude: string[] }; res: { items: Rec[]; external: Rec[]; order?: string[] } }[] = []
  page.on('response', async (r) => {
    if (r.url().endsWith('/api/queue/next') && r.ok()) asked.push({ body: r.request().postDataJSON(), res: await r.json() })
  })

  // A few songs from the end the player asks for what follows.
  const last = items.at(-1)!
  await recRow(page, last).click()
  await expectNowPlaying(page, last.title)
  await expect.poll(() => asked.length).toBe(1)
  const [{ body, res }] = asked
  expect(body.playlist_id).toBe('pl-gym')
  expect(res.order, 'more recommendations of the playlist').toBeTruthy()
  expect(res.items.length).toBeGreaterThan(0)
  expect(res.external.length).toBeGreaterThan(0)
  for (const x of items) expect(res.order).not.toContain(x.video_id)
  for (const id of seedPlaylist('gym').track_ids) expect(res.order).not.toContain(id)

  const titleOf = new Map([...res.items, ...res.external].map((x) => [x.video_id, x.title]))
  await playerBar(page).queueButton.click()
  await expect.poll(() => queueTitles(page)).toEqual([last.title, ...res.order!.map((id) => titleOf.get(id))])
  await playerBar(page).next.click()
  await expectNowPlaying(page, titleOf.get(res.order![0])!)
  await expectAudible(page)
})

test('the queue of recommendations keeps asking for them after a reload', async ({ page }) => {
  let reloaded = false
  const asked: { playlist_id?: string; reloaded: boolean }[] = []
  await page.route('**/api/queue/next', (r) => {
    asked.push({ playlist_id: r.request().postDataJSON().playlist_id, reloaded })
    return r.fulfill({ json: { items: [], external: [] } })
  })
  const items = await openGym(page)
  const last = items.findLast((x) => x.source === 'catalog')!
  await recRow(page, last).click()
  await expectNowPlaying(page, last.title)

  // The previews don't survive it, so the song playing is the last one left.
  reloaded = true
  await page.reload()
  await expectNowPlaying(page, last.title)
  await expect.poll(() => asked.filter((x) => x.reloaded).length).toBeGreaterThan(0)
  expect(asked.map((x) => x.playlist_id)).toEqual(asked.map(() => 'pl-gym'))
})
