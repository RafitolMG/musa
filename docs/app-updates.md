# App releases and updates

Every app finds out about new versions from its own server, never from GitHub
directly: the backend reads the releases once in a while and hands the apps a
small JSON with what's current. One request every few hours per app.

## Releases

The releases live in [RafitolMG/musa-releases](https://github.com/RafitolMG/musa-releases),
a public repo with only the binaries; the code repo, RafitolMG/musa, is
private. Pushing a tag to the code repo sends a `repository_dispatch` to
musa-releases, whose workflows check out the code at that tag with a read-only
deploy key, build it and publish the release there under the same tag
([releases.md](releases.md)). The server reads the releases of
`YTDL_APP_RELEASES_REPO` (default `RafitolMG/musa-releases`).

| Tag | Workflow | Files | Marked Latest |
|---|---|---|---|
| `desktop-vX.Y.Z` | `desktop.yml` | `YTDL-windows-x64-setup.exe`, `YTDL-macos-universal.dmg`, `YTDL-linux-x86_64.AppImage`, `YTDL-linux-amd64.deb`, `YTDL-linux-x86_64.rpm` | yes |
| `mobile-vX.Y.Z` | `mobile.yml` | `YTDL-android.apk`, `YTDL-ios.ipa` | no |

Mobile releases are published with `--latest=false`: the `/app` page links to
`releases/latest/download/<file>` for the desktop builds, and a mobile release
taking Latest would break those links.

The tag has to match the version in the code, as the desktop one already does:
`desktop/Cargo.toml` for desktop, `frontend/package.json` for mobile.

Mobile build number: `X*10000 + Y*100 + Z` (`1.2.3` → `10203`). It is the
Android `versionCode` and the iOS `CFBundleVersion`, and it's what the apps
compare, so `Y` and `Z` stay under 100.

## `GET /api/app/releases`

Public, no session. `ETag` + `Cache-Control: public, max-age=300`, and always
the whole body, never a 304: in the phone apps `fetch` goes through
CapacitorHttp, which throws on a 304 (it only gives a 204 an empty body), so a
check with nothing new failed. `/api/app/sidestore.json` keeps its 304: SideStore
reads it natively.

```json
{
  "desktop": {
    "version": "1.0.5",
    "published_at": "2026-12-11T18:43:21Z",
    "page": "https://github.com/RafitolMG/musa-releases/releases/tag/desktop-v1.0.5",
    "notes": "release body, markdown",
    "files": {
      "YTDL-windows-x64-setup.exe": {
        "url": "https://github.com/RafitolMG/musa-releases/releases/download/desktop-v1.0.5/YTDL-windows-x64-setup.exe",
        "size": 10485760,
        "sha256": "64 hex chars, or null"
      }
    }
  },
  "mobile": {
    "version": "1.1.0",
    "build": 10100,
    "published_at": "…",
    "page": "…",
    "notes": "…",
    "files": { "YTDL-android.apk": { "url": "…", "size": 0, "sha256": "…" }, "YTDL-ios.ipa": { "url": "…", "size": 0, "sha256": "…" } }
  }
}
```

`desktop` or `mobile` is `null` when there's no release of that kind yet. Each
one is the newest published (not draft, not prerelease) release whose tag has
that prefix. `url` is the asset's download URL exactly as GitHub gives it, and
`sha256` comes from the `digest` GitHub keeps for each asset.

## `GET /api/app/sidestore.json`

An AltStore/SideStore source built from the mobile releases that have an
`YTDL-ios.ipa`, newest first. Adding it to SideStore once is enough: SideStore
checks it on its own and offers the update. How that works and what it needs
is in [ios-sidestore.md](ios-sidestore.md).

## `POST /api/app/client`

How each app says which version it runs, so the admin panel (Admin →
Devices) can list every signed-in device and flag the ones behind the newest
release. Needs the session cookie; answers 204 with no body, 401 without a
session and 422 on a bad body.

```json
{ "platform": "desktop", "version": "1.0.4", "variant": "linux-appimage" }
```

- `platform`: `web`, `android`, `ios` or `desktop`.
- `version`: `X.Y.Z`, or `dev` for a local build.
- `variant`: optional, `[a-z0-9-]{1,32}`. The desktop app sends
  `linux-appimage`, `linux` (.deb, .rpm or its own build), `windows` or
  `macos`; the web and the phones send none.

It's stored on the session (one session is one device) and a new report
overwrites the last. The SPA sends it once per start and again after every
sign-in: the web build with `frontend/package.json`'s version, the phones with
the installed one.

## Clients

All of them check at start and then at most every 6 hours, keeping the last
answer. They only download files under a release download prefix they
trust, and check the file's sha256 when the server gives one. Since desktop
1.0.9 and mobile 1.0.3 they trust three:

- `https://github.com/RafitolMG/musa-releases/releases/download/`, where the
  releases are now.
- `https://github.com/RafitolMG/musa/releases/download/` and
  `https://github.com/RafitolMG/ytDownloader/releases/download/`, the code
  repo under its current and its old name, which had the releases before.

Older installs only trust the `RafitolMG/ytDownloader` one. The server used to
rewrite the URLs to that prefix for them and GitHub redirected it to the
renamed repo, but that repo is private now, so the redirect ends in a 404 and
the server hands out the musa-releases URLs as they are. Those installs can't
update by themselves anymore: the new version has to be installed once by hand
from https://ytdl.rafitolmg.dev/app. On iPhone SideStore still offers the
update from the source, which doesn't go through that check; only the notice
inside the app is missing.

- **Desktop**: compares `desktop.version` with its own. The AppImage downloads
  the new one next to itself and swaps it in, so the next start is already the
  new version. Windows downloads the installer and runs it silently when the
  user agrees to restart. macOS downloads the .dmg and opens it. A .deb or .rpm
  install can't replace itself, so it just links to the download.
- **Android**: compares `mobile.build` with its `versionCode`, downloads the
  APK in the background and installs it when the user taps Install. Android
  checks that the new APK is signed with the same key as the installed one.
  Once the user has allowed MUSA to install apps, Android 12+ lets it update
  itself without the system dialog (the app just closes and is replaced);
  Play Protect may still ask to scan an APK it hasn't seen.
- **iOS**: compares `mobile.build` with its `CFBundleVersion` and sends the user
  to SideStore (`sidestore://`), where the update is waiting. SideStore
  installs and re-signs it.
