import type { Page } from '@playwright/test'
import { catalogRow, expect, holdProgressSocketUntilFinished, test, world } from './fixtures'

const source = (page: Page) => page.getByRole('textbox', { name: 'Link or list' })
const importButton = (page: Page) => page.getByRole('button', { name: 'Import', exact: true })
const complete = (page: Page) => page.getByText('Import complete', { exact: true })
const count = (page: Page, text: string) => page.getByRole('main').getByText(text, { exact: true })

/** Reach /import the way a user does: the profile menu (sidebar on desktop,
 *  top bar on phones). */
async function openImport(page: Page) {
  await page.goto('/')
  await page.getByRole('button', { name: 'Profile' }).click()
  await page.getByRole('menuitem', { name: 'Import' }).click()
  await expect(page).toHaveURL(/\/import$/)
  await expect(page.getByRole('heading', { name: 'Import', level: 1 })).toBeVisible()
}

/** The playlist an import made: its name, the original's description, and where it came from. */
async function expectImportedPlaylist(page: Page, name: string, description: string | null, source: { name: string; href: string } | null) {
  await page.goto('/library')
  await page.getByRole('main').getByRole('link', { name: new RegExp(`^Private ${name} \\d+ songs?$`) }).click()
  const header = page.getByRole('main').locator('header')
  await expect(header.getByRole('heading', { name, level: 1 })).toBeVisible()
  if (description) await expect(header.getByText(description, { exact: true })).toBeVisible()
  if (source) await expect(header.getByRole('link', { name: source.name })).toHaveAttribute('href', source.href)
  else await expect(header.getByText('Imported from')).toHaveCount(0)
}

/** The import's "Open Liked" link, then the songs in a freshly loaded Liked
 *  Songs (following the link in-app has its own test below). */
async function expectLiked(page: Page, titles: string[]) {
  await expect(page.getByRole('link', { name: 'Open Liked' })).toHaveAttribute('href', '/playlists/liked')
  await page.goto('/playlists/liked')
  const box = page.getByRole('textbox', { name: 'Search in playlist' })
  for (const title of titles) {
    await box.fill(title)
    await expect(catalogRow(page, title)).toBeVisible()
  }
}

test('import a public Spotify playlist', async ({ page }) => {
  const sp = world.spotify[0]
  await openImport(page)
  await expect(importButton(page)).toBeDisabled()
  await source(page).fill(`https://open.spotify.com/playlist/${sp.id}`)
  await importButton(page).click()

  await expect(complete(page)).toBeVisible()
  await expect(page.getByRole('progressbar')).toHaveAttribute('aria-valuenow', '100')
  await expect(count(page, '2 new')).toBeVisible()
  await expect(count(page, '1 already had')).toBeVisible()
  await expect(count(page, '1 no match')).toBeVisible()
  await expect(page.getByRole('heading', { name: "Couldn't import (1)" })).toBeVisible()
  await expect(page.getByText('Imaginary Song Nobody Recorded')).toBeVisible()
  await expect(importButton(page)).toBeEnabled()

  await expectLiked(page, ['Verano Eterno', 'Late Bus Home', 'Paper Lanterns'])
})

test("the playlist takes the Spotify playlist's name and description", async ({ page }) => {
  const sp = world.spotify[0]
  await openImport(page)
  await source(page).fill(`https://open.spotify.com/playlist/${sp.id}`)
  await importButton(page).click()
  await expect(complete(page)).toBeVisible()
  // Spotify links other playlists and escapes "&" in descriptions; only the text is kept.
  await expectImportedPlaylist(page, sp.name, 'Songs for a slow Saturday & friends', {
    name: 'Spotify',
    href: `https://open.spotify.com/playlist/${sp.id}`,
  })
})

test('a name typed in replaces the one from Spotify', async ({ page }) => {
  const sp = world.spotify[0]
  await openImport(page)
  await source(page).fill(`https://open.spotify.com/playlist/${sp.id}`)
  await page.getByRole('textbox', { name: 'Playlist name' }).fill('Saturday')
  await importButton(page).click()
  await expect(complete(page)).toBeVisible()
  await expectImportedPlaylist(page, 'Saturday', 'Songs for a slow Saturday & friends', {
    name: 'Spotify',
    href: `https://open.spotify.com/playlist/${sp.id}`,
  })
})

