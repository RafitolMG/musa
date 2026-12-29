// A song that isn't downloaded plays as a preview. Heard for 20 s, the play
// that counts, the server keeps it: it downloads it into the catalog (not into
// my library) and logs the play once it's there. The queue then has it from
// the catalog, without cutting the song that's playing, and it is a downloaded
// song wherever it's listed.
import type { Page, Request } from '@playwright/test'
import {
  audioState,
  expect,
  expectAudible,
  expectNowPlaying,
  openTrackMenu,
  playerBar,
  seekNearEnd,
  test,
  toast,
  track,
  trackMenu,
  trackRow,
} from './fixtures'

const waltz = track('Blue Lantern Waltz')
const path = (r: Request) => new URL(r.url()).pathname
const isKeep = (r: Request) => r.method() === 'POST' && path(r) === `/api/preview/${waltz.id}/keep`
const isListen = (r: Request) =>
  r.method() === 'POST' && path(r) === '/api/track/listen' && (r.postDataJSON() as { video_id: string }).video_id === waltz.id

/** What the OS media session (and so Android Auto) shows. */
const session = (page: Page) =>
  page.evaluate(() => {
    const m = navigator.mediaSession.metadata
    return m && { title: m.title, album: m.album }
  })

/** Requests the page sends from now on that `match`. */
function record(page: Page, match: (r: Request) => boolean): Request[] {
  const sent: Request[] = []
  page.on('request', (r) => {
    if (match(r)) sent.push(r)
  })
  return sent
}

async function previewWaltz(page: Page) {
  await page.goto('/explore/jazz')
  await page.getByRole('main').getByRole('button', { name: `Listen without downloading: ${waltz.title}`, exact: true }).click()
  await expectNowPlaying(page, waltz.title)
  await expectAudible(page)
  expect((await audioState(page)).src).toContain(`/api/preview/${waltz.id}`)
}

/** Past the 20 s of listening that count a play, then until it has landed. */
async function hearUntilKept(page: Page) {
  const kept = page.waitForResponse((r) => isKeep(r.request()) && r.ok())
  await page.clock.fastForward('00:21')
  await kept
  // In the catalog, the song can be liked.
  await expect(playerBar(page).like).toBeVisible({ timeout: 20_000 })
}

test.beforeEach(async ({ page }) => {
  await page.clock.install()
})

test('a preview heard for 20 s lands in the catalog without cutting the song, and its play counts', async ({ page, apiURL }) => {
  await previewWaltz(page)
  await expect(playerBar(page).like).toHaveCount(0)
  await expect.poll(() => session(page)).toEqual({ title: waltz.title, album: '' })
  await hearUntilKept(page)
  // The session shows the catalog's details from now on.
  await expect.poll(() => session(page)).toEqual({ title: waltz.title, album: waltz.album })

  // Still the stream it started with, going on from where it was.
  const before = await audioState(page)
  expect(before.src).toContain(`/api/preview/${waltz.id}`)
  expect(before.paused).toBe(false)
  await expect.poll(async () => (await audioState(page)).time).toBeGreaterThan(before.time + 0.5)
  await expectNowPlaying(page, waltz.title)

  const recent = (await (await page.request.get(`${apiURL}/api/me/recent`)).json()) as { items: { video_id: string }[] }
  expect(recent.items[0].video_id).toBe(waltz.id)
  // In the catalog, not in my library.
  const state = (await (await page.request.get(`${apiURL}/api/preview/${waltz.id}/keep`)).json()) as { status: string }
  expect(state.status).toBe('ready')
  const library = (await (await page.request.get(`${apiURL}/api/library`)).json()) as { items: { video_id: string }[] }
  expect(library.items.map((i) => i.video_id)).not.toContain(waltz.id)
  // And nothing of it in my downloads.
  const jobs = (await (await page.request.get(`${apiURL}/api/jobs`)).json()) as { jobs: { url: string }[] }
  expect(jobs.jobs.filter((j) => j.url.includes(waltz.id))).toEqual([])

  // Its listen goes in once it's over.
  const listen = page.waitForRequest(isListen)
  await playerBar(page).close.click()
  expect((await (await listen).response())?.ok()).toBe(true)
})

test('once kept, its row is a downloaded one, where it was and still playing @mobile', async ({ page, isMobile }) => {
  await previewWaltz(page)
  // Held by the element itself: a row swapped for another would lose it.
  const row = page.locator('li.track-row').filter({ hasText: waltz.title })
  await expect(row.getByRole('button', { name: 'Download to library' })).toBeVisible()
  await row.evaluate((el) => el.setAttribute('data-same', ''))
  await row.getByRole('button', { name: /^Listen without downloading/ }).focus()
  await hearUntilKept(page)

  const kept = trackRow(page, waltz.title)
  await expect(kept).toHaveAttribute('data-same', '')
  await expect(kept.getByRole('button', { name: `Play: ${waltz.title}`, exact: true })).toBeFocused()
  await expect(kept.getByText('YT', { exact: true })).toHaveCount(0)
  await expect(kept.getByRole('button', { name: 'Download to library' })).toHaveCount(0)

  // Tapped while it plays, it pauses and goes on, without starting over.
  const { src } = await audioState(page)
  await kept.getByRole('button', { name: `Play: ${waltz.title}`, exact: true }).click()
  await expect.poll(async () => (await audioState(page)).paused).toBe(true)
  await kept.getByRole('button', { name: `Play: ${waltz.title}`, exact: true }).click()
  await expectAudible(page)
  expect((await audioState(page)).src).toBe(src)

  await openTrackMenu(kept)
  const menu = trackMenu(page)
  await expect(menu.getByRole('menuitem', { name: 'Add to playlist' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'Download to library' })).toHaveCount(0)
  await menu.getByRole('menuitem', { name: 'Save to Liked Songs' }).click()
  await expect(toast(page, 'Saved to Liked Songs')).toBeVisible()
  await expect(kept.getByRole('button', { name: 'Remove from Liked Songs' })).toBeVisible()
  // The bar follows, on phones too.
  await expect(playerBar(page).like).toHaveAccessibleName('Remove from Liked Songs')
  if (!isMobile) return
  await kept.getByRole('button', { name: 'Remove from Liked Songs' }).click()
  await expect(playerBar(page).like).toHaveAccessibleName('Save to Liked Songs')
})

