# Recommendation & search engine (`backend/src/engine/`)

One engine behind every "what next / what else" surface: autoplay, "more like
this" radio, the home suggestions, daily mixes and library search. They share
the same inputs, so the home page, the radio card and autoplay agree on taste.

## Inputs

| Module | What it holds |
|---|---|
| `model.py` | In-memory **snapshot** of the catalog, plays, listen events, playlists; one canonical copy per video. Plays and listens don't rebuild it: the write publishes a new snapshot with only that listener's history changed, keeps the graph (refreshed in the background within 5 min) and drops only that listener's taste. A download reloads just the catalog and keeps the graph (refreshed within ~30 s); playlist edits, removals and writes it can't follow (raw SQL, another process: a cheap DB fingerprint, checked every 2 s) rebuild it whole. Plays are cut into sessions (30 min gap) and each play gets an inferred listened fraction from the gap to the next one. |
| `text.py` | Folding (accents, case, scripts), artist splitting (`feat`, `&`, `,`, `x`, `- Topic`…), title keys and recording fingerprints: "Song (Official Video)" == "Song", but "Song (Remix)" stays separate. |
| `graph.py` | Item-item similarity: session co-listening (each pair counted once per session, window 4, shrunk cosine, each listener's sessions weighted 1/√their count), shared playlists, same album, same/shared artist, artist co-listening. Top 80 neighbours per track. |
| `taste.py` | Per-user profile: plays decay with a 30-day half-life, skips (14 days) count against a track, short listens count less, owned / in-playlist add a prior, fatigue for what played in the last hours. `depth` / `cold` say how far the listener's own history can speak for itself. |
| `reach.py` | Per-user: how close a catalog track is to the listener's own picks (library, playlists, plays), their artists, and artists related to those. Below 0.15 a track is *foreign*: nothing of theirs leads to it. |
| `related.py` | Upstream "radio" (YouTube Music watch playlist, yt-dlp fallback) cached in SQLite (`related_cache`) with stale-while-revalidate: fresh < 3 days, stale is served at once and refreshed in the background, a dead upstream degrades to the cache or to nothing — never to an error. |

## Surfaces

- **Queue continuation** (`queue.continue_queue`, `POST /api/queue/next`). The
  client sends the session (played and skipped, oldest first). Candidates come
  from graph neighbours of the recent positives, the upstream radio of the
  last seed(s), and taste favourites. Score = local similarity (recency
  weighted) + upstream radio + taste − similarity to skipped tracks − fatigue
  − recent skips. A greedy pick then enforces an artist cap, no artist twice in
  a row, a redundancy penalty and a "discovery" slot (never-played track) every
  few picks. Each pick carries a `reason`: `similar`, `radio`, `favorite`,
  `discovery`. A song of the session the graph knows nothing of (a preview,
  or one with no neighbours at all) has its own radio stand for its
  neighbours: what it leads to, and what is like its first catalog matches.
  While such a song weighs in the session (its share of the recency weights,
  over `fill_from`) the queue takes previews of its radio for anyone, up to
  `unseen_share` of that share, not only for a new listener.
- **Playlist recommendations** (`recommend.for_playlist`,
  `/api/playlists/{id}/recommendations`). Catalog and YouTube Music songs in
  one ranking by how well they fit the playlist: the summed relatedness in
  the radio of its songs (all those cached, up to 120, plus five more asked
  for on each call), over how many have one, with the graph and the artist
  taste only as tie-breakers. Each further song of an artist counts 0.6 less,
  one of an artist skipped there half. `refresh` is the page of that ranking.
  A queue started from them sends `playlist_id` to `/api/queue/next`: it goes
  on with the best ones not offered yet, in `order`, and falls back to the
  normal continuation when there are none.
- **Radio** (`recommend.radio`, `/api/catalog/radio/{id}`): the same engine
  seeded with one track, plus not-yet-downloaded upstream tracks.
- **Artist** (`artist.page`, `/api/artists/page`; `artist.continue_artist`).
  The page puts the artist's YouTube Music top songs (from their "Songs"
  list, cached 12 h) next to the catalog, which is ranked by that list, then
  by the viewer's taste and owner count. Releases and related artists come
  from the same `get_artist` call, cached 3 days; "See all" asks for the
  whole list behind a release shelf (`/api/artists/discography`), cached 3
  days too. A queue started from an artist sends `artist` to
  `/api/queue/next`: their catalog songs come first, then their YouTube Music
  songs as previews, and only then the normal continuation. Page and queue
  hold each recording once (`text.same_recording`), the catalog copy first.
