// Font audit: asks Chrome which font actually paints every text on every
// screen, and flags anything that isn't one of the app's own webfonts (Inter,
// VT323, Monoton). It boots its own e2e stacks (fake backends, seeded data):
// one with DEV_AUTH_BYPASS for the app and one against the fake HomeAuth for
// the login screen and a user with an empty library. Then, for each layout
// (desktop 1440x900, phone 390x844) and each language (es, en), it walks the
// routes, tabs, menus, sheets and states listed in SCENES below, and on each
// one reads CSS.getPlatformFontsForNode for every text node (shadow roots and
// pseudo-elements included). A family outside the set, or a local font that
// happens to share the name, is a finding; so is a page wider than the
// viewport. Run it from e2e/ after `npm ci` there and in frontend/ (the same
// setup as the suite; it reads the i18n .ts files, so Node 23.6 or later):
//   node tools/font-audit.mjs [--out=DIR] [--port-base=19400] [--only=desktop|mobile]
//                             [--lang=es|en] [--scene=substring] [--shots]
// The interpreter is $E2E_PYTHON or ../backend/.venv/bin/python. Findings go
// to DIR/issues.tsv (default /tmp/ytdl-font-audit) and the exit code is 1 if
// there are any. --shots also saves a screenshot of every snapshot.

import { spawn } from 'node:child_process'
import { existsSync, mkdirSync, writeFileSync, openSync } from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import { chromium } from 'playwright'
import { es } from '../../frontend/src/shared/i18n/es.ts'
import { en } from '../../frontend/src/shared/i18n/en.ts'

const E2E = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const arg = (name, fallback) => {
  const a = process.argv.find((x) => x.startsWith(`--${name}=`))
  return a ? a.slice(name.length + 3) : fallback
}
const OUT = path.resolve(arg('out', '/tmp/ytdl-font-audit'))
const BASE = Number(arg('port-base', 19400))
const ONLY = arg('only', '')
const LANGS = arg('lang', 'es,en').split(',')
const SCENE_FILTER = arg('scene', '')
const SHOTS = process.argv.includes('--shots')
mkdirSync(OUT, { recursive: true })

const venv = path.join(E2E, '../backend/.venv/bin/python')
const PYTHON = process.env.E2E_PYTHON ?? (existsSync(venv) ? venv : 'python3')

// Platform names come back as e.g. "Inter Variable" or "VT323": compare by prefix.
// isCustomFont=false means a font installed on this machine, even if it's
// called Inter: the webfont didn't cover that glyph.
const OWN = /^(Inter|VT323|Monoton)/

// ── stacks ──────────────────────────────────────────────────────────────────
const STACKS = {
  app: { mode: 'bypass', api: BASE + 1, web: BASE + 101 },
  auth: { mode: 'auth', api: BASE + 3, web: BASE + 103 },
}
const children = []
function launch(cmd, args, opts, log) {
  const fd = openSync(path.join(OUT, log), 'w')
  const child = spawn(cmd, args, { cwd: E2E, detached: true, stdio: ['ignore', fd, fd], ...opts })
  children.push(child)
  return child
}
function stopAll() {
  for (const c of children) {
    try {
      process.kill(-c.pid, 'SIGTERM')
    } catch {}
  }
}
process.on('exit', stopAll)
process.on('SIGINT', () => process.exit(130))
process.on('SIGTERM', () => process.exit(143))

async function waitFor(url, ms = 120_000) {
  const until = Date.now() + ms
  while (Date.now() < until) {
    try {
      const r = await fetch(url)
      if (r.ok) return
    } catch {}
    await new Promise((r) => setTimeout(r, 400))
  }
  throw new Error(`timed out waiting for ${url}`)
}

async function startStacks() {
  for (const [name, s] of Object.entries(STACKS)) {
    launch(PYTHON, ['server/run_backend.py', '--port', String(s.api), '--mode', s.mode], {}, `api-${name}.log`)
    launch(
      'npm',
      ['--prefix', '../frontend', 'run', 'dev', '--', '--host', '127.0.0.1', '--port', String(s.web), '--strictPort'],
      {
        env: {
          ...process.env,
          YTDL_API_PROXY: `http://127.0.0.1:${s.api}`,
          YTDL_VITE_CACHE_DIR: `node_modules/.vite-font-audit-${name}-${s.web}`,
        },
      },
      `web-${name}.log`,
    )
  }
  for (const s of Object.values(STACKS)) {
    await waitFor(`http://127.0.0.1:${s.api}/api/health`)
    await waitFor(`http://127.0.0.1:${s.web}/`)
  }
}

const reset = (stack) => fetch(`http://127.0.0.1:${STACKS[stack].api}/__e2e/reset`, { method: 'POST' })

// ── strings ─────────────────────────────────────────────────────────────────
const DICTS = { es, en }
const escRx = (s) => s.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
function msg(lang, key) {
  const m = DICTS[lang][key] ?? es[key]
  if (m == null) throw new Error(`no string ${key}`)
  return typeof m === 'string' ? m : m.other
}
/** The UI string as a regex, `{params}` matching anything. */
function rxFor(lang, key, { exact = true } = {}) {
  const body = msg(lang, key)
    .split(/\{\w+\}/)
    .map(escRx)
    .join('.*?')
  return new RegExp(exact ? `^${body}$` : body, 'i')
}

