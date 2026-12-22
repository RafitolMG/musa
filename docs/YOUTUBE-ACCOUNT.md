# YouTube account («Conectar con Google»)

Each MUSA user can link their own Google account, read-only. MUSA then reads
their YouTube subscriptions and liked videos once a day, shows the new uploads
of those channels in the Vídeos zone (the «Suscripciones» shelf) and uses all
of it to rank "Para ti" (docs/VIDEO.md). It also lets them import their own
private playlists and their liked videos, which the server's account can't
see.

The link itself lives in **HomeAuth**, not in MUSA. HomeAuth signs the user in
with Google, keeps the refresh token and hands MUSA short-lived access tokens
when it asks. That way any of the owner's apps can use the same Google
account: each one asks for its own scopes, and the user lets each one in.

- **Scope:** `https://www.googleapis.com/auth/youtube.readonly`, nothing else.
  HomeAuth adds `openid email` for itself, to show which account is connected.
- **What the token is for:** a user's token only reads that user's channel,
  subscriptions and likes, and lists the playlists that user imports. It is
  never used for yt-dlp, downloads, search or anyone else. Those keep running
  on the server's own account (`YT_COOKIES_DATA`).
- **Off until configured:** while HomeAuth has no Google client, or doesn't
  list YouTube among MUSA's scopes, the endpoints say `available: false` and
  the clients show nothing for it.

The YouTube Data API has no home feed and no watch history, so MUSA can't copy
YouTube's own recommendations. What it learns from is: subscriptions, likes,
what the user watches in MUSA, and their "No me interesa".

## Setup

Once, by the owner of the servers. There are three places: Google Cloud,
HomeAuth and MUSA.

### 1. Google Cloud

The Google Cloud project and OAuth client are the ones MUSA used when it
signed users in itself. Only the redirect URI moves, to HomeAuth. In
https://console.cloud.google.com, with the `MUSA` project selected:

1. **Google Auth Platform → Clients → MUSA web.**
2. **Authorized redirect URIs:**
   - add `https://auth.rafitolmg.dev/api/connections/google/callback`. It must
     match to the character: `https`, no trailing slash;
   - remove `https://musa.rafitolmg.dev/api/youtube/oauth/callback`: nothing
     answers there any more.
3. **Save.** The client ID and secret don't change.

The rest stays as it was set up:

- **YouTube Data API v3** enabled (APIs & Services → Library). The free quota
  is 10,000 units a day per project. A sync costs 1 unit plus 1 per page of 50
  subscriptions or likes: 61 at most (2,000 subscriptions and 1,000 likes),
  usually far less. New uploads come from public RSS feeds, which cost
  nothing. Importing a playlist costs 1 unit to see whether it's private, and
  for a private one or the liked videos 2 more per 50 tracks (the items and
  their lengths): 21 at most, since an import stops at 500 tracks.
- **Audience: In production.** In Testing, Google lets only the listed test
  users in, and the refresh tokens it gives for a sensitive scope like
  `youtube.readonly` expire after 7 days. In production they last until the
  user removes access.
- **Authorized domains:** `rafitolmg.dev`, which covers both
  `auth.rafitolmg.dev` and `musa.rafitolmg.dev`.

**"Google hasn't verified this app".** `youtube.readonly` is a sensitive
scope, and the app isn't verified (verification asks for a privacy policy, a
demo video and a review that makes no sense for a home server). So every user
sees that warning on the way in. To go on: **Advanced → Go to MUSA (unsafe) →
Continue**. It's the expected path for a personal app; tell the users before
they try. The name on that screen is the consent screen's app name (**Branding
→ App name**), `MUSA` today; it can be changed to something that fits every
app that will use it, without touching anything else.

**The 100-user cap.** An unverified app can be authorized by at most 100
different Google accounts over the whole life of the project. Accounts that
disconnect still count, and the number never resets. Since the project and
client stay, the accounts that linked before count already. If it's ever not
enough, the way out is verification (or a new project, whose users would all
have to connect again).

**Starting from nothing** (a new project): create it, enable the YouTube Data
API v3, set up the consent screen (External, with `youtube.readonly`, published
to production) and create a **Web application** client with the redirect URI
above. Copy the client secret when it's shown: the console doesn't show it
again.

### 2. HomeAuth

**Environment variables** of the HomeAuth service in Coolify:

