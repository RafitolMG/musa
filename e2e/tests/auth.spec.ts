// Runs against the backend without DEV_AUTH_BYPASS, whose HomeAuth is the
// in-process fake from server/fakes.py: rafa/correct-horse (ADMIN, owns the
// seeded library, second factor 246810) and lola/lola-pass-123 (a USER with
// nothing yet).
import type { Page } from '@playwright/test'
import { expect, test } from './fixtures'

// first/shown: the name HomeAuth has for them, as the greeting and the
// account readout print it.
const USERS = {
  rafa: { password: 'correct-horse', code: '246810', role: 'ADMIN', first: 'Rafa', shown: 'Rafa Molina' },
  lola: { password: 'lola-pass-123', code: null, role: 'USER', first: 'Lola', shown: 'Lola' },
} as const

const main = (page: Page) => page.getByRole('main')
const signIn = (page: Page) => page.getByRole('button', { name: 'Sign in' })
const loginError = (page: Page) => page.getByRole('alert')
const greeting = (page: Page, name: string) =>
  page.getByRole('heading', { level: 1, name: new RegExp(`^Good (morning|afternoon|evening), ${name}$`) })

async function fillLogin(page: Page, username: string, password: string) {
  await page.getByLabel('Username or email').fill(username)
  await page.getByLabel('Password').fill(password)
  await signIn(page).click()
}

/** The second step, for an account with two-step verification. */
async function fillCode(page: Page, code: string) {
  await page.getByLabel('Verification code').fill(code)
  await page.getByRole('button', { name: 'Verify' }).click()
}

async function login(page: Page, name: keyof typeof USERS) {
  await page.goto('/login')
  await fillLogin(page, name, USERS[name].password)
  const code = USERS[name].code
  if (code) await fillCode(page, code)
  await expect(page).toHaveURL(/\/$/)
  await expect(greeting(page, USERS[name].first)).toBeVisible()
}

/** The account menu behind the avatar at the bottom of the sidebar. */
async function openProfileMenu(page: Page) {
  await page.getByRole('button', { name: 'Profile' }).click()
  const menu = page.getByRole('menu', { name: 'Profile' })
  await expect(menu).toBeVisible()
  return menu
}

test('protected pages redirect to login', async ({ page }) => {
  for (const path of ['/', '/library?tab=catalog', '/playlists/pl-gym', '/stats', '/admin']) {
    await page.goto(path)
    await expect(page).toHaveURL(/\/login$/)
    await expect(signIn(page)).toBeVisible()
  }
})

test('a protected deep link goes through login and back', async ({ page }) => {
  await page.goto('/playlists/pl-gym')
  await expect(page).toHaveURL(/\/login$/)
  await fillLogin(page, 'rafa', USERS.rafa.password)
  await fillCode(page, USERS.rafa.code)
  await expect(page).toHaveURL(/\/playlists\/pl-gym$/)
  await expect(page.getByRole('heading', { name: 'Gym Rotation', level: 1 })).toBeVisible()
})

test('a protected deep link keeps its query string through login', async ({ page }) => {
  await page.goto('/library?tab=catalog')
  await expect(page).toHaveURL(/\/login$/)
  await fillLogin(page, 'rafa', USERS.rafa.password)
  await fillCode(page, USERS.rafa.code)
  await expect(page).toHaveURL(/\/library\?tab=catalog$/)
  await expect(page.getByRole('tab', { name: 'Catalog' })).toHaveAttribute('aria-selected', 'true')
})

test('a wrong password is rejected, then the right one works', async ({ page }) => {
  await page.goto('/login')
  await fillLogin(page, 'rafa', 'not-the-password')
  await expect(loginError(page)).toHaveText('Wrong username or password')
  await expect(page).toHaveURL(/\/login$/)

  await fillLogin(page, 'nobody', 'whatever')
  await expect(loginError(page)).toHaveText('Wrong username or password')

  await page.getByLabel('Password').fill(USERS.lola.password)
  await page.getByLabel('Username or email').fill('lola')
  await signIn(page).click()
  await expect(page).toHaveURL(/\/$/)
  await expect(loginError(page)).toHaveCount(0)
})

