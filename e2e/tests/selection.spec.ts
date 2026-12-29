// Selecting many songs of a list and acting on them (docs/SELECTION.md).
import type { APIRequestContext, Locator, Page } from '@playwright/test'
import {
  byId,
  expect,
  expectAudible,
  expectNowPlaying,
  liked,
  openTrackMenu,
  playerBar,
  seedPlaylist,
  test,
  toast,
  track,
  trackMenu,
  trackRow,
} from './fixtures'
import { fakeNative, type NativeFake } from './nativeFake'

const titlesOf = (key: string) => seedPlaylist(key).track_ids.map((id) => byId(id).title)
const lateNight = titlesOf('late_night')
const gym = titlesOf('gym')
const sunday = titlesOf('sunday')

const main = (page: Page) => page.getByRole('main')
const bar = (page: Page) => page.getByRole('toolbar', { name: 'Select songs' })
const count = (page: Page, n: number) => expect(bar(page).getByText(`${n} selected`, { exact: true })).toBeVisible()
/** A row while selecting: one checkbox. */
const box = (page: Page, title: string) => page.getByRole('checkbox', { name: `Select "${title}"`, exact: true })
/** The songs selected, down the page. */
const picked = (page: Page) => page.locator('li.track-row.is-picked .track-title')
/** What a playlist lists, without the recommendations under it. */
const listed = (page: Page) => main(page).locator('li.track-row:not(section li) .track-title')

/** An action of the bar, in its ⋯ menu when it doesn't fit. */
async function act(page: Page, name: string) {
  const direct = bar(page).getByRole('button', { name, exact: true })
  const more = bar(page).getByRole('button', { name: 'More options' })
  await expect(direct.or(more).first()).toBeEnabled()
  if (await direct.isVisible()) return direct.click()
  await more.click()
  await page.getByRole('menuitem', { name, exact: true }).click()
}

/** A page's own ⋯ menu → Select songs. */
async function selectSongs(page: Page) {
  await main(page).getByRole('button', { name: 'More options', exact: true }).click()
  await page.getByRole('menuitem', { name: 'Select songs' }).click()
  await count(page, 0)
}

async function pickPlaylist(page: Page, name: string, title = 'Add to playlist'): Promise<Locator> {
  const sheet = page.getByRole('dialog', { name: title })
  await sheet.getByRole('button', { name: new RegExp(`^${name}`) }).click()
  return sheet
}

const inPlaylist = async (request: APIRequestContext, apiURL: string, id: string) => {
  const { tracks } = (await (await request.get(`${apiURL}/api/playlists/${id}`)).json()) as { tracks: { title: string }[] }
  return tracks.map((x) => x.title)
}
const inLibrary = async (request: APIRequestContext, apiURL: string) => {
  const { items } = (await (await request.get(`${apiURL}/api/library`)).json()) as { items: { title: string }[] }
  return items.map((x) => x.title)
}

