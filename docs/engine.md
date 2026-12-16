# Recommendation & search engine (`backend/src/engine/`)

One engine behind every "what next / what else" surface: autoplay, "more like
this" radio, the home suggestions, daily mixes and library search. They share
the same inputs, so the home page, the radio card and autoplay agree on taste.

## Inputs

| Module | What it holds |
|---|---|
| `model.py` | In-memory **snapshot** of the catalog, plays, listen events, playlists. Rebuilt only when a cheap DB fingerprint changes (or a write bumps `db.generation`); one canonical copy per video. Plays are cut into sessions (30 min gap) and each play gets an inferred listened fraction from the gap to the next one. |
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
  `discovery`.
- **Radio** (`recommend.radio`, `/api/catalog/radio/{id}`): the same engine
  seeded with one track, plus not-yet-downloaded upstream tracks.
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
  and subtract `w_foreign·max(0.25, cold)·foreign`; a cold listener's
  candidates also include their nearest artists' tracks and the cached radio
  of up to three more songs of the session.
- **Cold start from YouTube Music.** For a listener at least 0.25 cold, a
  Daily Mix leaves foreign tracks out, counts catalog tracks that the radio of
  the mix's own songs proposes, and gives 30%·cold of itself (at most half,
  more if the catalog falls short) to that radio's songs not on the server, as
  previews. `/api/queue/next` takes `previews` (the web and mobile player ask
  for 15, the desktop app doesn't): previews from the session's radio replace
  foreign picks, then the weakest, up to 30%·cold of the queue, and the player
  spreads them through the picks. Playing a mix plays its songs, then its
  previews, as Android Auto already did. All the radio comes through
  `related.py`: one ask for every mix of the lineup, at most six seeds the
  cache lacks waited for, the rest refreshed in the background two at a time,
  fresh for three days; a 429 from YouTube turns it to cache only for ten
  minutes.

Knobs: `queue.Params` (`w_reach`, `w_foreign`, `foreign_min`, `cold_*`,
`preview_share`, `fill_from`), `recommend.MixParams`, `graph.Weights.per_user`,
`taste.DEPTH_PLAYS`, `reach.FLOOR`. They were set on the synthetic world
below, not tuned on real history.

### Measuring it

`backend/scripts/engine_eval.py` (read-only, no network):

- `synth` builds `tests/engine_synth.py`'s world — 1 715 tracks; a heavy
  listener with 3 628 plays over 200 days across twelve genres, shuffle
  sessions and mixed playlists; a light one who imported 49 songs of one
  artist and played 32 songs 42 times, all but one the heavy listener's, in
  her two genres — and compares the engine before, with only the graph
  weighting, and after. `tests/test_engine_taste.py` asserts the same.
- `replay --db copy.db [--cut YYYY-MM-DD]` is the evaluation above for every
  listener with sessions after the cut, in the same three configurations.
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
0.222 / 0.306. The synthetic history is much noisier than a real one (a third
of its sessions are shuffle), so only the comparison means something; the
real check is `replay` on a copy of the server's database, where a heavy
listener's numbers should not move either.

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
