import type { Browser, BrowserContext, Page } from '@playwright/test'
import {
  audioState,
  byId,
  expect,
  expectAudible,
  expectNowPlaying,
  nowPlaying,
  playerBar,
  seedPlaylist,
  seekNearEnd,
  test,
  toast,
} from './fixtures'

// Two browsers signed in as the same user are two devices (docs/CONNECT.md).
// `page` is one, in Chrome on Windows (the project's device); the other says it
// is Firefox on Linux, so each has a name of its own in the list.
const OTHER_UA = 'Mozilla/5.0 (X11; Linux x86_64; rv:140.0) Gecko/20100101 Firefox/140.0'
const HERE = /^Chrome · /
const OTHER = 'Firefox · Linux'

const lateNight = seedPlaylist('late_night')
const lateNightTitles = lateNight.track_ids.map((id) => byId(id).title)
const gym = seedPlaylist('gym')

test.describe.configure({ timeout: 90_000 })

async function otherDevice(browser: Browser, baseURL: string | undefined): Promise<{ context: BrowserContext; page: Page }> {
  const context = await browser.newContext({ baseURL, userAgent: OTHER_UA, locale: 'en-US', viewport: { width: 1440, height: 900 } })
  // As the fixtures do for `page`: nothing leaves the machine.
  await context.route(
    (url) => url.hostname !== '127.0.0.1' && url.hostname !== 'localhost',
    (route) => route.abort('internetdisconnected'),
  )
  const page = await context.newPage()
  return { context, page }
}

async function playLateNight(page: Page) {
  await page.goto('/playlists/pl-late_night')
  await page.getByRole('main').getByRole('button', { name: 'Play', exact: true }).click()
  await expectNowPlaying(page, lateNightTitles[0])
  await expectAudible(page)
}

const devicesButton = (page: Page) => playerBar(page).root.getByRole('button', { name: 'Devices' })
const picker = (page: Page) => page.getByRole('menu', { name: 'Devices' })
const playingOn = (page: Page) => playerBar(page).root.getByTestId('playing-on')

async function openPicker(page: Page) {
  await devicesButton(page).click()
  await expect(picker(page)).toBeVisible()
  return picker(page).getByRole('menuitem')
}

/** The other device shows this one's song, there. */
async function watching(other: Page, title: string) {
  await expect(playingOn(other)).toContainText(/Playing on Chrome · /)
  await expectNowPlaying(other, title)
}

const paused = (page: Page) => expect.poll(async () => (await audioState(page)).paused).toBe(true)

declare global {
  var marks: { time: number; wall: number } | undefined
  var markFirst: (event: string) => void
}

/** Note where the song was, and when, the first time the audio fires `event`. */
async function markOn(page: Page) {
  await page.addInitScript(() => {
    window.markFirst = (event: string) => {
      const on = (e: Event) => {
        if (!(e.target instanceof HTMLAudioElement)) return
        document.removeEventListener(event, on, true)
        window.marks = { time: e.target.currentTime, wall: Date.now() }
      }
      document.addEventListener(event, on, true)
    }
  })
}
const marked = async (page: Page) => {
  await expect.poll(() => page.evaluate(() => !!window.marks)).toBe(true)
  return page.evaluate(() => window.marks!)
}

test('the other devices are listed, this one first', async ({ page, browser, baseURL }) => {
  await playLateNight(page)
  const other = await otherDevice(browser, baseURL)
  await other.page.goto('/')
  await watching(other.page, lateNightTitles[0])

  const there = await openPicker(other.page)
  await expect(there).toHaveText(['This browser', HERE])
  // The one playing is marked.
  await expect(there.nth(1).getByRole('img', { name: 'Now playing' })).toBeVisible()
  await expect(there.nth(0).getByRole('img', { name: 'Now playing' })).toHaveCount(0)

  const here = await openPicker(page)
  await expect(here).toHaveText(['This browser', OTHER])
  await expect(here.nth(0).getByRole('img', { name: 'Now playing' })).toBeVisible()
  await other.context.close()
})

test('another device pauses, resumes and seeks the one that plays', async ({ page, browser, baseURL }) => {
  await playLateNight(page)
  await expect.poll(async () => (await audioState(page)).duration).toBeGreaterThan(25)
  const { context, page: other } = await otherDevice(browser, baseURL)
  await other.goto('/')
  await watching(other, lateNightTitles[0])
  const bar = playerBar(other)
  // Nothing sounds on the controller.
  expect((await audioState(other)).src).toBe('')

  await bar.pause.click()
  await paused(page)
  await expect(bar.play).toBeVisible()
  await expect(playerBar(page).play).toBeVisible()

  await bar.play.click()
  await expectAudible(page)
  await expect(bar.pause).toBeVisible()

  // Half way along the bar is half the song the other device plays.
  await expect(bar.seek).toHaveAttribute('aria-valuemax', /^(29|30)$/)
  const box = (await bar.seek.boundingBox())!
  await bar.seek.click({ position: { x: box.width * 0.5, y: box.height / 2 } })
  await expect.poll(async () => (await audioState(page)).time).toBeGreaterThan(13)
  expect((await audioState(page)).time).toBeLessThan(20)
  // The controller's bar follows from the state it got.
  await expect.poll(async () => Number(await bar.seek.getAttribute('aria-valuenow'))).toBeGreaterThanOrEqual(13)

  await bar.next.click()
  await expectNowPlaying(page, lateNightTitles[1])
  await expectNowPlaying(other, lateNightTitles[1])
  await context.close()
})

