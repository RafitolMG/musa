# MUSA

Your own music app: library, playlists, daily mixes and downloads from YouTube
Music, served from your own server, with a vaporwave look. FastAPI backend +
React/Vite SPA (also packaged for Android and iPhone with Capacitor) + a native
desktop app, with authentication delegated to [HomeAuth](http://localhost:8080)
via the Backend Gateway pattern (JWT never leaves the server).

It was called ytDownloader (YTDL) until December 2026. Some internal names
still say so on purpose: the `YTDL_*` env vars, the `ytdl_session` cookie, the
`ytdl.*` localStorage keys, the Android/iOS id `com.rafitol.ytdownloader` and
the release file names (`YTDL-android.apk`, `YTDL-windows-x64-setup.exe`…).
Changing them would log everyone out or break the updates of the apps already
installed.

## Layout

```
backend/     FastAPI on :8000 — yt-dlp + ffmpeg + SQLite queue + HomeAuth gateway
frontend/    Vite + React + TS + Tailwind v4 on :5273 (android/ and ios/ hold the Capacitor apps)
desktop/     native app (Rust + Slint) for Windows, macOS and Linux
scripts/     dev-up.sh / dev-down.sh
```

## Dev quick start

```bash
./scripts/dev-up.sh      # backend + frontend, idempotent
./scripts/dev-down.sh    # stop
```

Open <http://localhost:5273>. You will be redirected to `/login`.

## Configuration

The backend reads these env vars (defaults in parentheses):

| Variable | Purpose |
|---|---|
| `HOMEAUTH_BASE_URL` (`http://localhost:8080`) | Where HomeAuth lives. |
| `HOMEAUTH_APP_API_KEY` | **Required.** API key issued from the HomeAuth admin panel (`/admin/applications`). Only used server-to-server for `/auth/validate-token`. Never exposed to the browser. |
| `APP_ENV` (`development`) | Set to `production` in prod. Fails the boot unless `SESSION_COOKIE_SECURE=true` and refuses `DEV_AUTH_BYPASS`, so a forgotten flag can't expose the backend. |
| `SESSION_COOKIE_NAME` (`ytdl_session`) | Cookie name issued by this backend to the browser. |
| `SESSION_COOKIE_SECURE` (`false`) | Set to `true` when serving over HTTPS. **Required (and enforced at boot) when `APP_ENV=production`.** |
| `SESSION_COOKIE_SAMESITE` (`lax`) | `lax` (default) or `strict`. |
| `SESSION_TTL_DAYS` (`7`) | Lifetime of the cookie; refresh-cookie expiry on HomeAuth side matches. |
| `ACCESS_REFRESH_LEEWAY_SEC` (`60`) | Refresh the access token when it has less than this many seconds left. |
| `FRONTEND_ORIGIN` (`http://localhost:5273`) | CORS allow-list (single origin). |

Drop them in `backend/.env` and they will be picked up by `os.environ` when the
process starts (the dev script sources the venv but does not source `.env`
automatically — export them in your shell or use direnv).

## Auth flow (Backend Gateway)

```
[browser]
   │  POST /api/auth/login {usernameOrEmail, password}
   ▼
[MUSA backend]                                                 [HomeAuth]
   │  POST /auth/login (same body) ───────────────────────────►│
   │◄─── 200 {accessToken,...} + Set-Cookie: homeauth_refresh ─│
   │
   │  Stores in `sessions` table:
   │    {id, user_id, role, access_token, refresh_cookie, exp}
   │
   │  Set-Cookie: ytdl_session=<opaque>; HttpOnly; SameSite=Lax
   ▼
[browser]
```

On every protected request the backend reads `ytdl_session`, looks up the row,
and if the access token is close to expiry calls HomeAuth `/auth/refresh` with
the stored `homeauth_refresh` cookie. The browser never sees the JWT or the
HomeAuth refresh cookie.

## Authorization

- `ADMIN` sees every job in the queue/history.
- `USER` only sees jobs they created. Anyone other than the owner gets a 403 on
  GET/cancel/retry/delete of a specific job.
- `/api/resolutions` and `/ws/progress/*` are public. Everything else under
  `/api/` requires a valid session.

## Smoke test

A scripted end-to-end (login → list jobs → logout) lives at
[`scripts/auth-smoke.sh`](scripts/auth-smoke.sh). Invoke it with HomeAuth
credentials in env:

```bash
USERNAME=alice PASSWORD='...' ./scripts/auth-smoke.sh
```

## Deploy (Coolify self-hosted)

Single-image deploy. The root `Dockerfile` is multi-stage: it builds the SPA
with Node and bakes the static `dist/` into the FastAPI image, which then
serves the SPA from the same origin as `/api` and `/ws` (no CORS, no extra
service to route).

In Coolify:

1. **New Resource → Application → Private Repository (with deploy key)**
   pointing at this repo (`git@github.com:RafitolMG/musa.git`). The repo is
   private: create a key under Keys & Tokens → Private Keys in Coolify and add
   its public half as a read-only deploy key in the repo settings.
2. **Build Pack:** Dockerfile. **Base Directory:** `/` (the root `Dockerfile`).
3. **Domains:** `https://musa.rafitolmg.dev,https://ytdl.rafitolmg.dev`. MUSA
   lives on the first. Keep the second: the apps installed before the move
   still talk to it (desktop keeps its server in its settings, older mobile
   builds have it baked in, and so does the SideStore source added on iPhones).
   Who still comes in through it: `python -m src.legacy_host` in the container.
4. **Exposed Port:** `9877`. (HomeAuth lives on `:9876` in the same Coolify
   instance — this is the next port in the pair. Override with `PORT` env if
   needed.)
5. **Persistent Storage** (so the SQLite queue survives redeploys):
   - Mount path: `/app/data` → any host path or Coolify volume.
6. **Environment Variables** (everything that's not listed defaults sensibly):

   | Key | Example | Notes |
   |---|---|---|
   | `HOMEAUTH_BASE_URL` | `http://home-auth:9876` | **Internal** URL — service name when HomeAuth lives in the same Coolify project. Used server-to-server, never reaches the browser. |
   | `HOMEAUTH_PUBLIC_URL` | `https://auth.tudominio.com` | **Public** URL the browser uses (e.g. for the "Register" link). Required when `BASE_URL` is an internal hostname the browser can't resolve. |
   | `HOMEAUTH_APP_API_KEY` | `…` | API key from HomeAuth `/admin/applications`. |
   | `APP_ENV` | `production` | Enforces the prod posture at boot: requires `SESSION_COOKIE_SECURE=true`, refuses `DEV_AUTH_BYPASS`. |
   | `SESSION_COOKIE_SECURE` | `true` | Required once Traefik gives you HTTPS (enforced when `APP_ENV=production`). |
   | `SESSION_COOKIE_SAMESITE` | `lax` | `strict` if you don't need cross-site embeds. |
   | `FRONTEND_ORIGIN` | *(leave empty)* | Same-origin in this topology; CORS disabled. |

7. **Health Check:** the image declares one on `GET /api/auth/config` (public).
   No extra config needed.

After the first deploy, hit `GET /api/auth/ping` from anywhere
(browser, `curl`, the Coolify terminal) to verify the backend can reach
HomeAuth and that the API key is accepted:

```json
{
  "reachable": true,
  "api_key_valid": true,
  "latency_ms": 12,
  "status_code": 200,
  "base_url": "http://homeauth:9876",
  "error": null
}
```

`reachable: false` means a network / DNS problem between the two
containers — check that they share a Docker network. `reachable: true`
with `api_key_valid: false` means the network works but
`HOMEAUTH_APP_API_KEY` is wrong.

WebSocket (`/ws/progress/*`) works on Traefik out of the box since the path
prefix is enough to keep the upgrade headers. No special label required.

> SQLite lives at `/app/data/queue.db` inside the container (the schema is
> created on first boot). Mounting `/app/data` to a volume is what makes the
> queue persistent — without it, every redeploy starts with an empty history.

## Desktop app

`desktop/` is the app rebuilt natively in Rust and [Slint](https://slint.dev), no
webview: every screen of the web, the same look, and around 90 MB of memory while
playing. It talks to the same API as the site, so it needs no server changes.
`docs/desktop-native.md` has the choices behind it and what it costs.

```bash
cd desktop
YTDL_URL=http://127.0.0.1:8000 cargo run      # against a local backend
cargo build --release
cargo packager --release                      # installers for this OS (cargo install cargo-packager)
```

Linux needs the ALSA and fontconfig headers (`libasound2-dev libfontconfig1-dev`)
to build. The `desktop` workflow builds the three systems on every change;
pushing a `desktop-vX.Y.Z` tag (matching `desktop/Cargo.toml`) publishes the
release that `/app` links to.

## Releases

The app binaries are published in
[RafitolMG/musa-releases](https://github.com/RafitolMG/musa-releases), built
there from a tag pushed here (`desktop-vX.Y.Z` or `mobile-vX.Y.Z`). The server
and the apps' updates read them from there. How to put out a version is in
[docs/releases.md](docs/releases.md), how the apps update in
[docs/app-updates.md](docs/app-updates.md).

## Stack

- **Backend**: Python 3.14 + FastAPI + httpx + yt-dlp + ffmpeg + SQLite (WAL).
- **Frontend**: React 19 + Vite + TypeScript + Tailwind v4 + react-query.
- **Auth**: HomeAuth (external) via server-to-server JWT validation.
- **Desktop**: Rust + Slint (native, no webview), rodio for audio.


## Licencia

Publicado bajo **GNU AGPL-3.0-or-later** (ver [LICENSE](LICENSE)). Al ser AGPL, si
ofreces una versión modificada como servicio en red, debes publicar también su
código fuente.