// ── the check ───────────────────────────────────────────────────────────────
const issues = []
const sceneErrors = []
let snaps = 0

function describe(el) {
  if (!el) return '?'
  const attrs = {}
  const a = el.attributes ?? []
  for (let i = 0; i < a.length; i += 2) attrs[a[i]] = a[i + 1]
  const cls = (attrs.class ?? '').split(/\s+/).filter(Boolean).slice(0, 3).join('.')
  return `${el.localName}${cls ? '.' + cls : ''}${attrs['aria-label'] ? `[${attrs['aria-label'].slice(0, 30)}]` : ''}`
}

async function checkFonts(page, label) {
  const cdp = await page.context().newCDPSession(page)
  try {
    await cdp.send('DOM.enable')
    await cdp.send('CSS.enable')
    const { root } = await cdp.send('DOM.getDocument', { depth: -1, pierce: true })
    const targets = []
    const walk = (n, el, host) => {
      if (n.nodeType === 3 && n.nodeValue.trim()) targets.push({ id: n.nodeId, text: n.nodeValue.trim(), el, host })
      if (n.nodeName === 'SCRIPT' || n.nodeName === 'STYLE' || n.nodeName === 'NOSCRIPT') return
      const here = n.nodeType === 1 ? n : el
      for (const p of n.pseudoElements ?? []) targets.push({ id: p.nodeId, text: `::${p.pseudoType}`, el: here, host })
      for (const c of n.children ?? []) walk(c, here, host)
      for (const s of n.shadowRoots ?? []) walk(s, here, here)
      if (n.contentDocument) walk(n.contentDocument, here, host)
    }
    walk(root, null, null)
    for (const t of targets) {
      let fonts
      try {
        ;({ fonts } = await cdp.send('CSS.getPlatformFontsForNode', { nodeId: t.id }))
      } catch {
        continue
      }
      for (const f of fonts) {
        if (OWN.test(f.familyName) && f.isCustomFont) continue
        const where = t.host ? `${describe(t.host)} (shadow)` : describe(t.el)
        issues.push({ label, family: f.familyName, local: !f.isCustomFont, glyphs: f.glyphCount, text: t.text.slice(0, 80), where })
      }
    }
  } finally {
    await cdp.detach().catch(() => {})
  }
}

async function settle(page) {
  await page.waitForLoadState('networkidle', { timeout: 5000 }).catch(() => {})
  await page.evaluate(() => document.fonts.ready).catch(() => {})
  await page.waitForTimeout(350)
  await page.evaluate(() => document.fonts.ready).catch(() => {})
}

async function snap(page, label) {
  await settle(page)
  await checkFonts(page, label)
  const over = await page.evaluate(() => document.documentElement.scrollWidth - document.documentElement.clientWidth)
  if (over > 0) issues.push({ label, family: 'OVERFLOW', local: false, glyphs: 0, text: `${over}px wider than the viewport`, where: '' })
  // Viewport only: a full-page shot resizes the page, which closes popovers.
  if (SHOTS) await page.screenshot({ path: path.join(OUT, `${label}.png`) }).catch(() => {})
  snaps++
}

// ── helpers the scenes get ──────────────────────────────────────────────────
const PIXEL = Buffer.from(
  'iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAQAAAC1HAwCAAAAC0lEQVR42mNkYAAAAAYAAjCB0C8AAAAASUVORK5CYII=',
  'base64',
)
const isLocal = (url) => url.hostname === '127.0.0.1' || url.hostname === 'localhost'

async function newContext(browser, vp, lang, stack) {
  const ctx = await browser.newContext({
    ...vp.options,
    baseURL: `http://127.0.0.1:${STACKS[stack].web}`,
    locale: lang === 'es' ? 'es-ES' : 'en-US',
    timezoneId: 'Europe/Madrid',
    acceptDownloads: true,
  })
  await ctx.addInitScript((l) => localStorage.setItem('ytdl.lang', l), lang)
  await ctx.route(
    (url) => !isLocal(url),
    (route) =>
      route.request().resourceType() === 'image'
        ? route.fulfill({ body: PIXEL, contentType: 'image/png' })
        : route.abort('internetdisconnected'),
  )
  return ctx
}

function helpers(page, ctx, vp, lang, prefix) {
  const h = {
    page,
    ctx,
    mobile: vp.name === 'mobile',
    desktop: vp.name === 'desktop',
    t: (key) => msg(lang, key),
    rx: (key, o) => rxFor(lang, key, o),
    main: () => page.getByRole('main'),
    snap: (name) => snap(page, `${prefix}-${name}`),
    go: async (url) => {
      await page.goto(url, { waitUntil: 'domcontentloaded' })
      await settle(page)
    },
    visit: async (url, name) => {
      await h.go(url)
      await h.snap(name)
    },
    escape: async () => {
      await page.keyboard.press('Escape')
      await page.waitForTimeout(250)
    },
    overlay: () => page.locator('[role=dialog]:visible, [role=menu]:visible'),
    /** Play the first playlist so the player bar, queue and now playing have something. */
    playSomething: async () => {
      await h.go('/playlists/pl-late_night')
      await h.main().getByRole('button', { name: h.rx('common.play') }).first().click()
      await page.getByTestId('player-bar').waitFor()
      await page.waitForTimeout(500)
    },
    /** Every tab in main, one snapshot each. */
    eachTab: async (name, scope) => {
      const tabs = (scope ?? h.main()).getByRole('tab')
      const n = await tabs.count()
      for (let i = 0; i < n; i++) {
        const tab = tabs.nth(i)
        const label = slug((await tab.textContent()) || String(i))
        await tab.click()
        await h.snap(`${name}-tab-${label}`)
      }
    },
    crawl: (name, opts) => crawl(h, name, opts),
  }
  return h
}

