import type { Page } from '@playwright/test'
import { catalogRow, expect, test, track } from './fixtures'
import { fakeNative } from './nativeFake'

const section = (page: Page, heading: string) =>
  page.getByRole('main').locator('section').filter({ has: page.getByRole('heading', { name: heading, exact: true }) })
const row = (page: Page, label: string) => page.getByText(label, { exact: true }).locator('xpath=following-sibling::span[1]')

test('shows the account and app info', async ({ page }) => {
  await page.goto('/')
  await page.getByRole('complementary', { name: 'Primary navigation' }).getByRole('button', { name: 'Profile' }).click()
  await page.getByRole('menu', { name: 'Profile' }).getByRole('menuitem', { name: 'Settings' }).click()
  await expect(page).toHaveURL(/\/settings$/)
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()

  const account = section(page, 'Account')
  await expect(account.getByText('dev', { exact: true })).toBeVisible()
  await expect(account.getByText('Administrator', { exact: true })).toBeVisible()
  await expect(account.getByRole('button', { name: 'Sign out' })).toBeVisible()

  await expect(row(page, 'Server')).toHaveText('same origin')
  await expect(row(page, 'Version')).not.toBeEmpty()

  const playback = section(page, 'Playback')
  // Only what can be changed: no paragraph explaining the queue.
  await expect(playback.locator('p')).toHaveCount(0)
  await playback.getByRole('button', { name: 'Keyboard shortcuts' }).click()
  const help = page.getByRole('dialog', { name: 'Keyboard shortcuts' })
  await expect(help).toBeVisible()
  await help.getByRole('button', { name: 'Close' }).click()
  await expect(help).toBeHidden()
})

test('the language selector switches the UI to Spanish and back', async ({ page }) => {
  await page.goto('/settings')
  const html = page.locator('html')
  const language = page.getByRole('radiogroup', { name: 'Language' })
  await expect(language.getByRole('radio', { name: 'Automatic (system language)' })).toBeChecked()
  await expect(html).toHaveAttribute('lang', 'en')

  await language.getByRole('radio', { name: 'Español' }).check()
  const idioma = page.getByRole('radiogroup', { name: 'Idioma' })
  await expect(page.getByRole('heading', { level: 1, name: 'Ajustes' })).toBeVisible()
  await expect(idioma.getByRole('radio', { name: 'Español' })).toBeChecked()
  await expect(html).toHaveAttribute('lang', 'es')
  // The whole shell follows, not just this page.
  const barra = page.getByRole('complementary', { name: 'Navegación principal' })
  await expect(barra.getByRole('link', { name: 'Inicio', exact: true })).toBeVisible()
  await expect(barra.getByRole('link', { name: 'Biblioteca', exact: true })).toBeVisible()
  await expect(barra.getByRole('button', { name: 'Perfil' })).toBeVisible()

  // The choice sticks across a reload.
  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: 'Ajustes' })).toBeVisible()
  await expect(idioma.getByRole('radio', { name: 'Español' })).toBeChecked()

  // The UI switches once the English strings have loaded, so poll for it.
  await idioma.getByRole('radio', { name: 'English' }).click()
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
  await expect(language.getByRole('radio', { name: 'English' })).toBeChecked()
  await expect(html).toHaveAttribute('lang', 'en')
  await expect(page.getByRole('complementary', { name: 'Primary navigation' }).getByRole('link', { name: 'Home', exact: true })).toBeVisible()

  await page.reload()
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
  await expect(language.getByRole('radio', { name: 'English' })).toBeChecked()
})

test('picking the language the UI already shows still selects it', async ({ page }) => {
  // SettingsPage reads getLangPref() without subscribing to it and only
  // re-renders when the resolved language changes, so React reverts the radio.
  await page.goto('/settings')
  const language = page.getByRole('radiogroup', { name: 'Language' })
  const auto = language.getByRole('radio', { name: 'Automatic (system language)' })
  const english = language.getByRole('radio', { name: 'English' })
  await expect(auto).toBeChecked()

  // "Automatic" already resolves to English under en-US.
  await english.click()
  await expect(english).toBeChecked()
  await expect(auto).not.toBeChecked()
  await auto.click()
  await expect(auto).toBeChecked()
  await expect(english).not.toBeChecked()
})