test('a list played on the controller plays on the device that plays', async ({ page, browser, baseURL }) => {
  await playLateNight(page)
  const { context, page: other } = await otherDevice(browser, baseURL)
  await other.goto('/playlists/pl-gym')
  await watching(other, lateNightTitles[0])
  await other.getByRole('main').getByRole('button', { name: 'Play', exact: true }).click()

  const first = byId(gym.track_ids[0])
  await expectNowPlaying(page, first.title)
  await expectAudible(page)
  expect((await audioState(page)).src).toContain(`/api/track/${first.id}/stream`)
  await expectNowPlaying(other, first.title)
  expect((await audioState(other)).src).toBe('')
  // The page knows its list plays over there.
  await expect(other.getByRole('main').getByRole('button', { name: 'Pause', exact: true })).toBeVisible()

  // Where it came from went along: "Playing from" there links to the list.
  await playerBar(page).open.click()
  const np = nowPlaying(page)
  await expect(np.root.getByText('Playing from')).toBeVisible()
  await np.root.getByRole('link', { name: gym.name }).click()
  await expect(page).toHaveURL(/\/playlists\/pl-gym$/)
  await expect(page.getByRole('main').getByRole('button', { name: 'Pause', exact: true })).toBeVisible()

  // Its queue is over there.
  await playerBar(other).queueButton.click()
  await expect(other.getByTestId('play-queue')).toContainText(/The queue is on Chrome · /)
  await context.close()
})

test('songs selected on the controller queue in their order on the device that plays', async ({ page, browser, baseURL }) => {
  await playLateNight(page)
  const { context, page: other } = await otherDevice(browser, baseURL)
  await other.goto('/playlists/pl-gym')
  await watching(other, lateNightTitles[0])
  const picks = [0, 2, 3].map((i) => byId(gym.track_ids[i]).title)
  for (const title of [...picks].reverse()) {
    const row = other.locator('li.track-row').filter({ has: other.locator('.track-title').getByText(title, { exact: true }) })
    await row.locator('.track-main').click({ modifiers: ['Control'] })
  }
  const bar = other.getByRole('toolbar', { name: 'Select songs' })
  await bar.getByRole('button', { name: 'Play next' }).click()
  await expect(toast(other, '3 songs added to queue')).toBeVisible()
  await expect(bar).toHaveCount(0)

  await playerBar(page).queueButton.click()
  const order = [lateNightTitles[0], ...picks, ...lateNightTitles.slice(1)]
  await expect
    .poll(async () => {
      const text = await page.getByTestId('play-queue').innerText()
      return order.map((x) => text.indexOf(x)).every((at, i, all) => at >= 0 && (i === 0 || at > all[i - 1]))
    })
    .toBe(true)
  await context.close()
})

test('moving the music carries the position over and the song counts once', async ({ page, browser, baseURL, apiURL }) => {
  const plays: string[] = []
  const listens: { video_id: string; listened_sec: number; outcome: string; session_id: string; context?: string }[] = []
  const watch = (p: Page) =>
    p.on('request', (r) => {
      if (r.method() !== 'POST') return
      const path = new URL(r.url()).pathname
      if (path === '/api/track/play') plays.push(r.postDataJSON().video_id)
      if (path === '/api/track/listen') listens.push(r.postDataJSON())
    })
  watch(page)
  await markOn(page)
  const song = byId(lateNight.track_ids[0])
  const playCount = async () => {
    const res = await page.request.get(`${apiURL}/api/me/recent?limit=50`)
    const { items } = (await res.json()) as { items: { video_id: string; play_count: number }[] }
    return items.find((i) => i.video_id === song.id)?.play_count ?? 0
  }
  const before = await playCount()

  await playLateNight(page)
  const { context, page: other } = await otherDevice(browser, baseURL)
  watch(other)
  await markOn(other)
  await other.goto('/')
  await watching(other, song.title)
  // 8 s here, the rest there: the 20 s play comes due on the other device.
  await expect.poll(async () => (await audioState(page)).time, { timeout: 15_000 }).toBeGreaterThan(8)

  await page.evaluate(() => markFirst('pause'))
  await other.evaluate(() => markFirst('play'))
  const items = await openPicker(other)
  await items.filter({ hasText: 'This browser' }).click()
  await expectAudible(other)
  await paused(page)
  const left = await marked(page)
  const arrived = await marked(other)
  // It starts there where it would be had it gone on here, within a second.
  expect(Math.abs(arrived.time - (left.time + (arrived.wall - left.wall) / 1000))).toBeLessThan(1)
  expect(Math.abs(arrived.wall - left.wall)).toBeLessThan(1000)
  expect((await audioState(other)).src).toContain(`/api/track/${song.id}/stream`)
  await expect(playingOn(other)).toHaveCount(0)
  await expect(playingOn(page)).toContainText(`Playing on ${OTHER}`)
  await expectNowPlaying(page, song.title)

  // Past 20 s in all, counted once, by the device it's on.
  await expect.poll(() => plays.length, { timeout: 20_000 }).toBe(1)
  expect(plays).toEqual([song.id])
  await seekNearEnd(other)
  await expectNowPlaying(other, lateNightTitles[1])
  await expect.poll(() => listens.filter((l) => l.video_id === song.id).length).toBe(1)
  const listen = listens.find((l) => l.video_id === song.id)!
  // The seconds heard on both, as a single listen that isn't a skip.
  expect(listen.listened_sec).toBeGreaterThanOrEqual(19)
  expect(listen.outcome).toBe('complete')
  // Logged as heard in a playlist, the kind of queue it moved with.
  expect(listen.context).toBe('playlist')
  await page.waitForTimeout(1_000)
  expect(listens.filter((l) => l.video_id === song.id)).toHaveLength(1)
  expect(plays).toHaveLength(1)
  expect(await playCount()).toBe(before + 1)
  await context.close()
})