test.describe('picking songs', () => {
  test("Select in a song's menu starts with it, and a click then picks instead of playing @mobile", async ({ page }) => {
    await page.goto('/playlists/pl-late_night')
    await openTrackMenu(trackRow(page, lateNight[1]))
    await trackMenu(page).getByRole('menuitem', { name: 'Select', exact: true }).click()
    await count(page, 1)
    await expect(box(page, lateNight[1])).toBeChecked()
    await expect(box(page, lateNight[1])).toBeFocused()
    await expect(box(page, lateNight[0])).not.toBeChecked()
    // One thing to do with a row: its own buttons step aside.
    await expect(main(page).getByRole('button', { name: `Options for ${lateNight[0]}` })).toHaveCount(0)

    await box(page, lateNight[3]).click()
    await box(page, lateNight[1]).click()
    await expect(picked(page)).toHaveText([lateNight[3]])
    await expect(playerBar(page).root).toHaveCount(0)

    // None left, and still selecting; there's nothing to act on, though.
    await box(page, lateNight[3]).click()
    await count(page, 0)
    await expect(bar(page).getByRole('button', { name: 'Play next' })).toBeDisabled()

    await bar(page).getByRole('button', { name: 'Close' }).click()
    await expect(bar(page)).toHaveCount(0)
    await expect(trackRow(page, lateNight[0])).toBeVisible()
  })

  test('Ctrl+click picks one and Shift+click everything from the last one', async ({ page }) => {
    await page.goto('/playlists/pl-late_night')
    await trackRow(page, lateNight[4]).getByRole('button', { name: /^Play: / }).click({ modifiers: ['Control'] })
    await count(page, 1)
    await box(page, lateNight[2]).click({ modifiers: ['Shift'] })
    await expect(picked(page)).toHaveText(lateNight.slice(2, 5))
    // The end of that one is where the next starts.
    await box(page, lateNight[0]).click({ modifiers: ['Shift'] })
    await expect(picked(page)).toHaveText(lateNight.slice(0, 5))
    await box(page, lateNight[1]).click({ modifiers: ['Control'] })
    await expect(picked(page)).toHaveText([lateNight[0], ...lateNight.slice(2, 5)])
    await expect(playerBar(page).root).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(bar(page)).toHaveCount(0)

    // Shift alone starts too, with that one.
    await trackRow(page, lateNight[3]).getByRole('button', { name: /^Play: / }).click({ modifiers: ['Shift'] })
    await expect(picked(page)).toHaveText([lateNight[3]])
  })

  test('Ctrl+A takes the whole list, and the button clears it', async ({ page }) => {
    await page.goto('/playlists/pl-late_night')
    await selectSongs(page)
    await page.keyboard.press('Control+a')
    await expect(picked(page)).toHaveText(lateNight)
    await bar(page).getByRole('button', { name: 'Clear selection' }).click()
    await count(page, 0)
    await bar(page).getByRole('button', { name: 'Select all' }).click()
    await count(page, lateNight.length)
    // Another page, and it's over.
    await page.getByRole('link', { name: 'Library' }).first().click()
    await expect(bar(page)).toHaveCount(0)
    await page.goBack()
    await expect(trackRow(page, lateNight[0])).toBeVisible()
    await expect(bar(page)).toHaveCount(0)
  })

  test('with a filter, all is what it shows, on top of what was picked', async ({ page }) => {
    await page.goto('/playlists/liked')
    // The last one liked, at the top.
    const other = liked.at(-1)!
    await trackRow(page, other.title).getByRole('button', { name: /^Play: / }).click({ modifiers: ['Control'] })
    const filter = main(page).getByRole('textbox', { name: 'Search in playlist' })
    await filter.fill('luna vega')
    const luna = liked.filter((x) => x.artist === 'Luna Vega')
    await expect(listed(page)).toHaveCount(luna.length)
    // In the field, Ctrl+A is the field's.
    await filter.press('Control+a')
    await count(page, 1)
    await bar(page).getByRole('button', { name: 'Select all' }).click()
    await count(page, luna.length + 1)
    await filter.fill('')
    await expect(box(page, other.title)).toBeChecked()
    await count(page, luna.length + 1)
  })
})

test('Play next and Add to queue take the songs in the order of the list', async ({ page }) => {
  await page.route('**/api/queue/next', (r) => r.fulfill({ json: { items: [], external: [] } }))
  await page.goto('/playlists/pl-gym')
  await trackRow(page, gym[0]).getByRole('button', { name: /^Play: / }).click()
  await expectNowPlaying(page, gym[0])
  await expectAudible(page)
  await page.getByRole('link', { name: 'Late Night Drive' }).first().click()
  for (const i of [3, 1]) {
    await page.locator('li.track-row', { hasText: lateNight[i] }).locator('.track-main').click({ modifiers: ['Control'] })
  }
  await act(page, 'Play next')
  await expect(toast(page, '2 songs added to queue')).toBeVisible()
  await expect(bar(page)).toHaveCount(0)
  for (const i of [5, 0]) {
    await page.locator('li.track-row', { hasText: lateNight[i] }).locator('.track-main').click({ modifiers: ['Control'] })
  }
  await act(page, 'Add to queue')
  await expect(bar(page)).toHaveCount(0)
  await playerBar(page).queueButton.click()
  const queue = page.getByRole('complementary', { name: 'Queue' })
  const order = [gym[0], lateNight[1], lateNight[3], ...gym.slice(1), lateNight[0], lateNight[5]]
  await expect
    .poll(async () => {
      const text = await queue.innerText()
      return order.map((x) => text.indexOf(x)).every((at, i, all) => at >= 0 && (i === 0 || at > all[i - 1]))
    })
    .toBe(true)
})