test("a playlist's recommendation that is kept still goes into it with its +", async ({ page, request, apiURL }) => {
  await page.route('**/api/queue/next', (r) => r.fulfill({ json: { items: [], external: [] } }))
  const shown = page.waitForResponse((r) => r.url().includes('/api/playlists/pl-gym/recommendations') && r.ok())
  await page.goto('/playlists/pl-gym')
  const { items } = (await (await shown).json()) as { items: { video_id: string; title: string; source: string }[] }
  const pick = items.find((x) => x.source === 'external')!
  const recs = page.getByRole('region', { name: 'Recommended' })
  await recs.getByRole('button', { name: `Listen without downloading: ${pick.title}`, exact: true }).click()
  await expectAudible(page)
  await page.clock.fastForward('00:21')
  await expect(recs.getByRole('button', { name: `Play: ${pick.title}`, exact: true })).toBeVisible({ timeout: 20_000 })
  await expect(trackRow(page, pick.title).getByRole('button', { name: 'Save to Liked Songs' })).toHaveCount(1)

  // Nothing left to download: it goes in at once.
  const added = page.waitForResponse((r) => r.request().method() === 'POST' && path(r.request()) === '/api/playlists/pl-gym/tracks')
  await recs.getByRole('button', { name: `Add ${pick.title} to the playlist`, exact: true }).click()
  expect((await added).ok()).toBe(true)
  await expect(toast(page, /^Added to/)).toBeVisible()
  await page.clock.runFor(1_000)
  await expect(recs.getByRole('button', { name: `Play: ${pick.title}`, exact: true })).toHaveCount(0)
  const saved = (await (await request.get(`${apiURL}/api/playlists/pl-gym`)).json()) as { tracks: { video_id: string }[] }
  expect(saved.tracks.map((x) => x.video_id)).toContain(pick.video_id)
})

test('once kept, the next time round plays from the catalog, and so does a reload', async ({ page }) => {
  await previewWaltz(page)
  await hearUntilKept(page)
  const bar = playerBar(page)
  await bar.repeat.click()
  await expect(bar.repeat).toHaveAccessibleName('Repeat: all')
  await bar.repeat.click()
  await expect(bar.repeat).toHaveAccessibleName('Repeat: one')

  const listens = record(page, isListen)
  await seekNearEnd(page)
  await expect.poll(async () => (await audioState(page)).src).toContain(`/api/track/${waltz.id}/stream`)
  await expectAudible(page)
  await expectNowPlaying(page, waltz.title)
  // The first time round was logged once.
  await expect.poll(() => listens.length).toBe(1)

  await page.reload()
  await expectNowPlaying(page, waltz.title)
  await expect.poll(async () => (await audioState(page)).src).toContain(`/api/track/${waltz.id}/stream`)
})

test('a song over before it has landed still has its play and its listen logged', async ({ page, apiURL }) => {
  // The page never hears that the download ended.
  await page.routeWebSocket(/\/ws\/progress\//, () => {})
  await previewWaltz(page)
  const kept = page.waitForResponse((r) => isKeep(r.request()) && r.ok())
  await page.clock.fastForward('00:21')
  expect(((await (await kept).json()) as { status: string }).status).toBe('pending')

  const listen = page.waitForRequest(isListen)
  await playerBar(page).close.click()
  expect((await (await listen).response())?.ok()).toBe(true)
  await expect
    .poll(async () => ((await (await page.request.get(`${apiURL}/api/me/recent`)).json()) as { items: { video_id: string }[] }).items[0]?.video_id)
    .toBe(waltz.id)
})

test('a preview heard for less than 20 s is not kept', async ({ page }) => {
  const keeps = record(page, isKeep)
  await previewWaltz(page)
  await page.clock.fastForward('00:15')
  await playerBar(page).pause.click()
  await page.clock.fastForward('01:00')
  expect(keeps).toEqual([])
})

test('a preview the server will not keep stays a preview, quietly, and is not asked for again', async ({ page }) => {
  await page.route(`**/api/preview/${waltz.id}/keep`, (route) =>
    route.fulfill({ status: 429, contentType: 'application/json', body: '{"detail":"too many requests"}', headers: { 'Retry-After': '30' } }),
  )
  const keeps = record(page, isKeep)
  const listens = record(page, isListen)
  await previewWaltz(page)
  await page.clock.fastForward('00:21')
  await expect.poll(() => keeps.length).toBe(1)
  await page.clock.fastForward('00:05')
  await expect(page.getByRole('alert')).toHaveCount(0)
  await expect(playerBar(page).like).toHaveCount(0)
  expect((await audioState(page)).src).toContain(`/api/preview/${waltz.id}`)

  // Nor is its listen sent: there's no song in the catalog for it.
  await playerBar(page).close.click()
  await expect(playerBar(page).root).toBeHidden()
  await page.waitForTimeout(1_000)
  expect(keeps.length).toBe(1)
  expect(listens).toEqual([])
})