test('an account with two-step verification is asked for its code', async ({ page }) => {
  await page.goto('/login')
  await fillLogin(page, 'rafa', USERS.rafa.password)
  // The right password moves on to the code, without calling it wrong.
  await expect(page.getByLabel('Verification code')).toBeFocused()
  await expect(loginError(page)).toHaveCount(0)
  await expect(page.getByLabel('Password')).toHaveCount(0)

  await fillCode(page, '000000')
  await expect(loginError(page)).toHaveText('Wrong code')
  await expect(page).toHaveURL(/\/login$/)

  // Back to the first step, with the password to type again.
  await page.getByRole('button', { name: 'Use another account' }).click()
  await expect(page.getByLabel('Verification code')).toHaveCount(0)
  await expect(page.getByLabel('Username or email')).toBeFocused()
  await expect(page.getByLabel('Password')).toHaveValue('')
  await fillLogin(page, 'rafa', USERS.rafa.password)
  await fillCode(page, USERS.rafa.code)
  await expect(page).toHaveURL(/\/$/)
  await expect(greeting(page, USERS.rafa.first)).toBeVisible()
})

test('too many attempts say so', async ({ page }) => {
  await page.route('**/api/auth/login', (route) =>
    route.fulfill({
      status: 429, contentType: 'application/json', headers: { 'Retry-After': '60' },
      body: JSON.stringify({ detail: 'too many login attempts — try again in a moment' }),
    }),
  )
  await page.goto('/login')
  await fillLogin(page, 'lola', USERS.lola.password)
  await expect(loginError(page)).toHaveText('Too many attempts. Wait a moment.')
})

test('sign in waits for both fields', async ({ page }) => {
  await page.goto('/login')
  await expect(signIn(page)).toBeDisabled()
  await page.getByLabel('Username or email').fill('rafa')
  await expect(signIn(page)).toBeDisabled()
  await page.getByLabel('Password').fill('x')
  await expect(signIn(page)).toBeEnabled()
})

test('an unreachable sign-in service says so', async ({ page }) => {
  await page.route('**/api/auth/login', (route) =>
    route.fulfill({ status: 503, contentType: 'application/json', body: JSON.stringify({ detail: 'HomeAuth unavailable' }) }),
  )
  await page.goto('/login')
  await fillLogin(page, 'rafa', USERS.rafa.password)
  await expect(loginError(page)).toHaveText('The sign-in service is unreachable')
  await expect(page).toHaveURL(/\/login$/)
})

test('the register and forgotten-password links point at HomeAuth', async ({ page }) => {
  await page.goto('/login')
  await expect(page.getByRole('link', { name: /^Create an account/ })).toHaveAttribute('href', 'http://homeauth.e2e.test/register')
  await expect(page.getByRole('link', { name: /^Forgot your password\?/ })).toHaveAttribute(
    'href', 'http://homeauth.e2e.test/forgot-password')
})

test('the login page switches language before signing in', async ({ page }) => {
  const lang = (code: string) => page.getByRole('button', { name: code, exact: true })
  await page.goto('/login')
  await expect(lang('EN')).toHaveAttribute('aria-pressed', 'true')
  await lang('ES').click()
  await expect(lang('ES')).toHaveAttribute('aria-pressed', 'true')
  await expect(page.getByRole('button', { name: 'Entrar' })).toBeVisible()
  await expect(page.getByLabel('Usuario o email')).toBeVisible()
  await expect(page.getByRole('link', { name: /^Crear una cuenta/ })).toBeVisible()

  await lang('EN').click()
  await expect(signIn(page)).toBeVisible()
})

test('the session survives a reload', async ({ page }) => {
  await login(page, 'rafa')
  await page.goto('/library')
  await page.reload()
  await expect(page).toHaveURL(/\/library$/)
  await expect(main(page).getByRole('link', { name: /Late Night Drive/ })).toBeVisible()
})