test('import a pasted "Artist - Title" list @mobile', async ({ page }) => {
  await openImport(page)
  await source(page).fill('Glass Harbor - Driftwood\nNeon Drive 84 - Chrome Horizon\n')
  await importButton(page).click()
  await expect(page.getByRole('button', { name: 'Importing…' })).toBeDisabled()
  await expect(source(page)).toBeDisabled()
  await expect(complete(page)).toBeVisible()
  await expect(count(page, '1 new')).toBeVisible()
  await expect(count(page, '1 already had')).toBeVisible()
  await expect(page.getByRole('heading', { name: /^Couldn't import/ })).toHaveCount(0)

  await expectLiked(page, ['Driftwood', 'Chrome Horizon'])
})

test('upload a CSV tracklist', async ({ page }) => {
  await openImport(page)
  await page.getByLabel('Upload CSV').setInputFiles({
    name: 'late_night_jazz.csv',
    mimeType: 'text/csv',
    buffer: Buffer.from("artist,title\nThe Blue Lantern Trio,Midnight at Mabel's\nSolenne,Signal Lost\n"),
  })
  await expect(source(page)).toHaveValue(/Midnight at Mabel's/)
  // Exportify names the file after the playlist.
  await expect(page.getByRole('textbox', { name: 'Playlist name' })).toHaveValue('Late night jazz')
  await importButton(page).click()
  await expect(complete(page)).toBeVisible()
  await expect(count(page, '2 new')).toBeVisible()

  await expectLiked(page, ["Midnight at Mabel's", 'Signal Lost'])
  await expectImportedPlaylist(page, 'Late night jazz', null, null)
})

test('an Exportify CSV past the size limit imports, its other columns left out', async ({ page }) => {
  await openImport(page)
  const genres = `"${'indie, '.repeat(25_000)}"`
  const csv = [
    'Track URI,Track Name,Artist Name(s),Genres,Duration (ms)',
    `spotify:track:1,Midnight at Mabel's,The Blue Lantern Trio,${genres},`,
    `spotify:track:2,Signal Lost,Solenne,${genres},`,
  ].join('\n')
  expect(csv.length).toBeGreaterThan(262_144)
  await page.getByLabel('Upload CSV').setInputFiles({ name: 'big_export.csv', mimeType: 'text/csv', buffer: Buffer.from(csv) })
  await importButton(page).click()
  await expect(complete(page)).toBeVisible()
  await expect(count(page, '2 new')).toBeVisible()
})

test('an import that finishes before the progress socket connects still shows its result', async ({ page, apiURL }) => {
  const sp = world.spotify[0]
  await holdProgressSocketUntilFinished(page, apiURL)
  await openImport(page)
  await source(page).fill(`https://open.spotify.com/playlist/${sp.id}`)
  await importButton(page).click()
  await expect(complete(page)).toBeVisible()
  await expect(count(page, '2 new')).toBeVisible()
  await expect(page.getByRole('main').getByText(sp.name)).toBeVisible()
})

test('a private or unknown Spotify playlist is reported', async ({ page }) => {
  await openImport(page)
  await source(page).fill('https://open.spotify.com/playlist/0000000000000000000000')
  await importButton(page).click()
  await expect(page.getByText('Import failed', { exact: true })).toBeVisible()
  await expect(complete(page)).toHaveCount(0)
  // The source stays editable for another try.
  await expect(source(page)).toBeEditable()
  await expect(importButton(page)).toBeEnabled()
})

// Liked Songs caches the library forever, so the import has to refresh it.
test('"Open Liked" shows the imported songs without a reload', async ({ page }) => {
  await openImport(page)
  await source(page).fill('Glass Harbor - Driftwood\n')
  await importButton(page).click()
  await expect(complete(page)).toBeVisible()
  await page.getByRole('link', { name: 'Open Liked' }).click()
  await expect(page).toHaveURL(/\/playlists\/liked$/)
  await page.getByRole('textbox', { name: 'Search in playlist' }).fill('Driftwood')
  await expect(catalogRow(page, 'Driftwood')).toBeVisible()
})

test.describe('YouTube Music', () => {
  const pl = world.playlists[0]
  const plTracks = pl.track_ids.map((id) => world.tracks.find((t) => t.id === id)!)
  const fresh = plTracks.filter((t) => !t.in_library).length
  const ytmUrl = (id: string) => `https://music.youtube.com/playlist?list=${id}`
  const yours = (page: Page) => page.getByRole('region', { name: 'Your YouTube Music playlists' })

  test('import a YouTube Music playlist link', async ({ page }) => {
    await openImport(page)
    await source(page).fill(ytmUrl(pl.id))
    await importButton(page).click()
    await expect(complete(page)).toBeVisible()
    await expect(count(page, `${fresh} new`)).toBeVisible()
    await expect(count(page, `${plTracks.length - fresh} already had`)).toBeVisible()
    await expectImportedPlaylist(page, pl.title, pl.description!, { name: 'YouTube Music', href: ytmUrl(pl.id) })
  })

  test('your playlists import in one tap, and again only add what is new @mobile', async ({ page }) => {
    await openImport(page)
    await expect(yours(page).getByText('YouTube Music likes', { exact: true })).toBeVisible()
    await expect(yours(page).getByText('Episodes for Later')).toHaveCount(0)
    await expect(yours(page).getByText(`${plTracks.length} songs`, { exact: true })).toBeVisible()
    await expect(yours(page).getByRole('link', { name: `Open ${pl.title}` })).toHaveCount(0)

    await yours(page).getByRole('button', { name: `Import ${pl.title}` }).click()
    await expect(complete(page)).toBeVisible()
    await expect(count(page, `${fresh} new`)).toBeVisible()

    await expect(yours(page).getByRole('link', { name: `Open ${pl.title}` })).toBeVisible()
    await yours(page).getByRole('button', { name: `Update ${pl.title}` }).click()
    await expect(count(page, `${plTracks.length} already had`)).toBeVisible()
    await expect(count(page, '0 new')).toBeVisible()

    await page.goto('/library')
    await expect(page.getByRole('main').getByRole('link', { name: new RegExp(`^Private ${pl.title} \\d+ songs?$`) })).toHaveCount(1)
  })

  test('a pasted link to the YouTube likes names the copy in the app language', async ({ page }) => {
    const asked: { name: string | null }[] = []
    await page.route('**/api/download-playlist', (route) => {
      asked.push(route.request().postDataJSON())
      return route.fulfill({ status: 502, contentType: 'application/json', body: JSON.stringify({ detail: 'stop here' }) })
    })
    await openImport(page)
    await source(page).fill('https://www.youtube.com/playlist?list=LL')
    await importButton(page).click()
    await expect.poll(() => asked.length).toBe(1)
    expect(asked[0].name).toBe('Liked videos')
  })

  test('liked songs come in as a playlist of their own', async ({ page }) => {
    await openImport(page)
    await yours(page).getByRole('button', { name: 'Import YouTube Music likes' }).click()
    await expect(complete(page)).toBeVisible()
    await expectImportedPlaylist(page, 'YouTube Music likes', null, { name: 'YouTube Music', href: ytmUrl('LM') })
  })
})