const slug = (s) =>
  s
    .normalize('NFD')
    .replace(/[\u0300-\u036f]/g, '')
    .replace(/[^\w]+/g, '_')
    .replace(/^_|_$/g, '')
    .slice(0, 28)
    .toLowerCase() || 'x'

// Never pressed by the crawler: they throw data away or end the session.
const RISKY = /delete|borr|elimin|remove|quita|sign out|cerrar sesi|clear|limpia|vac[ií]a|cancel|stop|deten|retry|reintent|force|anyway|igualmente|log ?out|salir|undo|deshacer/i

/** Press every button in `scope` and snapshot whatever menu, sheet or page it
 *  opens (once per kind), then put the page back. */
async function crawl(h, name, { scope = 'main', max = 50, rowsToTry = 1 } = {}) {
  const { page } = h
  const start = page.url()
  const seen = new Set()
  const buttons = () => page.locator(`${scope} button:visible`)
  const total = Math.min(await buttons().count(), max)
  for (let i = 0; i < total; i++) {
    const btn = buttons().nth(i)
    if (!(await btn.count())) break
    const info = await btn
      .evaluate((b, rows) => {
        const row = b.closest('li')
        const list = row?.parentElement
        const index = row && list ? Array.prototype.indexOf.call(list.children, row) : -1
        return {
          name: (b.getAttribute('aria-label') || b.textContent || '').trim(),
          disabled: b.disabled,
          laterRow: index >= rows,
        }
      }, rowsToTry)
      .catch(() => null)
    if (!info || info.disabled || info.laterRow || RISKY.test(info.name)) continue
    try {
      await btn.click({ timeout: 1500 })
    } catch {
      continue
    }
    await page.waitForTimeout(400)
    const overlay = h.overlay()
    if (await overlay.count()) {
      const sig = slug(((await overlay.first().getAttribute('aria-label')) ?? info.name).replace(/["“].*["”]/, ''))
      if (!seen.has(sig)) {
        seen.add(sig)
        await h.snap(`${name}-open-${sig}`)
      }
      await h.escape()
      if (await overlay.count()) await h.go(start)
    } else if (page.url() !== start) {
      const dest = slug(new URL(page.url()).pathname)
      if (!seen.has(`page:${dest}`)) {
        seen.add(`page:${dest}`)
        await h.snap(`${name}-to-${dest}`)
      }
      await h.go(start)
    }
  }
}