test('signing out from the Profile menu locks the app again', async ({ page }) => {
  await login(page, 'rafa')
  const menu = await openProfileMenu(page)
  await expect(menu.getByText('Rafa Molina', { exact: true })).toBeVisible()
  await expect(menu.getByText('@rafa', { exact: true })).toBeVisible()
  await menu.getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/)
  await expect(signIn(page)).toBeVisible()
  // The cookie goes too, not only the session behind it.
  expect((await page.context().cookies()).map((c) => c.name)).not.toContain('ytdl_session')

  await page.goto('/library?tab=catalog')
  await expect(page).toHaveURL(/\/login$/)
  await page.reload()
  await expect(page).toHaveURL(/\/login$/)
})

test('signing out from settings', async ({ page }) => {
  await login(page, 'rafa')
  await page.goto('/settings')
  const account = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Account' }) })
  await expect(account.getByText('Rafa Molina', { exact: true })).toBeVisible()
  await expect(account.getByText('Administrator', { exact: true })).toBeVisible()
  await account.getByRole('button', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/)
  await page.goto('/settings')
  await expect(page).toHaveURL(/\/login$/)
})

test("the next account doesn't see the recent searches of the last one", async ({ page }) => {
  const box = page.getByRole('search').getByRole('textbox')
  const recent = page.getByRole('main').locator('section').filter({ has: page.getByRole('heading', { name: 'Recent searches' }) })
  await login(page, 'rafa')
  await page.goto('/search')
  await box.fill('midnight')
  await box.press('Enter')
  await page.goto('/search')
  await expect(recent.getByText('midnight', { exact: true })).toBeVisible()
  await (await openProfileMenu(page)).getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/)

  await login(page, 'lola')
  await page.goto('/search')
  await expect(page.getByRole('heading', { name: 'Recent searches' })).toHaveCount(0)
  await (await openProfileMenu(page)).getByRole('menuitem', { name: 'Sign out' }).click()

  await login(page, 'rafa')
  await page.goto('/search')
  await expect(recent.getByText('midnight', { exact: true })).toBeVisible()
})

test('a session that disappears server-side sends the user to login', async ({ page, context }) => {
  await login(page, 'rafa')
  // Artist photos still being looked up are asked again in the background, and
  // that request would find the session gone first. Keep it to Admin.
  await page.route('**/api/artists/images**', (route) => route.abort())
  await context.clearCookies()
  // Admin asks the server for something not cached yet (Home already
  // fetched this month's stats).
  await (await openProfileMenu(page)).getByRole('menuitem', { name: 'Admin' }).click()
  await expect(page).toHaveURL(/\/login$/)
})

test('an admin sees the admin console', async ({ page }) => {
  await login(page, 'rafa')
  const menu = await openProfileMenu(page)
  await expect(menu.getByText('Administrator', { exact: true })).toBeVisible()
  await menu.getByRole('menuitem', { name: 'Admin' }).click()
  await expect(page).toHaveURL(/\/admin$/)
  await expect(page.getByRole('heading', { name: 'Admin', level: 1 })).toBeVisible()
  await page.getByRole('tab', { name: 'Users' }).click()
  // A real sign-in creates the session row the users list is built from.
  await expect(main(page).getByRole('listitem').filter({ hasText: 'rafa' })).toContainText('Admin')
})

test('a regular user has no admin console', async ({ page }) => {
  await login(page, 'lola')
  const menu = await openProfileMenu(page)
  await expect(menu.getByText('Lola', { exact: true })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'Stats' })).toBeVisible()
  await expect(menu.getByRole('menuitem', { name: 'Admin' })).toHaveCount(0)
  await page.keyboard.press('Escape')
  await expect(menu).toBeHidden()

  await page.goto('/admin')
  await expect(page).toHaveURL(/\/$/)
  await expect(greeting(page, 'Lola')).toBeVisible()
  await expect(page.getByRole('heading', { name: 'Admin', level: 1 })).toHaveCount(0)

  await page.goto('/settings')
  await expect(main(page).getByText('Lola', { exact: true })).toBeVisible()
  await expect(main(page).getByText('Administrator', { exact: true })).toHaveCount(0)
})

