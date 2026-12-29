# Selecting many songs

The web (phones included) and the desktop app do this the same way.

## Getting in and out

- Any list of songs can be selected from: playlists, Liked Songs, albums,
  artists, mixes, radios, Explore, Search, the catalog and the downloaded ones.
  Not the play queue, nor a playlist's recommendations.
- `Select` in a song's menu (⋯, right-click, long press) starts with that song.
  A playlist's and Liked Songs' own menu has `Select songs`, starting with none.
- With a mouse: Ctrl/⌘+click toggles a row, Shift+click takes everything from
  the last one touched. Both start selecting.
- While selecting, a click or tap on a row toggles it instead of playing it. The
  row shows a checkbox where its number is, and hides its ♥, download and ⋯.
- Esc, the ✕ of the bar, Android's back button, or leaving the page ends it. So
  does an action that went well. One that failed keeps the selection.
- Ctrl/⌘+A selects the whole list while selecting, what is past a "See more"
  too. With a filter, "all" is what the filter shows; what was selected before
  filtering stays selected.
- One selection at a time, in one page. A song that leaves the list leaves the
  selection.

## The bar

Over the player: ✕, how many, select all / none, and the actions. The ones that
don't fit go in a ⋯ menu.

| action | shown | request |
|---|---|---|
| Play next, Add to queue | always | none; the list's order |
| Add to playlist | always | `POST /api/playlists/{id}/tracks/bulk` |
| Move to another playlist | in a playlist of yours | `POST /api/playlists/{id}/tracks/move` `{to, tracks}` |
| Save to / Remove from Liked Songs | save if any isn't liked yet | `POST /api/catalog/own`, `/unown` |
| Download to library | if any is still on YouTube Music | `/api/download`, one each |
| Save offline | desktop, where the song's menu has it | none |
| Remove from this playlist | in a playlist of yours | `POST /api/playlists/{id}/tracks/remove` |

Tracks go in the list's order, whatever the order they were picked in. Added to a
playlist, a song still on YouTube Music is downloaded into it
(`/api/download` with `playlist_id`).

Removing, moving and unliking can be undone from the toast. Undoing the first two
puts the songs back where they were (`PATCH .../order`), and a move only takes
out of the other playlist the ones it didn't have before.
