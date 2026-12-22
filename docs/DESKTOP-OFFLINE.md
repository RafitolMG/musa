# Offline mode in the desktop app

Songs saved on the computer to listen without a connection (on the train). It
behaves as the phone's offline mode (frontend/src/features/offline), so both
read the same: what can be saved, how a saved copy follows its list, what
«Liberar espacio» frees.

## What can be saved

| What | Where | Collection id |
| --- | --- | --- |
| A playlist | its page, next to shuffle | the playlist's id |
| An album | its page | `album:<title>\|<first artist>` (trimmed, lowercase) |
| Me gusta | its page | `liked` |
| One song | the track menu (⋯ / right-click) | `songs` |

Only songs in the catalog (no previews), each once. The file is the one the
server keeps for that row: `/api/track/{id}/stream?codec&bitrate`, the same
request the player makes, with the session cookie (the desktop has no media
token: its requests carry the cookie, which `media_user` accepts). The desktop
has no quality setting; the phone has none either.

## Files

```
<data dir>/ytdl/offline/<uid>/        (offline.dev/ for a YTDL_URL run)
  manifest.json                        what is saved
  manifest.json.next                   written first, then renamed over it
  manifest.json.<ms>.broken            an unreadable copy, set aside
  pending.json                         saves that were cut short
  <vid>__<codec>__<bitrate>.<ext>      audio (mp3, m4a, flac)
  <vid>.jpg                            square cover, shared by a video's copies
  list__<name>.jpg                     a playlist's uploaded cover (`coverUrl`, `coverFile` on its collection), following the server's
  *.part                               a transfer on its way
```

The data dir is `dirs::data_dir()`: `~/.local/share` on Linux, `%APPDATA%` on
Windows, `~/Library/Application Support` on macOS. `<uid>` is the account's
`user_id` from whoami (kept in the settings, so it is known offline). One
directory per account: nobody sees, plays or removes another's copies; the
library tab offers to delete the other accounts' folders.

### manifest.json

The phone's shape (`ManifestEntry`, `CollectionMeta`), without `user`:

```json
{
  "tracks": [{
    "video_id": "…", "codec": "mp3", "bitrate": "320",
    "title": "…", "artist": "…", "album": "…", "album_artist": "…",
    "release_year": 2019, "duration_sec": 201.5,
    "thumbnail_url": "…", "source_url": "…",
    "audioFile": "<vid>__mp3__320.mp3", "coverFile": "<vid>.jpg",
    "bytes": 8061234,
    "playlistIds": ["liked", "a1b2…"]
  }],
  "playlists": {
    "a1b2…": { "name": "Tren", "id": "a1b2…", "order": ["<vid>|mp3|320", …] },
    "album:x|y": { "name": "X", "id": "album:x|y", "order": […], "ytmId": "MPREb_…" }
  }
}
```

An album's key comes from the names its page was opened with: a library
album's title and artist, or YouTube Music's when it's opened by id. Only the
first artist counts (YouTube Music names one, the songs every one on them).
`ytmId` is YouTube Music's id for it, so a page opened by id finds the copy
with no connection; one saved before it was kept gets it the next time its
page loads online. A page finds a copy saved from the other way in, or under
the older key with every artist in it, and saves into that one.

Manifests written before keep loading: `coverChecked` (never read here) is
dropped on the next write.

A track is reference-counted by `playlistIds`: its files go when no collection
holds it. `order` keeps the list's order (the tracks themselves are in the
order their transfers ended).

Written atomically: `manifest.json.next`, then renamed over `manifest.json`.
On Windows a rename over a file another process has open (an antivirus, the
indexer) fails with a sharing error, so it is tried again a few times; if it
still fails the `.next` stays, and the next read prefers a whole `.next` to the
main file, as the phone does. A copy that doesn't parse is renamed to
`.broken` instead of being overwritten, read back on later starts and merged.

## Saving

One save at a time, in order (the phone's `runExclusive`), with 3 transfers at
once inside it. For each song:

1. Already on disk for another collection: only the id is added, and the
   song's details (title, artist, album, year, length) are the row's.
2. Otherwise the audio streams to `<name>.part`, renamed when complete.
3. The cover, best effort: YouTube Music's square art at 544 px (the size
   Google keeps cached; a 429 from Google rests it 10 minutes), else the
   biggest i.ytimg frame: `maxresdefault`, `sddefault`, `hqdefault`, skipping a
   404 and the 120×90 grey placeholder. Cropped square (a 4:3 frame loses its
   black bars first) and saved as JPEG, so a list shows it as is.
