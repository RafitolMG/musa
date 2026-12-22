// Watching more than one video: double tap to seek, "Up next" under the
// player and autoplay at the end, and the watch history (where a video starts
// again, what the player tells the server).
import type { APIRequestContext, Page, Request } from '@playwright/test'
import { expect, test, video, world } from './fixtures'

const bike = video(/Bike Chain/)
const lisbon = video(/Lisbon \(Travel/)
// What the fake YouTube suggests after the bike video: its channel first.
const [wheel, gears] = world.related_videos.filter((v) => v.channel === bike.channel)

const path = (r: Request) => new URL(r.url()).pathname

type VideoState = { time: number; paused: boolean; duration: number; width: number }
const videoState = (page: Page): Promise<VideoState> =>
  page.locator('video').evaluate((v: HTMLVideoElement) => ({ time: v.currentTime, paused: v.paused, duration: v.duration, width: v.videoWidth }))

async function expectWatching(page: Page, past = 0.5) {
  await expect
    .poll(async () => {
      const s = await videoState(page)
      return !s.paused && s.width > 0 && s.time > past
    }, { message: 'the video should be playing', timeout: 15_000 })
    .toBe(true)
}

/** The fake stream is 40 s long: jump to just before its end. */
async function nearTheEnd(page: Page, left = 1) {
  await page.locator('video').evaluate((v: HTMLVideoElement, s: number) => {
    v.currentTime = v.duration - s
  }, left)
}

type Put = { id: string; body: { title: string; channel: string | null; duration_sec: number | null; position_sec: number } }
function recordPuts(page: Page): Put[] {
  const sent: Put[] = []
  page.on('request', (r) => {
    const m = /^\/api\/video\/history\/([\w-]{11})$/.exec(path(r))
    if (r.method() === 'PUT' && m) sent.push({ id: m[1], body: r.postDataJSON() as Put['body'] })
  })
  return sent
}

/** As if watched up to `position` on another device. */
async function watched(request: APIRequestContext, apiURL: string, v: { id: string; title: string; channel: string; duration: number }, position: number) {
  const res = await request.put(`${apiURL}/api/video/history/${v.id}`, {
    data: { title: v.title, channel: v.channel, thumbnail: null, duration_sec: v.duration, position_sec: position },
  })
  expect(res.status()).toBe(204)
}

const ripple = (page: Page) => page.locator('.video-seek')

test.describe('double tap @mobile', () => {
  test('a double tap on a side seeks 10 s, and quick taps add up', async ({ page, hasTouch }) => {
    test.skip(!hasTouch, 'a touch screen only')
    await page.goto(`/video/${bike.id}`)
    await expectWatching(page)
    await page.locator('video').evaluate((v: HTMLVideoElement) => {
      v.currentTime = 20
      v.pause()
    })
    const stage = page.locator('.video-stage')
    const box = (await stage.boundingBox())!
    // Clear of the controls along the bottom.
    const y = box.height * 0.3
    const right = { x: box.width * 0.85, y }
    const left = { x: box.width * 0.15, y }

    await stage.tap({ position: right })
    await stage.tap({ position: right })
    await expect(ripple(page)).toHaveText('+10 s')
    await expect.poll(async () => (await videoState(page)).time).toBeCloseTo(30, 0)
    await stage.tap({ position: right })
    await expect(ripple(page)).toHaveText('+20 s')
    await expect.poll(async () => (await videoState(page)).time).toBeCloseTo(39.9, 0)
    await expect(ripple(page)).toBeHidden()

    await stage.tap({ position: left })
    await stage.tap({ position: left })
    await expect(ripple(page)).toHaveText('−10 s')
    await expect.poll(async () => (await videoState(page)).time).toBeCloseTo(29.9, 0)
    await expect(ripple(page)).toBeHidden()

    // The middle is a plain tap: the controls come and go, no seeking.
    await stage.tap({ position: { x: box.width / 2, y } })
    await stage.tap({ position: { x: box.width / 2, y } })
    await page.waitForTimeout(400)
    await expect(ripple(page)).toHaveCount(0)
    expect((await videoState(page)).time).toBeCloseTo(29.9, 0)
  })
})

test('a double click with a mouse still goes full screen, and seeks nothing', async ({ page }) => {
  await page.goto(`/video/${bike.id}`)
  await expectWatching(page)
  const stage = page.locator('.video-stage')
  const box = (await stage.boundingBox())!
  await stage.dblclick({ position: { x: box.width * 0.9, y: box.height * 0.3 } })
  await expect.poll(() => page.evaluate(() => !!document.fullscreenElement)).toBe(true)
  await expect(ripple(page)).toHaveCount(0)
})

test('Up next lists related videos; one replaces the video, and Back leaves the player @mobile', async ({ page }) => {
  await page.goto('/search?q=bike+chain&type=videos')
  await page.getByRole('link', { name: `Watch: ${bike.title}`, exact: true }).click()
  await expect(page).toHaveURL(`/video/${bike.id}`)
  const upNext = page.getByRole('region', { name: 'Up next' })
  await expect(upNext.getByRole('link').first()).toHaveAccessibleName(`Watch: ${wheel.title}`)
  await expect(upNext.getByRole('link', { name: `Watch: ${bike.title}` })).toHaveCount(0)

  await upNext.getByRole('link', { name: `Watch: ${gears.title}` }).click()
  await expect(page).toHaveURL(`/video/${gears.id}`)
  await expect(page.getByRole('heading', { level: 1, name: gears.title })).toBeVisible()
  await expectWatching(page)

  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(page).toHaveURL(/\/search\?q=bike/)
})

test('at the end the next video plays by itself after a countdown; Cancel stops it', async ({ page }) => {
  await page.goto(`/video/${bike.id}`)
  await expectWatching(page)
  await expect(page.getByRole('switch', { name: 'Autoplay' })).toHaveAttribute('aria-checked', 'true')

  await nearTheEnd(page)
  const overlay = page.getByRole('group', { name: 'Up next' })
  await expect(overlay).toBeVisible()
  await expect(overlay).toContainText(wheel.title)
  // Only the countdown over the frame: the player's own controls step aside.
  await expect(page.getByRole('button', { name: 'Settings' })).toBeHidden()
  await expect(page.getByRole('slider', { name: 'Seek' })).toBeHidden()
  await overlay.getByRole('button', { name: 'Cancel' }).click()
  await expect(overlay).toBeHidden()
  await expect(page.getByRole('button', { name: 'Settings' })).toBeVisible()
  await page.waitForTimeout(6000)
  await expect(page).toHaveURL(`/video/${bike.id}`)

  // Again, and this time it goes on.
  await page.keyboard.press('k')
  await expectWatching(page, 0)
  await nearTheEnd(page)
  await expect(overlay).toBeVisible()
  await expect(page).toHaveURL(`/video/${wheel.id}`, { timeout: 10_000 })
  await expect(page.getByRole('heading', { level: 1, name: wheel.title })).toBeVisible()
  await expectWatching(page)
})

test('with autoplay off the video stops at its end, and the switch is remembered', async ({ page }) => {
  await page.goto(`/video/${bike.id}`)
  await expectWatching(page)
  const autoplay = page.getByRole('switch', { name: 'Autoplay' })
  await autoplay.click()
  await expect(autoplay).toHaveAttribute('aria-checked', 'false')
  await nearTheEnd(page)
  await expect.poll(async () => (await videoState(page)).paused).toBe(true)
  await page.waitForTimeout(1000)
  await expect(page.getByRole('group', { name: 'Up next' })).toHaveCount(0)

  await page.reload()
  await expect(page.getByRole('switch', { name: 'Autoplay' })).toHaveAttribute('aria-checked', 'false')
})

test('the player tells the history where it is: on starting, while playing, on pause and on leaving', async ({ page }) => {
  test.slow()
  const puts = recordPuts(page)
  await page.goto('/search?q=bike+chain&type=videos')
  await page.getByRole('link', { name: `Watch: ${bike.title}`, exact: true }).click()
  await expectWatching(page)
  await expect.poll(() => puts.length).toBe(1)
  expect(puts[0]).toEqual({
    id: bike.id,
    body: { title: bike.title, channel: bike.channel, thumbnail: expect.any(String), duration_sec: 40, position_sec: 0 },
  })

  // About every 15 s while it plays.
  await expect.poll(() => puts.length, { timeout: 20_000 }).toBe(2)
  expect(puts[1].body.position_sec).toBeGreaterThanOrEqual(14)

  await page.keyboard.press('k')
  await expect.poll(() => puts.length).toBe(3)
  const pausedAt = puts[2].body.position_sec

  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect.poll(() => puts.length).toBe(4)
  expect(puts[3].body.position_sec).toBe(pausedAt)
})

test('a video started earlier starts where it was; a finished one from the beginning', async ({ page, request, apiURL }) => {
  await watched(request, apiURL, bike, 31)
  await watched(request, apiURL, lisbon, lisbon.duration - 5)
  const puts = recordPuts(page)

  await page.goto(`/video/${bike.id}`)
  await expectWatching(page, 31)
  // The first report is already from there.
  await expect.poll(() => puts.length).toBeGreaterThan(0)
  expect(puts[0].body.position_sec).toBeGreaterThanOrEqual(31)
  // No toast saying so.
  await expect(page.getByRole('status').filter({ hasText: /resum|continu/i })).toHaveCount(0)

  await page.goto(`/video/${lisbon.id}`)
  await expectWatching(page, 0)
  expect((await videoState(page)).time).toBeLessThan(10)
})

test('watching a video with the history out of reach still plays', async ({ page }) => {
  await page.route('**/api/video/history**', (route) => route.abort('internetdisconnected'))
  await page.goto(`/video/${bike.id}`)
  await expectWatching(page)
  await page.keyboard.press('k')
  await expect(page.getByRole('alert')).toHaveCount(0)
})

test('where a video was left with no network reaches the history once it is back', async ({ page, request, apiURL }) => {
  const entry = `**/api/video/history/${bike.id}`
  await page.route(entry, (route) => (route.request().method() === 'PUT' ? route.abort('internetdisconnected') : route.continue()))
  await page.goto(`/video/${bike.id}`)
  await expectWatching(page, 6)
  const failed = page.waitForEvent('requestfailed', (r) => r.method() === 'PUT' && path(r) === `/api/video/history/${bike.id}`)
  await page.keyboard.press('k')
  await failed
  const left = Math.floor((await videoState(page)).time)
  expect(left).toBeGreaterThanOrEqual(6)

  await page.unroute(entry)
  const sent = page.waitForResponse((r) => r.request().method() === 'PUT' && path(r.request()) === `/api/video/history/${bike.id}` && r.ok())
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await sent
  const res = await request.get(`${apiURL}/api/video/history/${bike.id}`)
  const kept = ((await res.json()) as { position_sec: number }).position_sec
  expect(Math.abs(kept - left)).toBeLessThanOrEqual(1)
})