| Variable | Value |
|---|---|
| `HOMEAUTH_GOOGLE_CLIENT_ID` | the client ID, `….apps.googleusercontent.com` (what MUSA had as `GOOGLE_OAUTH_CLIENT_ID`) |
| `HOMEAUTH_GOOGLE_CLIENT_SECRET` | the client secret, `GOCSPX-…` (MUSA's `GOOGLE_OAUTH_CLIENT_SECRET`) |
| `HOMEAUTH_GOOGLE_TOKEN_KEY` | `openssl rand -hex 32` |

Save and **Redeploy**. `HOMEAUTH_GOOGLE_TOKEN_KEY` encrypts the refresh tokens
in HomeAuth's database. Keep a copy: if it changes or goes missing, the stored
tokens can't be read and everyone has to connect again. In production HomeAuth
refuses to start with the client set and no key.

**The MUSA application**, in HomeAuth's **Admin → Applications → MUSA**:

| Field | Value |
|---|---|
| `app_url` | `https://musa.rafitolmg.dev` |
| `google_scopes` | `https://www.googleapis.com/auth/youtube.readonly` |

`app_url` is where HomeAuth may send people back to: MUSA asks for
`<app_url>/videos` on the web and `<app_url>/api/youtube/return` in the apps.
Without it the user ends on HomeAuth's account page and has to come back to
MUSA on their own. Without YouTube in `google_scopes`, MUSA keeps the feature
off.

Each user's grant keeps the scopes it was given with. Adding a scope to
`google_scopes` later leaves everyone linked as `revoked` until they connect
again.

### 3. MUSA

Nothing new: MUSA talks to HomeAuth with the `HOMEAUTH_BASE_URL`,
`HOMEAUTH_PUBLIC_URL` and `HOMEAUTH_APP_API_KEY` it already has. The variables
of MUSA's own sign-in are no longer read; remove them from the MUSA service in
Coolify:

- `GOOGLE_OAUTH_CLIENT_ID`
- `GOOGLE_OAUTH_CLIENT_SECRET`
- `GOOGLE_OAUTH_TOKEN_KEY`
- `YTDL_PUBLIC_ORIGIN`

MUSA sees HomeAuth's change within a minute. Then, in MUSA: **Ajustes → Cuenta
de YouTube → Conectar con Google**.

**Local development:** in the dev HomeAuth, the MUSA application's `app_url`
is where the browser loads MUSA (the Vite dev server, which passes `/api` on),
and the Google client lists that HomeAuth's own redirect URI,
`<its public URL>/api/connections/google/callback`.

## How it works

**Linking.** The client asks `POST /api/youtube/link` where to go, and opens
it: HomeAuth's page,
`<HOMEAUTH_PUBLIC_URL>/connect/google?app=<MUSA's name in HomeAuth>&return=<back>&user=<user id>`.

- That browser may be signed in to HomeAuth as someone else (the phone's
  browser, a Custom Tab or Safari view keeps whatever session it had). `user`
  is the MUSA user's id, which is their HomeAuth id: for any other session
  HomeAuth links nothing, says whose session it is and offers to sign out and
  come back. «Gestionar cuenta» opens `<account_url>?user=<user id>` for the
  same reason. Only a guard against mixing accounts up: HomeAuth's session
  still decides who acts, and HomeAuth builds without it ignore the parameter.

- HomeAuth asks the user to sign in if they aren't, says what MUSA wants
  ("leer tus suscripciones y tus «me gusta» de YouTube") and, on **Continuar
  con Google**, sends them to Google's consent. If their Google account in
  HomeAuth already has the scope, **Permitir** lets MUSA in without going to
  Google.
- At the end HomeAuth sends the browser back to `return` with
  `?google=connected`, `denied` (Cancelar) or `error`. A Google account
  belongs to one HomeAuth user: connecting one that's already someone
  else's ends in `error`.
  - `web`: `<app_url>/videos?google=…`. The web says how it went and takes the
    mark off the address.
  - `app`: `<app_url>/api/youtube/return?google=…`, a page that says to go
    back to MUSA. The Android and iOS apps open HomeAuth with
    `@capacitor/browser`, the desktop app in the system browser; they ask the
    server when it closes or the app comes back to the front.
- MUSA learns about the link when it's asked: `GET /api/youtube/link` asks
  HomeAuth whether the user's Google account is connected and let to MUSA. The
  first time it is, MUSA starts reading it (the answer says `syncing`) and the
  first sync runs right after.

**What MUSA asks HomeAuth**, always server to server with the API key:

| Call | When | Kept |
|---|---|---|
| `GET /api/apps/me` | to know whether the feature is on, and MUSA's name and `app_url` | a minute; while HomeAuth doesn't answer, the last answer stands and it's asked again every 15 s at most |
| `GET /api/apps/me/google/{userId}` | `GET /api/youtube/link` | a minute per user, except for 10 minutes after they press Connect, so the app sees the link at once |
| `POST /api/apps/me/google/{userId}/token` | the sync and the playlist imports; with `?fresh=true`, past the token HomeAuth keeps, when Google refuses the one it gave | in memory, until a minute before it expires |
| `DELETE /api/apps/me/google/{userId}` | Disconnect | |

**States.** HomeAuth says whether the account is usable; MUSA says how its
last sync went.

- `ok`: the last sync went through.
- `syncing`: one is running now.
- `error`: the last sync failed (Google down or over quota, HomeAuth not
  answering or over its rate limit, a token Google refused even fresh). What
  was read before stays; it is tried again in an hour.
- `revoked`: HomeAuth won't give MUSA a token any more, whatever the reason:

  | HomeAuth | Why |
  |---|---|
  | `not_connected` | the user disconnected Google in HomeAuth, or was disabled there |
  | `unknown_user` | HomeAuth no longer has the user |
  | `not_granted` | they took MUSA off it, in HomeAuth's account page |
  | `missing_scopes` | MUSA's `google_scopes` grew and they didn't give the new ones yet |
  | `revoked` | Google refused the grant: removed at https://myaccount.google.com/permissions, or expired |

  What was read before stays and keeps shaping the Vídeos zone until the user
  connects again (the clients' «Volver a conectar») or disconnects. Only
  HomeAuth's word makes a link revoked, and only HomeAuth's word brings it
  back: the next `GET /api/youtube/link` after it's usable again sets it to
  `ok` and syncs.

A user whose Google account HomeAuth has, but who never let MUSA use it, is
just not linked.

**Syncing.** One pass reads the user's channel (title and avatar), their
subscriptions (up to 2,000) and their liked videos (up to 1,000, newest like
first), and replaces what was there in one go. It runs:

- right after linking;
- every 24 hours, give or take one, so users linked at the same time drift
  apart (the background checks who is due every 5 minutes, 5 users at a time);
- when the user asks (`POST /api/youtube/sync`), at most once a minute.

**Uploads.** Each followed channel's RSS feed
(`https://www.youtube.com/feeds/videos.xml?channel_id=…`, its latest 15
videos) is read and kept, once per channel for everyone who follows it:

- after a sync, the feeds of the user's channels not read in the last 6 hours;
- in the background, the 150 stalest feeds every 5 minutes, so none is older
  than about 6 hours;
- when the «Suscripciones» shelf is asked for, the 12 stalest of the user's
  feeds older than an hour, waiting 2.5 s for them at most (the rest are there
  for the next time).

At most 6 feeds are read at once. A feed that fails keeps what it had. Shorts
are told by their `/shorts/` link or a `#shorts` in the title. An entry with no
views yet is a premiere or a stream still to come, and is left out. Feeds of
channels nobody follows any more are dropped.

**Disconnecting** (`DELETE /api/youtube/link`) first tells HomeAuth that MUSA
no longer uses the account (`DELETE /api/apps/me/google/{userId}`), then
deletes the subscriptions, the likes and every "No me interesa" of the user.
The Google connection itself stays in HomeAuth for the user's other apps; they
remove it there. If HomeAuth can't be told, nothing changes and the answer is
a 503: otherwise the next look at the link would find it granted and bring it
back.

**Importing playlists.** yt-dlp lists a playlist with the server's YouTube
account (`YT_COOKIES_DATA`), which can't see a user's private playlists or
their likes. For a user whose account is linked (and not revoked), the import
routes (`POST /api/resolutions` for the preview, `POST /api/download-playlist`
for the import itself, in the library and as a zip) list it as follows:

- **Liked videos** (`list=LL`): always through the API with the user's token
  (`playlistItems.list?playlistId=LL`, or their `myRating=like` videos when
  that doesn't answer), titled "Liked videos". Never through yt-dlp, which
  would list the server account's likes instead. Without a linked account a
  user who isn't an admin gets a 400 telling them to link one.
- **Any other playlist**: `playlists.list` with the user's token says whether
  their account can see it, its title and its owner.
  - Private (so theirs): listed through `playlistItems.list`, 50 a page, up to
    `YTDL_MAX_IMPORT_TRACKS`, with the lengths from `videos.list`. Deleted and
    private videos in it are left out.
  - Public or unlisted: yt-dlp, as before.
  - Not visible to them: yt-dlp, which reads it if it's a public list the API
    doesn't know. If yt-dlp can't either, the error says that the playlist is
    private and isn't on the account they linked.
- Mixes (`RD…`), albums (`OLAK5uy_…`), YouTube Music's liked songs (`LM`) and
  Watch later (`WL`): yt-dlp, as before, with no call to Google.

If Google or HomeAuth doesn't answer, an ordinary playlist goes to yt-dlp; the
liked videos fail with a message to try later. HomeAuth refusing the token
while listing leaves the link revoked and says to connect again.

Only the listing changes: every track downloads with the server's account, as
always. A private video inside the playlist can't, and is skipped like any
other unavailable track. A user without a linked account who tries a private
playlist is told to link theirs.

Each of these failures carries a `reason` that the apps put in the user's
language, beside the English text older apps show: the 400 of either route is
`{"detail": "<English>", "reason": "<code>"}`, and an import that fails while
listing ends with an `error` event that has the same `reason` next to its
`message`. The job row's `error_message` keeps only the English.

| `reason` | When |
|---|---|
| `link_for_likes` | liked videos, no linked account (400 before listing) |
| `account_list` | `LM`, `WL`, or `LL` with the feature off (400 before listing) |
| `link_to_import` | a private playlist, no linked account |
| `private_not_yours` | a private playlist that isn't on the linked account |
| `relink` | HomeAuth refused the token while listing the liked videos |
| `google_down` | Google didn't answer for the liked videos |

## Endpoints

All take the session cookie, except the return page.

| Method and path | Answer |
|---|---|
| `GET /api/youtube/link` | the link's state, below |
| `POST /api/youtube/link` | `{"url": …}`: HomeAuth's connect page |
| `DELETE /api/youtube/link` | 204: disconnect |
| `POST /api/youtube/sync` | 202: sync now |
| `GET /api/youtube/return` | where HomeAuth sends the apps' browser back |
| `GET /api/video/subscriptions` | the «Suscripciones» shelf (docs/VIDEO.md) |
| `POST /api/video/recommended/{video_id}/dismiss` | 204: "No me interesa" (docs/VIDEO.md) |
| `DELETE /api/video/recommended/dismissed` | 204: forget them all (docs/VIDEO.md) |

### GET /api/youtube/link

```json
{"available": true, "linked": true,
 "channel": {"title": "Rafa", "thumbnail": "https://yt3.ggpht.com/…"},
 "subscriptions": 123, "likes": 456,
 "synced_at": "2026-12-20T10:53:00Z",
 "state": "ok"}
```

- Off: `{"available": false, "linked": false}`, nothing else.
- On, not linked: `{"available": true, "linked": false}`, nothing else.
- `channel` is `null` until the first sync, and for an account with no YouTube
  channel. `synced_at` is `null` until the first sync.
- `state`: `ok`, `syncing`, `error` or `revoked`; `linked` stays `true` in all
  four.
- With HomeAuth not answering, the link as MUSA last knew it.

### POST /api/youtube/link

Body `{"return": "web" | "app", "lang": "es" | "en"}` (`web` when left out;
`lang` optional) →
`{"url": "https://auth.rafitolmg.dev/connect/google?app=musa&return=…&user=…"}`.

- `web`: the web app navigates its own tab there; it comes back to
  `/videos?google=…`.
- `app`: the phone and desktop apps open it in a browser; it ends on the
  return page, `?lang=` included when the app said its language.
- 404 when the feature is off; 422 for another `return`. A `lang` the return
  page doesn't speak is left out.

### GET /api/youtube/return

`?google=connected`, `denied` or `error`, from HomeAuth. A small page in MUSA's
colours and its Inter (`/fonts/inter-latin.woff2` from the web build; the
system's sans without it), with no scripts. In the app's language: `?lang=`
(`es`, `en`) when the app passed it, else the browser's `Accept-Language`,
else Spanish.

- `connected`: «Cuenta conectada. Ya puedes volver a MUSA.» (200)
- `denied`: «No se ha conectado la cuenta. Ya puedes volver a MUSA.» (200)
- anything else: «No se ha podido conectar la cuenta. Vuelve a MUSA e
  inténtalo de nuevo.» (400)

It changes nothing on the server and says nothing about whose account it was:
the app asks `GET /api/youtube/link` when it comes back.

### DELETE /api/youtube/link

204, linked or not. 503 when HomeAuth can't be told, and then nothing changed.

### POST /api/youtube/sync

202 with no body, and the sync runs after the answer. Within a minute of the
last one, or while one runs, it's a 202 that does nothing. 404 when the
feature is off, 409 when not linked. Poll `GET /api/youtube/link` for the
outcome.

## Security

- MUSA keeps no Google token at rest. Refresh tokens are HomeAuth's, encrypted
  there with `HOMEAUTH_GOOGLE_TOKEN_KEY`. The access tokens MUSA gets from
  HomeAuth live in its memory only and expire within the hour.
- HomeAuth only gives MUSA tokens narrowed to MUSA's `google_scopes`, for
  users who let MUSA in, and only to MUSA's API key. The key never leaves the
  server.
- Google is only ever called through `src/google_youtube.py`:
  `www.googleapis.com/youtube/v3` with the user's own token, and the public
  feeds with no token at all. No redirects are followed, and feeds over 2 MB
  are dropped.
- Everything synced is read and written under the user's own id. The feeds are
  the only thing shared, and they're public.
- The return page has `Content-Security-Policy: default-src 'none'` (inline
  styles and the app's font aside), `Cache-Control: no-store` and
  `Referrer-Policy: no-referrer`.
