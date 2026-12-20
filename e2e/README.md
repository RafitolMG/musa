# End-to-end tests

Playwright drives the real React app (Vite dev server) against the real FastAPI
backend. Only the upstream services are fake: YouTube, YouTube Music, Spotify,
HomeAuth and Google's sign-in and YouTube Data API. The suite needs no network and no accounts, and every test starts
from the same seeded library.

## Running

Prerequisites: Node 26, Python 3.14 and `ffmpeg` on `PATH` (the versions CI
and the production image use).

```sh
# once
cd backend  && uv venv -p 3.14 .venv && uv pip install -r requirements-dev.txt
cd frontend && npm ci
cd e2e      && npm ci && npx playwright install chromium

# every time
cd e2e && npm test
```

Other entry points:

| command | what it does |
| --- | --- |
| `npm test -- --project=desktop` | one project (only its servers start) |
| `npm test -- tests/player.spec.ts -g "repeat"` | one file, filtered by title |
| `npm run test:ui` | Playwright UI mode |
| `npm run report` | open the last HTML report (traces of failures included) |
| `npm run typecheck` | `tsc` over the suite |

The launcher uses `../backend/.venv/bin/python` when it exists, otherwise
`python3`. Set `E2E_PYTHON` to use a different interpreter (CI does). Ports
start at `E2E_PORT_BASE` (default 18700). Each stack takes `base+N` for its API
and `base+100+N` for its Vite.

## Layout

```
e2e/
  playwright.config.ts   projects + one webServer pair per project
  stacks.ts              ports per project
  global-setup.ts        warms each Vite so lazy routes are compiled up front
  fixtures/world.json    the fake universe: artists, albums, tracks, videos,
                         playlists, Spotify lists, and the seed for the DB
  server/
    run_backend.py       test backend launcher
    fakes.py             yt-dlp / ytmusicapi / httpx stand-ins
    seed.py              writes the seed into SQLite + the library dir
    world.py             loads world.json, search/neighbour helpers
    google_fakes.py      Google for «Conectar con Google»: consent page, OAuth,
                         Data API and channel feeds; POST /__e2e/youtube
                         turns it on and sets the account up
  tests/
    fixtures.ts          `test` with auto DB reset, offline guard, page helpers
    *.spec.ts            one file per area
```

### Projects

| project | backend | viewport | runs |
| --- | --- | --- | --- |
| `desktop` | `DEV_AUTH_BYPASS=1` (user `dev`, ADMIN) | 1440×900 Chrome | every spec except `auth` / `devices` / `mobile` |
| `mobile` | `DEV_AUTH_BYPASS=1` | Pixel 7 | `mobile.spec.ts` + tests tagged `@mobile` |
| `auth` | real sessions against a fake HomeAuth | Desktop Chrome | `auth.spec.ts`, `devices.spec.ts` |

Each project has its own backend and Vite, so the three projects run in
parallel. Inside a project the tests run one at a time, because they share
that backend's database.

## How the backend is faked

`server/run_backend.py` is the only entry point. It:

1. Points `YTDL_DATA_DIR`, `LIBRARY_DIR` and the yt-dlp cache at a fresh temp
   dir, which is removed on exit. It also sets `DEV_AUTH_BYPASS` (or the
   HomeAuth URLs in `--mode auth`), lifts the rate limits and sets
   `YTDL_E2E=1`.
2. Calls `fakes.install()` **before** importing anything from `backend/src`, so
   the app binds the fakes when it imports its dependencies.
3. Runs `db.init()` and `seed.seed()`, imports `src.api.routes`, and serves
   `routes.app` with uvicorn.

Patches go in at the third-party boundary only. Nothing in `backend/src` is
monkeypatched (only the Google client's transport and consent URL are pointed
at fakes, below), so the app's own search, discovery, radio, import
and YouTube account code runs for real:

