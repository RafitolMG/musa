import type { Locator, Page } from '@playwright/test'
import {
  audioState,
  byId,
  catalogRow,
  expect,
  expectAudible,
  expectNowPlaying,
  nowPlaying,
  openTrackMenu,
  playerBar,
  playlistRows,
  seedPlaylist,
  seekNearEnd,
  test,
  toast,
  trackMenu,
  trackRow,
} from './fixtures'

const lateNight = seedPlaylist('late_night')
const lateNightTitles = lateNight.track_ids.map((id) => byId(id).title)

async function playLateNight(page: Page) {
  await page.goto('/playlists/pl-late_night')
  await page.getByRole('main').getByRole('button', { name: 'Play', exact: true }).click()
  await expectNowPlaying(page, lateNightTitles[0])
  await expectAudible(page)
}

/** The queue is saved for other tabs a moment after it changes. */
const queueSaved = (page: Page) =>
  expect.poll(() => page.evaluate(() => localStorage.getItem('ytdl.player.v1') !== null)).toBe(true)

/** Global player keys ignore presses aimed at a focused button. */
const releaseFocus = (page: Page) => page.evaluate(() => (document.activeElement as HTMLElement | null)?.blur())

const queuePanel = (page: Page) => page.getByTestId('play-queue')
const queueItem = (scope: Locator, title: string) => scope.getByRole('listitem').filter({ hasText: title })
const jumpTo = (scope: Locator, title: string) => scope.getByRole('button').filter({ hasText: title }).click()

async function libraryIds(page: Page, apiURL: string): Promise<string[]> {
  const res = await page.request.get(`${apiURL}/api/library`)
  const { items } = (await res.json()) as { items: { video_id: string }[] }
  return items.map((i) => i.video_id)
}

test('play and pause drive the real audio element @mobile', async ({ page }) => {
  await playLateNight(page)
  const bar = playerBar(page)
  expect((await audioState(page)).src).toContain(`/api/track/${lateNight.track_ids[0]}/stream`)

  await bar.pause.click()
  await expect(bar.play).toBeVisible()
  await expect.poll(async () => (await audioState(page)).paused).toBe(true)

  await bar.play.click()
  await expect(bar.pause).toBeVisible()
  await expectAudible(page)
})

test('next and prev step through the queue', async ({ page }) => {
  await playLateNight(page)
  const bar = playerBar(page)

  await bar.next.click()
  await expectNowPlaying(page, lateNightTitles[1])
  await bar.next.click()
  await expectNowPlaying(page, lateNightTitles[2])
  await bar.prev.click()
  await expectNowPlaying(page, lateNightTitles[1])
  await expectAudible(page)
})

test('prev restarts the track once it is a few seconds in', async ({ page }) => {
  await playLateNight(page)
  await page.locator('audio').evaluate((a: HTMLAudioElement) => { a.currentTime = 10 })
  await playerBar(page).prev.click()
  await expectNowPlaying(page, lateNightTitles[0])
  await expect.poll(async () => (await audioState(page)).time).toBeLessThan(5)
})

test('the scrubber seeks by click', async ({ page }) => {
  await playLateNight(page)
  const { seek } = playerBar(page)
  await expect.poll(async () => (await audioState(page)).duration).toBeGreaterThan(25)

  const box = (await seek.boundingBox())!
  await seek.click({ position: { x: box.width * 0.5, y: box.height / 2 } })
  await expect.poll(async () => (await audioState(page)).time).toBeGreaterThan(13)
  expect((await audioState(page)).time).toBeLessThan(20)
})

test('the focused scrubber steps 5 s per arrow key', async ({ page }) => {
  // A focused scrubber handles ← / → itself, and the global player keys
  // (useGlobalPlayerHotkeys) handle the same press again: each arrow seeks 10 s.
  await playLateNight(page)
  const { seek } = playerBar(page)
  await expect.poll(async () => (await audioState(page)).duration).toBeGreaterThan(25)
  await page.locator('audio').evaluate((a: HTMLAudioElement) => { a.pause(); a.currentTime = 10 })
  await expect(seek).toHaveAttribute('aria-valuenow', '10')

  await seek.focus()
  await page.keyboard.press('ArrowRight')
  await expect(seek).toHaveAttribute('aria-valuenow', '15')
  await page.keyboard.press('ArrowLeft')
  await expect(seek).toHaveAttribute('aria-valuenow', '10')
})