- **Suggestions** (`recommend.suggestions`): upstream radio of 8 seeds drawn
  from taste (weighted sampling, so ↻ re-rolls), ranked by consensus across
  seeds, minus what is already in the catalog, with a quota for new artists.
- **Daily mixes** (`recommend.daily_mixes`): On Repeat, one mix per taste
  cluster (anchored on favourite artists that are not close to each other),
  Fresh Finds, Deep Cuts and Rediscover (liked, not played in 60+ days),
  ordered so consecutive tracks flow. Cached per day.
- **Search** (`search.search`, `/api/catalog/discover?scope=local`): an
  inverted index over title / artist / album. Every query word matches as an
  exact word, a prefix (the word being typed) or a typo (trigram candidates
  checked with Damerau distance). Words are weighted by rarity, multi-word
  queries need ~60% of their weight to match, phrase and whole-artist matches
  win, taste breaks ties. `scope=external` asks YouTube Music separately, so
  library hits render while it is still answering.

## One listener, one voice

The catalog is shared and the graph learns from everyone, so the one who
listens the most shapes every track's neighbourhood. On the server that made
this matter, one listener had 5 593 plays and owned 2 133 of 2 324 tracks;
someone who joined later with an imported playlist and 42 plays got daily
mixes where everything outside her import came from his catalog and his
habits. Three changes, none of which moves anything for a listener with a long
history:

- **Graph weighting.** Each listener's sessions count 1/√(their sessions) in
  co-listening and artist co-listening. Cosine is a ratio, so on tracks only
  one listener played nothing changes (there is a test for that); where
  listeners overlap, 600 sessions against 8 weigh ~9:1 instead of 75:1.
  Equal totals (1/n) were the other option: then one stray session of a new
  listener would outweigh a year of someone else's on every track they share.
  Shrinkage and the two-session rule for artists still count raw sessions,
  since those are about how much evidence there is.
- **Own picks lead, by coldness.** `Taste.cold` = e^(−plays/200): 0.81 at 42
  plays, 0.6 at 100, ~0 past a thousand. `reach` scores a candidate 1 if it is
  theirs, else by their artists and related ones — a shared credit (×0.8) or
  YouTube Music's radio of their own songs (cached only, ×0.8, decaying with
  rank) count more than co-listening (×0.5), which is where someone else's
  taste gets in. Queue continuation and Daily Mix N add `w_reach·cold·reach`
  and subtract `w_foreign·cold·foreign`. In the queue the session being
  played counts as theirs too — its songs, their artists and related ones,
  what its radio proposes — since the history only knows what came before
  it. A cold listener's candidates also include their nearest artists'
  tracks and the cached radio of up to three more songs of the session.
- **Cold start from YouTube Music.** For a listener at least 0.25 cold, a
  Daily Mix leaves foreign tracks out, counts catalog tracks that the radio of
  the mix's own songs proposes, and gives 30%·cold of itself (at most half,
  more if the catalog falls short) to that radio's songs not on the server, as
  previews. `/api/queue/next` takes `previews` (the web, mobile and desktop
  players ask for 15): previews from the session's radio replace
  foreign picks, then the weakest, up to 30%·cold of the queue, and the player
  spreads them through the picks. Playing a mix plays its songs, then its
  previews, as Android Auto already did. All the radio comes through
  `related.py`: one ask for every mix of the lineup, at most six seeds the
  cache lacks waited for, the rest refreshed in the background two at a time,
  fresh for three days; a 429 from YouTube turns it to cache only for ten
  minutes.

