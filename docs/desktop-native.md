# Native desktop app

`desktop/` is MUSA as a native program for Windows, macOS and Linux, written in
Rust with no webview. The goal is to use almost no resources: a webview shell
(Tauri) was built first and measured ~330 MB of RAM at rest; the same window
drawn natively measured ~45 MB.

It talks to the same API as the web (`/api/...`), so the backend serves both.
It does **not** load the web: every screen is rebuilt here, with the same look.

## Choices

| Need | Choice | Why |
|---|---|---|
| UI | [Slint](https://slint.dev) 1.x, `.slint` markup | declarative screens suit porting ~70 React components; full control of the look |
| Renderer | femtovg (OpenGL), software as fallback | measured: GL 45 MB / 3 % CPU scrolling; software 22 MB / 37 % CPU scrolling at 4K |
| HTTP | reqwest + tokio on background threads | cookies for the session, many parallel cover fetches |
| Audio | rodio + symphonia, HTTP range streaming | MP3 (library) and AAC (previews ask the server for m4a) |
| Video | libmpv, loaded at run time (Linux); the system's player otherwise | hardware decoding and HLS with nothing more to ship |
| Media keys | souvlaki | MPRIS (Linux), SMTC (Windows), Now Playing (macOS) |
| Live jobs | tungstenite on `/ws` | download progress |
| i18n | the web's own dictionaries, same keys | `scripts/i18n.mjs` turns `es.ts`/`en.ts` into `i18n/*.json` |
| Packaging | cargo-packager (NSIS, DMG, AppImage, deb) + rpm | no webview runtime to ship |

Slint is GPLv3 here, compatible with the repo's AGPL-3.0.

Slint measured on rafa-desktop (RTX 4070 Ti, 4K at 1.6), window of 2000 rows:
software 22 MB idle 0 % · femtovg 43 MB idle 0 %, 3 % while scrolling ·
egui/glow 41–92 MB, 2 % scrolling.

## Look

Same tokens as `frontend/src/index.css`: page `#0d0420`, sunset gradient,
horizon grid, scanlines, magenta `#ff2975` / cyan `#00f0ff`, fonts Monoton (logo),
VT323 (keys and readouts), Inter (content). Rules from the web carry over: deck
keys are rectangular (2 px), lit magenta when active; only the play FAB is
round; no filled pills, no uppercase eyebrows over titles.

## Phases

Each phase ends verified (screenshots on DP-3 without focus, Slint's testing
backend for behaviour) and committed.

0. **Base** — crate, theme tokens, fonts, icons (lucide → SVG), background,
   i18n, window, navigation stack, toasts.
1. **Session** — API client and types, login (HomeAuth via `/api/auth/login`),
   session kept in the OS data dir, logout, offline state.
2. **Shell** — sidebar / rail / bottom bar by window width, header with back,
   profile menu.
3. **Player** — engine (stream, seek, gapless queue), shuffle/repeat, volume,
   player bar, now playing, queue panel, sleep timer, play/listen reporting
   (stats), media keys.
4. **Browse** — home, library (tabs), playlist detail (edit, reorder, cover,
   export), liked, album, artist, mix, radio, track rows and menus, cover cache.
5. **Get music** — search (tabs, suggestions), link panel, downloads (jobs, WS),
   import, explore.
6. **Rest** — stats (charts), settings, admin.
7. **Ship** — packaging, CI matrix, `/app` texts, release `desktop-vX.Y.Z`.
   cargo-packager makes the .deb, AppImage, NSIS installer and .dmg (universal,
   signed ad hoc), cargo-generate-rpm the .rpm; the desktop workflow in
   RafitolMG/musa-releases builds them from a tag pushed here, renames them to
   the fixed names `/app` links to and publishes them there. The binary is
   ~27 MB, the installers 9–12 MB.

## Cost while playing

Measured on rafa-desktop, release build, 1280×820 window at scale 1.5, music
playing, % of one core:

| | UI thread | audio | memory (PSS) |
|---|---|---|---|
| home | 4 % | 5–6 % | ~88 MB |
| now playing open | 5 % | 5–6 % | ~88 MB |
| paused / idle | 0 % | – | ~76 MB |

About 27 MB of that memory is the NVIDIA driver's share of the GL context. The
audio share is the ALSA → PipeWire bridge, the same as `aplay` (4 %) and below
`mpv --ao=alsa` (9 %). What kept it there:

- the clock ticks twice a second and nothing animates in between (the
  equalizer steps with it; a 160 ms tween cost 47 % with now playing open);
- the background, sidebar and page are cached layers (`cache-rendering-hint`),
  so a tick repaints the bar and not the window;
- no `opacity` on groups that stay on screen: Slint renders those offscreen on
  every frame;
- the full-window player hides what's under it instead of drawing over it.
- on Wayland with NVIDIA, the driver's vsync in the swap came on top of
  winit's wait for the frame callback, and every frame took two refreshes
  (scrolling at 30 fps on a 60 Hz screen, with frames drawn in under 2 ms);
  `main.rs` turns the driver's wait off (`__GL_SYNC_TO_VBLANK=0`).

The software renderer took 40–74 % here (it repaints the whole 4K window), so
it stays a fallback.

## Video in the window

On Linux a video plays in its page (src/pages/film.rs, ui/film.slint).

- `src/libmpv.rs` opens `libmpv.so.2` (or `.so.1`) with `dlopen` the first time
  a video is watched. Nothing links to it: without it, or on Windows and macOS,
  the video goes to the system's player as before.
- `src/easel.rs` is mpv's render API: each frame is painted into an OpenGL
  texture of the window's own context, inside Slint's rendering notifier (the
  only place where that context is current), and shown as any other image. Two
  textures in turns, the size of the stage in device pixels.
- mpv takes OpenGL's default state for granted and Slint leaves its own behind.
  Without `clean()` before each render, frames decoded by NVDEC come out with
  black dashes all over.
- mpv is never waited for on the UI thread: it's asked with the `_async` calls,
  and what it says comes from a thread that listens to it. What it says before
  it has the new file open is about the last one, so it's ignored until `path`
  is what was asked for.
- `video-timing-offset=0` and `BLOCK_FOR_TARGET_TIME=0`: the UI thread paints
  the frame that's due and goes on.
- The screen stays on while it plays (src/awake.rs): the compositor's
  idle-inhibit protocol on Wayland, `org.freedesktop.ScreenSaver` elsewhere.
- Leaving the page stops it. Music starting pauses it, and the other way round.

## Against the Tauri version

The Tauri build of 34e4878 (its CI AppImage) and the native AppImage, same
machine, same 1280×820 window on the 4K screen at scale 1.5, both against one
local backend (Tauri loading the production web build, not the dev server),
audio to a null sink, three runs each:

| | Tauri (webview) | native |
|---|---|---|
| window on screen | 0.35 s | 0.18 s |
| Home shown | 3.7 s | 0.5 s |
| memory (PSS), idle on Home | 366 MB | 108 MB |
| memory (PSS), playing | 391 MB | 111 MB |
| CPU playing, % of one core | 10.6 % | 1.0 % |
| CPU idle | 0 % | 0.1 % |
| processes | 3 (app, WebKit web, WebKit network) | 1 |

Tauri's Home waits on the web app itself: its queries go out ~2.8 s after
the page starts, the server answers each in under 10 ms. Against the live site
it would also pay the network. The absolute CPU differs from the table above
(null sink instead of a real device, another session); the two columns here
share their conditions.

## Parity checklist

Screens of `frontend/src/pages` and the shell; tick when the native one matches.

- [x] Login
- [x] Shell (sidebar, rail, profile menu, shortcuts; the window is never narrow enough for the bottom bar)
- [x] Player bar, now playing (with its ⋯ menu), queue, sleep timer, media keys
- [x] Home
- [x] Search + link panel
- [x] Library
- [x] Downloads
- [x] Playlist detail, Liked songs (edit, cover, reorder, export, delete, undo remove)
- [x] Album, Artist, Mix, Radio
- [x] Track menu, add to playlist, new playlist
- [x] Explore
- [x] Explore playlist
- [x] Import
- [x] Stats
- [x] Settings
- [x] Admin