test('volume slider and mute', async ({ page }) => {
  await playLateNight(page)
  const bar = playerBar(page)

  await bar.volume.fill('0.3')
  await expect.poll(async () => (await audioState(page)).volume).toBeCloseTo(0.3, 2)

  await expect(bar.mute).toHaveAccessibleName('Mute')
  await bar.mute.click()
  await expect(bar.mute).toHaveAccessibleName('Unmute')
  await expect.poll(async () => (await audioState(page)).volume).toBe(0)

  // Back to where it was, not to full volume.
  await bar.mute.click()
  await expect(bar.mute).toHaveAccessibleName('Mute')
  await expect.poll(async () => (await audioState(page)).volume).toBeCloseTo(0.3, 2)
})

test('shuffle keeps the current track and every queued one', async ({ page }) => {
  await playLateNight(page)
  const bar = playerBar(page)
  await expect(bar.shuffle).toHaveAccessibleName('Shuffle off')
  await expect(bar.shuffle).toHaveAttribute('aria-pressed', 'false')

  await bar.shuffle.click()
  await expect(bar.shuffle).toHaveAccessibleName('Shuffle on')
  await expect(bar.shuffle).toHaveAttribute('aria-pressed', 'true')
  await expectNowPlaying(page, lateNightTitles[0])

  await bar.queueButton.click()
  const queue = queuePanel(page)
  for (const title of lateNightTitles) await expect(queueItem(queue, title)).toHaveCount(1)
  // Everything but the current track can be dropped.
  await expect(queue.getByRole('button', { name: 'Remove from queue' })).toHaveCount(lateNightTitles.length - 1)

  await bar.next.click()
  await expect(bar.title).not.toContainText(lateNightTitles[0])
  await bar.shuffle.click()
  await expect(bar.shuffle).toHaveAttribute('aria-pressed', 'false')
})

test('turning shuffle on mid-queue keeps the current track', async ({ page }) => {
  // toggleShuffle calls setOrder/setPos inside the setShuffle updater; run twice
  // (StrictMode, or a rebase) the second pass re-reads order[pos] from the
  // already-shuffled order and a random track becomes current.
  await playLateNight(page)
  const bar = playerBar(page)
  await bar.next.click()
  await bar.next.click()
  await expectNowPlaying(page, lateNightTitles[2])

  await bar.shuffle.click()
  await expect(bar.shuffle).toHaveAccessibleName('Shuffle on')
  await expectNowPlaying(page, lateNightTitles[2])
  await bar.shuffle.click()
  await expect(bar.shuffle).toHaveAccessibleName('Shuffle off')
  await expectNowPlaying(page, lateNightTitles[2])
})

test('repeat cycles off → all → one, and repeat-one replays the track', async ({ page }) => {
  await playLateNight(page)
  const bar = playerBar(page)
  await expect(bar.repeat).toHaveAccessibleName('Repeat: off')
  await bar.repeat.click()
  await expect(bar.repeat).toHaveAccessibleName('Repeat: all')
  await bar.repeat.click()
  await expect(bar.repeat).toHaveAccessibleName('Repeat: one')

  await seekNearEnd(page)
  await expect.poll(async () => (await audioState(page)).time).toBeLessThan(5)
  await expectNowPlaying(page, lateNightTitles[0])
  await expectAudible(page)

  await bar.repeat.click()
  await expect(bar.repeat).toHaveAccessibleName('Repeat: off')
})

test('repeat-all wraps from the last track back to the first', async ({ page }) => {
  await playLateNight(page)
  const bar = playerBar(page)
  const n = lateNightTitles.length
  // Before the jump: with repeat off, nearing the tail asks the engine for more.
  await bar.repeat.click()
  await expect(bar.repeat).toHaveAccessibleName('Repeat: all')
  await bar.queueButton.click()
  const last = lateNightTitles[n - 1]
  await jumpTo(queuePanel(page), last)
  await expectNowPlaying(page, last)
  await expect(bar.root.getByText(`${n}/${n}`, { exact: true })).toBeVisible()
  await expectAudible(page)

  await seekNearEnd(page)
  await expectNowPlaying(page, lateNightTitles[0])
  await expect(bar.root.getByText(`1/${n}`, { exact: true })).toBeVisible()
})

test('a track ending advances to the next one', async ({ page }) => {
  await playLateNight(page)
  await seekNearEnd(page)
  await expectNowPlaying(page, lateNightTitles[1])
  await expectAudible(page)
})

