# Video player

Watch a YouTube video inside MUSA without downloading it: the web app, the
Android and iOS apps play it in a `<video>` element, the desktop app plays it
with libmpv where the system has it (Linux) and hands it to an external player
(mpv, VLC) where it doesn't.

Every byte goes through the MUSA server. YouTube's media URLs (googlevideo) are
bound to the IP that extracted them, so a client can't fetch them itself; going
through the server also means no ads and the same behaviour everywhere.

What the server does:

- resolves the video once with yt-dlp and keeps the result for every user;
- serves YouTube's own HLS master playlist, cut down to H.264 variants up to
  1080p and their AAC audio, with every URI pointing back at MUSA (and, for the
  clients that ask, the VP9 ones above that, up to 4K);
- relays media playlists and segments as they arrive (no buffering of whole
  segments, no transcoding, no remuxing);
- relays format 18 (360p, H.264 + AAC in one MP4) as a progressive fallback;
- lists what to watch next (YouTube's own related videos) and, from each
  user's watch history, what to recommend them;
- for a user who linked their YouTube account (docs/YOUTUBE-ACCOUNT.md), the
  new uploads of the channels they follow, and recommendations shaped by
  those channels and their likes.

A video is not music: it never becomes a track, a play or a listen, and the
music engine never sees it. What each user has watched, and where they left
it, goes in a watch history of their own, the same on all their devices. The
client gets video ids from search (`GET /api/search`, the "Videos" tab), from
the related list of the video playing and from the recommended list.

Only on-demand videos. Live streams, premieres and streams that have just
ended are refused.

## Endpoints

| Method and path | Auth | Answer |
|---|---|---|
| `GET /api/video/{video_id}` | cookie or `mt` | JSON for the player, below |
| `GET /api/video/{video_id}/p/{vt}/master.m3u8` | `vt` | HLS master playlist |
| `GET /api/video/{video_id}/p/{vt}/{itag}.m3u8` | `vt` | HLS media playlist |
| `GET /api/video/{video_id}/p/{vt}/{itag}/{n}.{ext}` | `vt` | one segment |
| `GET /api/video/{video_id}/p/{vt}/progressive.mp4` | `vt` | format 18, with Range |
| `GET /api/video/{video_id}/related` | cookie or `mt` | videos to watch next |
| `GET /api/video/recommended` | cookie or `mt` | videos for this user |
| `POST /api/video/recommended/{video_id}/dismiss` | cookie or `mt` | "No me interesa" (204) |
| `DELETE /api/video/recommended/dismissed` | cookie or `mt` | forgets every "No me interesa" (204) |
| `GET /api/video/subscriptions` | cookie or `mt` | new uploads of the channels the user follows |
| `GET /api/video/history` | cookie or `mt` | the user's history, newest first |
| `GET /api/video/history/{video_id}` | cookie or `mt` | one entry of it |
| `PUT /api/video/history/{video_id}` | cookie or `mt` | where the user is in a video (204) |
| `DELETE /api/video/history/{video_id}` | cookie or `mt` | removes one entry (204) |
| `DELETE /api/video/history` | cookie or `mt` | removes them all (204) |

Of the playback routes, clients only ever build the first one. The master and
progressive URLs come in its answer, and everything else is named by the
playlists themselves.

`video_id` is the 11-character YouTube id (`[A-Za-z0-9_-]{11}`); anything else
is a 400.

### GET /api/video/{video_id}

```json
{"video_id": "TTrGxtm72bk",
 "title": "I 100%'d Spectrobes Origins, 17 Years Later.",
 "channel": "Adrian",
 "duration_sec": 3802,
 "thumbnail": "https://i.ytimg.com/vi/TTrGxtm72bk/maxresdefault.jpg",
 "is_music": false,
 "hls": "/api/video/TTrGxtm72bk/p/eyJw….Xk2/master.m3u8",
 "progressive": "/api/video/TTrGxtm72bk/p/eyJw….Xk2/progressive.mp4",
 "qualities": [2160, 1440, 1080, 720, 480, 360, 240, 144],
 "expires_in": 21600}
```

- `hls` and `progressive` are absolute paths: prefix them with the API origin
  (what `apiUrl()` does). Either is `null` when the video has no such stream;
  the endpoint answers 502 when it has neither.
- `is_music`: YouTube files the video under the Music category. A hint for the
  client (it may offer the music player instead); nothing on the server depends
  on it.
- `duration_sec`, `channel` and `thumbnail` may be `null`.
- `qualities`: what `hls` comes in, best first, each usable as `max_height`.
  Above 1080 only for clients that play VP9 (see "Master playlist"). A film
  wider than 16:9 counts by its width: 3840x1600 is 2160.
- `expires_in`: seconds the URLs stay valid, see "Playback token".
- `Cache-Control: no-store`.

The first request for a video resolves it with yt-dlp (3 to 5 s); later ones,
by anyone, are answered from the cache. Concurrent requests for a video being
resolved wait for that one resolution.

### Playback token (`vt`)

The URLs carry their own credential in the path, so they are self-contained:
an external player, an AirPlay receiver or the `<video>` element of a native
app can fetch them with no cookie and nothing to renew.

- A media token (`src/media_token.py`) with scope `video`, bound to the session
  that asked and to this one `video_id`. It is useless for any other video and
  for every other route; `mt` and the cookie are not accepted under `/p/`.
- Valid for 6 hours or twice the video's duration, whichever is longer, at
  most 24 hours. Pausing for hours doesn't break playback.
- Revoked with the session: after a logout, requests are refused within a
  minute (the session lookup is cached for 60 s).
- Each call to the JSON endpoint mints a new one.

Why the path and not `?vt=`: every URI inside the playlists is relative, so the
token is inherited by every playlist and segment without being repeated in each
line. A 1-hour video's media playlist has ~800 segments; with a 250-character
token on each, it would go from ~25 KB to ~230 KB.

**Expiry.** A request with an expired or revoked token gets 401. The web and
mobile apps then ask the JSON endpoint again and reload at the current
position. So does the desktop app's own player; an external one is left alone:
with these lifetimes it doesn't happen during a viewing.

### Master playlist

`GET …/p/{vt}/master.m3u8[?max_height=N][&single=1]`, `application/vnd.apple.mpegurl`.

YouTube's own master playlist, with:

- only `#EXT-X-STREAM-INF` variants whose video codec is H.264 (`avc1`) and
  whose height is at most 1080 (`YTDL_VIDEO_MAX_HEIGHT`); VP9 and AV1 are
  dropped, since iOS and many Android devices can't decode them in hardware;
- only the `#EXT-X-MEDIA` audio renditions those variants use (AAC: HE-AAC
  48 kbps for the lowest ones, AAC-LC 128 kbps for the rest);
- every URI replaced by a relative one (`311.m3u8`), named by the itag.

Order and attributes are YouTube's. Unknown `YT-EXT-*` attributes are left in;
players ignore them.

**Above 1080p** YouTube has no H.264, only VP9 (fMP4 segments, with the same AAC
audio) and AV1. The VP9 SDR variants taller than the best H.264 one are listed
only when `max_height` asks for more than 1080, up to
`YTDL_VIDEO_MAX_HEIGHT_VP9` (2160): the desktop app does, phones and browsers
get what they always did. HDR ones (`vp09.02`) are never listed.

Optional query parameters:

- `max_height` (144 to 2160) sets the cap: lower, to save data; above 1080, to
  get the VP9 variants too. If no variant is that small, the smallest one is
  kept.
- `single=1` keeps only the best variant left (and its audio). For external
  players: mpv and ffmpeg probe every variant on opening, downloading its first
  two segments, several MB at 1080p that are thrown away.

The audio is a separate rendition group (`TYPE=AUDIO`), not muxed into the
video segments: hls.js, Safari/AVPlayer, mpv and ffmpeg all play that.

### Media playlists and segments

`GET …/p/{vt}/{itag}.m3u8`: YouTube's VOD media playlist for that rendition
(`#EXT-X-PLAYLIST-TYPE:VOD`, `#EXT-X-ENDLIST`), with each segment URI replaced
by `{itag}/{n}.ts`, where `n` counts from 0. Only itags listed in the master
are served (404 otherwise).

`GET …/p/{vt}/{itag}/{n}.ts`: segment `n`, MPEG-TS (`video/mp2t`), relayed as
YouTube sends it, chunked. A `Range` header is passed on; YouTube currently
ignores it for segments and answers 200 with the whole segment.

The server keeps each media playlist it has fetched, and a segment URL names
only the rendition and the index. The upstream URL is never in the URL the
client sees, and never comes from the client (see "Security").

### Progressive

`GET …/p/{vt}/progressive.mp4`: format 18, an MP4 with H.264 360p video and
AAC audio, relayed with `Range` (206 with `Content-Range`, as YouTube answers).
For clients with no HLS at all, and for the desktop app when it finds no
external player and opens it in the browser.

### Video cards

Related, recommended and history items share one shape:

```json
{"video_id": "nb-ex_m8C4I",
 "title": "I 100%'d Spectrobes, It Was Crazy.",
 "channel": "Adrian",
 "duration_sec": 3881,
 "thumbnail": "https://i.ytimg.com/vi/nb-ex_m8C4I/mqdefault.jpg"}
```

- `title` and `channel` may be `null`; so may `duration_sec`, in the history
  (no client sent the video's length) and for an upload of a followed channel
  (its feed doesn't say, and the user hasn't watched or liked it).
- `thumbnail` is never `null`. In related and recommended lists it is always
  the `mqdefault.jpg` (320x180, 16:9, no black bars); in the history it is
  what the client sent, or that one.

### GET /api/video/{video_id}/related

`?limit=N` (1 to 40, default 20; out of range is clamped).

```json
{"items": [VideoCard, …]}
```

- YouTube's own "watch next" for the video, in its order: InnerTube's `next`
  endpoint, what youtube.com calls to fill the column beside its player (WEB
  client, no cookies). yt-dlp no longer lists related videos.
- Left out: the video itself, repeats, live streams, premieres, Shorts, mixes
  and playlists, anything without a valid id or a length.
- When YouTube fails, or answers with nothing that can be played here, the list
  is a search (yt-dlp's `ytsearch`) for the video's title, taken from the
  player's resolution or from anyone's history. With no title known, it's
  empty.
- One call to YouTube brings about 20, fewer once the above is left out. Only a
  `limit` above 20 follows the list onto its second page (one more call, once
  per video and hour); there is no third.
- Never an error for a problem with YouTube: `{"items": []}`, and the client
  hides the section. 400 only for a bad id.

### Watch history

One entry per user and video, synced across their devices.

`PUT /api/video/history/{video_id}` → 204, with:

```json
{"title": "…", "channel": "…", "thumbnail": "https://…",
 "duration_sec": 3802, "position_sec": 125.4}
```

- An upsert: the entry goes to the top (`watched_at` = now).
- Only `position_sec` is required. A field left out or `null` comes from the
  player's resolution of the video, if the server has one, or else keeps the
  entry's previous value.
- `thumbnail` is kept only if it is an `https://` URL: a saved video's local
  file means nothing to the user's other devices.
- `position_sec` is clamped to [0, `duration_sec`] (only to 0 and up while
  the length isn't known) and stored in whole seconds.
- `finished` is true when the position is within the last 5 % or the last 20 s,
  whichever is wider. Every PUT works it out again, so going back unfinishes it.
- 422 for a body that isn't that (`position_sec` missing or not a number,
  absurd sizes).
- At most 500 entries a user. A new one past that drops the oldest.

Clients send a PUT when playback starts, every ~15 s while playing, on pause, at
the end and when leaving the player. Fire-and-forget: failures are silent
(offline playback of a saved video must not complain).

`GET /api/video/history?limit=50&before=<watched_at>`:

```json
{"items": [{"video_id": "TTrGxtm72bk", "title": "…", "channel": "Adrian",
            "duration_sec": 3802, "thumbnail": "https://…",
            "position_sec": 125, "finished": false,
            "watched_at": "2026-12-20T10:53:00.123456Z"}, …],
 "next": "2026-12-20T09:12:44.000815Z"}
```

- Newest first. `limit` is 1 to 200 (clamped), 50 by default.
- `next` is the `before` of the following page, `null` on the last one. Pass it
  back as it came; `watched_at` is unique per user, so no entry is skipped or
  repeated between pages.
- `before` is any ISO 8601 time (an offset or `Z`; without either, UTC); 400
  when it isn't one.

`GET /api/video/history/{video_id}`: that entry, in the same shape, or 404. For
resuming a video opened from anywhere but the history.

`DELETE /api/video/history/{video_id}` → 204, even when it wasn't there.
`DELETE /api/video/history` → 204, the user's whole history.

**Resume and "Seguir viendo"** are the client's: an entry with `!finished` and
`position_sec >= 30` starts there, and those entries make the shelf.

### GET /api/video/recommended

`?limit=N` (1 to 48, default 24).

```json
{"items": [VideoCard, …], "dismissed": 3}
```

`dismissed` is how many "No me interesa" the user has. When it isn't 0, the
clients put a small reset button by the «Para ti» heading («Restablecer «No me
interesa»»), which calls the DELETE below and asks for the list again. With
every card turned down the heading stays, over «Lo has descartado todo», so the
way back is still there; with nothing to show and nothing turned down there's
no «Para ti».

**Without a linked YouTube account:** the related lists of the user's last 5
watched videos, taken in turns (the first of each, then the second of each…),
without repeats and without anything already in their history or dismissed.
Videos of a channel dismissed more than once go last. Empty with no history:
the client then offers a search instead.

**With a linked account** (docs/YOUTUBE-ACCOUNT.md), the candidates are:

- the uploads of the last 30 days from the channels the user follows (no
  Shorts, nothing finished);
- the related lists of their latest 3 likes and of 2 older ones that change
  each day;
- the related lists of their last 5 watched videos, as above.

Liked and watched seeds take turns, so the few calls a request may make go to
both. Each candidate scores:

- by where it came from: its place in a related list, the seed's weight
  (watched above liked, the newer the more), or a flat score for an upload;
- for an upload, how fresh it is (halving every 2 days);
- a little more when several lists bring it;
- half of its channel's affinity, which adds up: following the channel, how
  many of its videos the user liked, how long they watched it in MUSA and how
  many of its videos they finished; and takes away for each of its videos they
  dismissed.

Never in the list: anything in the history (watched or finished), liked or
dismissed. Then, best first, no channel gets more than 2 of the first 24
places; when the candidates can't fill 24 that way, the list stops short
rather than break the rule. Channels are matched by name.

It never waits long. Lists already cached cost nothing; of the rest it fetches
3 at most, and gives them 3 s. What isn't back by then is left out this time
and is cached for the next request, so a first answer may be short. Uploads
and likes come from the database; a recommended request never reads a feed.

### "No me interesa"

`POST /api/video/recommended/{video_id}/dismiss` → 204. The video never comes
back in the recommended list, and its channel weighs less there (with a linked
account; without one, a channel dismissed twice goes last). The channel is the
one of the card the user was last shown, or else what the server knows of the
video. Dismissing again is a 204 too. At most 1,000 a user; past that the
oldest go.

`DELETE /api/video/recommended/dismissed` → 204: forgets them all.
Disconnecting the YouTube account forgets them too.

The client hides the card at once and puts it back, with an error toast, if
the call fails.

### GET /api/video/subscriptions

`?limit=N` (1 to 60, default 30).

```json
{"items": [{"video_id": "hUYP14z7zOQ", "title": "I Recreated Video Games in Real Life",
            "channel": "MrBeast", "duration_sec": null,
            "thumbnail": "https://i.ytimg.com/vi/hUYP14z7zOQ/mqdefault.jpg",
            "published_at": "2026-12-16T17:00:07Z"}, …]}
```

The newest uploads of the channels the user follows on YouTube, newest first:
a VideoCard and when it was published. No Shorts (told by their link or a
`#shorts` in the title), nothing the user finished, nothing still to premiere.
`{"items": []}` without a linked account. Read from each channel's RSS feed,
kept per channel; how fresh they are is in docs/YOUTUBE-ACCOUNT.md.

## Caching and expiry

Playback:

- One resolution per video, shared by every user: metadata, YouTube's master
  playlist (fetched as part of the resolution) and format 18's URL.
- Kept until 10 minutes before YouTube's `expire` (about 6 h after resolving),
  and at most `YTDL_VIDEO_CACHE_MAX` (64) videos, least recently used dropped
  first.
- Media playlists are fetched the first time a client asks for each one and
  kept with the resolution. Only what differs between segment URLs is kept:
  under 100 KB per rendition for an hour of video, instead of the 1 MB YouTube
  sends.
- When a resolution has expired, or YouTube refuses a URL (403), the server
  resolves the video again and goes on with the same request. The URLs the
  player holds don't change: they name an itag and an index, and YouTube cuts
  the same itag the same way each time. A video is resolved again at most once
  a minute.

Related lists:

- One per video, shared by every user, for an hour. An empty one (nothing
  from YouTube nor from the search) for 2 minutes.
- At most 512 videos, least recently used dropped first; about 10 KB each.
- Concurrent requests for a video being fetched wait for that one fetch.

## Limits

- **Extraction budget.** The JSON endpoint takes one unit of the user's yt-dlp
  budget (`YTDL_RATELIMIT_PER_MIN`, shared with search and previews) when the
  video isn't already cached or being resolved: 429 with `Retry-After` past it.
  Admins are exempt. Re-resolving under `/p/` is not charged: the token proves
  the JSON request was.
- **Related calls.** Related and recommended lists don't spend that budget,
  and never answer 429. A user may cause `YTDL_VIDEO_RELATED_PER_MIN` (30)
  calls to YouTube a minute through them (admins exempt); past that they get
  what is cached, or an empty list. A call to `next` takes about a second and
  brings ~60 KB gzipped (~600 KB of JSON, parsed off the event loop); the
  fallback search is one yt-dlp search on the extraction pool (1 to 3 s).
- **Concurrent transfers.** A user may have `YTDL_VIDEO_STREAMS_PER_USER` (6)
  segment or progressive transfers open at once (429, `Retry-After: 1`); the
  server, `YTDL_VIDEO_STREAMS_MAX` (48) (503, `Retry-After: 2`). A player has
  one or two open at a time.
- **Bandwidth.** 720p is about 2.5 Mbit/s on average (4 Mbit/s peak) and
  1080p60 about twice that, through the server, in and out. Relaying costs
  ~20 ms of CPU per MB (measured on an i7-11700K), under 1% of a core per 720p
  viewer. 4K, on the desktop only, is about 24 Mbit/s (11 GB an hour) and 1440p
  about 9.

## Errors

Error bodies are FastAPI's `{"detail": "…"}`.

| Code | When |
|---|---|
| 400 | malformed `video_id`, segment name, `max_height`, `single` or `before` |
| 401 | JSON: no cookie or `mt`, or an invalid one. `/p/`: `vt` invalid, expired, for another video, or its session is gone |
| 404 | the video is unavailable (removed, private, age- or region-restricted); an itag not in the master; a segment index out of range; no progressive format; no such history entry |
| 422 | a live stream, an upcoming premiere or a stream that just ended; a history PUT whose body isn't valid |
| 429 | extraction budget or per-user transfers (`Retry-After`) |
| 502 | yt-dlp failed for another reason, YouTube refused the media after re-resolving, or the video has no H.264 HLS and no format 18 |
| 503 | server-wide transfer cap (`Retry-After`) |
| 504 | the resolution took longer than `YTDL_EXTRACTION_TIMEOUT_SEC` |

## Clients

**Web.** `GET /api/video/{id}` with the cookie, then on a `<video>`:
1. if `video.canPlayType('application/vnd.apple.mpegurl')` (Safari), set `src`
   to the `hls` URL;
2. else, if `Hls.isSupported()`, use hls.js with `loadSource(hls)`;
3. else set `src` to `progressive`.

hls.js picks the quality on its own (ABR); offering a quality menu is up to the
client (`hls.currentLevel`).

**Android (Capacitor).** Same as the web app, with `apiUrl()` for the API
origin. hls.js loads playlists and segments with XHR, which CapacitorHttp
intercepts, so every segment would cross the native bridge: give hls.js a
loader on the WebView's own XHR instead. Every response under `/p/` carries
`Access-Control-Allow-Origin: *` (the credential is the path, never a cookie),
so that works from the app's origin.

**iOS (Capacitor).** WKWebView plays HLS natively: `<video playsinline>` with
`src` set to the `hls` URL; no hls.js. AirPlay works too, since the receiver
fetches the same self-contained URLs.

**Desktop.** `GET /api/video/{id}` with the cookie, then play
`origin + hls + "?single=1&max_height=N"`. `N` is the quality picked, kept on
that computer: 2160, 1440, 1080 (the default), 720, 480 or 360, of those the
video has. A saved video plays from its file, in the quality it has.

- **In its page**, when the system has libmpv (`libmpv.so.2`) and the window
  draws with OpenGL: that is Linux, for now. Another quality goes on from the
  same place. See docs/desktop-native.md, "Video in the window".
- **In an external player** otherwise: `mpv --hwdec=auto-safe
  --force-media-title=<title> <url>`, or `vlc --meta-title=<title> <url>`. mpv
  is followed over its IPC, so a video already playing in it goes on in the new
  quality from where it was, and the page shows the size of the picture. The
  other players take the new quality the next time a video is opened.
- **With neither**, `origin + progressive` in the browser.

Seeking works in all of them.

**All of them** send the history PUTs above, and resume from
`GET /api/video/history/{video_id}` when the video wasn't opened from the
history itself.

**Search → Vídeos** pages with `GET /api/search?q=…&limit=20&offset=N`: the
answer's `next_offset` is the next page's `offset`, `null` at the end. A search
goes at most 100 results deep. ytsearch can't start part-way down a list, so a
page n deep makes n calls to YouTube (about 1 s each) unless it is cached
(5 minutes); every page spends one unit of the extraction budget, as the
first one always has. In the results, a `duration_seconds` of `null` is a live
stream or a premiere, which the player refuses.

## In the background (phone apps)

A video goes on with the app out of sight or the screen locked, and the lock
screen, the notification and media keys drive it (play, pause, seek, previous
= back to the start, next = what "Up next" would play).

**The lock screen.** From its first play a video borrows the media session
from the music (`msLendSession` in `mediaSession.ts`): web and native. What
the music sets meanwhile is kept and goes back when the player closes, or as
soon as the music plays again. On Android the car's queue is emptied while the
video has it. Going to the next video, the session passes straight from one
player to the other: if the music had it back for the moment the next one
loads, the playback service could leave the foreground and Android wouldn't let
it back from the background.

**Android: the same `<video>`, kept on.** The WebView pauses media when its
window is hidden (home, screen off). `PlayerWebView` (the WebView in
`res/layout/capacitor_bridge_layout_main.xml`, which replaces Capacitor's)
keeps telling Chromium it is shown while a video plays or the next one is on its
way; it goes back to what the window really is when that ends. The playback
service is in the foreground meanwhile, as it is for the music. No gap, no
second download, and the picture is there on the way back. Handing the sound
to an `<audio>` element (iPhone's way, below) works too, but every switch
costs a moment of silence and a rebuffer of the video.

**Android: picture in picture.** `MainActivity` supports it. The page tells
`VideoScreen.setPlaying` whether a video plays (the user's intent: a pause
they didn't ask for, like the WebView's own when hidden, doesn't count), its
size and where the picture is on screen. With that the activity enters the small
window on home or recents (auto-enter on Android 12+, `onUserLeaveHint`
before), and the player's PiP button calls `VideoScreen.enterPip`. The
`pip` event tells the page, which then shows the video alone (`body.video-pip`).
The window's buttons are the media session's. Closing the window pauses the
video. Without PiP (an old phone, or turned off in the system settings) the
button doesn't show, and the video still plays on with the sound only.

**iPhone: the sound alone.** WebKit stops a video with sound when the app goes
to the background (unless it is in picture in picture) and when the screen
locks (even then), but not an `<audio>`. So once the page is hidden and the
video paused, `useHandoff` plays the stream's audio rendition (the master's
`#EXT-X-MEDIA` audio of the best variant, `masterAudio` in `quality.ts`) in
an `<audio>` from the same position, and hands back to the video, where the
audio got to, when the app shows again. The master names the audio, so the
server needs nothing new. Capacitor's WKWebView already plays inline and
allows picture in picture; the player's PiP button is WebKit's own.
`autopictureinpicture` is set on the video, which iOS honours (if at all) only
coming out of its own full-screen player.

## Security

- `video_id` is checked against the YouTube id pattern before it reaches
  yt-dlp, so the extractor can only ever be pointed at a YouTube video.
- No upstream URL is ever read from the request. Playlists and segments are
  looked up by `(video_id, itag, n)` in what the server resolved itself; an
  unknown itag or index is a 404.
- The server only connects to `https://…googlevideo.com`, redirects included;
  anything else in a manifest is refused.
- The `vt` token is signed (HMAC-SHA256, the media-token secret) and checked
  for scope, `video_id`, expiry and a live session on every request.
- Related lists only ever call `https://www.youtube.com/youtubei/v1/next`, with
  no cookies and no redirects followed, and take nothing from the request but
  the checked `video_id`. Answers over 8 MB are dropped.
- A user's history, "No me interesa" and YouTube account data are only ever
  read and written under their own user id; nothing in the requests names
  another user.
