# YouTube cookies on the server

Two accounts, set in Coolify's environment variables:

- `YT_COOKIES_DATA`: the account yt-dlp uses for downloads and for resolving
  streams. Make it a throwaway account. Searches, mixes and album pages go out
  without cookies and only retry with them when YouTube asks to sign in.
  `cookies.listing_fallbacks` in `GET /api/admin/system` counts those retries
  since the last restart. If the count keeps climbing, YouTube is blocking the
  server's IP when it has no session.
- `YTDL_YTM_SYNC_COOKIES_DATA`: your own account. Only the YouTube Music
  history sync and the list of playlists to import read it. When it is
  unset, those read the `YT_COOKIES_DATA` account.

Both are base64 of a Netscape `cookies.txt`. Each has a `_FILE` twin
(`YT_COOKIES_FILE`, `YTDL_YTM_SYNC_COOKIES_FILE`) for a file already on disk;
the `_DATA` variable wins when both are set.

## Swapping the server account

1. Open a new private window, or a browser profile with nothing in it, and
   sign in to youtube.com with the throwaway account.
2. In the same tab, go to `https://www.youtube.com/robots.txt` and export the
   cookies for youtube.com with "Get cookies.txt LOCALLY". In a private
   window the extension has to be allowed to run there.
3. Close the window without signing out. Signing out kills the exported
   session. Closing the window keeps the browser from rotating it later.
4. `base64 -w0 cookies.txt`
5. In Coolify, under the app's Environment Variables:
   - If you use the history sync, first copy the current `YT_COOKIES_DATA`
     value (your account) into `YTDL_YTM_SYNC_COOKIES_DATA`.
   - Then paste the new value into `YT_COOKIES_DATA`.
   - Mark both as secret.
6. Redeploy. The startup log should say
   `yt-dlp cookies: loaded from YT_COOKIES_DATA`. Admin → System should show
   the new expiry, and `/api/health/extraction` should answer `ok`.
7. Delete `cookies.txt` from your disk.

Importing a playlist downloads it with the `YT_COOKIES_DATA` account. After
the swap, your private playlists and your liked songs can still be listed, but
they won't import. Public and unlisted playlists still import.
