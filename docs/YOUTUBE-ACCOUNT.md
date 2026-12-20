# YouTube account («Conectar con Google»)

Each MUSA user can link their own Google account, read-only. MUSA then reads
their YouTube subscriptions and liked videos once a day, shows the new uploads
of those channels in the Vídeos zone (the «Suscripciones» shelf) and uses all
of it to rank "Para ti" (docs/VIDEO.md). It also lets them import their own
private playlists and their liked videos, which the server's account can't
see.

- **Scope:** `https://www.googleapis.com/auth/youtube.readonly`, nothing else.
- **What the token is for:** a user's token only reads that user's channel,
  subscriptions and likes, and lists the playlists that user imports. It is
  never used for yt-dlp, downloads, search or anyone else. Those keep running
  on the server's own account (`YT_COOKIES_DATA`).
- **Off until configured:** with no OAuth client set up, the endpoints say
  `available: false` and the clients show nothing for it.

The YouTube Data API has no home feed and no watch history, so MUSA can't copy
YouTube's own recommendations. What it learns from is: subscriptions, likes,
what the user watches in MUSA, and their "No me interesa".

## Setup

Once, by the owner of the server. It takes about ten minutes in the Google
Cloud console (https://console.cloud.google.com), signed in with any Google
account; it doesn't have to be the one the server uses for yt-dlp.

### 1. Create a project

1. In the project picker at the top, **New project**.
2. Name: `MUSA`. No organization is needed.
3. **Create**, then select it in the picker.

### 2. Enable the YouTube Data API v3

1. **APIs & Services → Library**.
2. Search for **YouTube Data API v3**, open it and press **Enable**.

The free quota is 10,000 units a day per project. A sync costs 1 unit plus 1
per page of 50 subscriptions or likes: 61 at most (2,000 subscriptions and
1,000 likes), usually far less. New uploads come from public RSS feeds, which
cost nothing. Importing a playlist costs 1 unit to see whether it's private,
and for a private one or the liked videos 2 more per 50 tracks (the items and
their lengths): 21 at most, since an import stops at 500 tracks.

### 3. The OAuth consent screen

In **Google Auth Platform** (the menu calls it **OAuth consent screen** in some
versions of the console):

1. **Get started.**
   - App name: `MUSA`.
   - User support email: yours.
   - Audience: **External**.
   - Contact email: yours.
   - Accept the policy and **Create**.
2. **Branding → Authorized domains:** add `rafitolmg.dev`, and **Save**. Leave
   the logo empty: uploading one asks for a brand review.
3. **Data Access → Add or remove scopes:** tick
   `.../auth/youtube.readonly` ("View your YouTube account"). If it isn't in
   the list, paste the full URL into **Manually add scopes**. **Update**, then
   **Save**.
4. **Audience → Publish app**, and confirm. The status must read
   **In production**.

**Why production.** In **Testing**, Google lets only the listed test users in,
and the refresh tokens it gives for a sensitive scope like this one expire
after 7 days: every user would have to connect again each week (MUSA shows
them as revoked). In production the tokens last until the user removes access.

**"Google hasn't verified this app".** `youtube.readonly` is a sensitive
scope, and the app isn't verified (verification asks for a privacy policy, a
demo video and a review that makes no sense for a home server). So every user
sees that warning on the way in. To go on:

1. **Advanced**.
2. **Go to MUSA (unsafe)**.
3. **Continue** on the consent page.

It's the expected path for a personal app; tell the users before they try.

**The 100-user cap.** An unverified app can be authorized by at most 100
different Google accounts over the whole life of the project. Accounts that
disconnect still count, and the number never resets. For MUSA's users that is
plenty; if it ever isn't, the way out is verification (or a new project, whose
users would all have to connect again).

### 4. The OAuth client

1. **Google Auth Platform → Clients → Create client.**
2. Application type: **Web application**.
3. Name: `MUSA web`.
4. **Authorized redirect URIs → Add URI:**
   `https://musa.rafitolmg.dev/api/youtube/oauth/callback`. It must match to
   the character: `https`, no trailing slash.
5. Leave **Authorized JavaScript origins** empty and press **Create**.
6. Copy the **Client ID** and the **Client secret** now: the console doesn't
   show the secret again. Lost, it's a new secret on the same client.

The web app, the Android and iOS apps and the desktop app all use this one web
client: they open Google's page in a browser, and Google always sends the user
back to the server.

### 5. Environment variables in Coolify

In the MUSA service, **Environment Variables**:

| Variable | Value |
|---|---|
| `GOOGLE_OAUTH_CLIENT_ID` | the client ID, `….apps.googleusercontent.com` |
| `GOOGLE_OAUTH_CLIENT_SECRET` | the client secret, `GOCSPX-…` |
| `GOOGLE_OAUTH_TOKEN_KEY` | a random key: `openssl rand -hex 32` |
| `YTDL_PUBLIC_ORIGIN` | only if the server isn't `https://musa.rafitolmg.dev` |

Save and **Redeploy**. Then, in MUSA: **Ajustes → Cuenta de YouTube →
Conectar con Google**.

`GOOGLE_OAUTH_TOKEN_KEY` encrypts the refresh tokens in the database. Keep a
copy: if it changes or goes missing, the stored tokens can't be read and every
user has to connect again. Without it, the key is derived from
`MEDIA_TOKEN_SECRET`, or from the `media-token.secret` file the server keeps
beside the database when that isn't set. That works, but then whoever has a
copy of the data volume has the key too; with the variable set, a copy of the
database alone is useless.

