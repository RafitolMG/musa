// The video player: a YouTube video streams through the server (HLS through
// hls.js, the 360p MP4 when that fails), a file from the device plays in the
// same player. Watching never touches the music's catalog or history.
import type { Page, Request } from '@playwright/test'
import { audioState, byId, expect, expectAudible, expectNowPlaying, seedPlaylist, test, video, world } from './fixtures'

const bike = video(/Bike Chain/)
// What the fake YouTube suggests after it: the same channel first.
const related = world.related_videos.filter((v) => v.channel === bike.channel)
const lateNight = seedPlaylist('late_night')

const path = (r: Request) => new URL(r.url()).pathname
const isVideoInfo = (r: Request) => path(r) === `/api/video/${bike.id}`

type VideoState = { time: number; paused: boolean; muted: boolean; src: string; width: number }
const videoState = (page: Page): Promise<VideoState> =>
  page.locator('video').evaluate((v: HTMLVideoElement) => ({
    time: v.currentTime,
    paused: v.paused,
    muted: v.muted,
    src: v.currentSrc,
    width: v.videoWidth,
  }))

/** Pictures on screen and the clock moving, not just a pause icon. */
async function expectWatching(page: Page, past = 0.5) {
  await expect
    .poll(async () => {
      const s = await videoState(page)
      return !s.paused && s.width > 0 && s.time > past
    }, { message: 'the video should be playing', timeout: 15_000 })
    .toBe(true)
}

async function playMusic(page: Page) {
  await page.goto('/playlists/pl-late_night')
  await page.getByRole('main').getByRole('button', { name: 'Play', exact: true }).click()
  await expectNowPlaying(page, byId(lateNight.track_ids[0]).title)
  await expectAudible(page)
}

function record(page: Page, match: (r: Request) => boolean): Request[] {
  const sent: Request[] = []
  page.on('request', (r) => {
    if (match(r)) sent.push(r)
  })
  return sent
}

test('a video from Search › Videos plays, pauses the music, and Back closes it @mobile', async ({ page, apiURL }) => {
  const listens = record(page, (r) => r.method() === 'POST' && path(r) === '/api/track/listen')
  const keeps = record(page, (r) => r.method() === 'POST' && path(r).endsWith('/keep'))
  await playMusic(page)

  await page.goto('/search?q=bike+chain&type=videos')
  await page.getByRole('link', { name: `Watch: ${bike.title}`, exact: true }).click()
  await expect(page).toHaveURL(`/video/${bike.id}`)
  await expect(page.getByRole('heading', { name: bike.title })).toBeVisible()
  // Under the title; the same channel's videos follow in "Up next".
  await expect(page.getByText(bike.channel, { exact: true }).first()).toBeVisible()
  await expectWatching(page)
  expect((await videoState(page)).src).toMatch(/^blob:/)
  expect((await audioState(page)).paused).toBe(true)

  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(page).toHaveURL(/\/search\?q=bike/)
  await expect(page.locator('video')).toHaveCount(0)
  // Closing the video doesn't start the music again.
  await page.waitForTimeout(500)
  expect((await audioState(page)).paused).toBe(true)

  // A video is no song: nothing kept, no play counted.
  expect(keeps).toEqual([])
  expect(listens.filter((r) => (r.postDataJSON() as { video_id: string }).video_id === bike.id)).toEqual([])
  const history = (await (await page.request.get(`${apiURL}/api/history?limit=50`)).json()) as { items?: { video_id: string }[] }
  expect((history.items ?? []).map((i) => i.video_id)).not.toContain(bike.id)
})

test('the keys drive the video, not the music', async ({ page }) => {
  await page.goto(`/video/${bike.id}`)
  await expectWatching(page)
  await page.keyboard.press('k')
  await expect.poll(async () => (await videoState(page)).paused).toBe(true)
  await page.keyboard.press('m')
  await expect.poll(async () => (await videoState(page)).muted).toBe(true)
  await page.keyboard.press('m')
  await page.keyboard.press('Space')
  await expectWatching(page, 1)
  const before = (await videoState(page)).time
  await page.keyboard.press('ArrowLeft')
  await expect.poll(async () => (await videoState(page)).time).toBeLessThan(before)
})