test.describe('in a playlist of mine', () => {
  test('songs are added to another one', async ({ page, request, apiURL }) => {
    await page.goto('/playlists/pl-late_night')
    await selectSongs(page)
    await box(page, lateNight[2]).click()
    await box(page, lateNight[0]).click()
    await act(page, 'Add to playlist')
    await pickPlaylist(page, 'Sunday Chill')
    await expect(toast(page, '2 songs added to Sunday Chill')).toBeVisible()
    await expect(bar(page)).toHaveCount(0)
    await expect(listed(page)).toHaveText(lateNight)
    expect(await inPlaylist(request, apiURL, 'pl-sunday')).toEqual([...sunday, lateNight[0], lateNight[2]])

    // Again: it has them already.
    await selectSongs(page)
    await box(page, lateNight[0]).click()
    await act(page, 'Add to playlist')
    await pickPlaylist(page, 'Sunday Chill')
    await expect(toast(page, 'Already in Sunday Chill')).toBeVisible()
  })

  test('songs taken out go back where they were', async ({ page, request, apiURL }) => {
    await page.goto('/playlists/pl-late_night')
    await selectSongs(page)
    for (const i of [4, 0, 2]) await box(page, lateNight[i]).click()
    await act(page, 'Remove from this playlist')
    const left = [lateNight[1], lateNight[3], lateNight[5]]
    await expect(listed(page)).toHaveText(left)
    await expect(toast(page, '3 songs removed from the playlist')).toBeVisible()
    await expect(bar(page)).toHaveCount(0)
    expect(await inPlaylist(request, apiURL, 'pl-late_night')).toEqual(left)

    await page.getByRole('button', { name: 'Undo' }).click()
    await expect(listed(page)).toHaveText(lateNight)
    await expect.poll(() => inPlaylist(request, apiURL, 'pl-late_night')).toEqual(lateNight)
    await page.reload()
    await expect(listed(page)).toHaveText(lateNight)
  })

  test('songs move to another one, and back', async ({ page, request, apiURL }) => {
    // One of them is there already: undoing must leave it.
    const [has, ...rest] = [lateNight[1], lateNight[4]]
    await request.post(`${apiURL}/api/playlists/pl-sunday/tracks`, { data: { video_id: track(has).id, codec: 'mp3', bitrate: '320' } })
    await page.goto('/playlists/pl-late_night')
    await selectSongs(page)
    await box(page, lateNight[4]).click()
    await box(page, lateNight[1]).click()
    await act(page, 'Move to another playlist')
    const sheet = page.getByRole('dialog', { name: 'Move to another playlist' })
    await expect(sheet.getByRole('button', { name: /^Gym Rotation/ })).toBeVisible()
    await expect(sheet.getByRole('button', { name: /^Late Night Drive/ })).toHaveCount(0)
    await pickPlaylist(page, 'Sunday Chill', 'Move to another playlist')
    await expect(toast(page, '2 songs moved to Sunday Chill')).toBeVisible()
    await expect(bar(page)).toHaveCount(0)
    const left = lateNight.filter((_, i) => i !== 1 && i !== 4)
    await expect(listed(page)).toHaveText(left)
    expect(await inPlaylist(request, apiURL, 'pl-late_night')).toEqual(left)
    expect(await inPlaylist(request, apiURL, 'pl-sunday')).toEqual([...sunday, has, ...rest])

    await page.getByRole('button', { name: 'Undo' }).click()
    await expect(listed(page)).toHaveText(lateNight)
    await expect.poll(() => inPlaylist(request, apiURL, 'pl-sunday')).toEqual([...sunday, has])
    expect(await inPlaylist(request, apiURL, 'pl-late_night')).toEqual(lateNight)
  })

  test('what fails with no connection keeps the songs selected', async ({ page }) => {
    await page.goto('/playlists/pl-late_night')
    await selectSongs(page)
    await box(page, lateNight[1]).click()
    await box(page, lateNight[2]).click()
    await page.route('**/api/**', (r) => r.abort('internetdisconnected'))
    await act(page, 'Remove from this playlist')
    await expect(toast(page, "Can't reach the server").first()).toBeVisible()
    await expect(listed(page)).toHaveText(lateNight)
    await expect(picked(page)).toHaveText([lateNight[1], lateNight[2]])
    await act(page, 'Remove from Liked Songs')
    await expect(toast(page, "Can't reach the server").first()).toBeVisible()
    await count(page, 2)

    await page.unroute('**/api/**')
    await act(page, 'Remove from this playlist')
    await expect(listed(page)).toHaveText(lateNight.filter((_, i) => i !== 1 && i !== 2))
    await expect(bar(page)).toHaveCount(0)
  })
})

