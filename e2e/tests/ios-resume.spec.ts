// Playing again from an iPhone's lock screen or Control Center after pausing
// with the app in the background. iOS suspends the app a few seconds after it
// pauses there; Chromium can't, so the page is hidden by hand and WebKit's
// part is played by the stand-ins below: a play() refused, a pause nobody
// asked for, and an element left stale that refuses to start.
import type { Page } from '@playwright/test'
import { audioState, byId, expect, expectAudible, expectNowPlaying, playerBar, seedPlaylist, test, toast } from './fixtures'

const IPHONE =
  'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1'

const lateNight = seedPlaylist('late_night')
const first = byId(lateNight.track_ids[0]).title
const second = byId(lateNight.track_ids[1]).title

type Lab = {
  keys: Record<string, MediaSessionActionHandler>
  /** Every play(): pressed from a media key's handler, on a stale element. */
  plays: { inKey: boolean; stale: boolean }[]
  /** Sources set on an <audio>. */
  loads: number
  inKey: boolean
  /** play() calls left to refuse. */
  refuse: number
  /** The element as a suspension leaves it: play() refused until a new source. */
  stale: boolean
}

async function setUp(page: Page) {
  await page.addInitScript(() => {
    const lab: Lab = { keys: {}, plays: [], loads: 0, inKey: false, refuse: 0, stale: false }
    ;(window as unknown as { lab: Lab }).lab = lab
    const set = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession)
    navigator.mediaSession.setActionHandler = (action, handler) => {
      if (handler) lab.keys[action] = handler
      else delete lab.keys[action]
      set(action, handler)
    }
    const proto = HTMLMediaElement.prototype
    const src = Object.getOwnPropertyDescriptor(proto, 'src')!
    Object.defineProperty(proto, 'src', {
      ...src,
      set(v: string) {
        lab.loads += 1
        lab.stale = false
        src.set!.call(this, v)
      },
    })
    const play = proto.play
    proto.play = function (this: HTMLMediaElement) {
      lab.plays.push({ inKey: lab.inKey, stale: lab.stale })
      if (lab.stale || lab.refuse > 0) {
        lab.refuse = Math.max(0, lab.refuse - 1)
        return Promise.reject(new DOMException('refused', 'NotAllowedError'))
      }
      return play.call(this)
    }
  })
}

const lab = (page: Page) => page.evaluate(() => (window as unknown as { lab: Lab }).lab)
const setLab = (page: Page, patch: Partial<Lab>) =>
  page.evaluate((p) => Object.assign((window as unknown as { lab: Lab }).lab, p), patch)

/** A lock-screen or Control Center button, as WebKit calls the page's handler. */
const press = (page: Page, key: MediaSessionAction) =>
  page.evaluate((k) => {
    const l = (window as unknown as { lab: Lab }).lab
    l.inKey = true
    try {
      l.keys[k]({ action: k })
    } finally {
      l.inKey = false
    }
  }, key)

/** The app to the background (another app, the lock screen) or back. */
const setHidden = (page: Page, hidden: boolean) =>
  page.evaluate((h) => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => (h ? 'hidden' : 'visible') })
    Object.defineProperty(document, 'hidden', { configurable: true, get: () => h })
    document.dispatchEvent(new Event('visibilitychange'))
  }, hidden)

const paused = async (page: Page) => (await audioState(page)).paused
const lockScreenState = (page: Page) => page.evaluate(() => navigator.mediaSession.playbackState)

async function playAt12(page: Page) {
  await page.goto('/playlists/pl-late_night')
  await page.getByRole('main').getByRole('button', { name: 'Play', exact: true }).click()
  await expectNowPlaying(page, first)
  await expectAudible(page)
  await page.locator('audio').evaluate((a: HTMLAudioElement) => { a.currentTime = 12 })
}