test('the quality menu lists what the stream has and remembers the choice', async ({ page }) => {
  await page.goto(`/video/${bike.id}`)
  await expectWatching(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const menu = page.getByRole('menu', { name: 'Settings' })
  const quality = menu.getByRole('group', { name: 'Quality' })
  await expect(quality.getByRole('menuitemradio')).toHaveText([/^Auto/, '480p', '360p'])
  await expect(quality.getByRole('menuitemradio', { name: /^Auto/ })).toHaveAttribute('aria-checked', 'true')
  await quality.getByRole('menuitemradio', { name: '480p', exact: true }).click()
  await expect(menu).toBeHidden()
  await expect.poll(async () => (await videoState(page)).width).toBe(854)
  expect(await page.evaluate(() => localStorage.getItem('ytdl.video.quality'))).toBe('480')
  await expectWatching(page)

  await page.reload()
  await expectWatching(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  await expect(quality.getByRole('menuitemradio', { name: '480p', exact: true })).toHaveAttribute('aria-checked', 'true')
  expect((await videoState(page)).width).toBe(854)
})

test('the speed is in the same menu, and stays for the next video', async ({ page }) => {
  await page.goto(`/video/${bike.id}`)
  await expectWatching(page)
  await page.getByRole('button', { name: 'Settings', exact: true }).click()
  const speed = page.getByRole('menu', { name: 'Settings' }).getByRole('group', { name: 'Speed' })
  await expect(speed.getByRole('menuitemradio')).toHaveText(['0.5×', '0.75×', '1×', '1.25×', '1.5×', '2×'])
  await expect(speed.getByRole('menuitemradio', { name: '1×', exact: true })).toHaveAttribute('aria-checked', 'true')
  await speed.getByRole('menuitemradio', { name: '1.5×', exact: true }).click()
  await expect.poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.playbackRate)).toBe(1.5)
  // Shift+. and Shift+, step it, as on YouTube.
  await page.keyboard.press('>')
  await expect.poll(() => page.locator('video').evaluate((v: HTMLVideoElement) => v.playbackRate)).toBe(2)
  await page.keyboard.press('<')

  await page.getByRole('link', { name: `Watch: ${related[0].title}` }).click()
  await expect(page).toHaveURL(`/video/${related[0].id}`)
  await expectWatching(page)
  expect(await page.locator('video').evaluate((v: HTMLVideoElement) => v.playbackRate)).toBe(1.5)
})

test('when HLS fails the video falls back to the MP4', async ({ page }) => {
  await page.route('**/master.m3u8*', (route) => route.abort())
  await page.goto(`/video/${bike.id}`)
  await expectWatching(page, 0.3)
  expect((await videoState(page)).src).toContain('/progressive.mp4')
})

test('an expired stream gets new URLs and goes on from where it was', async ({ page }) => {
  const infos = record(page, isVideoInfo)
  let refused = false
  // The playback token runs out under the first segment.
  await page.route('**/api/video/*/p/**/*.ts', (route) => {
    if (refused) return route.continue()
    refused = true
    return route.fulfill({ status: 401, json: { detail: 'expired' } })
  })
  await page.goto(`/video/${bike.id}`)
  await expectWatching(page)
  expect(refused).toBe(true)
  expect(infos.length).toBe(2)
})

test('a video that is gone says so', async ({ page }) => {
  await page.goto(`/video/${world.unavailable[0]}`)
  await expect(page.getByRole('alert')).toHaveText("This video isn't available")
  await expect(page.getByRole('button', { name: 'Retry' })).toHaveCount(0)
})

test('Videos opens a video file from this computer @mobile', async ({ page, apiURL }) => {
  // Any MP4 will do: the one the fake YouTube serves.
  const info = (await (await page.request.get(`${apiURL}/api/video/${bike.id}`)).json()) as { progressive: string }
  const mp4 = await (await page.request.get(`${apiURL}${info.progressive}`)).body()

  await page.goto('/videos')
  const chooser = page.waitForEvent('filechooser')
  await page.getByRole('button', { name: 'Open video' }).click()
  await (await chooser).setFiles({ name: 'Holiday clip.mp4', mimeType: 'video/mp4', buffer: mp4 })

  await expect(page).toHaveURL(/\/video\/local\/pick-/)
  await expect(page.getByRole('heading', { name: 'Holiday clip' })).toBeVisible()
  await expectWatching(page, 0.3)

  await page.getByRole('button', { name: 'Back', exact: true }).click()
  await expect(page).toHaveURL('/videos')
})