test('a new user starts with an empty library and no stats', async ({ page }) => {
  await login(page, 'lola')
  await page.goto('/stats')
  await expect(page.getByText('No stats yet')).toBeVisible()
  await page.goto('/playlists/liked')
  await expect(page.getByText('Nothing saved yet')).toBeVisible()
  await page.goto('/library')
  await expect(main(page).getByRole('link', { name: /Late Night Drive/ })).toHaveCount(0)
  await expect(main(page).getByRole('button', { name: /Create your first playlist/ })).toBeVisible()
  // Other people's public playlists are still there to browse.
  await expect(main(page).getByRole('link', { name: /Gym Rotation/ })).toBeVisible()
})

// HomeAuth's identicon for these usernames (its Identicon.tsx): the colour it
// picks and the 5x5 grid, row by row. MUSA must draw the same picture.
const HOMEAUTH_IDENTICONS = {
  rafa: { color: 'cool', rows: ['#####', '.....', '#...#', '.###.', '.#.#.'] },
  lola: { color: 'cool', rows: ['#.#.#', '##.##', '.###.', '..#..', '#.#.#'] },
  Esther: { color: 'hot', rows: ['.###.', '#...#', '#...#', '#####', '.....'] },
}

/** Reads the grid back from the avatar's path: every cell starts with M x y. */
async function drawnIdenticon(avatar: ReturnType<Page['locator']>) {
  const path = avatar.locator('svg path')
  const d = (await path.getAttribute('d')) ?? ''
  const rows = Array.from({ length: 5 }, () => Array(5).fill('.'))
  for (const [, x, y] of d.matchAll(/M([\d.]+) ([\d.]+)/g)) {
    rows[Math.round((Number(y) - 1.5) / 1.4)][Math.round((Number(x) - 1.5) / 1.4)] = '#'
  }
  const fill = (await path.getAttribute('fill')) ?? ''
  return { color: fill.includes('hot') ? 'hot' : 'cool', rows: rows.map((r) => r.join('')) }
}

test('the account comes from HomeAuth, with its picture', async ({ page }) => {
  await login(page, 'rafa')
  await page.goto('/settings')
  const account = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Account' }) })
  await expect(account.getByText('Rafa Molina', { exact: true })).toBeVisible()
  await expect(account.getByText('@rafa', { exact: true })).toBeVisible()
  await expect(account.getByText('rafa@example.test')).toBeVisible()
  await expect(account.getByText('On', { exact: true })).toBeVisible()
  await expect(account.getByText('September 14, 2026')).toBeVisible()
  // Editing is HomeAuth's: the button leads to its account page, for this
  // user (another HomeAuth session in that browser offers to switch).
  await expect(account.getByRole('link', { name: 'Manage account' })).toHaveAttribute(
    'href', 'http://homeauth.e2e.test/account?user=dev-user')
  // No photo in HomeAuth: the same identicon HomeAuth shows.
  expect(await drawnIdenticon(account.locator('.avatar').first())).toEqual(HOMEAUTH_IDENTICONS.rafa)
})

test('a HomeAuth photo replaces the identicon, which comes back if it fails', async ({ page }) => {
  const jpeg = Buffer.from(
    '/9j/4AAQSkZJRgABAQAAAQABAAD/2wBDAAYEBQYFBAYGBQYHBwYIChAKCgkJChQODwwQFxQYGBcUFhYaHSUfGhsjHBYWICwgIyYnKSopGR8tMC0oMCUoKSj/2wBDAQcHBwoIChMKChMoGhYaKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCgoKCj/wAARCAABAAEDASIAAhEBAxEB/8QAFQABAQAAAAAAAAAAAAAAAAAAAAX/xAAUEAEAAAAAAAAAAAAAAAAAAAAA/8QAFQEBAQAAAAAAAAAAAAAAAAAAAgf/xAAUEQEAAAAAAAAAAAAAAAAAAAAA/9oADAMBAAIRAxEAPwCYAS5v/9k=',
    'base64')
  let fail = false
  await page.route('http://homeauth.e2e.test/avatars/**', (route) =>
    fail ? route.abort() : route.fulfill({ contentType: 'image/jpeg', body: jpeg }))
  await login(page, 'lola')
  await page.goto('/settings')
  const avatar = page.locator('section').filter({ has: page.getByRole('heading', { name: 'Account' }) }).locator('.avatar').first()
  await expect(avatar.locator('img')).toHaveAttribute('src', 'http://homeauth.e2e.test/avatars/lola-photo-e2e01.jpg')
  await expect(avatar.locator('img')).toHaveJSProperty('naturalWidth', 1)

  fail = true
  await page.reload()
  await expect(avatar.locator('img')).toHaveCount(0)
  expect(await drawnIdenticon(avatar)).toEqual(HOMEAUTH_IDENTICONS.lola)
})

