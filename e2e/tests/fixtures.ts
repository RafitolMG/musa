import { test as base, expect, type Locator, type Page } from '@playwright/test'
import { readFileSync } from 'node:fs'
import path from 'node:path'

export type TestOptions = { apiURL: string }

export type Track = {
  id: string
  title: string
  artist: string
  album: string | null
  album_id: string | null
  year: number
  duration: number
  genre: string
  in_library: boolean
}
type SeedPlaylist = {
  key: string
  owner: string
  name: string
  visibility: 'public' | 'private'
  description: string | null
  track_ids: string[]
}
type World = {
  tracks: Track[]
  albums: { id: string; title: string; artist: string; year: number }[]
  videos: { id: string; title: string; channel: string; duration: number; slow?: boolean }[]
  related_videos: { id: string; title: string; channel: string; duration: number }[]
  subscription_videos: { id: string; title: string; channel: string; duration: number; age_min: number }[]
  playlists: { id: string; title: string; channel: string; description?: string; track_ids: string[] }[]
  unavailable: string[]
  spotify: { id: string; name: string; description?: string; tracks: { title: string; artist: string }[] }[]
  seed: {
    dev_user: string
    liked: string[]
    playlists: SeedPlaylist[]
    dev_plays: [string, number[]][]
    jobs: { key: string; status: string }[]
  }
}

export const world: World = JSON.parse(
  readFileSync(path.join(__dirname, '../fixtures/world.json'), 'utf8'),
)

export const byId = (id: string): Track => {
  const t = world.tracks.find((x) => x.id === id)
  if (!t) throw new Error(`no fixture track ${id}`)
  return t
}
export const track = (title: string): Track => {
  const t = world.tracks.find((x) => x.title === title)
  if (!t) throw new Error(`no fixture track "${title}"`)
  return t
}
export const library = world.tracks.filter((t) => t.in_library)
export const liked = world.seed.liked.map(byId)
export const seedPlaylist = (key: string): SeedPlaylist => {
  const p = world.seed.playlists.find((x) => x.key === key)
  if (!p) throw new Error(`no seed playlist ${key}`)
  return p
}
export const video = (match: RegExp) => {
  const v = world.videos.find((x) => match.test(x.title))
  if (!v) throw new Error(`no fixture video ${match}`)
  return v
}
export const watchUrl = (id: string) => `https://www.youtube.com/watch?v=${id}`

const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)
const isLocal = (url: URL) => url.hostname === '127.0.0.1' || url.hostname === 'localhost'

export const test = base.extend<TestOptions & { resetBackend: void }>({
  apiURL: ['', { option: true }],

  resetBackend: [
    async ({ apiURL, request }, use) => {
      const res = await request.post(`${apiURL}/__e2e/reset`)
      expect(res.ok(), 'reset the e2e backend').toBeTruthy()
      await use()
    },
    { auto: true },
  ],

  // The browser never leaves the machine either: cover art from i.ytimg /
  // googleusercontent gets a 1px stand-in, anything else is refused.
  context: async ({ context }, use) => {
    await context.route(
      (url) => !isLocal(url),
      (route) =>
        route.request().resourceType() === 'image'
          ? route.fulfill({ body: PIXEL, contentType: 'image/png' })
          : route.abort('internetdisconnected'),
    )
    await use(context)
  },
})

export { expect }

// ── page helpers ──────────────────────────────────────────────────────────────
// Labels are the app's English strings (frontend/src/shared/i18n/en.ts); the
// suite runs with locale en-US.

/** The docked player: the full bar on desktop, the mini player on phones (which
 *  only has play/pause, like and the thin scrubber — the rest lives in the
 *  now-playing view, see nowPlaying()). */
export function playerBar(page: Page) {
  const bar = page.getByTestId('player-bar')
  return {
    root: bar,
    title: bar.getByTestId('np-title'),
    open: bar.getByRole('button', { name: 'Open now playing' }).first(),
    play: bar.getByRole('button', { name: 'Play', exact: true }),
    pause: bar.getByRole('button', { name: 'Pause', exact: true }),
    next: bar.getByRole('button', { name: 'Next', exact: true }),
    prev: bar.getByRole('button', { name: 'Previous', exact: true }),
    seek: bar.getByRole('slider', { name: 'Seek' }),
    shuffle: bar.getByRole('button', { name: /^Shuffle (on|off)$/ }),
    repeat: bar.getByRole('button', { name: /^Repeat: / }),
    volume: bar.getByRole('slider', { name: 'Volume' }),
    mute: bar.getByRole('button', { name: /^(Mute|Unmute)$/ }),
    like: bar.getByRole('button', { name: /Liked Songs$/ }),
    queueButton: bar.getByRole('button', { name: 'Queue', exact: true }),
    close: bar.getByRole('button', { name: 'Stop and close' }),
  }
}

