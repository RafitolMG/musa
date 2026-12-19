// Songs that aren't downloaded play as previews, which the server has to
// resolve on YouTube first (seconds). The app asks it to do that ahead of time
// through POST /api/preview/warm: for what's next in the queue, the first few
// previews of a list on screen, and a row the pointer rests on.
import type { APIRequestContext, Page, Request } from '@playwright/test'
import {
  expect,
  expectAudible,
  expectNowPlaying,
  playerBar,
  seedPlaylist,
  seekNearEnd,
  test,
  track,
} from './fixtures'

type Rec = { video_id: string; title: string; source: 'catalog' | 'external' }
type Mix = { id: string; kind: string; tracks: unknown[]; external: { video_id: string; title: string }[] }

const main = (page: Page) => page.getByRole('main')
const section = (page: Page, heading: string) =>
  main(page).locator('section').filter({ has: page.getByRole('heading', { name: heading, exact: true }) })
const previewButton = (page: Page, title: string) =>
  main(page).getByRole('button', { name: `Listen without downloading: ${title}`, exact: true })
const previewRow = (page: Page, title: string) =>
  main(page)
    .locator('li.track-row')
    .filter({ has: page.getByRole('button', { name: `Listen without downloading: ${title}`, exact: true }) })

const isWarm = (r: Request) => r.method() === 'POST' && new URL(r.url()).pathname === '/api/preview/warm'
const warmIds = (r: Request) => (r.postDataJSON() as { ids: string[] }).ids

/** Every warm-up the page sends from now on, as the ids of each request. */
function recordWarmUps(page: Page): string[][] {
  const sent: string[][] = []
  page.on('request', (r) => {
    if (isWarm(r)) sent.push(warmIds(r))
  })
  return sent
}

/** A request asking to warm `id`. */
const warmingOf = (page: Page, id: string) => page.waitForRequest((r) => isWarm(r) && warmIds(r).includes(id))

/** Give batching and the screen observer time to send anything still due. */
const settle = (page: Page) => page.waitForTimeout(1000)

const gym = seedPlaylist('gym')

async function openGym(page: Page): Promise<Rec[]> {
  const res = page.waitForResponse((r) => r.url().includes('/api/playlists/pl-gym/recommendations') && r.ok())
  await page.goto('/playlists/pl-gym')
  await expect(page.getByRole('heading', { name: gym.name, level: 1 })).toBeVisible()
  return ((await (await res).json()) as { items: Rec[] }).items
}

/** Fresh Finds: more previews than a list warms by itself, behind at most three
 *  downloaded songs, so they open on screen. Another mix may put twenty
 *  downloaded songs first, and a list below the fold only warms once scrolled to. */
async function longMix(request: APIRequestContext, apiURL: string): Promise<Mix> {
  const res = await request.get(`${apiURL}/api/catalog/daily-mixes?count=6&size=40`)
  expect(res.ok()).toBeTruthy()
  const mix = ((await res.json()).mixes as Mix[]).find((m) => m.kind === 'discovery')
  expect(mix, 'the Fresh Finds mix').toBeTruthy()
  expect(mix!.tracks.length).toBeLessThanOrEqual(3)
  expect(mix!.external.length, 'more than seven songs to discover').toBeGreaterThan(7)
  return mix!
}

async function openMix(page: Page, mix: Mix) {
  await page.goto(`/mixes/${encodeURIComponent(mix.id)}`)
  await expect(previewButton(page, mix.external[0].title)).toBeVisible()
}

test('a playlist warms its first recommendations that are not downloaded @mobile', async ({ page }) => {
  const warms = recordWarmUps(page)
  const items = await openGym(page)
  const external = items.filter((x) => x.source === 'external').map((x) => x.video_id)
  expect(external.length).toBeGreaterThan(0)

  await expect.poll(() => warms.flat()).toEqual(expect.arrayContaining(external.slice(0, 5)))
  // The downloaded ones play from the library: nothing to resolve.
  for (const c of items.filter((x) => x.source === 'catalog')) expect(warms.flat()).not.toContain(c.video_id)
})

test('a long list warms only its first five previews @mobile', async ({ page, request, apiURL }) => {
  const mix = await longMix(request, apiURL)
  const warms = recordWarmUps(page)
  await openMix(page, mix)

  const ids = mix.external.map((x) => x.video_id)
  await expect.poll(() => warms.flat()).toEqual(expect.arrayContaining(ids.slice(0, 5)))
  await settle(page)
  expect(warms.flat().sort()).toEqual(ids.slice(0, 5).sort())
})

