# Recommendation & search engine (`backend/src/engine/`)

One engine behind every "what next / what else" surface: autoplay, "more like
this" radio, the home suggestions, daily mixes and library search. They share
the same inputs, so the home page, the radio card and autoplay agree on taste.

## Inputs

| Module | What it holds |
|---|---|
| `model.py` | In-memory **snapshot** of the catalog, plays, listen events, playlists. Rebuilt only when a cheap DB fingerprint changes (or a write bumps `db.generation`); one canonical copy per video. Plays are cut into sessions (30 min gap) and each play gets an inferred listened fraction from the gap to the next one. |
| `text.py` | Folding (accents, case, scripts), artist splitting (`feat`, `&`, `,`, `x`, `- Topic`…), title keys and recording fingerprints: "Song (Official Video)" == "Song", but "Song (Remix)" stays separate. |
| `graph.py` | Item-item similarity: session co-listening (each pair counted once per session, window 4, shrunk cosine), shared playlists, same album, same/shared artist, artist co-listening. Top 80 neighbours per track. |
| `taste.py` | Per-user profile: plays decay with a 30-day half-life, skips (14 days) count against a track, short listens count less, owned / in-playlist add a prior, fatigue for what played in the last hours. |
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
  `discovery`.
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

## Client side

`frontend/src/features/player/listeningSession.ts` keeps the session and
classifies each track end as `complete`, `partial` or `skip` (left before
min(30 s, half the track)); `POST /api/track/listen` records it
(`listen_events`). The player asks `/api/queue/next` when ≤ 3 tracks remain,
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
