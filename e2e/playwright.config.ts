import { defineConfig, devices } from '@playwright/test'
import { existsSync } from 'node:fs'
import path from 'node:path'
import { STACKS, selectedStacks } from './stacks'
import type { TestOptions } from './tests/fixtures'

const venvPython = path.join(__dirname, '../backend/.venv/bin/python')
const python = process.env.E2E_PYTHON ?? (existsSync(venvPython) ? venvPython : 'python3')

const webServer = selectedStacks().flatMap((name) => {
  const s = STACKS[name]
  return [
    {
      name: `api:${name}`,
      command: `"${python}" server/run_backend.py --port ${s.apiPort} --mode ${s.mode} --public-origin ${s.webURL}`,
      url: `http://127.0.0.1:${s.apiPort}/api/health`,
      timeout: 90_000,
      reuseExistingServer: false,
      stdout: 'ignore' as const,
      stderr: 'pipe' as const,
    },
    {
      name: `web:${name}`,
      command: `npm --prefix ../frontend run dev -- --host 127.0.0.1 --port ${s.webPort} --strictPort`,
      url: `http://127.0.0.1:${s.webPort}/`,
      timeout: 90_000,
      reuseExistingServer: false,
      env: {
        YTDL_API_PROXY: `http://127.0.0.1:${s.apiPort}`,
        YTDL_VITE_CACHE_DIR: `node_modules/.vite-e2e-${name}-${s.webPort}`,
      },
    },
  ]
})

export default defineConfig<TestOptions>({
  testDir: './tests',
  globalSetup: './global-setup.ts',
  // Each project owns one backend; tests reset its DB, so a project runs its
  // tests one at a time while the projects themselves run side by side.
  workers: 3,
  fullyParallel: false,
  forbidOnly: !!process.env.CI,
  retries: 0,
  timeout: 45_000,
  expect: { timeout: 10_000 },
  reporter: process.env.CI
    ? [['list'], ['html', { open: 'never' }], ['github']]
    : [['list'], ['html', { open: 'never' }]],
  use: {
    trace: 'retain-on-failure',
    screenshot: 'only-on-failure',
    video: 'off',
    actionTimeout: 10_000,
    navigationTimeout: 20_000,
    locale: 'en-US',
    timezoneId: 'Europe/Madrid',
  },
  projects: [
    {
      name: 'desktop',
      workers: 1,
      testIgnore: ['auth.spec.ts', 'devices.spec.ts', 'player-session.spec.ts', 'mobile.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
        viewport: { width: 1440, height: 900 },
        baseURL: STACKS.desktop.webURL,
        apiURL: STACKS.desktop.apiURL,
      },
    },
    {
      // The phone layout (bottom bar, ▲▼ reorder…) plus every test tagged
      // @mobile in the shared specs.
      name: 'mobile',
      workers: 1,
      testIgnore: ['auth.spec.ts', 'devices.spec.ts', 'player-session.spec.ts'],
      grep: /@mobile/,
      use: {
        ...devices['Pixel 7'],
        baseURL: STACKS.mobile.webURL,
        apiURL: STACKS.mobile.apiURL,
      },
    },
    {
      // Real sign-ins: devices are sessions, which the bypass never opens.
      name: 'auth',
      workers: 1,
      testMatch: ['auth.spec.ts', 'devices.spec.ts', 'player-session.spec.ts'],
      use: {
        ...devices['Desktop Chrome'],
        baseURL: STACKS.auth.webURL,
        apiURL: STACKS.auth.apiURL,
      },
    },
  ],
  webServer,
})
