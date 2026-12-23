// A video in the phone app with the app out of sight: the lock screen and the
// notification show it and drive it, and on Android the app goes on in a small
// window with the video alone. nativeFake plays the phone's part: the tests
// press its buttons and read what the page told it.
import type { Page } from '@playwright/test'
import { audioState, byId, expect, expectAudible, seedPlaylist, test, video, world } from './fixtures'
import { fakeNative, type NativeFake } from './nativeFake'

const bike = video(/Bike Chain/)
const [wheel] = world.related_videos.filter((v) => v.channel === bike.channel)
const lateNight = seedPlaylist('late_night')
const first = byId(lateNight.track_ids[0]).title

type VideoState = { time: number; paused: boolean; width: number }
const videoState = (page: Page): Promise<VideoState> =>
  page.locator('video').evaluate((v: HTMLVideoElement) => ({ time: v.currentTime, paused: v.paused, width: v.videoWidth }))

async function expectWatching(page: Page, past = 0.5) {
  await expect
    .poll(async () => {
      const s = await videoState(page)
      return !s.paused && s.width > 0 && s.time > past
    }, { message: 'the video should be playing', timeout: 15_000 })
    .toBe(true)
}

const callsOf = (fake: NativeFake, plugin: string, method: string) => fake.calls.filter((c) => c.plugin === plugin && c.method === method).map((c) => c.options)
const lastOf = (fake: NativeFake, plugin: string, method: string) => callsOf(fake, plugin, method).at(-1)
const shownTitle = (fake: NativeFake) => lastOf(fake, 'MediaSession', 'setMetadata')?.title
const shownState = (fake: NativeFake) => lastOf(fake, 'MediaSession', 'setPlaybackState')?.playbackState
const appPlaying = (fake: NativeFake) => lastOf(fake, 'VideoScreen', 'setPlaying')?.playing

/** Into the video without a reload, as a tap on it would: the music stays. */
async function openInApp(page: Page, id: string) {
  await page.evaluate((path) => {
    history.pushState({ ...history.state, idx: (history.state?.idx ?? 0) + 1 }, '', path)
    dispatchEvent(new PopStateEvent('popstate', { state: history.state }))
  }, `/video/${id}`)
  await expect(page).toHaveURL(`/video/${id}`)
}