- **`yt_dlp.YoutubeDL`** → `FakeYoutubeDL`. It resolves `ytsearchN:`, watch and
  `youtu.be` URLs, `RD…` mixes, `PL…` playlists, and music.youtube.com
  search/browse/album URLs out of `world.json`, with realistic format lists.
  `download=True` honours `outtmpl`/`format`, calls the progress hooks, writes
  real media (copies of silent clips made by ffmpeg at startup), and runs the
  `FFmpegExtractAudio`/`FFmpegMetadata` postprocessors through real ffmpeg.
  Videos marked `"slow": true` download for minutes, so tests can watch
  progress and abort. IDs in `unavailable` raise `DownloadError`.
- **`ytmusicapi.YTMusic`** → `FakeYTMusic`: search, suggestions, watch
  playlists, songs, albums, playlists. Any method it doesn't implement logs a
  warning and raises, so a new upstream call fails loudly.
- **`httpx` transports** route by host: Google suggestqueries, the Spotify
  embed page, HomeAuth (`homeauth.e2e.test`), googlevideo media for the
  preview proxy, and InnerTube's `next` for related videos. Loopback passes
  through; anything else raises `ConnectError`.
- **Google** (`google_fakes.py`) sits behind the backend's own Google client,
  `src/google_youtube.py`: its `_transport` is a `MockTransport` over the
  OAuth token and revoke endpoints, the Data API and the RSS feeds, and its
  consent URL points at `/__e2e/google/auth` on the test backend. That page
  sends the browser back to the app (`--public-origin`, the stack's Vite) as
  if the user said yes, or no, or shows Allow and Cancel links. The feature
  is off until a spec calls `POST /__e2e/youtube`.
- **`socket`** connect/DNS is restricted to loopback as a backstop.

The browser is fenced in too: `tests/fixtures.ts` answers image requests to
non-local hosts with a 1-pixel PNG and aborts every other non-local request.

### Resetting between tests

When `YTDL_E2E=1` (set inside the launcher, never in `src/`), the launcher
mounts `POST /__e2e/reset` on the app. An auto fixture calls it before every
test. The reset:

- cancels and drains running jobs; in-flight fake downloads notice the new
  generation and stop;
- re-seeds the database and the library dir;
- clears the backend's in-process caches.

Production code has no hook. The route exists only in this launcher process.

### The seed

`fixtures/world.json` holds everything. It is plain data, so edit it directly:

- 9 artists and 9 albums. 40 tracks are downloaded; another 36 exist only "on
  YouTube Music", so discovery has something to suggest.
- `dev` likes 20 tracks and has 48 plays spread over the last ~600 days, so
  every stats window shows something different.
- 3 own playlists (one public) plus a public one from another user.
- Three other users (`marta`, `javi`, `sofia`) with sessions and plays.
- Four past jobs: done, error, cancelled, interrupted.
- Three plain YouTube videos (one slow), one YouTube playlist, one unavailable
  ID, and one Spotify playlist.

Tests read the same file (`tests/fixtures.ts` exports `world`, `library`,
`liked`, `seedPlaylist()` …), so expected values come from the data rather
than being duplicated in the specs.

`--mode auth` has two HomeAuth accounts:

- `rafa` / `correct-horse`, ADMIN, mapped onto the seeded `dev-user` library;
- `lola` / `lola-pass-123`, a USER with nothing in her library.

## What can't be covered on the web

Offline downloads, the on-device library and native file saving are
Capacitor-only. `offline.spec.ts` covers what the browser can show: the
offline badge, error states with retry, and buffered audio that keeps playing.

## Known app bugs

None open. To pin one down before fixing it, write the test, mark it
`test.fail()` and add a `BUG:` comment naming the code at fault; once the fix
lands Playwright reports it as "unexpectedly passed" — delete both then.

## Writing tests

- Use role/text locators. The few `data-testid`s (`player-bar`, `play-queue`,
  `job-row`) mark containers that have no accessible name.
- Use web-first assertions (`expect(locator)…`, `expect.poll`), never sleeps.
  For time-based behaviour, use `page.clock` (e.g. a play is recorded after
  20 s of listening).
- `expectAudible(page)` checks that the real `<audio>` element is advancing,
  not just that a ❚❚ icon is showing.
- Tag a test `@mobile` in its title to also run it on the Pixel 7 project.