`YTDL_PUBLIC_ORIGIN` is where browsers reach the server; the redirect URI is
that plus `/api/youtube/oauth/callback`, and must be listed in the client
(step 4). For local development, add `http://localhost:8000/api/youtube/oauth/callback`
(or wherever the backend runs) to the client and set the variable to match.

## How it works

**Linking.** The client asks `POST /api/youtube/link` for Google's URL and
opens it. The server's sign-in is the OAuth web flow:

- PKCE (S256), `access_type=offline` and `prompt=consent`, so a refresh token
  comes back every time.
- `state` is random, valid for 10 minutes and used once. Only its hash is kept,
  with the user, where to send them back (`web` or `app`) and the PKCE verifier.
  A user has at most 5 sign-ins in progress; older ones are dropped.
- On the way back, `/api/youtube/oauth/callback` exchanges the code, checks that
  the scope was granted, keeps the refresh token encrypted and starts the
  first sync. Linking again replaces the grant and revokes the old one.

**Syncing.** One pass reads the user's channel (title and avatar), their
subscriptions (up to 2,000) and their liked videos (up to 1,000, newest like
first), and replaces what was there in one go. It runs:

- right after linking;
- every 24 hours, give or take one, so users linked at the same time drift
  apart (the background checks who is due every 5 minutes, 5 users at a time);
- when the user asks (`POST /api/youtube/sync`), at most once a minute.

**States.**

- `ok`: the last sync went through.
- `syncing`: one is running now.
- `error`: the last sync failed (Google down, quota, network). What was read
  before stays; it is tried again in an hour.
- `revoked`: the grant is gone. The user removed MUSA at
  https://myaccount.google.com/permissions, the token expired, the scope is
  missing, or the encryption key changed. What was read before stays and keeps
  shaping the Vídeos zone until the user connects again or disconnects.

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

**Disconnecting** (`DELETE /api/youtube/link`) deletes the token, the
subscriptions, the likes, the sign-ins in progress and every "No me interesa"
of the user, then revokes the grant at Google. A failure at Google is ignored:
nothing is left on the server either way.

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

If Google doesn't answer, an ordinary playlist goes to yt-dlp; the liked videos
fail with a message to try later. A grant found dead while listing leaves the
link revoked and says to connect again.

Only the listing changes: every track downloads with the server's account, as
always. A private video inside the playlist can't, and is skipped like any
other unavailable track. A user without a linked account who tries a private
playlist is told to link theirs.

## Endpoints

All take the session cookie, except the callback.

| Method and path | Answer |
|---|---|
| `GET /api/youtube/link` | the link's state, below |
| `POST /api/youtube/link` | `{"url": …}`: Google's consent page |
| `DELETE /api/youtube/link` | 204: disconnect |
| `POST /api/youtube/sync` | 202: sync now |
| `GET /api/youtube/oauth/callback` | where Google sends the user back |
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

- Not configured: `{"available": false, "linked": false}`, nothing else.
- Configured, not linked: `{"available": true, "linked": false}`, nothing else.
- `channel` is `null` until the first sync, and for an account with no YouTube
  channel. `synced_at` is `null` until the first sync.
- `state`: `ok`, `syncing`, `error` or `revoked`; `linked` stays `true` in all
  four.

### POST /api/youtube/link

Body `{"return": "web" | "app"}` (`web` when left out) → `{"url": "https://accounts.google.com/o/oauth2/v2/auth?…"}`.

- `web`: the web app navigates its own tab there.
- `app`: the Android and iOS apps open it with `@capacitor/browser`, the desktop
  app in the system browser.
- 404 when the feature isn't configured; 422 for another `return`.

### GET /api/youtube/oauth/callback

`?code=…&state=…` from Google (or `?error=…&state=…` when the user says no).

- `web`: 303 to `/videos?youtube=linked`, or `/videos?youtube=error`.
- `app`: a small page in MUSA's colours and its Inter (`/fonts/inter-latin.woff2`
  from the web build; the system's sans without it), with no scripts:
  «Cuenta conectada. Ya puedes volver a MUSA.» (200) or «No se ha podido
  conectar la cuenta. Vuelve a MUSA e inténtalo de nuevo.» (400).
- A `state` that is unknown, used or expired gets the second page: there is no
  telling where it came from.
- On the web, if the browser coming back has a session, it must be the one
  that asked; otherwise it's an error.

### DELETE /api/youtube/link

204, linked or not.

### POST /api/youtube/sync

202 with no body, and the sync runs after the answer. Within a minute of the
last one, or while one runs, it's a 202 that does nothing. 404 when the
feature isn't configured, 409 when not linked. Poll `GET /api/youtube/link`
for the outcome.

## Security

- Refresh tokens are encrypted with AES-256-GCM (`src/token_box.py`), the user
  id as associated data, so a token copied to another row doesn't open.
  Access tokens live in memory only.
- `state` is 256 bits from `secrets`, kept hashed, single use, 10 minutes.
  PKCE binds the code to the server that asked for it.
- Google is only ever called through `src/google_youtube.py`: its OAuth
  endpoints, `www.googleapis.com/youtube/v3` with the user's own token, and the
  public feeds with no token at all. No redirects are followed, and feeds over
  2 MB are dropped.
- Everything synced is read and written under the user's own id. The feeds are
  the only thing shared, and they're public.
- The callback page has `Content-Security-Policy: default-src 'none'` (inline
  styles aside), `Cache-Control: no-store` and `Referrer-Policy: no-referrer`.