4. The entry goes into the manifest, saved every 5 songs and at the end.

Stops: a full disk stops the save at once (the partial file is deleted);
three failed transfers in a row (no connection) stop it too. The toast says
how many weren't saved and why, in the phone's words.

Cut short (the app closed, the network gone): the save is listed in
`pending.json` from its start until it ends, and is resumed at the next start
and when the server is back. The songs already saved are only referenced
again. A playlist's save asks for the list first: gone or private, it's
dropped with its copy; otherwise it goes on with the list as it is now (its
name, its songs). A list seen while its save waits or runs updates that save
and, once it ends, the copy.

At start, `*.part` files are deleted, entries whose audio is gone are
dropped, and our files written after the manifest was last saved that it
doesn't name are deleted (the phone's `leftovers`); older unnamed files are
kept, since a lost manifest must never cost the downloads, and count as
«Sin usar».

## A saved copy follows its list

Whenever a saved playlist or Me gusta is seen online (its page, a reorder or
a song taken out here, the library loading, and the check below), its copy
takes the list's name, order and songs' details, and the songs taken out of
the list leave the computer (unless another collection holds them).

Songs added to the list are saved by themselves when the copy was whole: every
song of the list as last seen is on the computer. They go through the usual
save queue, one save at a time. A copy missing some songs (one taken off with
«Quitar de sin conexión», one that failed) is left as it is: the button shows
it as partial, and saving again fetches what's missing. There's no setting:
the desktop has no metered networks.

At every start online, and when the server is back, each saved playlist is
asked for, one at a time and a second apart (with the playlists' own covers,
never two requests at once). A saved one missing from the playlists loaded
(the sidebar's, the library's) is asked for too, each at most every 10
minutes. When the server answers that a playlist is gone or private (its own
404 or 403), the copy and its cover are removed and a toast says so; no
connection, a proxy's error page or a lost session never count as that.

Albums aren't followed (their songs depend on what YouTube Music matched).
Deleting a playlist deletes its copy.

## Playing

A global index (video+codec+bitrate → audio and cover paths) is read by the
player when it opens a song: a saved one plays from its file, online too, and
shows its saved cover; the system media controls (MPRIS, SMTC, Now Playing)
get it as a `file://` URL. Covers in rows of saved songs come from disk too
(`file://` URLs, read by covers.rs without the network).

Offline the queue plays as usual (next, previous, shuffle, repeat); at its end
the engine isn't asked for more and the player stops. A song that isn't saved
fails to load as before.

## UI

- Library → «Sin conexión»: the space used, «Liberar espacio sin usar» and
  «Borrar descargas» (and the other accounts' folders when there are any);
  Playlists (Me gusta first), Álbumes and the saved songs (those saved one
  by one are only there, not a card). A card opens the saved copy, which
  plays with no server; offline, Me gusta and a saved playlist open their
  copy instead of an error.
- A collection page's button: save, progress (`12/40`), saved (✓; pressing it
  asks to remove the copy, with a toast as on the phone). Partly saved: the
  save key again, its tip with the count.
- Rows of saved songs carry no mark, as on the phone; only their cover comes
  from disk. With no library loaded (no connection) the ♥ follows Me gusta as
  saved here, when it is.
- With no connection an album's page opens its saved copy, and an artist's
  page lists the songs by them saved here.
- Started with no server, the app opens the tab instead of Home when
  something is saved, and the shell's «Sin conexión» leads there.

## Code

- `src/offline/manifest.rs`: the manifest's model and rules, no IO (tests).
- `src/offline/store.rs`: the directory: read, atomic write, listing, cleanup
  (tests on temp dirs, Windows rename included).
- `src/offline/cover.rs`: which cover to fetch and the square crop (tests).
- `src/offline/fetch.rs`: one save: transfers, covers, stops.
- `src/offline/mod.rs`: paths and the index the player reads.
- `src/pages/offline.rs`: the app's side: jobs, the tab, the buttons, the
  menu entries, mirroring.