test('the queue warms the previews coming up next @mobile', async ({ page }) => {
  const warms = recordWarmUps(page)
  await page.goto('/explore/lo-fi')
  const popular = section(page, 'Popular right now')
  await expect(popular.getByRole('button', { name: 'Listen without downloading: Paper Moon Beat' })).toBeVisible()
  // The list is folded after eight songs: the ninth, a preview, isn't on screen
  // and nothing but the queue can ask for it.
  const lateBus = track('Late Bus Home')
  await expect(previewButton(page, lateBus.title)).toHaveCount(0)

  // Cat Nap is downloaded; after it the list plays on into its previews.
  await popular.getByRole('button', { name: 'Play: Cat Nap', exact: true }).click()
  await expectNowPlaying(page, 'Cat Nap')
  await expectAudible(page)
  expect(warms.flat()).not.toContain(lateBus.id)

  const polaroid = track('Polaroid Afternoon')
  const warmed = warmingOf(page, lateBus.id)
  const stream = page.waitForResponse((r) => r.url().includes(`/api/preview/${polaroid.id}`) && r.status() < 300)
  await seekNearEnd(page)
  await expectNowPlaying(page, polaroid.title)
  await warmed
  // And the preview itself still plays.
  await stream
  await expectAudible(page)
})

test('resting the pointer on a preview warms it, passing over one does not', async ({ page, context, request, apiURL }) => {
  const mix = await longMix(request, apiURL)
  const warms = recordWarmUps(page)
  await openMix(page, mix)
  await expect.poll(() => warms.length).toBe(1)
  // Past the first five: not warmed by the list.
  const [passed, rested, offline] = [mix.external[5], mix.external[6], mix.external[7]]

  await previewRow(page, offline.title).scrollIntoViewIfNeeded()
  const box = async (title: string) => {
    const b = (await previewRow(page, title).boundingBox())!
    return { x: b.x + b.width / 2, y: b.y + b.height / 2 }
  }
  const [a, b, c] = [await box(passed.title), await box(rested.title), await box(offline.title)]
  const warmed = warmingOf(page, rested.video_id)
  await page.mouse.move(a.x, a.y)
  await page.mouse.move(b.x, b.y)
  expect(warmIds(await warmed)).toEqual([rested.video_id])
  await settle(page)
  expect(warms.flat()).not.toContain(passed.video_id)

  // Offline nothing goes out, and the row isn't taken as warmed for later.
  await context.setOffline(true)
  await page.mouse.move(c.x, c.y)
  await settle(page)
  expect(warms.flat()).not.toContain(offline.video_id)
  await page.mouse.move(b.x, b.y)
  await context.setOffline(false)
  const later = warmingOf(page, offline.video_id)
  await page.mouse.move(c.x, c.y)
  await later

  // Tapping the warmed one plays it.
  const stream = page.waitForResponse((r) => r.url().includes(`/api/preview/${rested.video_id}`) && r.status() < 300)
  await previewButton(page, rested.title).click()
  await stream
  await expectNowPlaying(page, rested.title)
  await expectAudible(page)
})

test('a warm-up never asks again for what was already asked for @mobile', async ({ page, isMobile }) => {
  const warms = recordWarmUps(page)
  const items = await openGym(page)
  const external = items.filter((x) => x.source === 'external')
  await expect.poll(() => warms.length).toBe(1)

  const recs = section(page, 'Recommended')
  if (!isMobile) {
    await previewButton(page, external[0].title).hover()
    await settle(page)
  }
  // Away and back: the rows mount again, but nothing new is on them.
  await page.getByRole('link', { name: 'Library', exact: true }).filter({ visible: true }).first().click()
  await expect(page).toHaveURL(/\/library$/)
  await page.goBack()
  await expect(previewButton(page, external[0].title)).toBeVisible()
  await settle(page)
  expect(warms.length).toBe(1)

  // Another batch only asks for what it adds.
  const next = page.waitForResponse(
    (r) => r.url().includes('/api/playlists/pl-gym/recommendations') && new URL(r.url()).searchParams.get('refresh') === '1' && r.ok(),
  )
  await recs.getByRole('button', { name: 'Other recommendations' }).click()
  const fresh = ((await next.then((r) => r.json())) as { items: Rec[] }).items.filter((x) => x.source === 'external')
  const added = fresh.filter((x) => !external.some((e) => e.video_id === x.video_id))
  if (added.length) await expect.poll(() => warms.length).toBe(2)

  // Playing one loads it directly; it isn't warmed again either.
  const pick = fresh[0]
  const stream = page.waitForResponse((r) => r.url().includes(`/api/preview/${pick.video_id}`) && r.status() < 300)
  await previewButton(page, pick.title).click()
  await stream
  await expectNowPlaying(page, pick.title)
  await expect(playerBar(page).root).toBeVisible()
  await settle(page)

  const all = warms.flat()
  expect(new Set(all).size).toBe(all.length)
})