test("someone else's playlist can only be copied from", async ({ page }) => {
  await page.goto('/playlists/pl-marta_picks')
  await selectSongs(page)
  await expect(bar(page).getByRole('button', { name: 'Add to playlist' })).toBeVisible()
  await expect(bar(page).getByRole('button', { name: 'Move to another playlist' })).toHaveCount(0)
  await expect(bar(page).getByRole('button', { name: 'Remove from this playlist' })).toHaveCount(0)
})

test('Liked Songs: many are unliked at once, and it can be undone @mobile', async ({ page, request, apiURL }) => {
  await page.goto('/playlists/liked')
  await expect(listed(page).nth(1)).toBeVisible()
  const [first, second] = await listed(page).allInnerTexts()
  const total = liked.length
  await selectSongs(page)
  await box(page, first).click()
  await box(page, second).click()
  await act(page, 'Remove from Liked Songs')
  await expect(toast(page, '2 songs removed from Liked Songs')).toBeVisible()
  await expect(bar(page)).toHaveCount(0)
  await expect(main(page).getByText(`${total - 2} songs`)).toBeVisible()
  await expect(trackRow(page, first)).toHaveCount(0)
  expect(await inLibrary(request, apiURL)).toHaveLength(total - 2)

  await page.getByRole('button', { name: 'Undo' }).click()
  await expect(main(page).getByText(`${total} songs`)).toBeVisible()
  await expect.poll(async () => (await inLibrary(request, apiURL)).sort()).toEqual(liked.map((x) => x.title).sort())
})

test('a mixed selection: hearts for the ones not liked, and the ones on YouTube Music download into the playlist', async ({ page, request, apiURL }) => {
  const [local, remote] = [track('Static Bloom'), track('Thunder Road Again')]
  await page.goto('/search?q=velvet+static&type=songs')
  const row = (title: string) => main(page).locator('li.track-row', { hasText: title }).first()
  await expect(row(remote.title)).toBeVisible()
  await openTrackMenu(row(remote.title))
  await trackMenu(page).getByRole('menuitem', { name: 'Select', exact: true }).click()
  // On its own it has no ♥ to give.
  await expect(bar(page).getByRole('button', { name: 'Save to Liked Songs' })).toHaveCount(0)
  await expect(bar(page).getByRole('button', { name: 'Download to library' })).toHaveCount(1)
  await row(local.title).locator('.track-main').click()
  await count(page, 2)

  await act(page, 'Add to playlist')
  await pickPlaylist(page, 'Sunday Chill')
  await expect(toast(page, '1 song added to Sunday Chill')).toBeVisible()
  await expect(toast(page, 'Downloading 1 song')).toBeVisible()
  await expect(bar(page)).toHaveCount(0)
  await expect.poll(() => inPlaylist(request, apiURL, 'pl-sunday'), { timeout: 20_000 }).toEqual([...sunday, local.title, remote.title])

  // Landed: a downloaded song like the other.
  await expect(row(remote.title).getByRole('button', { name: 'Save to Liked Songs' })).toBeVisible({ timeout: 20_000 })
  await row(local.title).locator('.track-main').click({ modifiers: ['Control'] })
  await row(remote.title).locator('.track-main').click()
  await act(page, 'Save to Liked Songs')
  await expect(toast(page, '2 songs saved to Liked Songs')).toBeVisible()
  await expect(row(local.title).getByRole('button', { name: 'Remove from Liked Songs' })).toBeVisible()
  await expect(row(remote.title).getByRole('button', { name: 'Remove from Liked Songs' })).toBeVisible()
  expect(await inLibrary(request, apiURL)).toEqual(expect.arrayContaining([local.title, remote.title]))
})