/** The full-screen now-playing view (a dialog). */
export function nowPlaying(page: Page) {
  const view = page.getByRole('dialog', { name: 'Now playing' })
  return {
    root: view,
    close: view.getByRole('button', { name: 'Close now playing' }),
    play: view.getByRole('button', { name: 'Play', exact: true }),
    pause: view.getByRole('button', { name: 'Pause', exact: true }),
    next: view.getByRole('button', { name: 'Next', exact: true }),
    prev: view.getByRole('button', { name: 'Previous', exact: true }),
    seek: view.getByRole('slider', { name: 'Seek' }),
    shuffle: view.getByRole('button', { name: /^Shuffle (on|off)$/ }),
    repeat: view.getByRole('button', { name: /^Repeat: / }),
    queue: view.getByTestId('np-queue'),
  }
}

export type AudioState = { paused: boolean; time: number; duration: number; src: string; volume: number }

export function audioState(page: Page): Promise<AudioState> {
  return page.locator('audio').evaluate((a: HTMLAudioElement) => ({
    paused: a.paused,
    time: a.currentTime,
    duration: a.duration,
    src: a.currentSrc,
    volume: a.volume,
  }))
}

/** Audio is genuinely advancing — not just a ❚❚ icon. */
export async function expectAudible(page: Page) {
  await expect.poll(async () => {
    const s = await audioState(page)
    return !s.paused && s.time > 0.2
  }, { message: 'audio element should be playing' }).toBe(true)
}

export async function expectNowPlaying(page: Page, title: string) {
  await expect(playerBar(page).title).toContainText(title)
}

/** Fast-forward the current track to just before its end. */
export async function seekNearEnd(page: Page, secondsLeft = 0.6) {
  await page.locator('audio').evaluate((a: HTMLAudioElement, left: number) => {
    a.currentTime = Math.max(0, a.duration - left)
  }, secondsLeft)
}

export function toast(page: Page, text: string | RegExp): Locator {
  return page.getByRole('status').or(page.getByRole('alert')).filter({ hasText: text })
}

/** A track row's main (play) button. */
export function catalogRow(page: Page, title: string): Locator {
  return page.getByRole('button', { name: `Play: ${title}`, exact: true })
}

/** The play buttons of a playlist's own songs, in order. A playlist of yours
 *  also lists recommendations under them, in a section of their own. */
export function playlistRows(page: Page): Locator {
  return page.getByRole('main').locator('li.track-row:not(section li)').getByRole('button', { name: /^Play: / })
}

/** The <li> of a track row, for reaching its ♥ / ⋯ / download buttons. */
export function trackRow(page: Page, title: string): Locator {
  return page.locator('li.track-row').filter({ has: page.getByRole('button', { name: `Play: ${title}`, exact: true }) })
}

/** Open a row's ⋯ menu (a popover on desktop, a bottom sheet on phones).
 *  Menus close on scroll, so bring the trigger into view first. */
export async function openTrackMenu(row: Locator) {
  const trigger = row.getByRole('button', { name: /^Options for / })
  await trigger.scrollIntoViewIfNeeded()
  await expect(trigger).toBeInViewport()
  await trigger.click()
}

/** The open track menu: a popover (role=menu) on desktop, a sheet on phones. */
export function trackMenu(page: Page) {
  return page.getByRole('menu').or(page.getByRole('dialog', { name: /^Options for / }))
}

/** Let the page open its /ws/progress socket, but only connect it to the
 * backend once the job has reached a terminal state — i.e. reproduce, on
 * demand, a job that finishes before the client manages to subscribe. */
export async function holdProgressSocketUntilFinished(page: Page, apiURL: string) {
  await page.routeWebSocket(/\/ws\/progress\//, async (ws) => {
    const id = new URL(ws.url()).pathname.split('/').pop()
    await expect
      .poll(async () => {
        const res = await page.request.get(`${apiURL}/api/jobs`)
        const { jobs } = (await res.json()) as { jobs: { id: string; status: string }[] }
        return jobs.find((j) => j.id === id)?.status
      }, { timeout: 20_000 })
      .toMatch(/^(done|error|cancelled)$/)
    ws.connectToServer()
  })
}

/** Library → Catalog tab: every downloaded track, virtualised. */
export async function openFullCatalog(page: Page) {
  await page.goto('/library?tab=catalog')
  await expect(page.getByRole('tab', { name: 'Catalog' })).toHaveAttribute('aria-selected', 'true')
}