async function expectNoStopToast(page: Page) {
  await expect(toast(page, /stopped|Couldn't play/)).toHaveCount(0)
}

test.describe('on an iPhone', () => {
  test.use({ userAgent: IPHONE })

  test('paused in the app, a while in another app, then play from Control Center: it loads again where it was and plays', async ({ page }) => {
    await page.clock.install()
    await setUp(page)
    await playAt12(page)
    await playerBar(page).pause.click()
    await expect.poll(() => paused(page)).toBe(true)

    await setHidden(page, true)
    await page.clock.fastForward(5_000)
    await setLab(page, { stale: true })
    const before = (await lab(page)).plays.length
    await press(page, 'play')

    await expectAudible(page)
    // Loaded again before play(), and play() within the command.
    expect((await lab(page)).plays.slice(before)).toEqual([{ inKey: true, stale: false }])
    expect((await audioState(page)).time).toBeGreaterThanOrEqual(11.5)
    expect(await lockScreenState(page)).toBe('playing')
    await expect(playerBar(page).pause).toBeVisible()
    await expectNoStopToast(page)
  })

  test('paused from the lock screen and played again at once: it loads again too', async ({ page }) => {
    await setUp(page)
    await playAt12(page)
    await setHidden(page, true)
    await press(page, 'pause')
    await expect.poll(() => paused(page)).toBe(true)
    expect(await lockScreenState(page)).toBe('paused')

    const { loads, plays } = await lab(page)
    await press(page, 'play')
    await expectAudible(page)
    const now = await lab(page)
    expect(now.loads).toBe(loads + 1)
    expect(now.plays.slice(plays.length)).toEqual([{ inKey: true, stale: false }])
    expect((await audioState(page)).time).toBeGreaterThanOrEqual(11.5)
  })

  test('a play WebKit refuses is tried once more; refused again, it stays paused without an error', async ({ page }) => {
    await setUp(page)
    await playAt12(page)
    const bar = playerBar(page)
    await bar.pause.click()
    await expect.poll(() => paused(page)).toBe(true)

    await setLab(page, { refuse: 1 })
    let { loads, plays } = await lab(page)
    await press(page, 'play')
    await expectAudible(page)
    let now = await lab(page)
    expect(now.plays.slice(plays.length)).toEqual([{ inKey: true, stale: false }, { inKey: false, stale: false }])
    expect(now.loads).toBe(loads + 1)
    expect((await audioState(page)).time).toBeGreaterThanOrEqual(11.5)

    await press(page, 'pause')
    await expect.poll(() => paused(page)).toBe(true)
    await setLab(page, { refuse: 2 })
    ;({ plays } = await lab(page))
    await press(page, 'play')
    await expect.poll(async () => (await lab(page)).plays.length).toBe(plays.length + 2)
    await page.waitForTimeout(1_000)
    expect(await paused(page)).toBe(true)
    expect((await lab(page)).plays.length).toBe(plays.length + 2)
    await expect(bar.play).toBeVisible()
    expect(await lockScreenState(page)).toBe('paused')
    await expectNoStopToast(page)

    // Pressed again, it loads again and plays.
    ;({ loads } = await lab(page))
    await press(page, 'play')
    await expectAudible(page)
    now = await lab(page)
    expect(now.loads).toBe(loads + 1)
  })

  test('a pause nobody asked for right after play is undone once; one asked for stays', async ({ page }) => {
    await setUp(page)
    await playAt12(page)
    const audio = page.locator('audio')
    await playerBar(page).pause.click()
    await expect.poll(() => paused(page)).toBe(true)

    await press(page, 'play')
    await expect.poll(() => paused(page), { intervals: [50] }).toBe(false)
    // WebKit waking up pauses it again.
    await audio.evaluate((a: HTMLAudioElement) => a.pause())
    await expect.poll(() => paused(page), { intervals: [50] }).toBe(false)
    await expectAudible(page)
    // Only once.
    await audio.evaluate((a: HTMLAudioElement) => a.pause())
    await page.waitForTimeout(1_000)
    expect(await paused(page)).toBe(true)
    await expect(playerBar(page).play).toBeVisible()
    expect(await lockScreenState(page)).toBe('paused')

    // Paused from the lock screen right after playing: it stays.
    await press(page, 'play')
    await expect.poll(() => paused(page), { intervals: [50] }).toBe(false)
    await press(page, 'pause')
    await page.waitForTimeout(1_000)
    expect(await paused(page)).toBe(true)
    // And from the app.
    await press(page, 'play')
    await expect.poll(() => paused(page), { intervals: [50] }).toBe(false)
    await playerBar(page).pause.click()
    await page.waitForTimeout(1_000)
    expect(await paused(page)).toBe(true)
  })

  test('next from Control Center after a while in the background starts the next song within the command', async ({ page }) => {
    await page.clock.install()
    await setUp(page)
    await playAt12(page)
    await playerBar(page).pause.click()
    await expect.poll(() => paused(page)).toBe(true)

    await setHidden(page, true)
    await page.clock.fastForward(5_000)
    await setLab(page, { stale: true })
    const { loads, plays } = await lab(page)
    await press(page, 'nexttrack')

    await expectNowPlaying(page, second)
    await expectAudible(page)
    expect((await audioState(page)).src).toContain(lateNight.track_ids[1])
    // Started once, within the command: the load effect didn't load it again.
    const now = await lab(page)
    expect(now.plays.slice(plays.length)).toEqual([{ inKey: true, stale: false }])
    expect(now.loads).toBe(loads + 1)
    expect(await lockScreenState(page)).toBe('playing')
    await expectNoStopToast(page)
  })

  test('a skip from the lock screen gets the same second chance as a play', async ({ page }) => {
    await setUp(page)
    await playAt12(page)

    // Refused: tried once more, loading it again.
    await setLab(page, { refuse: 1 })
    let { loads, plays } = await lab(page)
    await press(page, 'nexttrack')
    await expectNowPlaying(page, second)
    await expectAudible(page)
    let now = await lab(page)
    expect(now.plays.slice(plays.length)).toEqual([{ inKey: true, stale: false }, { inKey: false, stale: false }])
    expect(now.loads).toBe(loads + 2)

    // Paused by nobody right after: undone, once.
    ;({ loads, plays } = await lab(page))
    await press(page, 'previoustrack')
    await expectNowPlaying(page, first)
    await expect.poll(async () => (await audioState(page)).src, { intervals: [50] }).toContain(lateNight.track_ids[0])
    await expect.poll(() => paused(page), { intervals: [50] }).toBe(false)
    await page.locator('audio').evaluate((a: HTMLAudioElement) => a.pause())
    await expect.poll(() => paused(page), { intervals: [50] }).toBe(false)
    await expectAudible(page)
    now = await lab(page)
    expect(now.plays.slice(plays.length)).toEqual([{ inKey: true, stale: false }, { inKey: false, stale: false }])
    expect(now.loads).toBe(loads + 1)
    await expectNoStopToast(page)
  })
})

test('elsewhere, a pause nobody asked for stays and a resume plays the element as it is', async ({ page }) => {
  await setUp(page)
  await playAt12(page)
  await setHidden(page, true)
  await press(page, 'pause')
  await expect.poll(() => paused(page)).toBe(true)

  const { loads } = await lab(page)
  await press(page, 'play')
  await expectAudible(page)
  expect((await lab(page)).loads).toBe(loads)
  await page.locator('audio').evaluate((a: HTMLAudioElement) => a.pause())
  await page.waitForTimeout(1_000)
  expect(await paused(page)).toBe(true)
})