test('songs on YouTube Music download to the library', async ({ page, request, apiURL }) => {
  const songs = [track('Thunder Road Again'), track('Velvet Hour')]
  await page.goto('/search?q=velvet+static&type=songs')
  for (const s of songs) {
    await main(page).locator('li.track-row', { hasText: s.title }).first().locator('.track-main').click({ modifiers: ['Control'] })
  }
  await act(page, 'Download to library')
  await expect(toast(page, 'Downloading 2 songs')).toBeVisible()
  await expect(bar(page)).toHaveCount(0)
  await expect
    .poll(() => inLibrary(request, apiURL), { timeout: 20_000 })
    .toEqual(expect.arrayContaining(songs.map((x) => x.title)))
})

test.describe('on the phone', () => {
  test('the bar sits over the player and leaves the last song in sight @mobile', async ({ page, isMobile }) => {
    test.skip(!isMobile, 'the phone layout')
    await page.goto('/playlists/pl-late_night')
    await trackRow(page, lateNight[0]).getByRole('button', { name: /^Play: / }).click()
    await expectAudible(page)
    await selectSongs(page)
    const bottom = async (l: Locator) => {
      const b = (await l.boundingBox())!
      return b.y + b.height
    }
    const top = async (l: Locator) => (await l.boundingBox())!.y
    const player = await top(playerBar(page).root)
    await expect.poll(() => bottom(bar(page))).toBeLessThanOrEqual(player)
    await page.evaluate(() => window.scrollTo(0, document.documentElement.scrollHeight))
    const last = main(page).locator('li.track-row').last()
    const over = await top(bar(page))
    await expect.poll(() => bottom(last)).toBeLessThanOrEqual(over)

    // What doesn't fit is under ⋯.
    // The row is all checkbox, up to where its ⋯ was.
    const row = main(page).locator('li.track-row', { hasText: lateNight[5] })
    await row.scrollIntoViewIfNeeded()
    const at = (await row.boundingBox())!
    await page.touchscreen.tap(at.x + at.width - 20, at.y + at.height / 2)
    await expect(box(page, lateNight[5])).toBeChecked()
    await bar(page).getByRole('button', { name: 'More options' }).click()
    await expect(page.getByRole('menuitem').first()).toBeVisible()
    // Esc, like Android's back, closes the menu first and then the selection.
    await page.keyboard.press('Escape')
    await expect(page.getByRole('menuitem')).toHaveCount(0)
    await count(page, 1)
    await page.keyboard.press('Escape')
    await expect(bar(page)).toHaveCount(0)
  })

  test("the phone's copy of a playlist follows what's taken out of it, and what's put back", async ({ page }) => {
    const fake = await fakeNative(page)
    await page.goto('/playlists/pl-gym')
    await main(page).getByRole('button', { name: /^Save offline/ }).click()
    await expect(main(page).getByRole('button', { name: 'Remove offline copy' })).toBeVisible({ timeout: 20_000 })
    await selectSongs(page)
    await box(page, gym[1]).click()
    await box(page, gym[3]).click()
    await act(page, 'Remove from this playlist')
    await expect.poll(() => savedOrder(fake), { timeout: 15_000 }).toEqual([gym[0], gym[2], gym[4]])
    await page.getByRole('button', { name: 'Undo' }).click()
    await expect(listed(page)).toHaveText(gym)
    await expect.poll(() => savedOrder(fake), { timeout: 20_000 }).toEqual(gym)
  })
})

/** The songs of the gym playlist in the phone's manifest, in its order. */
function savedOrder(fake: NativeFake): string[] {
  const f = fake.files.get('offline/manifest.json')
  if (!f) return []
  const { playlists } = JSON.parse(f.data.toString('utf8')) as { playlists: Record<string, { id?: string; order?: string[] }> }
  const list = Object.values(playlists).find((c) => c.id === 'pl-gym')
  return (list?.order ?? []).map((k) => byId(k.split('|')[0]).title)
}
