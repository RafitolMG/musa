import type { Locator, Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import {
  byId,
  catalogRow,
  expect,
  expectAudible,
  expectNowPlaying,
  library,
  liked,
  openFullCatalog,
  openTrackMenu,
  playlistRows,
  seedPlaylist,
  test,
  toast,
  trackMenu,
  trackRow,
} from './fixtures'

const lateNight = seedPlaylist('late_night')
const lateNightTitles = lateNight.track_ids.map((id) => byId(id).title)
const sundayTitles = seedPlaylist('sunday').track_ids.map((id) => byId(id).title)

const main = (page: Page) => page.getByRole('main')
const sidebar = (page: Page) => page.getByRole('complementary', { name: 'Primary navigation' })
const esc = (s: string) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
/** A playlist card in the library: named by its title (after the private badge) and track count. */
const card = (page: Page, name: string) =>
  main(page).getByRole('link', { name: new RegExp(`^(?:Private )?${esc(name)} \\d+ songs?$`) })
const heading = (page: Page, name: string) => page.getByRole('heading', { name, level: 1 })
/** One item of an entity header's kicker or meta line ("Album", "2023", "5 of 7"…), after its "·" separator. */
const meta = (page: Page, text: string) => main(page).getByText(new RegExp(`^(?:·\\s*)?${esc(text)}$`))
const rows = (page: Page) => main(page).getByRole('button', { name: /^Play: / })
const rowTitles = (page: Page) =>
  playlistRows(page).evaluateAll((els) => els.map((e) => (e.getAttribute('aria-label') ?? '').replace(/^Play: /, '')))
const expectOrder = (page: Page, titles: string[]) => expect.poll(() => rowTitles(page)).toEqual(titles)
const orderSaved = (page: Page, id = 'pl-late_night') =>
  page.waitForResponse((r) => r.url().endsWith(`/api/playlists/${id}/order`) && r.request().method() === 'PATCH' && r.ok())

async function openPlaylist(page: Page, name: string) {
  await page.goto('/library')
  await card(page, name).click()
  await expect(heading(page, name)).toBeVisible()
}

/** The header ⋯ menu: a popover on desktop, a sheet on phones; both named after the playlist. */
async function openPlaylistMenu(page: Page, name: string): Promise<Locator> {
  await main(page).getByRole('button', { name: 'More options', exact: true }).click()
  const menu = page.getByRole('menu', { name }).or(page.getByRole('dialog', { name }))
  await expect(menu).toBeVisible()
  return menu
}

/** The visibility radios are visually hidden behind their labels: pick by clicking the label. */
async function pickVisibility(dialog: Locator, which: 'Public' | 'Private') {
  await dialog.getByText(which, { exact: true }).click()
  await expect(dialog.getByRole('radio', { name: new RegExp(`^${which}`) })).toBeChecked()
}

async function menuItems(menu: Locator) {
  return menu.getByRole('menuitem').allInnerTexts()
}

/** Library → filter the catalog to one track, so the virtualised list surely renders it. */
async function catalogTrack(page: Page, title: string) {
  await openFullCatalog(page)
  await page.getByRole('textbox', { name: 'Filter' }).fill(title)
  // Wait for the filtered list: the unfiltered one may show the row too, then unmount it.
  await expect(rows(page)).toHaveCount(1)
  const row = trackRow(page, title)
  await expect(row).toBeVisible()
  return row
}

test.describe('the playlists tab', () => {
  test('lists Liked Songs first, then my playlists, then public ones from others @mobile', async ({ page }) => {
    await page.goto('/library')
    const likedCard = main(page).getByRole('link', { name: /Liked Songs/ })
    await expect(likedCard).toContainText(`${liked.length} songs`)
    for (const name of ['Late Night Drive', 'Gym Rotation', 'Sunday Chill']) await expect(card(page, name)).toBeVisible()
    await expect(card(page, 'Late Night Drive')).toContainText(`${lateNight.track_ids.length} songs`)
    // Mine show a lock when private.
    await expect(card(page, 'Late Night Drive').getByRole('img', { name: 'Private' })).toBeVisible()
    await expect(card(page, 'Gym Rotation').getByRole('img', { name: 'Private' })).toHaveCount(0)

    // Liked Songs, then mine (most recently changed first), then others' public ones under
    // their own heading; my own public playlist isn't repeated there.
    await expect(main(page).getByRole('heading', { name: 'Public playlists' })).toBeVisible()
    const titles = (await main(page).getByRole('link').allInnerTexts()).map((t) => t.split('\n').filter(Boolean))
    expect(titles[0]).toContain('Liked Songs')
    expect(titles.slice(1).map((l) => l[0])).toEqual(['Late Night Drive', 'Gym Rotation', 'Sunday Chill', "Marta's Picks"])
  })

  test('create a playlist from the library header', async ({ page }) => {
    await page.goto('/library')
    await main(page).getByRole('button', { name: 'New playlist' }).click()
    const dialog = page.getByRole('dialog', { name: 'New playlist' })
    await expect(dialog.getByRole('button', { name: 'Save' })).toBeDisabled()
    await dialog.getByRole('textbox', { name: 'Name' }).fill('Rainy Commute')
    await dialog.getByRole('textbox', { name: 'Description' }).fill('for the 8:15 bus')
    await expect(dialog.getByRole('radio', { name: /^Private/ })).toBeChecked()
    await pickVisibility(dialog, 'Public')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(toast(page, 'Playlist created')).toBeVisible()
    await expect(dialog).toBeHidden()

    // Straight into the new, empty playlist.
    await expect(page).toHaveURL(/\/playlists\/[^/]+$/)
    await expect(heading(page, 'Rainy Commute')).toBeVisible()
    await expect(meta(page, 'Playlist · Public')).toBeVisible()
    await expect(main(page).getByText('for the 8:15 bus')).toBeVisible()
    await expect(main(page).getByText('This playlist is empty')).toBeVisible()

    await page.goto('/library')
    await expect(card(page, 'Rainy Commute')).toContainText('0 songs')
  })

  test('create a playlist from the sidebar', async ({ page }) => {
    await page.goto('/')
    await sidebar(page).getByRole('button', { name: 'New playlist' }).click()
    const dialog = page.getByRole('dialog', { name: 'New playlist' })
    // Ready to type the name, not on the close button.
    await expect(dialog.getByRole('textbox', { name: 'Name' })).toBeFocused()
    await page.keyboard.type('Garage Nights')
    await dialog.getByRole('textbox', { name: 'Name' }).press('Enter')
    await expect(toast(page, 'Playlist created')).toBeVisible()
    await expect(heading(page, 'Garage Nights')).toBeVisible()
    await expect(meta(page, 'Playlist · Private')).toBeVisible()

    // It joins "Your playlists" in the sidebar, which now leads to it.
    const link = sidebar(page).getByRole('link', { name: /^Garage Nights/ })
    await expect(link).toContainText('0 songs')
    await page.goto('/')
    await link.click()
    await expect(heading(page, 'Garage Nights')).toBeVisible()
  })

  test('cancel discards the new-playlist dialog', async ({ page }) => {
    await page.goto('/library')
    await sidebar(page).getByRole('button', { name: 'New playlist' }).click()
    const dialog = page.getByRole('dialog', { name: 'New playlist' })
    await dialog.getByRole('textbox', { name: 'Name' }).fill('Never Saved')
    await dialog.getByRole('button', { name: 'Cancel' }).click()
    await expect(dialog).toBeHidden()
    await expect(page).toHaveURL(/\/library$/)
    await expect(page.getByRole('link', { name: /Never Saved/ })).toHaveCount(0)
  })
})

test.describe('adding tracks', () => {
  test('add a catalog track to an existing playlist', async ({ page }) => {
    await openTrackMenu(await catalogTrack(page, 'Midnight Frequency'))
    await trackMenu(page).getByRole('menuitem', { name: 'Add to playlist' }).click()
    const sheet = page.getByRole('dialog', { name: 'Add to playlist' })
    await expect(sheet.getByRole('button', { name: /^Sunday Chill/ })).toContainText(`${sundayTitles.length} songs · Private`)
    await sheet.getByRole('button', { name: /^Sunday Chill/ }).click()
    await expect(toast(page, 'Added to Sunday Chill')).toBeVisible()
    await expect(sheet).toBeHidden()

    await openPlaylist(page, 'Sunday Chill')
    await expect(meta(page, `${sundayTitles.length + 1} songs`)).toBeVisible()
    await expectOrder(page, [...sundayTitles, 'Midnight Frequency'])

    // Adding it again changes nothing.
    await openTrackMenu(trackRow(page, 'Midnight Frequency'))
    await trackMenu(page).getByRole('menuitem', { name: 'Add to playlist' }).click()
    await sheet.getByRole('button', { name: /^Sunday Chill/ }).click()
    await expect(toast(page, 'Already in Sunday Chill')).toBeVisible()
    await expect(meta(page, `${sundayTitles.length + 1} songs`)).toBeVisible()
  })

  test('create a playlist straight from a track menu', async ({ page }) => {
    await openTrackMenu(await catalogTrack(page, 'Basement Show'))
    await trackMenu(page).getByRole('menuitem', { name: 'Add to playlist' }).click()
    const sheet = page.getByRole('dialog', { name: 'Add to playlist' })
    await sheet.getByRole('button', { name: 'New playlist…' }).click()
    await sheet.getByRole('textbox', { name: 'Playlist name' }).fill('Garage Nights')
    await sheet.getByRole('button', { name: 'Save' }).click()
    await expect(toast(page, 'Added to Garage Nights')).toBeVisible()

    await openPlaylist(page, 'Garage Nights')
    await expect(meta(page, 'Playlist · Private')).toBeVisible()
    await expectOrder(page, ['Basement Show'])
  })

  test('a new playlist whose first add fails is not made twice on Save again', async ({ page }) => {
    let fail = true
    await page.route(/\/api\/playlists\/[^/]+\/tracks$/, async (route) => {
      if (fail && route.request().method() === 'POST') {
        fail = false
        await route.fulfill({ status: 500, contentType: 'application/json', body: JSON.stringify({ detail: 'boom' }) })
      } else await route.continue()
    })
    await openTrackMenu(await catalogTrack(page, 'Basement Show'))
    await trackMenu(page).getByRole('menuitem', { name: 'Add to playlist' }).click()
    const sheet = page.getByRole('dialog', { name: 'Add to playlist' })
    await sheet.getByRole('button', { name: 'New playlist…' }).click()
    await sheet.getByRole('textbox', { name: 'Playlist name' }).fill('Garage Nights')
    await sheet.getByRole('button', { name: 'Save' }).click()
    await expect(toast(page, 'The server failed. Try again.')).toBeVisible()
    await sheet.getByRole('button', { name: 'Save' }).click()
    await expect(toast(page, 'Added to Garage Nights')).toBeVisible()

    await page.goto('/library')
    await expect(card(page, 'Garage Nights')).toHaveCount(1)
  })
})

test.describe('a playlist page', () => {
  test('play from the top, from a row, or shuffled @mobile', async ({ page }) => {
    await openPlaylist(page, 'Late Night Drive')
    await expect(main(page).getByText('neon, rain and empty highways')).toBeVisible()
    await expect(meta(page, `${lateNightTitles.length} songs`)).toBeVisible()

    await main(page).getByRole('button', { name: 'Play', exact: true }).click()
    await expectNowPlaying(page, lateNightTitles[0])
    await expectAudible(page)

    await catalogRow(page, lateNightTitles[2]).click()
    await expectNowPlaying(page, lateNightTitles[2])

    await main(page).getByRole('button', { name: 'Shuffle', exact: true }).click()
    await expect(page.getByTestId('player-bar').getByTestId('np-title')).toHaveText(new RegExp(lateNightTitles.map(esc).join('|')))
    await expectAudible(page)
  })

  test('rename, describe and publish a playlist', async ({ page }) => {
    await openPlaylist(page, 'Sunday Chill')
    await expect(meta(page, 'Playlist · Private')).toBeVisible()
    let menu = await openPlaylistMenu(page, 'Sunday Chill')
    expect(await menuItems(menu)).toEqual(['Edit playlist', 'Select songs', 'Drag to reorder', 'Export', 'Delete playlist'])

    await menu.getByRole('menuitem', { name: 'Edit playlist' }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit playlist' })
    await expect(dialog.getByRole('textbox', { name: 'Name' })).toHaveValue('Sunday Chill')
    await expect(dialog.getByRole('textbox', { name: 'Name' })).toBeFocused()
    await expect(dialog.getByRole('radio', { name: /^Private/ })).toBeChecked()
    await dialog.getByRole('textbox', { name: 'Name' }).fill('Sunday Reset')
    await dialog.getByRole('textbox', { name: 'Description' }).fill('coffee, plants, no notifications')
    await pickVisibility(dialog, 'Public')
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(toast(page, 'Changes saved')).toBeVisible()
    await expect(dialog).toBeHidden()

    await expect(heading(page, 'Sunday Reset')).toBeVisible()
    await expect(main(page).getByText('coffee, plants, no notifications')).toBeVisible()
    await expect(meta(page, 'Playlist · Public')).toBeVisible()
    await expect(sidebar(page).getByRole('link', { name: /^Sunday Reset/ })).toBeVisible()
    // Public now: it can be shared.
    menu = await openPlaylistMenu(page, 'Sunday Reset')
    await expect(menu.getByRole('menuitem', { name: 'Copy link' })).toBeVisible()
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()

    await page.goto('/library')
    await expect(card(page, 'Sunday Reset')).toBeVisible()
    await expect(card(page, 'Sunday Reset').getByRole('img', { name: 'Private' })).toHaveCount(0)
    await expect(card(page, 'Sunday Chill')).toHaveCount(0)
  })

  test('Copy link puts a public playlist\'s address on the clipboard', async ({ page, context, baseURL }) => {
    await context.grantPermissions(['clipboard-read', 'clipboard-write'], { origin: baseURL })
    await openPlaylist(page, 'Gym Rotation')
    const menu = await openPlaylistMenu(page, 'Gym Rotation')
    await menu.getByRole('menuitem', { name: 'Copy link' }).click()
    await expect(toast(page, 'Link copied')).toBeVisible()
    expect(await page.evaluate(() => navigator.clipboard.readText())).toBe(`${baseURL}/playlists/pl-gym`)
  })

  test('drag a track to reorder, and the order sticks', async ({ page }) => {
    await openPlaylist(page, 'Late Night Drive')
    await (await openPlaylistMenu(page, 'Late Night Drive')).getByRole('menuitem', { name: 'Drag to reorder' }).click()
    const list = main(page).getByRole('list', { name: 'Drag to reorder' })
    const item = (title: string) => list.getByRole('listitem').filter({ hasText: title })
    const saved = orderSaved(page)
    await item(lateNightTitles[0]).dragTo(item(lateNightTitles[2]))
    await saved

    const expected = [lateNightTitles[1], lateNightTitles[2], lateNightTitles[0], ...lateNightTitles.slice(3)]
    await expect(list.getByRole('listitem')).toHaveText(expected.map((t) => new RegExp(esc(t))))
    await main(page).getByRole('button', { name: 'Done' }).click()
    await expectOrder(page, expected)
    await page.reload()
    await expectOrder(page, expected)
  })

  test('reorder with the up and down buttons @mobile', async ({ page }) => {
    await openPlaylist(page, 'Late Night Drive')
    await (await openPlaylistMenu(page, 'Late Night Drive')).getByRole('menuitem', { name: 'Drag to reorder' }).click()
    const list = main(page).getByRole('list', { name: 'Drag to reorder' })
    const item = (title: string) => list.getByRole('listitem').filter({ hasText: title })
    // The play controls and the filter step aside while reordering.
    await expect(main(page).getByRole('button', { name: 'Play', exact: true })).toHaveCount(0)
    await expect(item(lateNightTitles[0]).getByRole('button', { name: 'Move up' })).toBeDisabled()
    await expect(item(lateNightTitles.at(-1)!).getByRole('button', { name: 'Move down' })).toBeDisabled()

    let saved = orderSaved(page)
    await item('Laser Grid').getByRole('button', { name: 'Move up' }).click()
    await saved
    saved = orderSaved(page)
    await item('Chrome Horizon').getByRole('button', { name: 'Move down' }).click()
    await saved

    const expected = ['Laser Grid', 'Chrome Horizon', 'Night Runner', ...lateNightTitles.slice(3)]
    await expect(list.getByRole('listitem')).toHaveText(expected.map((t) => new RegExp(esc(t))))
    await main(page).getByRole('button', { name: 'Done' }).click()
    await expectOrder(page, expected)
    await page.reload()
    await expectOrder(page, expected)
  })

  test('quick moves on a slow connection all stick, without the track jumping back', async ({ page }) => {
    await openPlaylist(page, 'Late Night Drive')
    await (await openPlaylistMenu(page, 'Late Night Drive')).getByRole('menuitem', { name: 'Drag to reorder' }).click()
    const list = main(page).getByRole('list', { name: 'Drag to reorder' })
    const first = lateNightTitles[0]
    const position = () =>
      list.getByRole('listitem').evaluateAll((els, t) => els.findIndex((e) => e.textContent?.includes(t)), first)
    await page.route('**/api/playlists/pl-late_night/order', async (route) => {
      await new Promise((r) => setTimeout(r, 400))
      await route.continue()
    })

    // Each tap lands while the answer to the one before is on its way.
    for (let i = 1; i <= 3; i++) {
      await list.getByRole('listitem').filter({ hasText: first }).getByRole('button', { name: 'Move down' }).click()
      expect(await position()).toBe(i)
      await page.waitForTimeout(300)
    }
    // Every answer back, and the track never moved up meanwhile.
    for (let i = 0; i < 10; i++) {
      expect(await position()).toBe(3)
      await page.waitForTimeout(200)
    }

    const expected = [...lateNightTitles.slice(1, 4), first, ...lateNightTitles.slice(4)]
    await page.reload()
    await expectOrder(page, expected)
  })

  test('remove a track, then undo @mobile', async ({ page }) => {
    await openPlaylist(page, 'Late Night Drive')
    await openTrackMenu(trackRow(page, 'Laser Grid'))
    await trackMenu(page).getByRole('menuitem', { name: 'Remove from this playlist' }).click()
    await expect(toast(page, 'Removed from playlist')).toBeVisible()
    await expect(catalogRow(page, 'Laser Grid')).toHaveCount(0)
    await expect(meta(page, `${lateNightTitles.length - 1} songs`)).toBeVisible()

    await toast(page, 'Removed from playlist').getByRole('button', { name: 'Undo' }).click()
    await expect(catalogRow(page, 'Laser Grid')).toBeVisible()
    await expect(meta(page, `${lateNightTitles.length} songs`)).toBeVisible()
  })

  // Undo re-appends the track (POST /tracks) instead of restoring its position.
  test('undo puts a removed track back where it was', async ({ page }) => {
    await openPlaylist(page, 'Late Night Drive')
    await openTrackMenu(trackRow(page, 'Laser Grid'))
    await trackMenu(page).getByRole('menuitem', { name: 'Remove from this playlist' }).click()
    await toast(page, 'Removed from playlist').getByRole('button', { name: 'Undo' }).click()
    await expect(meta(page, `${lateNightTitles.length} songs`)).toBeVisible()
    await expectOrder(page, lateNightTitles)
  })

  test('delete asks for confirmation first', async ({ page }) => {
    await openPlaylist(page, 'Gym Rotation')
    await (await openPlaylistMenu(page, 'Gym Rotation')).getByRole('menuitem', { name: 'Delete playlist' }).click()
    const confirm = page.getByRole('dialog', { name: 'Delete playlist' })
    await expect(confirm).toContainText('Delete "Gym Rotation"? This can\'t be undone.')
    await confirm.getByRole('button', { name: 'Cancel' }).click()
    await expect(confirm).toBeHidden()
    await expect(heading(page, 'Gym Rotation')).toBeVisible()

    await (await openPlaylistMenu(page, 'Gym Rotation')).getByRole('menuitem', { name: 'Delete playlist' }).click()
    await confirm.getByRole('button', { name: 'Delete' }).click()
    await expect(toast(page, 'Playlist deleted')).toBeVisible()
    await expect(page).toHaveURL(/\/library$/)
    await expect(card(page, 'Late Night Drive')).toBeVisible()
    await expect(card(page, 'Gym Rotation')).toHaveCount(0)
    await expect(sidebar(page).getByRole('link', { name: /^Gym Rotation/ })).toHaveCount(0)
  })

  test("someone else's public playlist is read-only but playable", async ({ page }) => {
    await page.goto('/library')
    await main(page).getByRole('link', { name: /^Marta's Picks/ }).click()
    await expect(heading(page, "Marta's Picks")).toBeVisible()
    await expect(meta(page, 'Playlist · Public')).toBeVisible()
    const menu = await openPlaylistMenu(page, "Marta's Picks")
    expect(await menuItems(menu)).toEqual(['Select songs', 'Copy link', 'Export'])
    await page.keyboard.press('Escape')
    await expect(menu).toBeHidden()

    await openTrackMenu(trackRow(page, 'Satellite Heart'))
    await expect(trackMenu(page).getByRole('menuitem', { name: 'Add to queue' })).toBeVisible()
    await expect(trackMenu(page).getByRole('menuitem', { name: 'Remove from this playlist' })).toHaveCount(0)
    await page.keyboard.press('Escape')
    await expect(trackMenu(page)).toBeHidden()

    await main(page).getByRole('button', { name: 'Play', exact: true }).click()
    await expectNowPlaying(page, 'Fuego Lento')
  })

  test('a song in a playlist leads to its album @mobile', async ({ page }) => {
    await openPlaylist(page, 'Late Night Drive')
    await openTrackMenu(trackRow(page, 'Tea at 3am'))
    await trackMenu(page).getByRole('menuitem', { name: 'Go to album' }).click()
    await expect(heading(page, 'Rainy Window Tapes')).toBeVisible()
  })

  test('a long playlist can be filtered', async ({ page, request, apiURL }) => {
    const { id } = await (await request.post(`${apiURL}/api/playlists`, { data: { name: 'Everything' } })).json()
    const tracks = library.slice(0, 14)
    const res = await request.post(`${apiURL}/api/playlists/${id}/tracks/bulk`, {
      data: { tracks: tracks.map((t) => ({ video_id: t.id, codec: 'mp3', bitrate: '320' })) },
    })
    expect((await res.json()).added).toBe(tracks.length)

    // Short playlists don't get one.
    await openPlaylist(page, 'Late Night Drive')
    await expect(page.getByRole('textbox', { name: 'Search in playlist' })).toHaveCount(0)

    await openPlaylist(page, 'Everything')
    const search = page.getByRole('textbox', { name: 'Search in playlist' })
    await search.fill('glass harbor')
    const glass = tracks.filter((t) => t.artist === 'Glass Harbor').map((t) => t.title)
    await expectOrder(page, glass)
    await search.fill('qwertyuiop')
    await expect(main(page).getByText('Nothing matches "qwertyuiop"')).toBeVisible()
    await page.getByRole('button', { name: 'Clear search' }).click()
    await expect(playlistRows(page).first()).toHaveAccessibleName(`Play: ${tracks[0].title}`)
  })
})

test.describe('playlist covers', () => {
  const imgIds = (scope: Locator) =>
    scope.locator('img').evaluateAll((els) => els.map((e) => (e as HTMLImageElement).src.match(/\/vi\/([^/]+)\//)?.[1] ?? ''))
  const header = (page: Page) => main(page).locator('header')

  test('a playlist without its own cover shows its songs, one per album @mobile', async ({ page }) => {
    // Six songs from three albums: fewer than four distinct covers is one cover, never a repeat.
    await page.goto('/library')
    await expect.poll(() => imgIds(card(page, 'Late Night Drive'))).toEqual([lateNight.track_ids[0]])
    await card(page, 'Late Night Drive').click()
    await expect.poll(() => imgIds(header(page))).toEqual([lateNight.track_ids[0]])
  })

  test('four albums make a collage, the same in the library and on the playlist', async ({ page, request, apiURL }) => {
    const byAlbum = new Map<string, string[]>()
    for (const t of library) if (t.album) byAlbum.set(t.album, [...(byAlbum.get(t.album) ?? []), t.id])
    const albums = [...byAlbum.values()].filter((ids) => ids.length > 1).slice(0, 5)
    expect(albums.length).toBe(5)
    // Two songs of the first album up front: the second must not take a tile.
    const ids = [albums[0][0], albums[0][1], ...albums.slice(1).map((a) => a[0])]
    const { id } = await (await request.post(`${apiURL}/api/playlists`, { data: { name: 'Four Albums' } })).json()
    await request.post(`${apiURL}/api/playlists/${id}/tracks/bulk`, {
      data: { tracks: ids.map((video_id) => ({ video_id, codec: 'mp3', bitrate: '320' })) },
    })
    const expected = [albums[0][0], albums[1][0], albums[2][0], albums[3][0]]

    await page.goto('/library')
    await expect.poll(() => imgIds(card(page, 'Four Albums'))).toEqual(expected)
    await expect.poll(() => imgIds(sidebar(page).getByRole('link', { name: /^Four Albums/ }))).toEqual(expected)
    await card(page, 'Four Albums').click()
    await expect.poll(() => imgIds(header(page))).toEqual(expected)
  })

  // 6×4 hot-pink PNG: wider than tall, so the crop to a square shows.
  const PNG = Buffer.from('iVBORw0KGgoAAAANSUhEUgAAAAYAAAAECAIAAAAiZtkUAAAAFElEQVR4nGP8r1nKgAqY0PhECwEAeWgBpSOHYGsAAAAASUVORK5CYII=', 'base64')
  const srcs = (scope: Locator) => scope.locator('img').evaluateAll((els) => els.map((e) => (e as HTMLImageElement).src))

  async function editSheet(page: Page) {
    const menu = await openPlaylistMenu(page, 'Late Night Drive')
    await menu.getByRole('menuitem', { name: 'Edit playlist' }).click()
    const dialog = page.getByRole('dialog', { name: 'Edit playlist' })
    await expect(dialog).toBeVisible()
    return dialog
  }

  test('upload an image as the cover, then go back to the songs @mobile', async ({ page, request }) => {
    await openPlaylist(page, 'Late Night Drive')
    let dialog = await editSheet(page)
    const chooser = page.waitForEvent('filechooser')
    await dialog.getByRole('button', { name: 'Change image' }).click()
    await (await chooser).setFiles({ name: 'cover.png', mimeType: 'image/png', buffer: PNG })
    await expect.poll(() => srcs(dialog.getByRole('img', { name: 'Cover' }))).toEqual([expect.stringMatching(/^data:image\/jpeg;base64,/)])
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(toast(page, 'Changes saved')).toBeVisible()

    await expect.poll(() => srcs(header(page))).toEqual([expect.stringMatching(/\/api\/playlist-covers\/[0-9a-f]{32}\.jpg$/)])
    const [url] = await srcs(header(page))
    const res = await request.get(url)
    expect(res.headers()['content-type']).toBe('image/jpeg')
    await page.goto('/library')
    await expect.poll(() => srcs(card(page, 'Late Night Drive'))).toEqual([url])

    await card(page, 'Late Night Drive').click()
    dialog = await editSheet(page)
    await dialog.getByRole('button', { name: 'Remove image' }).click()
    await expect(dialog.getByRole('button', { name: 'Remove image' })).toHaveCount(0)
    await dialog.getByRole('button', { name: 'Save' }).click()
    await expect(toast(page, 'Changes saved')).toBeVisible()
    await expect.poll(() => imgIds(header(page))).toEqual([lateNight.track_ids[0]])
    expect((await request.get(url)).status()).toBe(404)
  })

  test('a file that is not an image is turned away', async ({ page }) => {
    await openPlaylist(page, 'Late Night Drive')
    const dialog = await editSheet(page)
    const chooser = page.waitForEvent('filechooser')
    await dialog.getByRole('button', { name: 'Change image' }).click()
    await (await chooser).setFiles({ name: 'notes.png', mimeType: 'image/png', buffer: Buffer.from('not a picture') })
    await expect(toast(page, "Couldn't use that image")).toBeVisible()
    await expect(dialog.getByRole('button', { name: 'Remove image' })).toHaveCount(0)
  })
})

test.describe('export and import', () => {
  async function exportLateNight(page: Page, outPath: string) {
    await openPlaylist(page, 'Late Night Drive')
    const menu = await openPlaylistMenu(page, 'Late Night Drive')
    const download = page.waitForEvent('download')
    await menu.getByRole('menuitem', { name: 'Export' }).click()
    const file = await download
    expect(file.suggestedFilename()).toBe('Late_Night_Drive.json')
    await file.saveAs(outPath)
    return JSON.parse(readFileSync(outPath, 'utf8'))
  }

  async function importJson(page: Page, data: unknown, raw?: string) {
    await page.goto('/library')
    const chooser = page.waitForEvent('filechooser')
    await main(page).getByRole('button', { name: 'Import JSON' }).click()
    await (await chooser).setFiles({
      name: 'copy.json',
      mimeType: 'application/json',
      buffer: Buffer.from(raw ?? JSON.stringify(data)),
    })
  }

  test('export to JSON and import it back as a new playlist', async ({ page }, testInfo) => {
    const data = await exportLateNight(page, testInfo.outputPath('export.json'))
    expect(data.name).toBe('Late Night Drive')
    expect(data.description).toBe(lateNight.description)
    expect(data.tracks.map((t: { title: string }) => t.title)).toEqual(lateNightTitles)

    const unknown = { video_id: 'zzzzzzzzzzz', codec: 'mp3', bitrate: '320', title: 'Not Downloaded' }
    await importJson(page, { ...data, name: 'Late Night Copy', tracks: [...data.tracks, unknown] })
    const done = toast(page, `Imported “Late Night Copy”: ${lateNightTitles.length} added, 1 not downloaded`)
    await expect(done).toBeVisible()
    await expect(card(page, 'Late Night Copy')).toBeVisible()
    await done.getByRole('button', { name: 'Open' }).click()

    await expect(heading(page, 'Late Night Copy')).toBeVisible()
    await expect(main(page).getByText(lateNight.description!)).toBeVisible()
    await expect(meta(page, 'Playlist · Private')).toBeVisible()
    await expect(meta(page, `${lateNightTitles.length} songs`)).toBeVisible()
    await expectOrder(page, lateNightTitles)
  })

  test('importing a playlist keeps the file\'s track order', async ({ page }, testInfo) => {
    const data = await exportLateNight(page, testInfo.outputPath('export.json'))
    const reversed = [...data.tracks].reverse()
    await importJson(page, { ...data, name: 'Late Night Reversed', tracks: reversed })
    await expect(toast(page, `Imported “Late Night Reversed”: ${lateNightTitles.length} added, 0 not downloaded`)).toBeVisible()
    await card(page, 'Late Night Reversed').click()
    await expect(heading(page, 'Late Night Reversed')).toBeVisible()
    await expectOrder(page, [...lateNightTitles].reverse())
  })

  test('a broken playlist file is rejected', async ({ page }) => {
    await importJson(page, null, '{not json')
    await expect(toast(page, 'Invalid playlist file')).toBeVisible()
    await expect(card(page, 'copy')).toHaveCount(0)
  })
})