test('the voice swaps the accent and sticks across reloads', async ({ page }) => {
  await page.goto('/settings')
  const html = page.locator('html')
  const voice = page.getByRole('radiogroup', { name: "The muse's voice" })
  const accent = () => page.evaluate(() => getComputedStyle(document.documentElement).getPropertyValue('--color-hot').trim())
  // The logo's magenta/cyan split is the brand's, not the voice's.
  const logoShadow = () =>
    page.getByRole('complementary', { name: 'Primary navigation' }).getByRole('link', { name: 'MUSA', exact: true })
      .getByText('MUSA', { exact: true }).evaluate((el) => getComputedStyle(el).textShadow)
  await expect(voice.getByRole('radio', { name: 'Magenta' })).toBeChecked()
  await expect(html).toHaveAttribute('data-voice', 'magenta')
  expect(await accent()).toBe('#ff2975')

  await voice.getByRole('radio', { name: 'Cyan' }).check()
  await expect(html).toHaveAttribute('data-voice', 'cian')
  expect(await accent()).toBe('#00f0ff')
  expect(await logoShadow()).toContain('rgb(255, 41, 117)')

  await page.reload()
  await expect(voice.getByRole('radio', { name: 'Cyan' })).toBeChecked()
  await expect(html).toHaveAttribute('data-voice', 'cian')

  await voice.getByRole('radio', { name: 'Violet' }).check()
  expect(await accent()).toBe('#b537f2')
  await voice.getByRole('radio', { name: 'Magenta' }).check()
  await expect(html).toHaveAttribute('data-voice', 'magenta')
  expect(await page.evaluate(() => localStorage.getItem('ytdl.voice'))).toBeNull()
})

test('the YouTube Music sync downloads what you played, once @mobile', async ({ page, request, apiURL }) => {
  const played = [track('Calle Ocho'), track('Última Llamada')]
  await page.goto('/settings')
  const ytm = section(page, 'YouTube Music')
  const sync = ytm.getByRole('radiogroup', { name: 'Sync with YouTube Music' })
  await expect(sync.getByRole('radio', { name: 'Off' })).toBeChecked()
  await expect(ytm.getByRole('button', { name: 'Sync now' })).toHaveCount(0)

  await sync.getByRole('radio', { name: 'On' }).check()
  await expect(page.getByText('2 new songs queued')).toBeVisible()
  await expect(row(page, 'Songs added')).toHaveText('2')
  await expect(row(page, 'Last check')).not.toHaveText('—')

  await ytm.getByRole('button', { name: 'Sync now' }).click()
  await expect(page.getByText('Nothing new in your history')).toBeVisible()
  await expect(row(page, 'Songs added')).toHaveText('2')

  // Only the songs it hadn't got: not the one already liked, not the user upload.
  type Job = { url: string; status: string }
  const synced = async (): Promise<Job[]> => {
    const { jobs } = await (await request.get(`${apiURL}/api/jobs`)).json()
    return jobs.filter((j: Job) => j.url.startsWith('https://music.youtube.com/'))
  }
  expect((await synced()).map((j) => j.url).sort()).toEqual(
    played.map((t) => `https://music.youtube.com/watch?v=${t.id}`).sort(),
  )
  await expect.poll(async () => (await synced()).map((j) => j.status)).toEqual(['done', 'done'])

  await page.goto('/playlists/liked')
  const box = page.getByRole('textbox', { name: 'Search in playlist' })
  for (const t of played) {
    await box.fill(t.title)
    await expect(catalogRow(page, t.title)).toBeVisible()
  }

  await page.goto('/settings')
  await expect(sync.getByRole('radio', { name: 'On' })).toBeChecked()
  await sync.getByRole('radio', { name: 'Off' }).check()
  await expect(ytm.getByRole('button', { name: 'Sync now' })).toHaveCount(0)
})

test('on a phone there is no card that only explains things @mobile', async ({ page, isMobile }) => {
  test.skip(!isMobile, 'phone layout')
  await page.goto('/settings')
  await expect(page.getByRole('heading', { level: 2, name: 'Language' })).toBeVisible()
  // The keyboard shortcuts were all that card had left.
  await expect(page.getByRole('heading', { level: 2, name: 'Playback' })).toHaveCount(0)
  await expect(page.getByRole('main').getByText('Name, email, photo and password')).toHaveCount(0)
})

test('the phone app asks which connections its own downloads may use, and keeps it', async ({ page }) => {
  await fakeNative(page)
  await page.goto('/settings')
  const storage = section(page, 'Offline storage')
  const choice = storage.getByRole('radiogroup', { name: 'Automatic downloads' })
  await expect(choice.getByRole('radio', { name: 'Wi-Fi only' })).toBeChecked()
  await choice.getByRole('radio', { name: 'Wi-Fi and mobile data' }).check()
  // Only the choice, nothing explaining it.
  await expect(storage.locator('p')).toHaveCount(0)
  await page.reload()
  await expect(section(page, 'Offline storage').getByRole('radio', { name: 'Wi-Fi and mobile data' })).toBeChecked()
})

test('the web has no such choice', async ({ page }) => {
  await page.goto('/settings')
  await expect(page.getByRole('heading', { level: 1, name: 'Settings' })).toBeVisible()
  await expect(page.getByRole('radiogroup', { name: 'Automatic downloads' })).toHaveCount(0)
})