test('after an expired session, only the same account goes back where it was', async ({ page, context }) => {
  await login(page, 'rafa')
  await page.route('**/api/artists/images**', (route) => route.abort())
  await page.goto('/playlists/pl-gym')
  await expect(page.getByRole('heading', { name: 'Gym Rotation', level: 1 })).toBeVisible()
  await context.clearCookies()
  await page.reload()
  await expect(page).toHaveURL(/\/login$/)
  await fillLogin(page, 'rafa', USERS.rafa.password)
  await fillCode(page, USERS.rafa.code)
  await expect(page).toHaveURL(/\/playlists\/pl-gym$/)

  await context.clearCookies()
  await page.reload()
  await expect(page).toHaveURL(/\/login$/)
  await fillLogin(page, 'lola', USERS.lola.password)
  await expect(page).toHaveURL(/\/$/)
  await expect(greeting(page, USERS.lola.first)).toBeVisible()
})

const sessionCookie = async (page: Page) => (await page.context().cookies()).some((c) => c.name === 'ytdl_session')

test('a sign-out the server never heard is sent before the next start', async ({ page }) => {
  await login(page, 'rafa')
  await page.route('**/api/auth/logout', (route) => route.abort('internetdisconnected'))
  await (await openProfileMenu(page)).getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/)
  // Still good on the server: a start that asked whoami first was signed in again.
  expect(await sessionCookie(page)).toBe(true)

  await page.unroute('**/api/auth/logout')
  await page.reload()
  await expect.poll(() => sessionCookie(page)).toBe(false)
  await expect(page).toHaveURL(/\/login$/)
  await expect(signIn(page)).toBeVisible()
  await page.goto('/library')
  await expect(page).toHaveURL(/\/login$/)
})

test('a sign-out made with no connection reaches the server once it is back', async ({ page }) => {
  await login(page, 'rafa')
  await page.route('**/api/auth/logout', (route) => route.abort('internetdisconnected'))
  await (await openProfileMenu(page)).getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(page).toHaveURL(/\/login$/)
  await page.unroute('**/api/auth/logout')
  await page.evaluate(() => window.dispatchEvent(new Event('online')))
  await expect.poll(() => sessionCookie(page)).toBe(false)
})

test('another tab signing out, then in as someone else, is followed here', async ({ page, context }) => {
  await login(page, 'rafa')
  await page.goto('/playlists/pl-gym')
  await expect(page.getByRole('heading', { name: 'Gym Rotation', level: 1 })).toBeVisible()

  const other = await context.newPage()
  await other.goto('/')
  await expect(greeting(other, USERS.rafa.first)).toBeVisible()
  await (await openProfileMenu(other)).getByRole('menuitem', { name: 'Sign out' }).click()
  await expect(other).toHaveURL(/\/login$/)
  await expect(page).toHaveURL(/\/login$/)

  await fillLogin(other, 'lola', USERS.lola.password)
  await expect(greeting(other, USERS.lola.first)).toBeVisible()
  // Rafa's playlist was his: lola's home instead.
  await expect(page).toHaveURL(/\/$/)
  await expect(greeting(page, USERS.lola.first)).toBeVisible()
})

test('back in front, a session that ended meanwhile goes to the login', async ({ page, context }) => {
  await login(page, 'rafa')
  await page.route('**/api/artists/images**', (route) => route.abort())
  await context.clearCookies()
  await page.evaluate(() => {
    Object.defineProperty(document, 'visibilityState', { configurable: true, get: () => 'visible' })
    document.dispatchEvent(new Event('visibilitychange'))
  })
  await expect(page).toHaveURL(/\/login$/)
})