test('play here brings the music to the device it is chosen on, and back', async ({ page, browser, baseURL }) => {
  await playLateNight(page)
  const { context, page: other } = await otherDevice(browser, baseURL)
  await other.goto('/')
  await watching(other, lateNightTitles[0])

  await (await openPicker(other)).filter({ hasText: 'This browser' }).click()
  await expectAudible(other)
  await paused(page)
  await expect(playingOn(page)).toContainText(`Playing on ${OTHER}`)
  // Where it was, the controls now work the other device.
  await expect(playerBar(page).pause).toBeVisible()

  await (await openPicker(page)).filter({ hasText: 'This browser' }).click()
  await expectAudible(page)
  await paused(other)
  await expect(playingOn(other)).toContainText(/Playing on Chrome · /)
  await expect(playingOn(page)).toHaveCount(0)
  await expectNowPlaying(page, lateNightTitles[0])
  await context.close()
})

test('a device that loses its connection while the music moves to it goes back to how it was', async ({ page, browser, baseURL }) => {
  await playLateNight(page)
  const { context, page: other } = await otherDevice(browser, baseURL)
  // Its socket drops with the queue loaded and before it says it's ready:
  // the server calls the move off without an abort, so the device has to
  // see to it itself.
  let cut = false
  await other.routeWebSocket('**/ws/connect', (ws) => {
    const server = ws.connectToServer()
    ws.onMessage((m) => {
      if (!cut && typeof m === 'string' && JSON.parse(m).type === 'ready') {
        cut = true
        void ws.close({ code: 4000 })
        void server.close()
        return
      }
      server.send(m)
    })
  })
  await other.goto('/')
  await watching(other, lateNightTitles[0])

  await (await openPicker(page)).filter({ hasText: OTHER }).click()
  await expect(toast(page, `Couldn't move the music to ${OTHER}`)).toBeVisible()
  expect(cut).toBe(true)
  await expectAudible(page)
  // Back, and still nothing loaded of its own.
  await watching(other, lateNightTitles[0])
  await expect.poll(() => other.locator('audio').getAttribute('src')).toBeNull()

  // Playing there later is told to the others as usual.
  await playerBar(page).root.getByRole('button', { name: 'Stop and close' }).click()
  await expect(playingOn(other)).toHaveCount(0)
  await other.getByRole('link', { name: /^Gym Rotation/ }).first().click()
  await other.getByRole('main').getByRole('button', { name: 'Play', exact: true }).click()
  await expectAudible(other)
  await expect(playingOn(page)).toContainText(`Playing on ${OTHER}`)
  await expectNowPlaying(page, byId(gym.track_ids[0]).title)
  await context.close()
})

test('a device that closes leaves the list', async ({ page, browser, baseURL }) => {
  await playLateNight(page)
  const { context, page: other } = await otherDevice(browser, baseURL)
  await other.goto('/')
  await watching(other, lateNightTitles[0])
  await expect(await openPicker(page)).toHaveText(['This browser', OTHER])
  await page.keyboard.press('Escape')

  await context.close()
  // Alone again: nothing to choose from.
  await expect(devicesButton(page)).toHaveCount(0)
  await expectAudible(page)
})

test('the device that played and closed leaves the list after its grace', async ({ page, browser, baseURL }) => {
  const { context, page: other } = await otherDevice(browser, baseURL)
  await playLateNight(other)
  await page.goto('/')
  await expect(playingOn(page)).toContainText(`Playing on ${OTHER}`)

  await context.close()
  // Held for 10 s in case it was a reload; then this one is alone, and its
  // own player is back.
  await expect(playingOn(page)).toHaveCount(0, { timeout: 20_000 })
  await expect(devicesButton(page)).toHaveCount(0)
})