// ── scenes ──────────────────────────────────────────────────────────────────
// `only` limits a scene to one layout, `stack: 'auth'` runs it against the
// real-session stack (logged out unless the scene signs in).
const SCENES = [
  {
    name: 'login',
    stack: 'auth',
    run: async (h) => {
      await h.visit('/login', 'login')
      await h.page.getByLabel(h.t('login.user')).fill('rafa')
      await h.page.getByLabel(h.t('login.password')).fill('wrong')
      await h.page.getByRole('button', { name: h.rx('login.submit') }).click()
      await h.page.getByRole('alert').waitFor()
      await h.snap('login-failed')
      await h.page.route('**/api/auth/login', (r) => r.fulfill({ status: 503, json: { detail: 'down' } }))
      await h.page.getByRole('button', { name: h.rx('login.submit') }).click()
      await h.page.getByRole('alert').filter({ hasText: h.rx('login.unreachable') }).waitFor()
      await h.snap('login-unreachable')
      await h.page.unroute('**/api/auth/login')
    },
  },
  {
    // The HomeAuth account: name, @username, details, menu and the roster.
    name: 'account',
    stack: 'auth',
    run: async (h) => {
      await h.go('/login')
      await h.page.getByLabel(h.t('login.user')).fill('rafa')
      await h.page.getByLabel(h.t('login.password')).fill('correct-horse')
      await h.page.getByRole('button', { name: h.rx('login.submit') }).click()
      await h.page.waitForURL((u) => !u.pathname.startsWith('/login'))
      await h.visit('/settings', 'account-settings')
      await h.page.getByRole('button', { name: h.rx('nav.profile') }).first().click()
      await h.page.waitForTimeout(500)
      await h.snap('account-menu')
      await h.page.keyboard.press('Escape')
      await h.go('/admin')
      await h.main().getByRole('tab', { name: h.rx('admin.tab.users') }).click()
      await h.page.waitForTimeout(600)
      await h.snap('account-roster')
    },
  },
  {
    // A USER with nothing in the library: every empty state at once.
    name: 'empty',
    stack: 'auth',
    run: async (h) => {
      await h.go('/login')
      await h.page.getByLabel(h.t('login.user')).fill('lola')
      await h.page.getByLabel(h.t('login.password')).fill('lola-pass-123')
      await h.page.getByRole('button', { name: h.rx('login.submit') }).click()
      await h.page.waitForURL((u) => !u.pathname.startsWith('/login'))
      for (const [p, n] of [
        ['/', 'home'],
        ['/library', 'library'],
        ['/playlists/liked', 'liked'],
        ['/downloads', 'downloads'],
        ['/stats', 'stats'],
        ['/search', 'search'],
        ['/settings', 'settings'],
        ['/import', 'import'],
        ['/admin', 'admin-denied'],
      ]) {
        await h.visit(p, `empty-${n}`)
      }
      await h.go('/library')
      await h.eachTab('empty-library')
    },
  },
  {
    name: 'routes',
    run: async (h) => {
      const routes = [
        ['/', 'home'],
        ['/search', 'search'],
        ['/library', 'library'],
        ['/downloads', 'downloads'],
        ['/playlists/liked', 'liked'],
        ['/playlists/pl-late_night', 'playlist-own'],
        ['/playlists/pl-marta_picks', 'playlist-other'],
        ['/albums/MPREb_wp7KDzbtw2X', 'album'],
        ['/albums/find?title=Noches%20de%20Ne%C3%B3n&artist=Luna%20Vega', 'album-find'],
        ['/albums/find?title=Nothing%20Here&artist=Nobody', 'album-missing'],
        ['/artists/Luna%20Vega', 'artist'],
        ['/artists/Nobody%20At%20All', 'artist-unknown'],
        ['/radio/J5uMW0Nmv-W', 'radio'],
        ['/mixes/nope', 'mix-gone'],
        ['/stats', 'stats'],
        ['/import', 'import'],
        ['/settings', 'settings'],
        ['/app', 'app'],
        ['/admin', 'admin'],
        ['/nope', '404'],
      ]
      for (const [p, n] of routes) await h.visit(p, n)
    },
  },
  {
    name: 'shell',
    run: async (h) => {
      const { page } = h
      await h.go('/library')
      await page.getByRole('button', { name: h.rx('nav.profile') }).filter({ visible: true }).first().click()
      await h.overlay().first().waitFor()
      await h.snap('profile-menu')
      await h.escape()
      if (h.desktop) {
        await page.keyboard.press('?')
        await page.getByRole('dialog', { name: h.rx('keys.title') }).waitFor()
        await h.snap('shortcuts')
        await h.escape()
        await page.getByRole('complementary').getByRole('button', { name: h.rx('nav.newPlaylist') }).first().click()
      } else {
        await h.main().getByRole('button', { name: h.rx('nav.newPlaylist') }).first().click()
      }
      const sheet = page.getByRole('dialog', { name: h.rx('nav.newPlaylist') })
      await sheet.waitFor()
      await h.snap('new-playlist')
      await sheet.getByRole('textbox').first().fill('Ñandú · 1989')
      await h.snap('new-playlist-typed')
      await h.escape()
      // Offline badge, and the pages it leaves behind.
      await h.go('/')
      await h.ctx.setOffline(true)
      await page.waitForTimeout(600)
      await h.snap('offline-home')
      await h.main().getByRole('link').first().click().catch(() => {})
      await h.snap('offline-nav')
      await h.ctx.setOffline(false)
      // Sub-page chrome (Back button on phones).
      await h.visit('/settings', 'subpage')
    },
  },
  {
    name: 'player',
    run: async (h) => {
      const { page } = h
      await h.playSomething()
      await h.snap('player-bar')
      const bar = page.getByTestId('player-bar')
      if (h.desktop) {
        await bar.getByRole('button', { name: h.rx('player.queue') }).click()
        await page.getByTestId('play-queue').waitFor()
        await h.snap('queue-panel')
        await page.getByTestId('play-queue').getByRole('button', { name: h.rx('player.saveQueue') }).click().catch(() => {})
        await h.snap('queue-save')
        await h.escape()
      }
      await bar.getByRole('button', { name: h.rx('player.openNowPlaying') }).first().click()
      const np = page.getByRole('dialog', { name: h.rx('player.nowPlaying') })
      await np.waitFor()
      await h.snap('now-playing')
      await np.getByTestId('np-queue').scrollIntoViewIfNeeded()
      await h.snap('now-playing-queue')
      await np.getByRole('button', { name: h.rx('player.sleepTimer') }).click()
      await page.getByRole('menu', { name: h.rx('player.sleepTimer') }).or(page.getByRole('dialog', { name: h.rx('player.sleepTimer') })).waitFor()
      await h.snap('sleep-menu')
      await page.getByRole('menuitem').first().click()
      await h.snap('sleep-set')
      await np.getByRole('button', { name: h.rx('player.sleepTimer') }).click()
      await h.snap('sleep-menu-on')
      await page.getByRole('menuitem', { name: h.rx('player.sleepEnd') }).click()
      await h.snap('sleep-end')
      await np.getByRole('button', { name: h.rx('common.more') }).click()
      await page.waitForTimeout(400)
      await h.snap('now-playing-menu')
      await h.escape()
      await np.getByRole('button', { name: h.rx('player.closeNowPlaying') }).click()
      // Repeat / shuffle states and the like toast from the bar.
      if (h.desktop) {
        await bar.getByRole('button', { name: /^(Repeat|Repetir)/i }).click()
        await bar.getByRole('button', { name: /^(Repeat|Repetir)/i }).click()
        await bar.getByRole('button', { name: h.rx('player.shuffleOff') }).click()
      }
      await bar.getByRole('button', { name: h.rx('track.like') }).first().click().catch(() => {})
      await h.snap('player-toggled')
      // A track that won't load: the error toast.
      await page.route('**/api/track/*/stream*', (r) => r.fulfill({ status: 500, body: 'x' }))
      await h.go('/playlists/pl-gym')
      await h.main().getByRole('button', { name: h.rx('common.play') }).first().click()
      await page.waitForTimeout(1500)
      await h.snap('player-failed')
    },
  },
  {
    name: 'tracks',
    run: async (h) => {
      const { page } = h
      await h.go('/library?tab=catalog')
      const row = page.locator('li.track-row').first()
      await row.getByRole('button', { name: /^(Options for|Opciones de)/i }).click()
      await page.getByRole('menu').or(page.getByRole('dialog')).first().waitFor()
      await h.snap('track-menu')
      await page.getByRole('menuitem', { name: h.rx('track.addToPlaylist') }).click()
      const sheet = page.getByRole('dialog', { name: h.rx('track.addToPlaylist') })
      await sheet.waitFor()
      await h.snap('add-to-playlist')
      await sheet.getByRole('button', { name: h.rx('track.newPlaylistFromTrack') }).click()
      await h.snap('add-to-playlist-new')
      await h.escape()
      await h.go('/library?tab=catalog')
      await page.locator('li.track-row').first().getByRole('button', { name: /^(Options for|Opciones de)/i }).click()
      await page.getByRole('menuitem', { name: h.rx('track.playNext') }).click()
      await h.snap('toast-play-next')
      // A playlist of yours: its own row menu, the header menu, edit and delete.
      await h.go('/playlists/pl-late_night')
      await page.locator('li.track-row').first().getByRole('button', { name: /^(Options for|Opciones de)/i }).click()
      await h.snap('playlist-row-menu')
      await h.escape()
      await h.main().getByRole('button', { name: h.rx('common.more') }).first().click()
      await h.snap('playlist-menu')
      await page.getByRole('menuitem', { name: h.rx('playlist.edit') }).click()
      await page.getByRole('dialog', { name: h.rx('playlist.edit') }).waitFor()
      await h.snap('playlist-edit')
      await h.escape()
      await h.main().getByRole('button', { name: h.rx('common.more') }).first().click()
      await page.getByRole('menuitem', { name: h.rx('playlist.delete') }).click()
      await page.waitForTimeout(300)
      await h.snap('playlist-delete-confirm')
      await h.escape()
      // Someone else's playlist.
      await h.go('/playlists/pl-marta_picks')
      await h.main().getByRole('button', { name: h.rx('common.more') }).first().click().catch(() => {})
      await h.snap('playlist-other-menu')
      await h.escape()
      // Remove from a playlist: the undo toast.
      await h.go('/playlists/pl-sunday')
      await page.locator('li.track-row').first().getByRole('button', { name: /^(Options for|Opciones de)/i }).click()
      await page.getByRole('menuitem', { name: h.rx('track.removeFromPlaylist') }).click()
      await h.snap('toast-removed')
      // Filtering a playlist down to nothing, and the reorder mode.
      await h.go('/playlists/pl-late_night')
      await h.crawl('playlist-own')
      await h.go('/playlists/liked')
      await h.crawl('liked')
      await h.eachTab('liked')
      await page.getByRole('textbox').filter({ visible: true }).last().fill('zzzz')
      await h.snap('liked-no-match')
    },
  },
  {
    name: 'search',
    run: async (h) => {
      const { page } = h
      const box = () => page.getByRole('search').getByRole('textbox')
      await h.go('/search')
      await box().fill('luna')
      await box().press('Enter')
      await page.waitForTimeout(800)
      await h.snap('results')
      await h.eachTab('results')
      await h.go('/search?q=luna')
      await page.locator('li.track-row').filter({ visible: true }).first().getByRole('button', { name: /^(Options for|Opciones de)/i }).click().catch(() => {})
      await h.snap('result-menu')
      await h.escape()
      await h.go('/search?q=zzqqxx')
      await h.snap('no-results')
      await h.go('/search')
      await page.waitForTimeout(500)
      await h.snap('idle-with-recent')
      await box().fill('lu')
      await page.waitForTimeout(800)
      await h.snap('suggestions')
      // Videos and their download options.
      await h.go('/search?q=squeaky%20bike&type=videos')
      await h.snap('videos')
      await h.main().getByRole('button', { name: h.rx('search.moreOptions') }).first().click()
      await page.waitForTimeout(800)
      await h.snap('video-options')
      // Genres and moods.
      await h.go('/search')
      await h.crawl('idle', { max: 80 })
    },
  },
  {
    name: 'links',
    run: async (h) => {
      const { page } = h
      const box = () => page.getByRole('search').getByRole('textbox')
      const paste = async (url, name) => {
        await h.go('/search')
        await box().fill(url)
        await page.waitForTimeout(1500)
        await h.snap(name)
      }
      await paste('https://www.youtube.com/watch?v=p5ox0geGc4j', 'link-video')
      await paste('https://youtu.be/Xnj3yvVmgEF', 'link-music')
      await h.main().getByRole('radio').last().click()
      await h.snap('link-music-file')
      await h.main().getByRole('radio').first().click()
      await h.main().getByRole('button', { name: h.rx('capture.start') }).click()
      await h.main().getByText(h.rx('capture.doneLibrary')).waitFor({ timeout: 30_000 })
      await h.snap('link-music-done')
      await paste('https://www.youtube.com/playlist?list=PLQU9dbp72AfvutEskNXkyqb0f31mx5MXA', 'link-playlist')
      await paste('https://www.youtube.com/watch?v=muy06sHiOUe', 'link-unavailable')
      await paste('https://example.com/not-a-video', 'link-not-youtube')
      await paste('https://open.spotify.com/playlist/IVcacPQLCNTNg90wzM2q3m', 'link-spotify')
      // A slow one, to see the progress readout.
      await paste('https://www.youtube.com/watch?v=WkpW2zJWhg8', 'link-slow')
      await h.main().getByRole('button', { name: /^144p/ }).first().click().catch(() => {})
      await h.main().getByRole('button', { name: h.rx('capture.start') }).click()
      await h.main().getByText(/^\d+%$/).waitFor({ timeout: 20_000 })
      await h.snap('link-progress')
      await h.go('/downloads')
      await h.snap('downloads-running')
      await h.eachTab('downloads')
      await page.getByTestId('job-row').first().getByRole('button').first().click().catch(() => {})
      await h.snap('downloads-row')
      await h.main().getByRole('button', { name: h.rx('downloads.cancel') }).first().click().catch(() => {})
      await page.waitForTimeout(800)
      await h.snap('downloads-cancelled')
    },
  },
  {
    name: 'library',
    run: async (h) => {
      const { page } = h
      await h.go('/library')
      await h.eachTab('library')
      for (const tab of ['playlists', 'albums', 'artists', 'catalog']) {
        await h.go(`/library?tab=${tab}`)
        const filter = h.main().getByRole('textbox').first()
        if (await filter.count()) {
          await filter.fill('zzzz')
          await h.snap(`library-${tab}-no-match`)
        }
      }
      await h.go('/library?tab=catalog')
      await h.eachTab('catalog')
    },
  },
  {
    name: 'browse',
    run: async (h) => {
      const { page } = h
      await h.go('/')
      await h.main().getByRole('link', { name: /Daily Mix|On Repeat|Fresh Finds|Deep Cuts|Rediscover|Mix diario/i }).first().click()
      await page.waitForTimeout(600)
      await h.snap('mix')
      await h.visit('/explore/lo-fi', 'genre')
      await h.visit('/explore/jazz', 'genre-not-mine')
      await h.visit('/explore/workout', 'mood')
      await h.visit('/explore/playlists/RDCLAK5uy_e2elofi', 'featured')
      await h.main().getByRole('button', { name: h.rx('explore.import') }).click().catch(() => {})
      await page.waitForTimeout(500)
      await h.snap('featured-importing')
      await h.go('/albums/MPREb_wp7KDzbtw2X')
      await h.crawl('album')
      await h.go('/artists/Luna%20Vega')
      await h.crawl('artist')
      await h.go('/radio/J5uMW0Nmv-W')
      await h.crawl('radio')
      await h.go('/')
      await h.crawl('home', { max: 30 })
    },
  },
  {
    name: 'stats',
    run: async (h) => {
      const { page } = h
      await h.go('/stats')
      await h.eachTab('stats')
      await h.go('/stats')
      await h.main().getByRole('tab').first().click()
      for (let i = 0; i < 6; i++) {
        const prev = h.main().getByRole('button', { name: h.rx('stats.prev') })
        if (!(await prev.isEnabled().catch(() => false))) break
        await prev.click()
      }
      await h.snap('stats-old-week')
    },
  },
  {
    name: 'import',
    run: async (h) => {
      const { page } = h
      const source = () => h.main().getByRole('textbox').first()
      const start = () => h.main().getByRole('button', { name: h.rx('import.start') })
      await h.go('/import')
      await source().fill('https://open.spotify.com/playlist/IVcacPQLCNTNg90wzM2q3m')
      await start().click()
      await page.waitForTimeout(1500)
      await h.snap('spotify-running')
      await h.main().getByText(h.rx('import.complete')).waitFor({ timeout: 30_000 }).catch(() => {})
      await h.snap('spotify-done')
      await h.go('/import')
      await source().fill('https://open.spotify.com/playlist/doesnotexist000000000')
      await start().click()
      await page.waitForTimeout(2000)
      await h.snap('spotify-error')
      await h.go('/import')
      await source().fill('Luna Vega - Fuego Lento\nNobody - Nothing At All\nGlass Harbor – Driftwood')
      await start().click()
      await h.main().getByText(h.rx('import.complete')).waitFor({ timeout: 30_000 }).catch(() => {})
      await h.snap('list-done')
      await h.go('/import')
      await h.main().getByRole('button', { name: /^(Import|Importar) / }).first().click()
      await h.main().getByText(h.rx('import.complete')).waitFor({ timeout: 30_000 }).catch(() => {})
      await h.snap('ytm-done')
    },
  },
  {
    name: 'settings',
    run: async (h) => {
      const { page } = h
      await h.go('/settings')
      await h.main().getByRole('radiogroup', { name: h.rx('settings.ytmSync') }).getByRole('radio').last().click().catch(() => {})
      await page.waitForTimeout(600)
      await h.snap('settings-ytm-on')
      await h.main().getByRole('button', { name: h.rx('settings.ytmRunNow') }).click().catch(() => {})
      await page.waitForTimeout(2500)
      await h.snap('settings-ytm-ran')
      await h.crawl('settings')
      await page.route('**/api/app/releases', (r) =>
        r.fulfill({
          json: {
            desktop: null,
            mobile: {
              version: '1.1.0',
              build: 10100,
              published_at: '2026-12-12T10:00:00Z',
              page: 'https://github.com/RafitolMG/ytDownloader/releases/tag/mobile-v1.1.0',
              notes: '',
              files: {
                'YTDL-android.apk': { url: 'https://github.com/RafitolMG/ytDownloader/releases/download/mobile-v1.1.0/YTDL-android.apk', size: 2000000, sha256: null },
                'YTDL-ios.ipa': { url: 'https://github.com/RafitolMG/ytDownloader/releases/download/mobile-v1.1.0/YTDL-ios.ipa', size: 9000000, sha256: null },
              },
            },
          },
        }),
      )
      await h.visit('/app', 'app-with-mobile')
      await page.unroute('**/api/app/releases')
      await page.route('**/api/app/releases', (r) => r.fulfill({ json: { desktop: null, mobile: null } }))
      await h.visit('/app', 'app-no-mobile')
    },
  },
  {
    name: 'admin',
    run: async (h) => {
      const { page } = h
      await h.go('/admin')
      const tabs = h.main().getByRole('tab')
      const n = await tabs.count()
      for (let i = 0; i < n; i++) {
        await h.go('/admin')
        const tab = h.main().getByRole('tab').nth(i)
        const name = slug((await tab.textContent()) || String(i))
        await tab.click()
        await page.waitForTimeout(800)
        await h.snap(`admin-${name}`)
        // Sort chips under Storage, maintenance and probes under the others.
        const inner = h.main().getByRole('tab')
        for (let j = n; j < (await inner.count()); j++) {
          await inner.nth(j).click()
          await h.snap(`admin-${name}-sort-${j}`)
        }
        for (const b of await h.main().getByRole('button', { name: /^(Run|Ejecutar|Probe|Probar|Comprobar)/i }).all()) {
          await b.click().catch(() => {})
          await page.waitForTimeout(1200)
        }
        await h.snap(`admin-${name}-after`)
        // The first press of a delete asks first.
        const del = h.main().getByRole('button', { name: /^(Delete|Borrar|Eliminar)/i }).first()
        if (await del.count()) {
          await del.click().catch(() => {})
          await page.waitForTimeout(300)
          await h.snap(`admin-${name}-confirm`)
        }
      }
    },
  },
  {
    name: 'errors',
    run: async (h) => {
      const { page } = h
      await page.route(/\/api\/catalog\/tracks\?/, (r) => r.abort('internetdisconnected'))
      await h.visit('/library?tab=catalog', 'error-catalog')
      await page.route(/\/api\/playlists(\?|$)/, (r) => r.abort('internetdisconnected'))
      await h.visit('/library', 'error-playlists')
      await page.route(/\/api\/playlists\/pl-gym$/, (r) => r.abort('internetdisconnected'))
      await h.visit('/playlists/pl-gym', 'error-playlist')
      await page.route(/\/api\/catalog\//, (r) => r.abort('internetdisconnected'))
      await h.visit('/', 'error-home')
      await page.route(/\/api\/me\/stats/, (r) => r.fulfill({ status: 500, json: { detail: 'boom' } }))
      await h.visit('/stats', 'error-stats')
      await page.route(/\/api\/admin\//, (r) => r.fulfill({ status: 500, json: { detail: 'boom' } }))
      await h.visit('/admin', 'error-admin')
      await page.route(/\/api\/jobs/, (r) => r.fulfill({ status: 500, json: { detail: 'boom' } }))
      await h.visit('/downloads', 'error-downloads')
      await page.route(/\/api\/(search|ytmusic)/, (r) => r.fulfill({ status: 500, json: { detail: 'boom' } }))
      await h.visit('/search?q=luna', 'error-search')
      // A render crash, to see the error boundary: serve a Stats page that
      // throws, with a message as long as a real one can get.
      await page.unrouteAll()
      const crash = (message) =>
        page.route(/\/src\/pages\/StatsPage\.tsx/, (r) =>
          r.fulfill({
            contentType: 'text/javascript',
            body: `export default function StatsPage() { throw new Error(${JSON.stringify(message)}) }`,
          }),
        )
      await crash("Cannot read properties of undefined (reading 'map')")
      await h.visit('/stats', 'crash')
      await page.unrouteAll()
      await crash('Failed to fetch dynamically imported module: https://ytdl.example.com/assets/StatsPage-Be-snS2H.js?v=1765550000000')
      await h.visit('/stats', 'crash-long')
    },
  },
]

// ── run ─────────────────────────────────────────────────────────────────────
const VIEWPORTS = [
  { name: 'desktop', options: { viewport: { width: 1440, height: 900 } } },
  {
    name: 'mobile',
    options: { viewport: { width: 390, height: 844 }, isMobile: true, hasTouch: true, deviceScaleFactor: 2 },
  },
]

async function warm(browser) {
  // Vite compiles each lazy route the first time it's hit and may reload the
  // page to re-optimise deps; get that out of the way before measuring.
  for (const stack of Object.keys(STACKS)) {
    const ctx = await newContext(browser, VIEWPORTS[0], 'en', stack)
    const page = await ctx.newPage()
    for (const p of ['/login', '/', '/search?q=a', '/library', '/playlists/liked', '/playlists/pl-late_night',
      '/albums/find?title=x&artist=y', '/artists/x', '/downloads', '/stats', '/import', '/settings', '/app', '/admin', '/nope']) {
      await page.goto(p).catch(() => {})
      await page.waitForLoadState('networkidle', { timeout: 15_000 }).catch(() => {})
    }
    await ctx.close()
  }
}

/** A glyph VT323 doesn't have must come back as a finding, or the check is blind. */
async function selfTest(browser) {
  const ctx = await newContext(browser, VIEWPORTS[0], 'en', 'app')
  const page = await ctx.newPage()
  await page.goto('/')
  await settle(page)
  await page.evaluate(() => {
    const s = document.createElement('span')
    s.style.fontFamily = 'var(--font-pixel)'
    s.textContent = 'font-audit \u2192'
    document.body.append(s)
  })
  const before = issues.length
  await checkFonts(page, 'self-test')
  const caught = issues.splice(before).some((i) => i.text === 'font-audit \u2192')
  await ctx.close()
  if (!caught) throw new Error('self-test: a VT323 arrow was not reported, the check is not working')
}

const started = Date.now()
console.log(`starting stacks on ${BASE}+ (python: ${PYTHON})`)
await startStacks()
const browser = await chromium.launch()
await warm(browser)
await selfTest(browser)
for (const vp of VIEWPORTS.filter((v) => !ONLY || v.name === ONLY)) {
  for (const lang of LANGS) {
    await reset('app')
    await reset('auth')
    for (const scene of SCENES) {
      if (SCENE_FILTER && !scene.name.includes(SCENE_FILTER)) continue
      if (scene.only && scene.only !== vp.name) continue
      const prefix = `${vp.name}-${lang}`
      const ctx = await newContext(browser, vp, lang, scene.stack ?? 'app')
      const page = await ctx.newPage()
      page.setDefaultTimeout(8000)
      const h = helpers(page, ctx, vp, lang, prefix)
      try {
        await scene.run(h)
      } catch (e) {
        sceneErrors.push(`${prefix} ${scene.name}: ${String(e.message ?? e).split('\n')[0]}`)
        await page.screenshot({ path: path.join(OUT, `ERROR-${prefix}-${scene.name}.png`) }).catch(() => {})
      }
      await ctx.close()
    }
    console.log(`${vp.name}/${lang} done (${snaps} snapshots so far, ${issues.length} findings)`)
  }
}
await browser.close()

const tsv = issues.map((i) => [i.label, i.family + (i.local ? ' (local)' : ''), i.glyphs, JSON.stringify(i.text), i.where].join('\t'))
writeFileSync(path.join(OUT, 'issues.tsv'), tsv.join('\n') + (tsv.length ? '\n' : ''))
writeFileSync(path.join(OUT, 'scene-errors.txt'), sceneErrors.join('\n') + (sceneErrors.length ? '\n' : ''))

// One line per distinct finding, with how many snapshots it showed up in.
const groups = new Map()
for (const i of issues) {
  const key = `${i.family}${i.local ? ' (local)' : ''}\t${JSON.stringify(i.text)}\t${i.where}`
  const g = groups.get(key) ?? { n: 0, first: i.label }
  g.n++
  groups.set(key, g)
}
console.log(`\n${snaps} snapshots in ${Math.round((Date.now() - started) / 1000)} s`)
console.log(`${issues.length} findings, ${groups.size} distinct (full list in ${path.join(OUT, 'issues.tsv')})`)
for (const [key, g] of groups) console.log(`  ${g.n}x\t${key}\t(first: ${g.first})`)
if (sceneErrors.length) {
  console.log(`\n${sceneErrors.length} scenes failed to finish (screenshots in ${OUT}):`)
  for (const e of sceneErrors) console.log(`  ${e}`)
}
stopAll()
process.exit(issues.length ? 1 : 0)