test('play queue panel: jump, remove and save as a playlist', async ({ page }) => {
  // Keep the queue to the playlist: near the tail the player tops it up.
  await page.route('**/api/queue/next', (r) => r.fulfill({ json: { items: [], external: [] } }))
  await playLateNight(page)
  const bar = playerBar(page)
  await bar.queueButton.click()
  await expect(bar.queueButton).toHaveAttribute('aria-pressed', 'true')
  const queue = queuePanel(page)
  await expect(queue.getByRole('heading', { name: 'Queue' })).toBeVisible()
  await expect(queue.getByRole('heading', { name: 'Now playing' })).toBeVisible()
  await expect(queue.getByRole('heading', { name: 'Up next' })).toBeVisible()

  await jumpTo(queue, lateNightTitles[2])
  await expectNowPlaying(page, lateNightTitles[2])
  // The panel shows the current track and what's after it, not the history.
  await expect(queueItem(queue, lateNightTitles[0])).toHaveCount(0)

  // Drop the track right after the current one: playback must skip it.
  await queueItem(queue, lateNightTitles[3]).getByRole('button', { name: 'Remove from queue' }).click()
  await expect(queueItem(queue, lateNightTitles[3])).toHaveCount(0)
  await expect(queue.getByRole('listitem')).toHaveCount(3)
  await bar.next.click()
  await expectNowPlaying(page, lateNightTitles[4])

  await queue.getByRole('button', { name: 'Save as playlist' }).click()
  await queue.getByRole('textbox', { name: 'Playlist name' }).fill('Queue Snapshot')
  await queue.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(toast(page, 'Queue saved as a playlist')).toBeVisible()
  await expect(page).toHaveURL(/\/playlists\/(?!pl-late_night)[\w-]+$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Queue Snapshot' })).toBeVisible()
  await expect(page.getByRole('main').getByText(`${lateNightTitles.length - 1} songs`)).toBeVisible()
  for (const title of lateNightTitles.filter((_, i) => i !== 3)) await expect(catalogRow(page, title)).toBeVisible()
  // It may well be recommended under the new playlist, just not in it.
  await expect(playlistRows(page).and(catalogRow(page, lateNightTitles[3]))).toHaveCount(0)

  await expect(queue).toBeVisible()
  await queue.getByRole('button', { name: 'Close' }).click()
  await expect(queue).toBeHidden()
  await expect(bar.queueButton).toHaveAttribute('aria-pressed', 'false')
})

test('a queue saved as a playlist shows up under Your playlists', async ({ page }) => {
  // SaveQueueButton (QueueList.tsx) never invalidates ['playlists'], and the
  // sidebar keeps its list fresh for 60 s, so the new playlist isn't listed.
  await playLateNight(page)
  await playerBar(page).queueButton.click()
  const queue = queuePanel(page)
  await queue.getByRole('button', { name: 'Save as playlist' }).click()
  await queue.getByRole('textbox', { name: 'Playlist name' }).fill('Queue Snapshot')
  await queue.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Queue Snapshot' })).toBeVisible()
  await expect(page.getByRole('complementary', { name: 'Primary navigation' }).getByRole('link', { name: /^Queue Snapshot/ })).toBeVisible()
})

test('the queue counter total drops when a track is removed', async ({ page }) => {
  await playLateNight(page)
  const bar = playerBar(page)
  const n = lateNightTitles.length
  await expect(bar.root.getByText(`1/${n}`, { exact: true })).toBeVisible()
  await bar.queueButton.click()
  await queueItem(queuePanel(page), lateNightTitles[1]).getByRole('button', { name: 'Remove from queue' }).click()
  await expect(bar.root.getByText(`1/${n - 1}`, { exact: true })).toBeVisible({ timeout: 3_000 })
})

test('a track removed from the queue stays removed after toggling shuffle', async ({ page }) => {
  await playLateNight(page)
  const bar = playerBar(page)
  await bar.queueButton.click()
  const queue = queuePanel(page)
  await queueItem(queue, lateNightTitles[1]).getByRole('button', { name: 'Remove from queue' }).click()
  await expect(queueItem(queue, lateNightTitles[1])).toHaveCount(0)

  await bar.shuffle.click()
  await expect(bar.shuffle).toHaveAccessibleName('Shuffle on')
  await expect(queueItem(queue, lateNightTitles[1])).toHaveCount(0, { timeout: 3_000 })
  await expect(queueItem(queue, lateNightTitles.at(-1)!)).toHaveCount(1, { timeout: 3_000 })
})

test('add to queue and play next from a track menu', async ({ page }) => {
  await playLateNight(page)
  const bar = playerBar(page)
  const filter = page.getByRole('textbox', { name: 'Search in playlist' })

  await page.getByRole('complementary', { name: 'Primary navigation' }).getByRole('link', { name: /^Liked Songs/ }).click()
  await expect(page).toHaveURL(/\/playlists\/liked$/)
  // Filtered down so each row sits at the top and its menu needs no scrolling
  // (the menu closes on scroll by design).
  const extra = byId(seedPlaylist('gym').track_ids[0]).title
  await filter.fill(extra)
  // The filter is debounced: wait for the list to shrink, or the scroll it
  // causes closes the menu opened meanwhile.
  await expect(page.getByRole('main').locator('li.track-row')).toHaveCount(1)
  await openTrackMenu(trackRow(page, extra))
  await trackMenu(page).getByRole('menuitem', { name: 'Add to queue' }).click()
  await expect(toast(page, 'Added to queue')).toBeVisible()

  const nextUp = byId(seedPlaylist('sunday').track_ids[0]).title
  await filter.fill(nextUp)
  await expect(page.getByRole('main').locator('li.track-row')).toHaveCount(1)
  await openTrackMenu(trackRow(page, nextUp))
  await trackMenu(page).getByRole('menuitem', { name: 'Play next' }).click()
  await expect(toast(page, 'Playing next')).toBeVisible()

  await bar.queueButton.click()
  const rows = queuePanel(page).getByRole('listitem')
  await expect(rows).toHaveCount(lateNightTitles.length + 2)
  await expect(rows.nth(0)).toContainText(lateNightTitles[0])
  await expect(rows.nth(1)).toContainText(nextUp)
  await expect(rows.last()).toContainText(extra)

  await bar.next.click()
  await expectNowPlaying(page, nextUp)
})

test('reaching the end of the queue continues with radio from the library', async ({ page }) => {
  await page.goto('/playlists/liked')
  await page.getByRole('textbox', { name: 'Search in playlist' }).fill('Fuego')
  await expect(page.getByRole('button', { name: /^Play: / })).toHaveCount(1)
  // A one-track queue is already at its tail, so the top-up starts with playback.
  const more = page.waitForResponse((r) => r.url().endsWith('/api/queue/next') && r.ok())
  await page.getByRole('main').getByRole('button', { name: 'Play', exact: true }).click()
  await expectNowPlaying(page, 'Fuego Lento')
  await expectAudible(page)
  await more

  await seekNearEnd(page)
  const bar = playerBar(page)
  await expect(bar.title).not.toContainText('Fuego Lento')
  await expect(bar.root.getByText(/^2\/\d+$/)).toBeVisible()
  await expectAudible(page)
})

test('with little history of your own the continuation brings songs from YouTube Music', async ({ page }) => {
  // The seeded listener has a dozen plays: that is a new listener to the engine.
  await page.goto('/playlists/liked')
  await page.getByRole('textbox', { name: 'Search in playlist' }).fill('Fuego')
  await expect(page.getByRole('button', { name: /^Play: / })).toHaveCount(1)
  const more = page.waitForResponse((r) => r.url().endsWith('/api/queue/next') && r.ok())
  await page.getByRole('main').getByRole('button', { name: 'Play', exact: true }).click()
  await expectNowPlaying(page, 'Fuego Lento')
  const res = await more
  expect(JSON.parse(res.request().postData() ?? '{}').previews).toBeGreaterThan(0)
  const feed = (await res.json()) as { items: { title: string }[]; external: { title: string }[] }
  expect(feed.external.length).toBeGreaterThan(0)
  expect(feed.items.length).toBeGreaterThan(feed.external.length)
  expect(feed.items.length + feed.external.length).toBe(15)

  await playerBar(page).queueButton.click()
  const rows = queuePanel(page).getByRole('listitem')
  await expect(rows).toHaveCount(1 + 15)
  for (const e of feed.external) await expect(queueItem(queuePanel(page), e.title)).toHaveCount(1)
  // spread through the picks, not bunched at the end
  await expect(rows.last()).not.toContainText(feed.external.at(-1)!.title)
})

test('queue, track and position survive a reload @mobile', async ({ page }) => {
  await page.goto('/playlists/pl-late_night')
  await catalogRow(page, lateNightTitles[1]).click()
  await expectNowPlaying(page, lateNightTitles[1])
  await expectAudible(page)
  const bar = playerBar(page)
  await page.locator('audio').evaluate((a: HTMLAudioElement) => { a.currentTime = 12 })
  await bar.pause.click()
  await expect.poll(() =>
    page.evaluate(() => [
      JSON.parse(localStorage.getItem('ytdl.player.position') ?? 'null')?.at,
      JSON.parse(localStorage.getItem('ytdl.player.pos') ?? 'null')?.pos,
    ]),
  ).toEqual([12, 1])

  await page.reload()
  await expectNowPlaying(page, lateNightTitles[1])
  await expect(bar.play).toBeVisible()
  await expect(bar.seek).toHaveAttribute('aria-valuenow', '12')
  expect((await audioState(page)).paused).toBe(true)

  await bar.play.click()
  await expectAudible(page)
  expect((await audioState(page)).time).toBeGreaterThanOrEqual(12)
})

test('picking the restored track again plays it from the start', async ({ page }) => {
  await page.goto('/playlists/pl-late_night')
  await catalogRow(page, lateNightTitles[1]).click()
  await expectAudible(page)
  const bar = playerBar(page)
  await page.locator('audio').evaluate((a: HTMLAudioElement) => { a.currentTime = 12 })
  await bar.pause.click()
  await expect.poll(() => page.evaluate(() => JSON.parse(localStorage.getItem('ytdl.player.position') ?? 'null')?.at)).toBe(12)

  await page.reload()
  await expectNowPlaying(page, lateNightTitles[1])
  await expect(bar.play).toBeVisible()
  await catalogRow(page, lateNightTitles[1]).click()
  await expectAudible(page)
  expect((await audioState(page)).time).toBeLessThan(12)
})

test('now playing mirrors the queue, skips, and links back to where it plays from', async ({ page }) => {
  await playLateNight(page)
  await page.getByRole('complementary', { name: 'Primary navigation' }).getByRole('link', { name: 'Home' }).click()
  await expect(page).toHaveURL(/\/$/)

  await playerBar(page).open.click()
  const np = nowPlaying(page)
  await expect(np.root).toBeVisible()
  await expect(np.root.getByRole('heading', { name: lateNightTitles[0] })).toBeVisible()
  await expect(np.queue.getByRole('heading', { name: 'Up next' })).toBeVisible()
  for (const title of lateNightTitles) await expect(queueItem(np.queue, title)).toHaveCount(1)

  await np.next.click()
  await expectNowPlaying(page, lateNightTitles[1])
  await expect(np.root.getByRole('heading', { name: lateNightTitles[1] })).toBeVisible()
  await jumpTo(np.queue, lateNightTitles[3])
  await expectNowPlaying(page, lateNightTitles[3])

  await expect(np.root.getByText('Playing from')).toBeVisible()
  await np.root.getByRole('link', { name: lateNight.name }).click()
  await expect(np.root).toBeHidden()
  await expect(page).toHaveURL(/\/playlists\/pl-late_night$/)
  await expect(page.getByRole('heading', { level: 1, name: lateNight.name })).toBeVisible()

  await playerBar(page).title.click()
  await expect(np.root).toBeVisible()
  await np.close.click()
  await expect(np.root).toBeHidden()
})

test('Escape closes the menu over now playing, also after the song changes', async ({ page }) => {
  await playLateNight(page)
  await playerBar(page).open.click()
  const np = nowPlaying(page)
  const menu = page.getByRole('menu', { name: 'Sleep timer' })
  await np.root.getByRole('button', { name: 'Sleep timer' }).click()
  await expect(menu).toBeVisible()

  // The player redraws under the open menu.
  await seekNearEnd(page)
  await expect(np.root.getByRole('heading', { name: lateNightTitles[1] })).toBeVisible()
  await expect(menu).toBeVisible()

  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()
  await expect(np.root).toBeVisible()
  await page.keyboard.press('Escape')
  await expect(np.root).toBeHidden()
})

test('the sleep timer menu sets, shows and clears a timer', async ({ page }) => {
  await playLateNight(page)
  await playerBar(page).open.click()
  const np = nowPlaying(page)
  const sleep = np.root.getByRole('button', { name: 'Sleep timer' })
  const menu = page.getByRole('menu', { name: 'Sleep timer' })

  await sleep.click()
  for (const option of ['15 min', '30 min', '45 min', '60 min', 'End of song']) {
    await expect(menu.getByRole('menuitem', { name: option })).toBeVisible()
  }
  await expect(menu.getByRole('menuitem', { name: 'Turn off timer' })).toHaveCount(0)
  await menu.getByRole('menuitem', { name: '15 min' }).click()
  await expect(menu).toBeHidden()
  await expect(toast(page, 'Sleep timer: 15 min')).toBeVisible()
  await expect(sleep).toContainText('Pauses in 15 min')
  await expect(np.root).toBeVisible()

  await sleep.click()
  await menu.getByRole('menuitem', { name: 'Turn off timer' }).click()
  await expect(toast(page, 'Sleep timer off')).toBeVisible()
  await expect(sleep).not.toContainText('Pauses in')

  // "End of song" pauses on the current track instead of moving on.
  await sleep.click()
  await menu.getByRole('menuitem', { name: 'End of song' }).click()
  await expect(sleep).toContainText('End of song')
  await seekNearEnd(page, 2)
  await expect.poll(async () => (await audioState(page)).paused).toBe(true)
  await expect(np.play).toBeVisible()
  await expectNowPlaying(page, lateNightTitles[0])
  await expect(sleep).not.toContainText('End of song')
})

test('a sleep timer pauses playback when its time is up', async ({ page }) => {
  await page.clock.install()
  await playLateNight(page)
  await playerBar(page).open.click()
  await nowPlaying(page).root.getByRole('button', { name: 'Sleep timer' }).click()
  await page.getByRole('menu', { name: 'Sleep timer' }).getByRole('menuitem', { name: '15 min' }).click()

  await page.clock.fastForward('14:00')
  expect((await audioState(page)).paused).toBe(false)
  await page.clock.fastForward('01:01')
  await expect.poll(async () => (await audioState(page)).paused).toBe(true)
  await expect(nowPlaying(page).play).toBeVisible()
})

test('a sleep timer leaves a manual pause alone', async ({ page }) => {
  // SleepMenu captures `p.isPlaying && p.togglePlay()` when the timer is set;
  // if the user pauses before it fires, the stale toggle resumes playback.
  await page.clock.install()
  await playLateNight(page)
  await playerBar(page).open.click()
  const np = nowPlaying(page)
  await np.root.getByRole('button', { name: 'Sleep timer' }).click()
  await page.getByRole('menu', { name: 'Sleep timer' }).getByRole('menuitem', { name: '15 min' }).click()

  await np.pause.click()
  await expect.poll(async () => (await audioState(page)).paused).toBe(true)
  await page.clock.fastForward('15:01')
  await expect(np.play).toBeVisible()
  expect((await audioState(page)).paused).toBe(true)
})

test('keyboard shortcuts control playback', async ({ page }) => {
  await playLateNight(page)
  const bar = playerBar(page)
  await releaseFocus(page)

  await page.keyboard.press('Space')
  await expect(bar.play).toBeVisible()
  await page.keyboard.press('Space')
  await expect(bar.pause).toBeVisible()

  // ← / → seek from the position the player shows, so let it catch up first.
  await page.locator('audio').evaluate((a: HTMLAudioElement) => { a.currentTime = 10 })
  await expect(bar.seek).toHaveAttribute('aria-valuenow', /^1[01]$/)
  await page.keyboard.press('ArrowRight')
  await expect.poll(async () => (await audioState(page)).time).toBeGreaterThanOrEqual(15)
  expect((await audioState(page)).time).toBeLessThan(19)
  await page.keyboard.press('ArrowLeft')
  await expect.poll(async () => (await audioState(page)).time).toBeLessThan(14)

  // Plain ↑ / ↓ scroll the page; volume takes Shift.
  await page.keyboard.press('ArrowDown')
  expect((await audioState(page)).volume).toBe(1)
  await page.keyboard.press('Shift+ArrowDown')
  await expect.poll(async () => (await audioState(page)).volume).toBeCloseTo(0.95, 2)
  await page.keyboard.press('Shift+ArrowUp')
  await expect.poll(async () => (await audioState(page)).volume).toBeCloseTo(1, 2)

  await page.keyboard.press('Shift+ArrowRight')
  await expectNowPlaying(page, lateNightTitles[1])
  await page.keyboard.press('Shift+ArrowLeft')
  await expectNowPlaying(page, lateNightTitles[0])
  await page.keyboard.press('s')
  await expect(bar.shuffle).toHaveAttribute('aria-pressed', 'true')
  await page.keyboard.press('r')
  await expect(bar.repeat).toHaveAccessibleName('Repeat: all')
  await page.keyboard.press('m')
  await expect.poll(async () => (await audioState(page)).volume).toBe(0)
  await expect(bar.mute).toHaveAccessibleName('Unmute')
})

test('L likes and unlikes the current track', async ({ page, apiURL }) => {
  const id = lateNight.track_ids[0]
  await playLateNight(page)
  const bar = playerBar(page)
  // Every Late Night track is in the seeded Liked Songs.
  await expect(bar.like).toHaveAccessibleName('Remove from Liked Songs')
  await expect(bar.like).toHaveAttribute('aria-pressed', 'true')
  await releaseFocus(page)

  await page.keyboard.press('l')
  await expect(toast(page, 'Removed from Liked Songs')).toBeVisible()
  await expect(bar.like).toHaveAccessibleName('Save to Liked Songs')
  await expect(bar.like).toHaveAttribute('aria-pressed', 'false')
  await expect(trackRow(page, lateNightTitles[0]).getByRole('button', { name: 'Save to Liked Songs' })).toBeVisible()
  await expect.poll(() => libraryIds(page, apiURL)).not.toContain(id)

  await page.keyboard.press('L')
  await expect(toast(page, 'Saved to Liked Songs')).toBeVisible()
  await expect(bar.like).toHaveAccessibleName('Remove from Liked Songs')
  await expect.poll(() => libraryIds(page, apiURL)).toContain(id)
})

test('closing the player stops playback and hides the bar', async ({ page }) => {
  await playLateNight(page)
  await playerBar(page).close.click()
  await expect(playerBar(page).root).toBeHidden()
  await expect.poll(async () => (await audioState(page)).paused).toBe(true)
})

test('a restored song that fails to load stays paused instead of starting the next', async ({ page }) => {
  await page.goto('/playlists/pl-late_night')
  await catalogRow(page, lateNightTitles[1]).click()
  await expectAudible(page)
  const bar = playerBar(page)
  await bar.pause.click()

  let gone = true
  await page.route(`**/api/track/${lateNight.track_ids[1]}/stream**`, (route) =>
    gone ? route.fulfill({ status: 502, body: 'deploying' }) : route.fallback())
  await page.reload()
  await expectNowPlaying(page, lateNightTitles[1])
  await expect.poll(async () => (await audioState(page)).src).toContain(lateNight.track_ids[1])
  await page.waitForTimeout(1_500)
  await expectNowPlaying(page, lateNightTitles[1])
  expect((await audioState(page)).paused).toBe(true)
  await expect(bar.play).toBeVisible()

  gone = false
  await bar.play.click()
  await expectAudible(page)
  await expectNowPlaying(page, lateNightTitles[1])
})

test('repeat-all over a single song plays it again', async ({ page }) => {
  // A one-song queue: nothing from the engine tops it up.
  await page.route('**/api/queue/next', (r) => r.fulfill({ json: { items: [], external: [] } }))
  await page.goto('/playlists/liked')
  await page.getByRole('textbox', { name: 'Search in playlist' }).fill('Fuego')
  await expect(page.getByRole('button', { name: /^Play: / })).toHaveCount(1)
  await page.getByRole('main').getByRole('button', { name: 'Play', exact: true }).click()
  await expectNowPlaying(page, 'Fuego Lento')
  const bar = playerBar(page)
  await bar.repeat.click()
  await expect(bar.repeat).toHaveAccessibleName('Repeat: all')
  await expectAudible(page)

  await seekNearEnd(page)
  await expect.poll(async () => (await audioState(page)).time).toBeLessThan(5)
  await expectAudible(page)
  await expectNowPlaying(page, 'Fuego Lento')
})

test('starting a song in another tab pauses this one, and a reload brings back the last to play', async ({ page, context }) => {
  await playLateNight(page)
  const other = await context.newPage()
  await other.goto('/playlists/liked')
  await other.getByRole('textbox', { name: 'Search in playlist' }).fill('Fuego')
  await expect(other.getByRole('button', { name: /^Play: / })).toHaveCount(1)
  await other.getByRole('main').getByRole('button', { name: 'Play', exact: true }).click()
  await expectNowPlaying(other, 'Fuego Lento')
  await expectAudible(other)
  await expect.poll(async () => (await audioState(page)).paused).toBe(true)

  // The paused tab saves nothing over it.
  await page.evaluate(() => document.dispatchEvent(new Event('visibilitychange')))
  await other.reload()
  await expectNowPlaying(other, 'Fuego Lento')

  // Playing again takes it back, queue included, and closing the other tab
  // doesn't save over it.
  await playerBar(page).play.click()
  await expectAudible(page)
  await other.close()
  await page.reload()
  await expectNowPlaying(page, lateNightTitles[0])
})

test('naming the saved queue can be called off, and a failed save leaves no empty playlist', async ({ page, apiURL }) => {
  await playLateNight(page)
  await playerBar(page).queueButton.click()
  const queue = queuePanel(page)
  const name = queue.getByRole('textbox', { name: 'Playlist name' })
  await queue.getByRole('button', { name: 'Save as playlist' }).click()
  await name.press('Escape')
  await expect(name).toBeHidden()
  await expect(queue).toBeVisible()
  await queue.getByRole('button', { name: 'Save as playlist' }).click()
  await queue.getByRole('button', { name: 'Cancel' }).click()
  await expect(name).toBeHidden()

  const listed = async () => {
    const res = await page.request.get(`${apiURL}/api/playlists`)
    return ((await res.json()) as { items: { name: string }[] }).items.filter((p) => p.name === 'Half Saved').length
  }
  await page.route('**/api/playlists/*/tracks/bulk', (r) => r.abort())
  await queue.getByRole('button', { name: 'Save as playlist' }).click()
  await name.fill('Half Saved')
  await queue.getByRole('button', { name: 'Save', exact: true }).click()
  await expect(name).toBeVisible()
  await expect.poll(listed).toBe(0)
})

test('with no connection the next song waits, and plays once the connection is back', async ({ page, context }) => {
  await playLateNight(page)
  await context.setOffline(true)
  await playerBar(page).next.click()
  await expectNowPlaying(page, lateNightTitles[1])
  await expect(toast(page, 'No connection: playback stopped')).toBeVisible()
  await expect.poll(async () => (await audioState(page)).src).toContain(lateNight.track_ids[1])
  expect((await audioState(page)).paused).toBe(true)

  await context.setOffline(false)
  await expectAudible(page)
  await expectNowPlaying(page, lateNightTitles[1])
})

test('a tab opened beside one with a song open does not log that song as its own', async ({ page, context }) => {
  await playLateNight(page)
  await playerBar(page).pause.click()
  await queueSaved(page)
  // Left a while ago: a start alone would log it as a late listen.
  await page.evaluate(() => {
    const rec = JSON.parse(localStorage.getItem('ytdl.player.position') ?? '{}')
    localStorage.setItem('ytdl.player.position', JSON.stringify({ ...rec, heard: 5, ts: Date.now() - 40 * 60_000 }))
  })
  const other = await context.newPage()
  const listens: string[] = []
  other.on('request', (r) => {
    if (r.method() === 'POST' && new URL(r.url()).pathname === '/api/track/listen') listens.push(r.postData() ?? '')
  })
  await other.goto('/')
  await expectNowPlaying(other, lateNightTitles[0])
  await other.waitForTimeout(2_500)
  expect(listens).toEqual([])
})

test('stopping in a tab whose companion has closed clears the saved queue', async ({ page, context }) => {
  await playLateNight(page)
  await queueSaved(page)
  const other = await context.newPage()
  await other.goto('/')
  await expectNowPlaying(other, lateNightTitles[0])
  await page.close()
  await other.getByRole('button', { name: 'Stop and close' }).click()
  await expect(playerBar(other).root).toBeHidden()
  await other.waitForTimeout(2_000)
  await other.reload()
  await expect(other.getByRole('heading', { level: 1 }).first()).toBeVisible()
  await expect(playerBar(other).root).toBeHidden()
})

// The actions the page gives the OS's media session (lock screen, media keys).
const recordMediaActions = (page: Page) =>
  page.addInitScript(() => {
    const actions = new Set<string>()
    ;(window as unknown as { mediaActions: Set<string> }).mediaActions = actions
    const set = navigator.mediaSession.setActionHandler.bind(navigator.mediaSession)
    navigator.mediaSession.setActionHandler = (action, handler) => {
      if (handler) actions.add(action)
      else actions.delete(action)
      set(action, handler)
    }
  })
const mediaActions = (page: Page) =>
  page.evaluate(() => [...(window as unknown as { mediaActions: Set<string> }).mediaActions].sort())

test('the media session can skip tracks and seek', async ({ page }) => {
  await recordMediaActions(page)
  await playLateNight(page)
  await expect.poll(() => mediaActions(page)).toEqual(
    ['nexttrack', 'pause', 'play', 'previoustrack', 'seekbackward', 'seekforward', 'seekto', 'stop'],
  )
})

test.describe('on an iPhone', () => {
  test.use({
    userAgent:
      'Mozilla/5.0 (iPhone; CPU iPhone OS 18_0 like Mac OS X) AppleWebKit/605.1.15 (KHTML, like Gecko) Version/18.0 Mobile/15E148 Safari/604.1',
  })

  test('the lock screen gets previous and next, not the -10/+10 s of a podcast', async ({ page }) => {
    await recordMediaActions(page)
    await playLateNight(page)
    await expect.poll(() => mediaActions(page)).toEqual(['nexttrack', 'pause', 'play', 'previoustrack', 'seekto', 'stop'])
  })
})