test.describe('the phone app @mobile', () => {
  test('a playing video has the lock screen and its buttons, and the music gets them back', async ({ page }) => {
    const fake = await fakeNative(page)
    await page.goto('/playlists/pl-late_night')
    await page.getByRole('main').getByRole('button', { name: 'Play', exact: true }).click()
    await expectAudible(page)
    await expect.poll(() => shownTitle(fake)).toBe(first)
    const musicQueue = lastOf(fake, 'MediaSession', 'setQueue')
    expect((musicQueue?.items as unknown[]).length).toBeGreaterThan(0)

    await openInApp(page, bike.id)
    await expectWatching(page)
    expect((await audioState(page)).paused).toBe(true)
    await expect.poll(() => shownTitle(fake)).toBe(bike.title)
    expect(lastOf(fake, 'MediaSession', 'setMetadata')?.artist).toBe(bike.channel)
    await expect.poll(() => shownState(fake)).toBe('playing')
    // Android Auto has nothing of the music's to skip to meanwhile.
    expect(lastOf(fake, 'MediaSession', 'setQueue')).toEqual({ items: [], activeId: null })

    expect(await fake.mediaAction('pause')).toBe(true)
    await expect.poll(async () => (await videoState(page)).paused).toBe(true)
    await expect.poll(() => shownState(fake)).toBe('paused')
    // Paused by hand: the app needn't stay on for it.
    await expect.poll(() => appPlaying(fake)).toBe(false)

    await fake.mediaAction('play')
    await expectWatching(page)
    await expect.poll(() => appPlaying(fake)).toBe(true)
    await fake.mediaAction('seekto', { seekTime: 20 })
    await expect.poll(async () => (await videoState(page)).time).toBeGreaterThanOrEqual(20)
    expect((await videoState(page)).time).toBeLessThan(25)
    await expect.poll(() => lastOf(fake, 'MediaSession', 'setPositionState')?.position as number).toBeGreaterThanOrEqual(20)
    await fake.mediaAction('previoustrack')
    await expect.poll(async () => (await videoState(page)).time).toBeLessThan(5)

    // Next: what Up next would play.
    expect(await fake.mediaAction('nexttrack')).toBe(true)
    await expect(page).toHaveURL(`/video/${wheel.id}`)
    await expectWatching(page)
    await expect.poll(() => shownTitle(fake)).toBe(wheel.title)

    await page.getByRole('button', { name: 'Back', exact: true }).click()
    await expect(page).toHaveURL('/playlists/pl-late_night')
    await expect.poll(() => shownTitle(fake)).toBe(first)
    expect(lastOf(fake, 'MediaSession', 'setQueue')).toEqual(musicQueue)
    await expect.poll(() => appPlaying(fake)).toBe(false)
    // The music's own buttons again.
    expect(await fake.mediaAction('play')).toBe(true)
    await expectAudible(page)
    await expect.poll(() => shownState(fake)).toBe('playing')
  })

  test('the music playing again takes the lock screen from a video', async ({ page }) => {
    const fake = await fakeNative(page)
    await page.goto('/playlists/pl-late_night')
    await page.getByRole('main').getByRole('button', { name: 'Play', exact: true }).click()
    await expectAudible(page)
    await openInApp(page, bike.id)
    await expectWatching(page)
    await expect.poll(() => shownTitle(fake)).toBe(bike.title)

    // From the mini player, or another device through Connect.
    await page.locator('audio').evaluate((a: HTMLAudioElement) => a.play())
    await expect.poll(async () => (await videoState(page)).paused).toBe(true)
    await expect.poll(() => shownTitle(fake)).toBe(first)
    await expect.poll(() => shownState(fake)).toBe('playing')
    await expect.poll(() => appPlaying(fake)).toBe(false)
  })

  test('Android: the small window shows the video alone, and closing it pauses', async ({ page }) => {
    const fake = await fakeNative(page)
    await page.goto(`/video/${bike.id}`)
    await expectWatching(page)
    // Told it plays, the app stays on with the screen off and goes into the
    // small window when left, growing it out of the picture.
    await expect.poll(() => appPlaying(fake)).toBe(true)
    const told = lastOf(fake, 'VideoScreen', 'setPlaying')!
    const { width, height } = await page.locator('video').evaluate((v: HTMLVideoElement) => ({ width: v.videoWidth, height: v.videoHeight }))
    expect(told).toMatchObject({ width, height })
    expect((told.rect as { width: number }).width).toBeGreaterThan(0)

    await page.locator('.video-stage').hover()
    await page.getByRole('button', { name: 'Picture in picture' }).click()
    expect(callsOf(fake, 'VideoScreen', 'enterPip')).toHaveLength(1)

    await fake.pip({ active: true })
    await expect(page.locator('body')).toHaveClass(/video-pip/)
    await expect(page.getByRole('button', { name: 'Picture in picture' })).toBeHidden()
    const view = page.viewportSize()!
    expect(await page.locator('video').boundingBox()).toEqual({ x: 0, y: 0, width: view.width, height: view.height })
    // Nothing of the page over it, corner to corner.
    const onTop = await page.evaluate(([w, h]) => [[1, 1], [w - 2, h - 2]].map(([x, y]) => document.elementFromPoint(x, y)?.tagName), [view.width, view.height])
    expect(onTop).toEqual(['VIDEO', 'VIDEO'])
    await expectWatching(page, (await videoState(page)).time)

    // Back to the app: the page as it was, still playing.
    await fake.pip({ active: false })
    await expect(page.locator('body')).not.toHaveClass(/video-pip/)
    await expect(page.getByRole('button', { name: 'Back', exact: true })).toBeVisible()
    await expectWatching(page, (await videoState(page)).time)

    await fake.pip({ active: true })
    await fake.pip({ active: false, closed: true })
    await expect.poll(async () => (await videoState(page)).paused).toBe(true)
    await expect.poll(() => appPlaying(fake)).toBe(false)
  })

  test('a pause nobody asked for keeps the app ready to go on', async ({ page }) => {
    const fake = await fakeNative(page)
    await page.goto(`/video/${bike.id}`)
    await expectWatching(page)
    await expect.poll(() => appPlaying(fake)).toBe(true)
    // As the WebView does when it's hidden.
    await page.locator('video').evaluate((v: HTMLVideoElement) => v.pause())
    await page.waitForTimeout(300)
    expect(appPlaying(fake)).toBe(true)
    await page.locator('video').evaluate((v: HTMLVideoElement) => v.play())
    await expectWatching(page, (await videoState(page)).time)

    await page.locator('.video-stage').hover()
    await page.getByRole('button', { name: 'Pause' }).first().click()
    await expect.poll(() => appPlaying(fake)).toBe(false)
  })

  test('from one video to the next on its own, the app and the lock screen never stop', async ({ page }) => {
    const fake = await fakeNative(page)
    await page.goto(`/video/${bike.id}`)
    await expectWatching(page)
    await expect.poll(() => shownTitle(fake)).toBe(bike.title)
    await expect.poll(() => appPlaying(fake)).toBe(true)
    const from = fake.calls.length
    await page.locator('video').evaluate((v: HTMLVideoElement) => {
      v.currentTime = v.duration - 1
    })
    await expect(page).toHaveURL(`/video/${wheel.id}`, { timeout: 20_000 })
    await expectWatching(page)
    const since = fake.calls.slice(from)
    const said = (plugin: string, method: string) => since.filter((c) => c.plugin === plugin && c.method === method).map((c) => c.options)
    expect(said('VideoScreen', 'setPlaying').map((o) => o.playing)).not.toContain(false)
    // Straight from one to the other, with no music's (empty) session between.
    expect([...new Set(said('MediaSession', 'setMetadata').map((o) => o.title))]).toEqual([wheel.title])
    expect(said('MediaSession', 'setPlaybackState').map((o) => o.playbackState)).not.toContain('none')
    await expect.poll(() => shownState(fake)).toBe('playing')
  })
})