Knobs: `queue.Params` (`w_reach`, `w_foreign`, `foreign_min`, `cold_*`,
`session_reach`, `preview_share`, `fill_from`), `recommend.MixParams`,
`graph.Weights.per_user`, `taste.DEPTH_PLAYS`, `reach.FLOOR`. They were set on
the synthetic world below and then checked by `replay` on a copy of the
server's database, which brought `w_reach` from 0.5 to 0.2, `foreign_min`
from 0.25 to 0 and made the session count (see "On real history").

### Measuring it

`backend/scripts/engine_eval.py` (read-only, no network):

- `synth` builds `tests/engine_synth.py`'s world — 1 715 tracks; a heavy
  listener with 3 628 plays over 200 days across twelve genres, shuffle
  sessions and mixed playlists; a light one who imported 49 songs of one
  artist and played 32 songs 42 times, all but one the heavy listener's, in
  her two genres — and compares the engine before, with only the graph
  weighting, and after. `tests/test_engine_taste.py` asserts the same.
- `replay --db copy.db [--cut YYYY-MM-DD] [--previews 15]` is the evaluation
  below for every listener with sessions after the cut, in the same three
  configurations. It also splits the targets by what leads to them: `theirs`
  when their history does (reach ≥ `FLOOR`), `session` when only the session
  so far does, `foreign` when nothing does — someone whose history the old
  engine filled with another listener's catalog has foreign targets no
  per-user ranking is meant to hit. With `--previews` the queue is asked for
  them as the player does: HR then counts catalog slots only, `played@10`
  the first ten as the player lays them out, `slots` how many of those are
  catalog.
- `whose --db copy.db --user NAME [--vs OTHER] [--before]` prints, per mix,
  for the queue continuing their last session and for the radio of their
  favourite, how much is theirs, how much only someone else's (and whose), and
  how much YouTube Music previews; `--vs` counts the mix songs two listeners
  share.

Light listener on the synthetic world (Daily Mix N; "off taste" is outside
her genres; "shared" counts songs of all her mixes that are also in the heavy
listener's; continuation asked from each of her songs and each step of her
sessions, 68 asks):

| | mix tracks | off taste | previews | shared | queue off taste | previews per ask |
|---|---|---|---|---|---|---|
| before | 120 | 0.20 | 0 | 17/189 | 0.024 | 0 |
| graph weighting only | 120 | 0.17 | 0 | 17/189 | 0.001 | 0 |
| after | 90 | 0.00 | 30 (none off taste) | 12/189 | 0.000 | 4 |

`replay` on the same world saved to a file (`synth --save world.db`, cut
three weeks before the last play): the heavy listener's 298 transitions score
HR@10 0.074, HR@20 0.121, MRR 0.029, artist diversity 0.52 in all three
configurations; the light listener's 36 go from HR@10 0.167 / HR@20 0.278 to
0.222 / 0.250. The synthetic history is much noisier than a real one (a third
of its sessions are shuffle), so only the comparison means something.

### On real history

`replay --previews 15` on a copy of the server's database, cut 2026-11-25,
through 2026-12-16. The heavy listener has 236 transitions; the new one 33,
so one hit is 0.03. Of her 33 targets, 31 are songs only he owns: the old
engine queued them and she listened. "First version" is this section's
engine before the replay was run on real data.

| | listener | HR@10 | HR@20 | MRR | div@10 | theirs | session | foreign | played@10 |
|---|---|---|---|---|---|---|---|---|---|
| before | heavy | 0.386 | 0.432 | 0.183 | 0.65 | 89/232 | – | 2/4 | 0.386 |
| | new | 0.515 | 0.545 | 0.180 | 0.62 | 12/18 | 5/14 | 0/1 | 0.515 |
| first version | heavy | 0.377 | 0.428 | 0.181 | 0.65 | 89/232 | – | 0/4 | 0.377 |
| | new | 0.273 | 0.273 | 0.118 | 0.72 | 9/18 | 0/14 | 0/1 | 0.242 |
| after | heavy | 0.386 | 0.432 | 0.183 | 0.65 | 89/232 | – | 2/4 | 0.386 |
| | new | 0.485 | 0.576 | 0.205 | 0.55 | 10/18 | 6/14 | 0/1 | 0.455 |

