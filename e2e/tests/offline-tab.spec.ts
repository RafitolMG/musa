// Library → Offline, the phone app's downloads, with the plugins faked (see
// nativeFake): what the tab lists, and what it shows and plays once the
// connection is gone.
import type { APIRequestContext, Locator, Page } from '@playwright/test'
import { byId, expect, library, liked, nowPlaying, openTrackMenu, playerBar, seedPlaylist, test, trackMenu, trackRow, world } from './fixtures'
import { fakeNative, type NativeFake } from './nativeFake'

const main = (page: Page) => page.getByRole('main')
const gym = seedPlaylist('gym').track_ids.map((id) => byId(id).title)

async function saveOffline(page: Page, path: string) {
  await page.goto(path)
  await main(page).getByRole('button', { name: /^Save offline/ }).click()
  await expect(main(page).getByRole('button', { name: 'Remove offline copy' })).toBeVisible({ timeout: 20_000 })
}

/** Library → Offline, the way there in the app (no reload: the page is the
 *  app's, and with no connection there is nothing to reload it from). */
async function openOfflineTab(page: Page) {
  await page.getByRole('link', { name: 'Library' }).first().click()
  await page.getByRole('tab', { name: 'Offline' }).click()
}

const rows = (page: Page) => main(page).locator('li.track-row')
const rowTitles = (page: Page) => rows(page).locator('.track-title')

/** A new start of the app, which hasn't asked the server for anything the
 *  library shows yet. */
async function restart(page: Page) {
  await page.goto('/settings')
  await expect(page.getByRole('heading', { name: 'Offline storage' })).toBeVisible()
}

test('the rows show the covers saved on the phone once the connection is gone', async ({ page }) => {
  const fake = await fakeNative(page)
  await saveOffline(page, '/playlists/pl-gym')
  await fake.goOffline()
  await openOfflineTab(page)
  await expect(rows(page)).toHaveCount(gym.length)
  for (const img of await rows(page).locator('.cover img').all()) {
    await expect(img).toHaveAttribute('src', /\/_capacitor_file_\/offline\//)
    await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 1)).toBe(true)
  }
})

