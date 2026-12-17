import type { Page } from '@playwright/test'
import { expect, test } from './fixtures'

// The browser offers the apps at /app: pages/DesktopAppPage.tsx. The desktop
// builds have fixed links; the phone ones come from /api/app/releases.

const RELEASES = 'https://github.com/RafitolMG/musa-releases/releases/latest/download/'
const BUILDS = {
  Windows: { 'Download .exe': 'YTDL-windows-x64-setup.exe' },
  macOS: { 'Download .dmg': 'YTDL-macos-universal.dmg' },
  Linux: {
    'Download AppImage': 'YTDL-linux-x86_64.AppImage',
    'Download .deb': 'YTDL-linux-amd64.deb',
    'Download .rpm': 'YTDL-linux-x86_64.rpm',
  },
}

const MOBILE_DL = 'https://github.com/RafitolMG/musa-releases/releases/download/mobile-v1.1.0/'
const MOBILE = {
  version: '1.1.0',
  build: 10100,
  published_at: '2026-12-12T10:00:00Z',
  page: 'https://github.com/RafitolMG/musa-releases/releases/tag/mobile-v1.1.0',
  notes: '',
  files: {
    'YTDL-android.apk': { url: MOBILE_DL + 'YTDL-android.apk', size: 2000000, sha256: null },
    'YTDL-ios.ipa': { url: MOBILE_DL + 'YTDL-ios.ipa', size: 9000000, sha256: null },
  },
}

const main = (page: Page) => page.getByRole('main')

/** The test server would ask GitHub; the page only needs the answer. */
async function releases(page: Page, mobile: typeof MOBILE | null) {
  await page.route('**/api/app/releases', (route) => route.fulfill({ json: { desktop: null, mobile } }))
}

async function openProfile(page: Page) {
  await page.getByRole('button', { name: 'Profile' }).click()
  const menu = page.getByRole('menu', { name: 'Profile' }).or(page.getByRole('dialog', { name: 'Profile' }))
  await expect(menu).toBeVisible()
  return menu
}

test('the profile menu offers the apps, with a build for each system @mobile', async ({ page }, testInfo) => {
  await releases(page, MOBILE)
  await page.goto('/library')
  const menu = await openProfile(page)
  await menu.getByRole('menuitem', { name: 'Get the app' }).click()
  await expect(page).toHaveURL(/\/app$/)
  await expect(main(page).getByRole('heading', { name: 'Get the app', level: 1 })).toBeVisible()

  for (const [system, files] of Object.entries(BUILDS)) {
    const card = main(page).getByRole('region', { name: system })
    for (const [label, file] of Object.entries(files)) {
      await expect(card.getByRole('link', { name: label })).toHaveAttribute('href', RELEASES + file)
    }
  }

  const android = main(page).getByRole('region', { name: 'Android' })
  await expect(android.getByRole('link', { name: 'Download APK' })).toHaveAttribute('href', MOBILE_DL + 'YTDL-android.apk')
  const source = new URL('/api/app/sidestore.json', page.url()).href
  await expect(main(page).getByRole('region', { name: 'iPhone' }).getByRole('link', { name: 'Add to SideStore' })).toHaveAttribute(
    'href',
    `sidestore://source?url=${encodeURIComponent(source)}`,
  )

  const first = main(page).getByRole('region').first()
  if (testInfo.project.name === 'mobile') {
    // A Pixel: Android leads, and the desktop builds are for later on a computer.
    await expect(first).toHaveAccessibleName('Android')
    await expect(main(page).getByText('The desktop versions install from a computer.')).toBeVisible()
  } else {
    // Desktop Chrome reports Windows: its build leads, the phones come last.
    await expect(first).toHaveAccessibleName('Windows')
    await expect(main(page).getByRole('region').last()).toHaveAccessibleName('iPhone')
    await expect(main(page).getByText('The desktop versions install from a computer.')).toHaveCount(0)
  }
})

test('before the first mobile release the phones say so', async ({ page }) => {
  await releases(page, null)
  await page.goto('/app')
  for (const phone of ['Android', 'iPhone']) {
    await expect(main(page).getByRole('region', { name: phone }).getByText('No version has been published yet.')).toBeVisible()
  }
})

test('if the releases can\'t be read the phones offer to retry', async ({ page }) => {
  let down = true
  await page.route('**/api/app/releases', (route) =>
    down ? route.fulfill({ status: 503, json: { detail: 'github unreachable' } }) : route.fulfill({ json: { desktop: null, mobile: MOBILE } }))
  await page.goto('/app')
  const android = main(page).getByRole('region', { name: 'Android' })
  await expect(android.getByText("Couldn't load")).toBeVisible()
  await expect(main(page).getByText('No version has been published yet.')).toHaveCount(0)
  down = false
  await android.getByRole('button', { name: 'Retry' }).click()
  await expect(android.getByRole('link', { name: 'Download APK' })).toBeVisible()
})
