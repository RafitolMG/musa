// «Conectar con Google»: each user links their own YouTube account, read
// only, from Settings or the Videos tab, through HomeAuth. The server's own
// routes answer; HomeAuth and Google are fakes (server/google_fakes.py), and
// HomeAuth's connect page says yes, says no or waits for a click.
// POST /__e2e/youtube turns the feature on and sets the account up.
import type { APIRequestContext, Locator, Page } from '@playwright/test'
import { expect, test, toast, video, world } from './fixtures'

const bike = video(/Bike Chain/)
const lisbon = video(/Lisbon \(Travel/)
type Fake = {
  starts: number
  dismissed: string[]
  link: { linked: boolean; state?: string }
  homeauth: { connected: boolean; granted: boolean; state: string | null } | null
}
const uploads = world.subscription_videos

async function youtube(request: APIRequestContext, apiURL: string, body: Record<string, unknown> = {}): Promise<Fake> {
  const res = await request.post(`${apiURL}/__e2e/youtube`, { data: body })
  expect(res.ok(), 'set up the fake YouTube link').toBeTruthy()
  return (await res.json()) as Fake
}

async function fake(request: APIRequestContext, apiURL: string): Promise<Fake> {
  return (await (await request.get(`${apiURL}/__e2e/youtube`)).json()) as Fake
}

async function watched(request: APIRequestContext, apiURL: string, list: [{ id: string; title: string; channel: string; duration: number }, number][]) {
  for (const [v, position] of list) {
    const res = await request.put(`${apiURL}/api/video/history/${v.id}`, {
      data: { title: v.title, channel: v.channel, thumbnail: `https://i.ytimg.com/vi/${v.id}/mqdefault.jpg`, duration_sec: v.duration, position_sec: position },
    })
    expect(res.status()).toBe(204)
  }
}

const section = (page: Page, name: string) => page.getByRole('main').getByRole('region', { name, exact: true })
const account = (page: Page) => page.getByRole('region', { name: 'YouTube account' })
const cards = (shelf: Locator) => shelf.locator('.media-card-wrap')

test('nothing about YouTube shows while HomeAuth has no Google for MUSA', async ({ page, request, apiURL }) => {
  await watched(request, apiURL, [[bike, 60]])
  await page.goto('/settings')
  await expect(page.getByRole('heading', { name: 'App', exact: true })).toBeVisible()
  await expect(page.getByRole('heading', { name: 'YouTube account' })).toHaveCount(0)

  await page.goto('/videos')
  await expect(section(page, 'For you').getByRole('link').first()).toBeVisible()
  await expect(section(page, 'Subscriptions')).toHaveCount(0)
  await expect(page.getByRole('button', { name: 'Connect with Google' })).toHaveCount(0)
})

test('connecting from Settings comes back to Videos with the subscriptions @mobile', async ({ page, request, apiURL }) => {
  await youtube(request, apiURL, { available: true, sync_sec: 1.5 })
  await page.goto('/settings')
  const card = account(page)
  await expect(card.locator('p')).toHaveCount(0)
  await card.getByRole('button', { name: 'Connect with Google' }).click()

  // Back from Google: told once, and the mark is off the address.
  await expect(page).toHaveURL('/videos')
  await expect(toast(page, 'YouTube account connected')).toBeVisible()

  // The first sync takes a moment; then the newest uploads, newest first.
  const subs = section(page, 'Subscriptions')
  await expect(cards(subs)).toHaveCount(uploads.length)
  const sorted = [...uploads].sort((a, b) => a.age_min - b.age_min)
  await expect(cards(subs).first()).toContainText(sorted[0].title)
  await expect(cards(subs).nth(0)).toContainText(`${sorted[0].channel} · 1 h ago`)
  await expect(cards(subs).nth(1)).toContainText(`${sorted[1].channel} · 5 h ago`)
  await expect(cards(subs).nth(2)).toContainText(`${sorted[2].channel} · 1 day ago`)
  // With nothing watched, the account alone fills "For you".
  await expect(section(page, 'For you').getByRole('link').first()).toBeVisible()
  await expect(page.getByText('No videos yet')).toHaveCount(0)

  await page.reload()
  await expect(cards(section(page, 'Subscriptions'))).toHaveCount(uploads.length)
  await expect(toast(page, 'YouTube account connected')).toHaveCount(0)

  await page.goto('/settings')
  await expect(card.getByText('Dev en YouTube')).toBeVisible()
  await expect(card).toContainText('48')
  // 1,204 at Google; the server reads the newest 1,000.
  await expect(card).toContainText('1,000')
  await expect(card.getByRole('button', { name: 'Sync' })).toBeVisible()
  // That one lives by "For you" now.
  await expect(card.getByRole('button', { name: 'Reset "Not interested"' })).toHaveCount(0)
})

test('a double tap on Connect goes to HomeAuth once', async ({ page, request, apiURL }) => {
  await youtube(request, apiURL, { available: true, consent: 'page' })
  // A slow server: the second tap lands while the first is still asking.
  await page.route('**/api/youtube/link', async (route) => {
    if (route.request().method() === 'POST') await new Promise((r) => setTimeout(r, 400))
    await route.continue()
  })
  await page.goto('/settings')
  const connect = account(page).getByRole('button', { name: 'Connect with Google' })
  await expect(connect).toBeEnabled()
  await connect.evaluate((b: HTMLButtonElement) => {
    b.click()
    b.click()
  })
  await expect(page.getByRole('heading', { name: 'Fake HomeAuth' })).toBeVisible()
  expect((await fake(request, apiURL)).starts).toBe(1)
})

test('turning back at HomeAuth leaves the button ready, and Cancel says so', async ({ page, request, apiURL }) => {
  await youtube(request, apiURL, { available: true, consent: 'page' })
  await page.goto('/settings')
  await account(page).getByRole('button', { name: 'Connect with Google' }).click()
  await expect(page.getByRole('heading', { name: 'Fake HomeAuth' })).toBeVisible()
  await expect(page.getByText('MUSA quiere leer tus suscripciones')).toBeVisible()

  await page.goBack()
  await expect(page).toHaveURL('/settings')
  const connect = account(page).getByRole('button', { name: 'Connect with Google' })
  await expect(connect).toBeEnabled()
  await expect(connect).not.toHaveAttribute('aria-busy', 'true')

  await connect.click()
  await page.getByRole('link', { name: 'Cancelar' }).click()
  await expect(page).toHaveURL('/videos')
  await expect(toast(page, "Your YouTube account wasn't connected")).toBeVisible()
  expect((await fake(request, apiURL)).link.linked).toBe(false)
})

test('on the page HomeAuth shows, going on connects it', async ({ page, request, apiURL }) => {
  await youtube(request, apiURL, { available: true, consent: 'page', sync_sec: 0.5 })
  await page.goto('/settings')
  await account(page).getByRole('button', { name: 'Connect with Google' }).click()
  await page.getByRole('link', { name: 'Continuar con Google' }).click()
  await expect(page).toHaveURL('/videos')
  await expect(toast(page, 'YouTube account connected')).toBeVisible()
  await expect(cards(section(page, 'Subscriptions'))).toHaveCount(uploads.length)
  expect((await fake(request, apiURL)).homeauth).toEqual({ connected: true, granted: true, state: 'ok' })
})

test('offline, Connect says so and stays ready', async ({ page, context, request, apiURL }) => {
  await youtube(request, apiURL, { available: true })
  await page.goto('/settings')
  const connect = account(page).getByRole('button', { name: 'Connect with Google' })
  await expect(connect).toBeEnabled()
  await context.setOffline(true)
  await connect.click()
  // The error toast, not the offline badge.
  await expect(page.getByRole('alert').filter({ hasText: 'Offline' })).toBeVisible()
  await expect(connect).toBeEnabled()
  await context.setOffline(false)
  expect((await fake(request, apiURL)).starts).toBe(0)
})

test('sync, then disconnect after a confirmation', async ({ page, request, apiURL }) => {
  await youtube(request, apiURL, { available: true, sync_sec: 1, link: { state: 'ok', synced_ago_sec: 7200 } })
  await page.goto('/settings')
  const card = account(page)
  await expect(card.getByText('Dev en YouTube')).toBeVisible()
  await expect(card).toContainText('2 hours ago')

  const sync = card.getByRole('button', { name: 'Sync' })
  await sync.click()
  await expect(card).toContainText('Syncing')
  await expect(card).not.toContainText('Syncing', { timeout: 15_000 })
  await expect(card).not.toContainText('2 hours ago')
  // The server syncs at most once a minute.
  await expect(sync).toBeDisabled()

  await card.getByRole('button', { name: 'Disconnect' }).click()
  // The first tap only arms it.
  expect((await fake(request, apiURL)).link.linked).toBe(true)
  await card.getByRole('button', { name: 'Disconnect' }).click()
  await expect(toast(page, 'YouTube account disconnected')).toBeVisible()
  await expect(card.getByRole('button', { name: 'Connect with Google' })).toBeVisible()
  expect((await fake(request, apiURL)).link.linked).toBe(false)
})

test('a revoked link asks to connect again, a failed sync says so', async ({ page, request, apiURL }) => {
  await youtube(request, apiURL, { available: true, link: { state: 'revoked' } })
  await page.goto('/settings')
  const card = account(page)
  await expect(card.getByText('MUSA no longer has access to your account.')).toBeVisible()
  await expect(card.getByRole('button', { name: 'Connect again' })).toBeVisible()
  // What was read stays, and can still be synced or dropped.
  await expect(card).toContainText('1,000')
  await expect(card.getByRole('button', { name: 'Sync' })).toBeVisible()
  await expect(card.getByRole('button', { name: 'Disconnect' })).toBeVisible()

  await youtube(request, apiURL, { link: { state: 'error' } })
  await page.reload()
  await expect(card.getByText('The last sync failed.')).toBeVisible()
  await expect(card.getByRole('button', { name: 'Sync' })).toBeEnabled()
})

test('the invitation in Videos connects, or hides for good @mobile', async ({ page, request, apiURL }) => {
  await youtube(request, apiURL, { available: true })
  await watched(request, apiURL, [[bike, 60]])
  await page.goto('/videos')
  const subs = section(page, 'Subscriptions')
  await expect(subs.getByText('New from your channels')).toBeVisible()
  await expect(cards(section(page, 'For you')).first()).toBeVisible()

  await subs.getByRole('button', { name: 'Hide' }).click()
  await expect(subs).toHaveCount(0)
  await expect(toast(page, 'You can connect it in Settings')).toBeVisible()
  await page.reload()
  await expect(cards(section(page, 'For you')).first()).toBeVisible()
  await expect(section(page, 'Subscriptions')).toHaveCount(0)
})

test('connecting from the invitation fills its shelf', async ({ page, request, apiURL }) => {
  await youtube(request, apiURL, { available: true, sync_sec: 0.5 })
  await page.goto('/videos')
  // Nothing watched yet: the invitation goes under the empty notice.
  await expect(page.getByText('No videos yet')).toBeVisible()
  await section(page, 'Subscriptions').getByRole('button', { name: 'Connect with Google' }).click()
  await expect(toast(page, 'YouTube account connected')).toBeVisible()
  await expect(cards(section(page, 'Subscriptions'))).toHaveCount(uploads.length)
  await expect(page.getByText('New from your channels')).toHaveCount(0)
})

test('Not interested from the ⋮ on a card, and it stays gone', async ({ page, request, apiURL }) => {
  await watched(request, apiURL, [[lisbon, 100], [bike, 60]])
  await page.goto('/videos')
  const forYou = section(page, 'For you')
  await expect(cards(forYou).first()).toBeVisible()
  const titles = await forYou.locator('.media-card .truncate.font-semibold').allInnerTexts()
  const [first, second] = titles
  const id = world.related_videos.find((v) => v.title === first)!.id

  await cards(forYou).first().hover()
  const more = forYou.getByRole('button', { name: `Options for "${first}"` })
  // Once the card has lifted: while it moves, Playwright scrolls the shelf
  // to try again, and that scroll closes the menu as it opens.
  await expect(more).toHaveCSS('opacity', '1')
  await more.click()
  await page.getByRole('menu').getByRole('menuitem', { name: 'Not interested' }).click()
  await expect(cards(forYou).filter({ hasText: first })).toHaveCount(0)
  await expect(cards(forYou).first()).toContainText(second)
  await expect.poll(async () => (await fake(request, apiURL)).dismissed).toEqual([id])
  await expect(forYou.getByRole('button', { name: 'Reset "Not interested"' })).toBeVisible()

  await page.reload()
  await expect(cards(forYou).first()).toContainText(second)
  await expect(cards(forYou).filter({ hasText: first })).toHaveCount(0)
})

test('right click opens the same menu, and the keyboard moves on to the next card', async ({ page, request, apiURL }) => {
  await watched(request, apiURL, [[bike, 60]])
  await page.goto('/videos')
  const forYou = section(page, 'For you')
  await expect(cards(forYou).nth(1)).toBeVisible()
  const [first, second] = await forYou.locator('.media-card .truncate.font-semibold').allInnerTexts()

  await cards(forYou).first().click({ button: 'right' })
  const item = page.getByRole('menu').getByRole('menuitem', { name: 'Not interested' })
  await expect(item).toBeFocused()
  await page.keyboard.press('Enter')
  await expect(cards(forYou).filter({ hasText: first })).toHaveCount(0)
  await expect(forYou.getByRole('link').filter({ hasText: second })).toBeFocused()
})

test('a dismissal the server refuses brings the card back', async ({ page, request, apiURL }) => {
  await watched(request, apiURL, [[bike, 60]])
  await page.route('**/api/video/recommended/*/dismiss', (route) => route.fulfill({ status: 500, json: { detail: 'boom' } }))
  await page.goto('/videos')
  const forYou = section(page, 'For you')
  await expect(cards(forYou).first()).toBeVisible()
  const count = await cards(forYou).count()
  const [first] = await forYou.locator('.media-card .truncate.font-semibold').allInnerTexts()

  await cards(forYou).first().click({ button: 'right' })
  await page.getByRole('menuitem', { name: 'Not interested' }).click()
  await expect(toast(page, "Couldn't dismiss it")).toBeVisible()
  await expect(cards(forYou)).toHaveCount(count)
  await expect(cards(forYou).first()).toContainText(first)
})

test('on a phone the ⋮ is always there and opens a sheet @mobile', async ({ page, request, apiURL, isMobile }) => {
  test.skip(!isMobile, 'a touch screen')
  await watched(request, apiURL, [[bike, 60]])
  await page.goto('/videos')
  const forYou = section(page, 'For you')
  await expect(cards(forYou).first()).toBeVisible()
  const [first] = await forYou.locator('.media-card .truncate.font-semibold').allInnerTexts()
  const more = forYou.getByRole('button', { name: `Options for "${first}"` })
  await expect(more).toHaveCSS('opacity', '1')
  await more.click()
  const sheet = page.getByRole('dialog', { name: `Options for "${first}"` })
  await sheet.getByRole('menuitem', { name: 'Not interested' }).click()
  await expect(sheet).toHaveCount(0)
  await expect(cards(forYou).filter({ hasText: first })).toHaveCount(0)
})

test('the reset by For you forgets every Not interested @mobile', async ({ page, request, apiURL }) => {
  await watched(request, apiURL, [[bike, 60]])
  await page.goto('/videos')
  const forYou = section(page, 'For you')
  await expect(cards(forYou).first()).toBeVisible()
  const reset = forYou.getByRole('button', { name: 'Reset "Not interested"' })
  // Nothing dismissed, nothing to reset.
  await expect(reset).toHaveCount(0)
  const [first] = await forYou.locator('.media-card .truncate.font-semibold').allInnerTexts()

  // Dismissed on another device: the next visit offers it.
  const id = world.related_videos.find((v) => v.title === first)!.id
  expect((await request.post(`${apiURL}/api/video/recommended/${id}/dismiss`)).status()).toBe(204)
  await page.reload()
  await expect(cards(forYou).first()).toBeVisible()
  await expect(cards(forYou).filter({ hasText: first })).toHaveCount(0)
  await reset.click()
  await expect(toast(page, 'What you dismissed can show up in "For you" again')).toBeVisible()
  await expect(cards(forYou).first()).toContainText(first)
  await expect(reset).toHaveCount(0)
  expect((await fake(request, apiURL)).dismissed).toEqual([])
})

test('with every card dismissed, For you stays with the way back @mobile', async ({ page, request, apiURL, isMobile }) => {
  await watched(request, apiURL, [[bike, 60]])
  const recommended = async () =>
    ((await (await request.get(`${apiURL}/api/video/recommended?limit=24`)).json()) as { items: { video_id: string; title: string }[] }).items
  // All but one dismissed on another device: what's left after each round
  // comes up from behind.
  await expect.poll(async () => (await recommended()).length).toBeGreaterThan(1)
  for (let items = await recommended(); items.length > 1; items = await recommended()) {
    for (const v of items.slice(1)) expect((await request.post(`${apiURL}/api/video/recommended/${v.video_id}/dismiss`)).status()).toBe(204)
  }
  const [last] = await recommended()
  const all = (await fake(request, apiURL)).dismissed.length + 1

  await page.goto('/videos')
  const forYou = section(page, 'For you')
  const reset = forYou.getByRole('button', { name: 'Reset "Not interested"' })
  const note = forYou.getByText("You've dismissed it all")
  await expect(cards(forYou)).toHaveCount(1)
  await expect(note).toHaveCount(0)
  if (!isMobile) await cards(forYou).first().hover()
  const more = forYou.getByRole('button', { name: `Options for "${last.title}"` })
  await expect(more).toHaveCSS('opacity', '1')
  await more.click()
  await page.getByRole('menuitem', { name: 'Not interested' }).click()
  await expect(cards(forYou)).toHaveCount(0)
  await expect(note).toBeVisible()
  await expect(reset).toBeVisible()
  await expect.poll(async () => (await fake(request, apiURL)).dismissed.length).toBe(all)

  await reset.click()
  await expect(toast(page, 'What you dismissed can show up in "For you" again')).toBeVisible()
  // The one dismissed here too.
  await expect(cards(forYou).filter({ hasText: last.title })).toHaveCount(1)
  expect(await cards(forYou).count()).toBeGreaterThan(1)
  await expect(note).toHaveCount(0)
  await expect(reset).toHaveCount(0)
  expect((await fake(request, apiURL)).dismissed).toEqual([])
})

test('taken away in HomeAuth, it asks to connect again, and that brings it back', async ({ page, request, apiURL }) => {
  await youtube(request, apiURL, { available: true, sync_sec: 0.5, link: { state: 'ok' } })
  // The person took MUSA off their Google account on HomeAuth's page.
  await youtube(request, apiURL, { homeauth: { granted: false } })
  await page.goto('/settings')
  const card = account(page)
  await expect(card.getByText('MUSA no longer has access to your account.')).toBeVisible()
  await expect(card).toContainText('1,000')

  await card.getByRole('button', { name: 'Connect again' }).click()
  await expect(page).toHaveURL('/videos')
  await expect(toast(page, 'YouTube account connected')).toBeVisible()
  await page.goto('/settings')
  await expect(card.getByText('Dev en YouTube')).toBeVisible()
  await expect(card.getByText('MUSA no longer has access to your account.')).toHaveCount(0)
  await expect(card.getByRole('button', { name: 'Connect again' })).toHaveCount(0)
  expect((await fake(request, apiURL)).link.state).not.toBe('revoked')
})

test('disconnecting leaves the Google account in HomeAuth for other apps', async ({ page, request, apiURL }) => {
  await youtube(request, apiURL, { available: true, link: { state: 'ok' } })
  await page.goto('/settings')
  const card = account(page)
  await card.getByRole('button', { name: 'Disconnect' }).click()
  await card.getByRole('button', { name: 'Disconnect' }).click()
  await expect(card.getByRole('button', { name: 'Connect with Google' })).toBeVisible()
  expect((await fake(request, apiURL)).homeauth).toEqual({ connected: true, granted: false, state: 'ok' })
})

test("the phone app's return page says to go back to MUSA, in the app's language", async ({ page, request, apiURL }) => {
  await youtube(request, apiURL, { available: true })
  const start = async () =>
    ((await (await request.post(`${apiURL}/api/youtube/link`, { data: { return: 'app', lang: 'es' } })).json()) as {
      url: string
    }).url
  await page.goto(await start())
  await expect(page).toHaveURL(/\/api\/youtube\/return\?lang=es&google=connected$/)
  await expect(page.getByText('Cuenta conectada. Ya puedes volver a MUSA.')).toBeVisible()
  // The page says nothing to the server: the app asks it once it's back.
  expect((await fake(request, apiURL)).link.linked).toBe(false)
  expect(((await (await request.get(`${apiURL}/api/youtube/link`)).json()) as { linked: boolean }).linked).toBe(true)

  await youtube(request, apiURL, { consent: 'cancel' })
  await page.goto(await start())
  await expect(page.getByText('No se ha conectado la cuenta. Ya puedes volver a MUSA.')).toBeVisible()

  // Without the app's word, the browser's language (this suite's is English).
  await page.goto('/api/youtube/return?google=error')
  await expect(page.getByText("The account couldn't be connected. Go back to MUSA and try again.")).toBeVisible()
  await expect(page.locator('html')).toHaveAttribute('lang', 'en')
})

// The phone apps, as far as a desktop browser can play them: Capacitor told
// it runs on Android, so HomeAuth opens through @capacitor/browser (here a new
// window) and the app hears when that closes.
test.describe('in the phone app', () => {
  test.beforeEach(async ({ page }) => {
    await page.addInitScript(() => {
      ;(window as unknown as { CapacitorCustomPlatform: unknown }).CapacitorCustomPlatform = { name: 'android', plugins: {} }
    })
  })

  const browserClosed = (page: Page) =>
    page.evaluate(() => {
      const cap = (window as unknown as { Capacitor: { Plugins: { Browser: { notifyListeners: (e: string, d: unknown) => Promise<void> } } } }).Capacitor
      return cap.Plugins.Browser.notifyListeners('browserFinished', {})
    })

  test('HomeAuth opens over the app and the account shows when it closes', async ({ page, request, apiURL }) => {
    await youtube(request, apiURL, { available: true })
    await page.goto('/settings')
    const card = account(page)
    const opened = page.waitForEvent('popup')
    await card.getByRole('button', { name: 'Connect with Google' }).click()
    const tab = await opened
    // The return page in the app's language, English here.
    await expect(tab).toHaveURL(/\/api\/youtube\/return\?lang=en&google=connected$/)
    await expect(tab.getByText('Account connected. You can go back to MUSA now.')).toBeVisible()
    await tab.close()
    await browserClosed(page)

    await expect(toast(page, 'YouTube account connected')).toBeVisible()
    await expect(card.getByText('Dev en YouTube')).toBeVisible()
    await expect(page).toHaveURL('/settings')
  })

  test('closing HomeAuth without finishing leaves it as it was', async ({ page, request, apiURL }) => {
    await youtube(request, apiURL, { available: true, consent: 'page' })
    await page.goto('/settings')
    const card = account(page)
    const opened = page.waitForEvent('popup')
    await card.getByRole('button', { name: 'Connect with Google' }).click()
    const tab = await opened
    await expect(tab.getByRole('heading', { name: 'Fake HomeAuth' })).toBeVisible()
    await tab.close()
    await browserClosed(page)

    await expect(toast(page, "Your YouTube account wasn't connected")).toBeVisible()
    await expect(card.getByRole('button', { name: 'Connect with Google' })).toBeEnabled()
  })
})