The first version lost her session targets, mostly the next song of an
artist she had just found in the session: her history didn't lead there, so
it was foreign and paid `w_foreign·cold`, about 0.5, against her own library. Counting the
session as hers brings them back. `foreign_min` 0.25 cost the heavy listener
two of the four hits on songs nobody owns; at 0 his numbers are those of
before. `w_reach` 0.3 scores one hit more at HR@10 but takes div@10 to 0.51,
under the 0.55 floor of the tuning below; 0.2 is the highest that keeps it.
Previews took no slot in that drop (the replay asks for none unless told);
asked for as the player does, they are 2.5 of her first ten and none of his.

`whose` on the same copy: the continuation of her last session went from 33%
songs only he owns to 13% (60% hers, 27% previews); her mixes have nothing
foreign left, and 14 of her 187 mix songs are also in his mixes, against 21
of 169 before.

## Previews and playlist recommendations (2026-12-17)

Playing a recommendation of a playlist to hear whether it fit was followed by
songs of the library. On the copy of 2026-12-17, the playlist of 90s dance
(27 songs, 16 with cached radio) got this, before:

- recommendations: one of each, the catalog half Spanish rap and trap (radio
  relatedness 0, graph fit ≤ 0.01: picked by taste in general), the YouTube
  Music half 90s dance;
- the queue after a preview of «Pump Up The Jam»: its radio's catalog songs
  first, then the session before it and favourites, and no previews (the
  listener isn't new).

After: the first page is the two catalog songs that fit (radio relatedness
0.32 and 0.27) and eight YouTube Music ones (0.29 to 0.17); the rap
playlists stay 68-100% catalog, because the catalog is what their radio
leads to. Four pages never repeat a song; an ask takes 9-57 ms. The queue
after the preview: 8 catalog songs, 6 of them dance or electronic and 2 rap, and 7 previews of
its radio, spread among them.

`replay --previews 15`, cut 2026-11-25 to 2026-12-17: the heavy listener goes
from HR@10 0.372 to 0.368 (one hit of 250, on a song with no neighbours in the
graph of the cut) with 9.8 catalog slots of 10, the new one stays at 0.515.
Treating every song without co-listening as unknown cost 0.06 and was dropped.

The players also play a list as a list: a row of a list that mixes catalog
and YouTube Music songs starts a queue with all of them in order, not that
song alone (search results excepted).

## Client side

`frontend/src/features/player/listeningSession.ts` keeps the session and
classifies each track end as `complete`, `partial` or `skip` (left before
min(30 s, half the track)); `POST /api/track/listen` records it
(`listen_events`). The player asks `/api/queue/next` when ≤ 3 tracks remain
(with `previews: 15`, so a new listener's queue can reach past the catalog),
so the queue never runs dry; shuffle no longer reshuffles the same queue at
the tail — only repeat-all loops.

## Evaluating changes

Offline replay on real history: train on plays before a cut date, then for
every later session ask the engine for the next 20 tracks at each step and
check whether the track actually played next (only first plays in a session
that were listened through). Metrics: HR@10, HR@20, MRR, artist diversity in
the top 10. Weights in `queue.Params` / `graph.Weights` were tuned by
coordinate search on a validation window (2026-09-01 → 09-20), with the
diversity knobs picked under an artist-diversity floor of 0.55, then checked
once on the later holdout window (372 transitions):

| | HR@10 | HR@20 | MRR | artist div@10 |
|---|---|---|---|---|
| old auto-radio | 0.134 | 0.177 | 0.056 | 0.78 |
| engine, hand-set weights | 0.207 | 0.355 | 0.085 | 0.60 |
| engine, tuned (shipped) | 0.315 | 0.401 | 0.108 | 0.59 |
| engine, tuned without the floor | 0.339 | 0.430 | 0.126 | 0.48 |

The last row is more accurate but lets one artist fill half the queue; that
mirrors how the history was listened to, not what a radio should do.
Re-tune when the signals change — not by hand.