test('a saved playlist keeps its order on the phone', async ({ page }) => {
  const fake = await fakeNative(page)
  // The first song lands last, as a slow transfer does.
  fake.delay(`/track/${seedPlaylist('gym').track_ids[0]}/stream`, 1500)
  await saveOffline(page, '/playlists/pl-gym')
  await restart(page)
  await fake.goOffline()
  await openOfflineTab(page)
  await expect(rowTitles(page)).toHaveText(gym)
  await main(page).getByRole('link', { name: /Gym Rotation/ }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Gym Rotation' })).toBeVisible()
  await expect(rowTitles(page)).toHaveText(gym)
})

test('Liked Songs saved on the phone open with no connection', async ({ page }) => {
  const fake = await fakeNative(page)
  await saveOffline(page, '/playlists/liked')
  // A song that isn't a liked one is on the phone too.
  await saveOffline(page, '/playlists/pl-gym')
  const notLiked = seedPlaylist('gym').track_ids.filter((id) => !liked.some((t) => t.id === id)).map((id) => byId(id).title)
  expect(notLiked.length).toBeGreaterThan(0)
  // The app opened with no connection at all.
  await fake.goOffline()
  await restart(page)
  await openOfflineTab(page)
  await main(page).getByRole('link', { name: /Liked Songs/ }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Liked Songs' })).toBeVisible()
  await expect(main(page).getByText(`${liked.length} songs`, { exact: true })).toBeVisible()
  await expect(main(page).getByText("Couldn't load")).toHaveCount(0)
  await expect(rows(page).first()).toBeVisible()
  await main(page).getByRole('textbox', { name: 'Search in playlist' }).fill(notLiked[0])
  await expect(rows(page)).toHaveCount(0)
})

test('a song taken out of a saved playlist leaves the copy on the phone', async ({ page }) => {
  const fake = await fakeNative(page)
  await saveOffline(page, '/playlists/pl-gym')
  const gone = gym[1]
  await openTrackMenu(trackRow(page, gone))
  await trackMenu(page).getByRole('menuitem', { name: 'Remove from this playlist' }).click()
  await expect(trackRow(page, gone)).toHaveCount(0)
  await expect(main(page).getByRole('button', { name: 'Remove offline copy' })).toBeVisible()
  await expect
    .poll(() => [...fake.files.keys()].filter((f) => f.includes(seedPlaylist('gym').track_ids[1]) && f.endsWith('.mp3')), { timeout: 10_000 })
    .toEqual([])
  await fake.goOffline()
  await openOfflineTab(page)
  await expect(rowTitles(page)).toHaveText(gym.filter((t) => t !== gone))
})

test('a song unliked away from Liked Songs leaves their saved copy', async ({ page }) => {
  const fake = await fakeNative(page)
  await saveOffline(page, '/playlists/liked')
  const song = liked.find((t) => seedPlaylist('gym').track_ids.includes(t.id))!
  const inLiked = () => savedTracks(fake).some((e) => e.video_id === song.id && e.playlistIds.some((p) => p.endsWith('/liked')))
  expect(inLiked()).toBe(true)
  await page.goto('/playlists/pl-gym')
  await trackRow(page, song.title).getByRole('button', { name: 'Remove from Liked Songs' }).click()
  await expect(trackRow(page, song.title).getByRole('button', { name: 'Save to Liked Songs' })).toBeVisible()
  await expect.poll(inLiked, { timeout: 15_000 }).toBe(false)
})

/** A song of the library that isn't in Gym. */
const newcomer = () => library.find((t) => !seedPlaylist('gym').track_ids.includes(t.id))!

async function addToGym(request: APIRequestContext, apiURL: string, id: string) {
  // The seed's songs are all mp3 at 320.
  const res = await request.post(`${apiURL}/api/playlists/pl-gym/tracks`, { data: { video_id: id, codec: 'mp3', bitrate: '320' } })
  expect(res.ok()).toBeTruthy()
}

const inGym = (fake: NativeFake, id: string) => savedTracks(fake).some((e) => e.video_id === id && e.playlistIds.some((p) => p.endsWith('/pl-gym')))

test('a song added to a playlist saved whole is saved on the phone too', async ({ page, request, apiURL }) => {
  const fake = await fakeNative(page)
  await saveOffline(page, '/playlists/pl-gym')
  const song = newcomer()
  await addToGym(request, apiURL, song.id)
  await page.goto('/playlists/pl-gym')
  await expect(trackRow(page, song.title)).toBeVisible()
  await expect.poll(() => inGym(fake, song.id), { timeout: 20_000 }).toBe(true)
  await expect(main(page).getByRole('button', { name: 'Remove offline copy' })).toBeVisible()
  await fake.goOffline()
  await openOfflineTab(page)
  await expect(trackRow(page, song.title)).toBeVisible()
})

test('on mobile data the new songs wait, unless the setting lets them through', async ({ page, request, apiURL }) => {
  const fake = await fakeNative(page)
  // The phone on mobile data (the Network plugin isn't there: the WebView's word goes).
  await page.addInitScript(() => Object.defineProperty(navigator, 'connection', { configurable: true, get: () => ({ type: 'cellular' }) }))
  await saveOffline(page, '/playlists/pl-gym')
  const song = newcomer()
  await addToGym(request, apiURL, song.id)
  await page.goto('/playlists/pl-gym')
  await expect(trackRow(page, song.title)).toBeVisible()
  // The copy follows the list (2 s), and leaves the new song for later.
  await expect.poll(() => savedTracks(fake).filter((e) => e.playlistIds.some((p) => p.endsWith('/pl-gym'))).length).toBe(gym.length)
  await page.waitForTimeout(4_000)
  expect(inGym(fake, song.id)).toBe(false)

  await page.goto('/settings')
  await main(page).getByRole('radio', { name: 'Wi-Fi and mobile data' }).check()
  await page.goto('/playlists/pl-gym')
  await expect.poll(() => inGym(fake, song.id), { timeout: 20_000 }).toBe(true)
})

type SavedCollection = { id?: string; name: string; order?: string[] }

const savedList = (fake: NativeFake, id: string): SavedCollection | undefined => {
  const f = fake.files.get('offline/manifest.json')
  if (!f) return undefined
  const { playlists } = JSON.parse(f.data.toString('utf8')) as { playlists: Record<string, SavedCollection> }
  return Object.values(playlists).find((c) => c.id === id)
}

test('what changed elsewhere in the saved playlists reaches them on the next start', async ({ page, request, apiURL }) => {
  test.setTimeout(90_000)
  const fake = await fakeNative(page)
  await saveOffline(page, '/playlists/pl-gym')
  await saveOffline(page, '/playlists/pl-sunday')
  // From another device: Gym renamed, reordered and a song out; Sunday deleted.
  const ids = seedPlaylist('gym').track_ids
  const order = [...ids.slice(1)].reverse()
  expect((await request.patch(`${apiURL}/api/playlists/pl-gym`, { data: { name: 'Gym Rotation II' } })).ok()).toBeTruthy()
  expect((await request.delete(`${apiURL}/api/playlists/pl-gym/tracks/${ids[0]}/mp3/320`)).ok()).toBeTruthy()
  const reorder = await request.patch(`${apiURL}/api/playlists/pl-gym/order`, {
    data: { order: order.map((id) => ({ video_id: id, codec: 'mp3', bitrate: '320' })) },
  })
  expect(reorder.ok()).toBeTruthy()
  expect((await request.delete(`${apiURL}/api/playlists/pl-sunday`)).ok()).toBeTruthy()

  // A start that opens neither.
  await restart(page)
  await expect.poll(() => savedList(fake, 'pl-sunday'), { timeout: 60_000 }).toBeUndefined()
  await expect.poll(() => savedList(fake, 'pl-gym')?.name, { timeout: 30_000 }).toBe('Gym Rotation II')
  expect(savedList(fake, 'pl-gym')?.order).toEqual(order.map((id) => `${id}|mp3|320`))
  expect(inGym(fake, ids[0])).toBe(false)
  await fake.goOffline()
  await openOfflineTab(page)
  await expect(main(page).getByRole('link', { name: /Sunday Chill/ })).toHaveCount(0)
  await main(page).getByRole('link', { name: /Gym Rotation II/ }).click()
  await expect(rowTitles(page)).toHaveText(order.map((id) => byId(id).title))
})

test('a saved playlist emptied elsewhere leaves the phone', async ({ page, request, apiURL }) => {
  const fake = await fakeNative(page)
  await saveOffline(page, '/playlists/pl-gym')
  // From another device: the seed's songs are all mp3 at 320.
  for (const id of seedPlaylist('gym').track_ids) {
    expect((await request.delete(`${apiURL}/api/playlists/pl-gym/tracks/${id}/mp3/320`)).ok()).toBeTruthy()
  }
  await page.goto('/playlists/pl-gym')
  await expect(main(page).getByText('This playlist is empty')).toBeVisible()
  await expect.poll(() => savedGym(fake), { timeout: 15_000 }).toBeUndefined()
  await expect.poll(() => [...fake.files.keys()].filter((f) => f.endsWith('.mp3'))).toEqual([])
})

test('a saved playlist deleted elsewhere leaves the phone once the server says so', async ({ page, request, apiURL }) => {
  const fake = await fakeNative(page)
  await saveOffline(page, '/playlists/pl-gym')
  // Deleted from another device: the server answers 404.
  expect((await request.delete(`${apiURL}/api/playlists/pl-gym`)).ok()).toBeTruthy()
  await page.goto('/playlists/pl-gym')
  await expect(main(page).getByText("Couldn't load")).toBeVisible()
  await expect(page.getByRole('heading', { level: 1, name: 'Gym Rotation' })).toHaveCount(0)
  await expect.poll(() => savedGym(fake), { timeout: 15_000 }).toBeUndefined()
  await expect.poll(() => [...fake.files.keys()].filter((f) => f.endsWith('.mp3'))).toEqual([])
})

test('the now-playing cover survives the saved cover being swapped for a bigger one', async ({ page }) => {
  test.setTimeout(90_000)
  const fake = await fakeNative(page)
  // No square art, and no bigger frame then: the saved covers are the 480×360
  // frames, which the phone swaps for the 1280×720 ones in the background.
  await page.route(/\/api\/track\/[^/]+\/cover$/, (route) => route.fulfill({ json: { cover_url: null } }))
  fake.refuse('maxresdefault', 404)
  fake.refuse('sddefault', 404)
  await saveOffline(page, '/playlists/pl-gym')
  fake.refuse('maxresdefault', null)
  fake.refuse('sddefault', null)
  const asked = fake.imageRequests.length
  await openOfflineTab(page)
  await main(page).getByRole('button', { name: `Play: ${gym[0]}`, exact: true }).click()
  await expect(playerBar(page).title).toContainText(gym[0])
  // The same song all along: the next one looks its cover up again anyway.
  await playerBar(page).pause.click()
  // The lock screen gets the cover as data, read from the file.
  await expect.poll(() => fake.sessionArt()).toMatch(/^data:image\//)
  const small = fake.sessionArt()
  await expect
    .poll(() => [...fake.files.keys()].filter((f) => /__[a-z0-9]+\.jpg$/.test(f)).length, { timeout: 60_000 })
    .toBe(gym.length)
  expect(fake.imageRequests.slice(asked).filter((u) => u.includes('maxresdefault'))).toHaveLength(gym.length)
  await expect.poll(() => fake.sessionArt()).not.toBe(small)
  await playerBar(page).open.click()
  const art = nowPlaying(page).root.locator('.now-playing-art img')
  await expect(art).toHaveAttribute('src', /__[a-z0-9]+\.jpg$/)
  await expect.poll(() => art.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth)).toBe(1280)
})

type SavedTrack = { video_id: string; artist: string | null; coverFile: string | null; playlistIds: string[] }

/** The songs in the manifest on disk. */
function savedTracks(fake: NativeFake): SavedTrack[] {
  const f = fake.files.get('offline/manifest.json')
  return f ? (JSON.parse(f.data.toString('utf8')) as { tracks: SavedTrack[] }).tracks : []
}

/** The cover files of the songs saved on the phone, by video id. */
const trackCovers = (fake: NativeFake) => new Map(savedTracks(fake).map((e) => [e.video_id, e.coverFile]))

test('a song saved while Google refuses its art gets the biggest frame instead', async ({ page }) => {
  const fake = await fakeNative(page)
  fake.refuse('googleusercontent.com', 429)
  await saveOffline(page, '/playlists/pl-gym')
  const ids = seedPlaylist('gym').track_ids
  await expect.poll(() => [...trackCovers(fake).values()].filter(Boolean).length).toBe(ids.length)
  for (const id of ids) expect(fake.imageRequests).toContain(`https://i.ytimg.com/vi/${id}/maxresdefault.jpg`)
  // At its own size, and after a 429 no more: only the songs already on their
  // way (three at a time) asked.
  const google = fake.imageRequests.filter((u) => u.includes('googleusercontent.com'))
  expect(google.length).toBeLessThanOrEqual(3)
  expect(google.length).toBeLessThan(ids.length)
  for (const u of google) expect(u).toMatch(/=w544-h544/)
})

test('a song saved with no cover gets one on a later start', async ({ page }) => {
  test.setTimeout(90_000)
  const fake = await fakeNative(page)
  fake.refuse('googleusercontent.com', 404)
  fake.refuse('i.ytimg.com', 404)
  await saveOffline(page, '/playlists/pl-gym')
  const ids = seedPlaylist('gym').track_ids
  await expect.poll(() => trackCovers(fake).size).toBe(ids.length)
  expect([...trackCovers(fake).values()].every((c) => c === null)).toBe(true)
  fake.refuse('googleusercontent.com', null)
  fake.refuse('i.ytimg.com', null)
  await restart(page)
  await expect
    .poll(() => [...trackCovers(fake).values()].filter((c) => c && fake.files.has(c)).length, { timeout: 60_000 })
    .toBe(ids.length)
  await fake.goOffline()
  await openOfflineTab(page)
  for (const img of await rows(page).locator('.cover img').all()) {
    await expect(img).toHaveAttribute('src', /\/_capacitor_file_\/offline\//)
  }
})

test('a saved song takes what the server says about it now', async ({ page }) => {
  const fake = await fakeNative(page)
  await saveOffline(page, '/playlists/pl-gym')
  const id = seedPlaylist('gym').track_ids[0]
  // The artist corrected on the server since.
  await page.route(/\/api\/playlists\/pl-gym$/, async (route) => {
    const res = await route.fetch()
    const body = await res.json()
    for (const t of body.tracks) if (t.video_id === id) t.artist = 'Corrected Artist'
    await route.fulfill({ response: res, json: body })
  })
  await page.goto('/playlists/pl-gym')
  await expect.poll(() => savedTracks(fake).find((e) => e.video_id === id)?.artist, { timeout: 15_000 }).toBe('Corrected Artist')
  await fake.goOffline()
  await openOfflineTab(page)
  await expect(trackRow(page, byId(id).title)).toContainText('Corrected Artist')
})

test('with no connection the hearts say what the saved Liked Songs hold', async ({ page }) => {
  const fake = await fakeNative(page)
  await saveOffline(page, '/playlists/liked')
  await saveOffline(page, '/playlists/pl-gym')
  const gymIds = seedPlaylist('gym').track_ids
  const likedOne = liked.find((t) => gymIds.includes(t.id))!
  const other = byId(gymIds.find((id) => !liked.some((t) => t.id === id))!)
  await fake.goOffline()
  await restart(page)
  // Gym's five fit on screen; the Offline tab's list is virtual.
  await page.goto('/playlists/pl-gym')
  await expect(trackRow(page, likedOne.title).getByRole('button', { name: 'Remove from Liked Songs' })).toHaveAttribute('aria-pressed', 'true')
  await expect(trackRow(page, other.title).getByRole('button', { name: 'Save to Liked Songs' })).toHaveAttribute('aria-pressed', 'false')
})

test('a song saved on the phone keeps its album', async ({ page }) => {
  const fake = await fakeNative(page)
  await saveOffline(page, '/playlists/pl-gym')
  await fake.goOffline()
  await openOfflineTab(page)
  const song = byId(seedPlaylist('gym').track_ids[0])
  await expect(trackRow(page, song.title)).toContainText(`· ${song.album}`)
})

test('the Offline tab sorts saved playlists and albums apart, with their saved covers', async ({ page }) => {
  const fake = await fakeNative(page)
  const album = world.albums.find((a) => a.title === 'Midnight Interstate')!
  const albumSongs = world.tracks.filter((t) => t.album === album.title && t.in_library).length
  await saveOffline(page, '/playlists/pl-gym')
  await saveOffline(page, `/albums/${album.id}`)
  await fake.goOffline()
  await openOfflineTab(page)
  const section = (name: string) => main(page).getByRole('region', { name })
  const card = (name: string, title: string) => section(name).getByRole('link', { name: new RegExp(title) })
  await expect(card('Playlists', 'Gym Rotation')).toContainText(`Gym Rotation${gym.length} songs`)
  await expect(card('Albums', album.title)).toContainText(`${album.title}${albumSongs} songs`)
  await expect(section('Playlists').getByRole('link', { name: new RegExp(album.title) })).toHaveCount(0)
  for (const img of await main(page).locator('section a img').all()) {
    await expect(img).toHaveAttribute('src', /\/_capacitor_file_\/offline\//)
    await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.naturalWidth)).toBeGreaterThan(1)
  }
  expect(await main(page).locator('section a img').count()).toBeGreaterThan(1)
})

test('a saved album opens with no connection from either of its pages, and is saved once', async ({ page }) => {
  const fake = await fakeNative(page)
  const album = world.albums.find((a) => a.title === 'Midnight Interstate')!
  const songs = world.tracks.filter((t) => t.album === album.title && t.in_library).length
  const find = `/albums/find?${new URLSearchParams({ title: album.title, artist: album.artist })}`
  await saveOffline(page, find)
  // YouTube Music's page of it credits one more artist.
  await page.route(new RegExp(`/api/albums/${album.id}$`), async (route) => {
    const res = await route.fetch()
    const body = await res.json()
    body.album.artist = `${album.artist}, Guest`
    await route.fulfill({ response: res, json: body })
  })
  await page.goto(`/albums/${album.id}`)
  await expect(page.getByRole('heading', { level: 1, name: album.title })).toBeVisible()
  await expect(main(page).getByRole('button', { name: 'Remove offline copy' })).toBeVisible()
  const saved = () => {
    const { playlists } = JSON.parse(fake.files.get('offline/manifest.json')!.data.toString('utf8')) as { playlists: Record<string, { id: string }> }
    return Object.values(playlists).filter((c) => c.id.startsWith('album:'))
  }
  expect(saved()).toHaveLength(1)

  await fake.goOffline()
  for (const path of [`/albums/${album.id}`, find]) {
    await page.goto(path)
    await expect(page.getByRole('heading', { level: 1, name: album.title })).toBeVisible()
    await expect(rows(page)).toHaveCount(songs)
    await expect(main(page).getByText('Not found')).toHaveCount(0)
  }
})

test("with no connection an artist's page has their songs saved on the phone", async ({ page }) => {
  const fake = await fakeNative(page)
  await saveOffline(page, '/playlists/pl-gym')
  const theirs = seedPlaylist('gym').track_ids.map(byId).filter((t) => t.artist === 'Solenne')
  await fake.goOffline()
  await page.goto(`/artists/${encodeURIComponent('Solenne')}`)
  await expect(page.getByRole('heading', { level: 1, name: 'Solenne' })).toBeVisible()
  await expect(rowTitles(page)).toHaveText(theirs.map((t) => t.title))
  await main(page).getByRole('button', { name: `Play: ${theirs[0].title}`, exact: true }).click()
  await expect(playerBar(page).title).toContainText(theirs[0].title)
})

// ── A playlist's own cover ───────────────────────────────────────────────────

// 6×4 hot-pink PNG, as in playlists.spec.
const PNG = 'iVBORw0KGgoAAAANSUhEUgAAAAYAAAAECAIAAAAiZtkUAAAAFElEQVR4nGP8r1nKgAqY0PhECwEAeWgBpSOHYGsAAAAASUVORK5CYII='

async function uploadCover(request: APIRequestContext, apiURL: string, id: string): Promise<string> {
  const res = await request.put(`${apiURL}/api/playlists/${id}/cover`, { data: { image: `data:image/png;base64,${PNG}` } })
  expect(res.ok()).toBeTruthy()
  return (await res.json()).cover_url
}

/** The playlist covers saved on the phone. */
const listCovers = (fake: NativeFake) => [...fake.files.keys()].filter((f) => /^offline\/list__/.test(f))

type SavedList = { id?: string; coverUrl?: string | null; coverFile?: string | null }

/** Gym's entry in the manifest on disk. */
function savedGym(fake: NativeFake): SavedList | undefined {
  const f = fake.files.get('offline/manifest.json')
  if (!f) return undefined
  const { playlists } = JSON.parse(f.data.toString('utf8')) as { playlists: Record<string, SavedList> }
  return Object.values(playlists).find((c) => c.id === 'pl-gym')
}

const gymCard = (page: Page) => main(page).getByRole('region', { name: 'Playlists' }).getByRole('link', { name: /Gym Rotation/ })

async function expectSavedCover(scope: Locator, file: string) {
  const img = scope.locator('img')
  await expect(img).toHaveCount(1)
  await expect(img).toHaveAttribute('src', new RegExp(`/_capacitor_file_/${file}$`))
  await expect.poll(() => img.evaluate((i: HTMLImageElement) => i.complete && i.naturalWidth > 1)).toBe(true)
}

test("a playlist's own cover shows on the phone once the connection is gone", async ({ page, request, apiURL }) => {
  const fake = await fakeNative(page)
  const url = await uploadCover(request, apiURL, 'pl-gym')
  await saveOffline(page, '/playlists/pl-gym')
  await expect.poll(() => savedGym(fake)?.coverFile).toMatch(/^offline\/list__/)
  expect(savedGym(fake)?.coverUrl).toBe(url)
  const file = savedGym(fake)!.coverFile!
  expect(listCovers(fake)).toEqual([file])
  await fake.goOffline()
  await restart(page)
  await openOfflineTab(page)
  await expectSavedCover(gymCard(page), file)
  await gymCard(page).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Gym Rotation' })).toBeVisible()
  await expectSavedCover(main(page).locator('header'), file)
})

test('a saved playlist follows its cover when it changes and when it goes', async ({ page, request, apiURL }) => {
  const fake = await fakeNative(page)
  await uploadCover(request, apiURL, 'pl-gym')
  await saveOffline(page, '/playlists/pl-gym')
  await expect.poll(() => savedGym(fake)?.coverFile).toMatch(/^offline\/list__/)
  const first = savedGym(fake)!.coverFile!

  const next = await uploadCover(request, apiURL, 'pl-gym')
  await page.goto('/playlists/pl-gym')
  await expect.poll(() => savedGym(fake)?.coverUrl, { timeout: 15_000 }).toBe(next)
  const second = savedGym(fake)!.coverFile!
  expect(second).not.toBe(first)
  expect(listCovers(fake)).toEqual([second])
  // Online too the page shows the copy on the phone.
  await expectSavedCover(main(page).locator('header'), second)

  expect((await request.delete(`${apiURL}/api/playlists/pl-gym/cover`)).ok()).toBeTruthy()
  await page.goto('/playlists/pl-gym')
  await expect.poll(() => savedGym(fake)?.coverUrl, { timeout: 15_000 }).toBeNull()
  expect(listCovers(fake)).toEqual([])
  await fake.goOffline()
  await openOfflineTab(page)
  // Back to the songs' covers.
  const imgs = gymCard(page).locator('img')
  await expect(imgs.first()).toBeVisible()
  for (const img of await imgs.all()) await expect(img).toHaveAttribute('src', /\/_capacitor_file_\/offline\/(?!list__)/)
})

test('a playlist saved before its cover was kept gets it on a later start', async ({ page, request, apiURL }) => {
  test.setTimeout(90_000)
  const fake = await fakeNative(page)
  await uploadCover(request, apiURL, 'pl-gym')
  await saveOffline(page, '/playlists/pl-gym')
  await expect.poll(() => savedGym(fake)?.coverFile).toMatch(/^offline\/list__/)
  // The manifest as an older version wrote it: nothing about the cover.
  await page.goto('about:blank')
  const f = fake.files.get('offline/manifest.json')!
  const m = JSON.parse(f.data.toString('utf8'))
  for (const c of Object.values(m.playlists) as SavedList[]) {
    delete c.coverUrl
    delete c.coverFile
  }
  f.data = Buffer.from(JSON.stringify(m), 'utf8')
  for (const old of listCovers(fake)) fake.files.delete(old)

  await restart(page)
  await expect.poll(() => listCovers(fake), { timeout: 60_000 }).toHaveLength(1)
  await expect.poll(() => savedGym(fake)?.coverFile).toBe(listCovers(fake)[0])
  await fake.goOffline()
  await openOfflineTab(page)
  await expectSavedCover(gymCard(page), listCovers(fake)[0])
})
