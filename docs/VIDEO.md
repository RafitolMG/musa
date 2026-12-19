# Video player

Watch a YouTube video inside MUSA without downloading it: the web app, the
Android and iOS apps play it in a `<video>` element, the desktop app hands it to
an external player (mpv, VLC).

Every byte goes through the MUSA server. YouTube's media URLs (googlevideo) are
bound to the IP that extracted them, so a client can't fetch them itself; going
through the server also means no ads and the same behaviour everywhere.

What the server does:

- resolves the video once with yt-dlp and keeps the result for every user;
- serves YouTube's own HLS master playlist, cut down to H.264 variants up to
  1080p and their AAC audio, with every URI pointing back at MUSA;
- relays media playlists and segments as they arrive (no buffering of whole
  segments, no transcoding, no remuxing);
- relays format 18 (360p, H.264 + AAC in one MP4) as a progressive fallback.

A video is not music: nothing is written to the database for it (no track, no
play, no listen). The client gets video ids from search
(`GET /api/search`, the "Videos" tab).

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

Clients only ever build the first one. The master and progressive URLs come in
its answer, and everything else is named by the playlists themselves.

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
 "expires_in": 21600}
```

- `hls` and `progressive` are absolute paths: prefix them with the API origin
  (what `apiUrl()` does). Either is `null` when the video has no such stream;
  the endpoint answers 502 when it has neither.
- `is_music`: YouTube files the video under the Music category. A hint for the
  client (it may offer the music player instead); nothing on the server depends
  on it.
- `duration_sec`, `channel` and `thumbnail` may be `null`.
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
position. The desktop app does nothing: with these lifetimes it doesn't happen
during a viewing.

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

Optional query parameters:

- `max_height` (144 to 1080) lowers the cap, to save data. If no variant is that
  small, the smallest one is kept.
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

## Caching and expiry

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

## Limits

- **Extraction budget.** The JSON endpoint takes one unit of the user's yt-dlp
  budget (`YTDL_RATELIMIT_PER_MIN`, shared with search and previews) when the
  video isn't already cached or being resolved: 429 with `Retry-After` past it.
  Admins are exempt. Re-resolving under `/p/` is not charged: the token proves
  the JSON request was.
- **Concurrent transfers.** A user may have `YTDL_VIDEO_STREAMS_PER_USER` (6)
  segment or progressive transfers open at once (429, `Retry-After: 1`); the
  server, `YTDL_VIDEO_STREAMS_MAX` (48) (503, `Retry-After: 2`). A player has
  one or two open at a time.
- **Bandwidth.** 720p is about 2.5 Mbit/s on average (4 Mbit/s peak) and
  1080p60 about twice that, through the server, in and out. Relaying costs
  ~20 ms of CPU per MB (measured on an i7-11700K), under 1% of a core per 720p
  viewer.

## Errors

Error bodies are FastAPI's `{"detail": "…"}`.

| Code | When |
|---|---|
| 400 | malformed `video_id`, segment name, `max_height` or `single` |
| 401 | JSON: no cookie or `mt`, or an invalid one. `/p/`: `vt` invalid, expired, for another video, or its session is gone |
| 404 | the video is unavailable (removed, private, age- or region-restricted); an itag not in the master; a segment index out of range; no progressive format |
| 422 | a live stream, an upcoming premiere or a stream that just ended |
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

**Desktop.** `GET /api/video/{id}` with the cookie, then run the external
player on `origin + hls + "?single=1"` (plus `&max_height=N` for a lower
quality):
- `mpv --force-media-title=<title> <url>`;
- or `vlc --meta-title=<title> <url>`.

With neither installed, open `origin + progressive` in the browser. Seeking
works in all three.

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
