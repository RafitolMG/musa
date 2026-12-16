"""Per-user engine: a heavy listener's history must not become a light one's
taste. Runs on the synthetic world of engine_synth (one heavy listener owning
nearly everything, one light one with an import and 42 plays), with the engine
as it was before ("legacy") and as it is."""
import dataclasses
import math
import time

import engine_synth as es
import pytest

from src.engine import graph, queue, reach, recommend, related, taste

LEGACY_QUEUE = queue.Params(w_reach=0.0, w_foreign=0.0, foreign_min=0.0, cold_artists=0, cold_seeds=0,
                            session_reach=False, preview_share=0.0, fill_from=1.1)
LEGACY_GRAPH = graph.Weights(per_user=False)


@pytest.fixture(scope="module")
def world():
    return es.build()


@pytest.fixture
def upstream(world, monkeypatch):
    monkeypatch.setattr(related, "peek", world.peek)
    monkeypatch.setattr(related, "prime", lambda seeds: None)
    monkeypatch.setattr(related, "related_many", world.radio_many)
    return world


def _off(world, vids):
    return sum(1 for v in vids if world.genre_of(v) not in es.LIGHT_GENRES) / max(1, len(vids))


def _clusters(world, user, **kw):
    t = taste.build(world.snap, user, now=world.now)
    res = recommend._build_mixes(user, 6, 40, 20261216, snap=world.snap, taste=t, **kw)
    return [m for m in res["mixes"] if m["kind"] == "cluster"]


def _contexts(world):
    out = [[(v, False)] for v in dict.fromkeys(e.video_id for e in world.snap.plays[es.LIGHT])]
    for s in world.snap.sessions[es.LIGHT]:
        out += [[(e.video_id, False) for e in s[:i]] for i in range(1, len(s))]
    return out


def test_light_listener_is_cold_and_heavy_is_not(world):
    light = taste.build(world.snap, es.LIGHT, now=world.now)
    heavy = taste.build(world.snap, es.HEAVY, now=world.now)
    assert light.n_plays == 42 and light.cold > 0.75
    assert heavy.cold < 0.001


def test_heavy_listeners_catalog_filled_light_ones_mixes_before(upstream):
    tracks = [x["video_id"] for m in _clusters(upstream, es.LIGHT, mp=recommend.LEGACY_MIXES,
                                                graph_weights=LEGACY_GRAPH) for x in m["tracks"]]
    assert _off(upstream, tracks) > 0.1


def test_light_listeners_mixes_stay_on_her_taste_and_bring_previews(upstream):
    mixes = _clusters(upstream, es.LIGHT)
    tracks = [x["video_id"] for m in mixes for x in m["tracks"]]
    ext = [x["video_id"] for m in mixes for x in m["external"]]
    assert _off(upstream, tracks) <= 0.02
    assert len(ext) >= len(mixes) * 5
    assert _off(upstream, ext) == 0
    # previews are songs the server doesn't have
    assert not set(ext) & set(upstream.snap.tracks)


def test_heavy_listeners_mixes_are_not_topped_up(upstream):
    new = _clusters(upstream, es.HEAVY)
    old = _clusters(upstream, es.HEAVY, mp=recommend.LEGACY_MIXES, graph_weights=LEGACY_GRAPH)
    assert all(not m["external"] for m in new)
    a = {x["video_id"] for m in old for x in m["tracks"]}
    b = {x["video_id"] for m in new for x in m["tracks"]}
    assert len(a & b) / len(a) > 0.9


def test_light_listeners_queue_keeps_to_her_artists_and_takes_previews(upstream):
    t = taste.build(upstream.snap, es.LIGHT, now=upstream.now)
    offs, previews = [], []
    for ctx in _contexts(upstream):
        res = queue.continue_queue(es.LIGHT, ctx, count=15, previews=15, snap=upstream.snap, taste=t,
                                   radio_lists=upstream.radio_many([v for v, _ in ctx][-4:]))
        offs.append(_off(upstream, [p.video_id for p in res.picks]))
        previews.append(len(res.external))
        assert len(res.picks) + len(res.external) == 15
        assert _off(upstream, [e["video_id"] for e in res.external]) == 0
    assert max(offs) == 0
    assert min(previews) >= round(15 * queue.DEFAULT.preview_share * t.cold)


def test_previews_only_when_asked(upstream):
    t = taste.build(upstream.snap, es.LIGHT, now=upstream.now)
    ctx = _contexts(upstream)[0]
    res = queue.continue_queue(es.LIGHT, ctx, count=15, snap=upstream.snap, taste=t,
                               radio_lists=upstream.radio_many([ctx[0][0]]))
    assert len(res.picks) == 15 and res.external == []


def test_heavy_listeners_queue_is_unchanged(upstream):
    t = taste.build(upstream.snap, es.HEAVY, now=upstream.now)
    overlap = []
    for s in upstream.snap.sessions[es.HEAVY][-40:]:
        if len(s) < 3:
            continue
        ctx = [(e.video_id, False) for e in s[:3]]
        lists = upstream.radio_many([ctx[-1][0]])
        a = queue.continue_queue(es.HEAVY, ctx, count=15, params=LEGACY_QUEUE, graph_weights=LEGACY_GRAPH,
                                 snap=upstream.snap, taste=t, radio_lists=lists)
        b = queue.continue_queue(es.HEAVY, ctx, count=15, previews=15, snap=upstream.snap, taste=t,
                                 radio_lists=lists)
        assert b.external == []
        overlap.append(len({p.video_id for p in a.picks} & {p.video_id for p in b.picks}) / 15)
    assert sum(overlap) / len(overlap) > 0.95


def test_reach_tells_her_picks_from_someone_elses(upstream):
    t = taste.build(upstream.snap, es.LIGHT, now=upstream.now)
    rc = reach.build(upstream.snap, graph.graph(upstream.snap), t)
    tracks = upstream.snap.tracks
    imported = upstream.by_artist[upstream.light_artist][10]
    assert rc.of(tracks[imported]) == 1.0
    metal = [v for v in upstream.catalog_by_genre["metal"] if v not in t.chosen]
    assert max(rc.of(tracks[v]) for v in metal) < reach.FLOOR
    # a reggaeton artist she never played is related through the radio of her songs
    unplayed = upstream.by_artist["Reggaeton Diez"][0]
    assert rc.of(tracks[unplayed]) >= reach.FLOOR


def test_the_session_she_is_playing_counts_as_hers(upstream):
    # a song of a genre she never played, from someone else's catalog: the
    # queue keeps to it instead of trading it for her library and previews
    t = taste.build(upstream.snap, es.LIGHT, now=upstream.now)
    vid = next(v for v in upstream.catalog_by_genre["metal"] if v not in t.chosen)
    lists = upstream.radio_many([vid])

    def metal(params):
        res = queue.continue_queue(es.LIGHT, [(vid, False)], count=15, previews=15, params=params,
                                   snap=upstream.snap, taste=t, radio_lists=lists)
        return sum(1 for p in res.picks if upstream.genre_of(p.video_id) == "metal")

    assert metal(queue.DEFAULT) >= 8
    assert metal(dataclasses.replace(queue.DEFAULT, session_reach=False)) == 0


# ── graph ─────────────────────────────────────────────────────────────────────

def test_per_user_weighting_leaves_one_listeners_tracks_alone(world):
    old, new = graph.Graph(world.snap, LEGACY_GRAPH), graph.Graph(world.snap, graph.DEFAULT)
    light = {e.video_id for e in world.snap.plays[es.LIGHT]}
    pairs = [(a, b) for a, nb in old.colisten.items() if a not in light for b in list(nb)[:3] if b not in light]
    assert pairs
    for a, b in pairs[:200]:
        assert math.isclose(old.colisten[a][b], new.colisten[a].get(b, 0.0), rel_tol=1e-9)


def test_per_user_weighting_lets_a_light_listener_be_heard_on_shared_tracks(world):
    old, new = graph.Graph(world.snap, LEGACY_GRAPH), graph.Graph(world.snap, graph.DEFAULT)
    s = max(world.snap.sessions[es.LIGHT], key=len)
    a, b = s[0].video_id, s[1].video_id
    assert new.colisten[a][b] > old.colisten[a][b]


# ── upstream ──────────────────────────────────────────────────────────────────

def test_upstream_throttling_turns_to_the_cache(monkeypatch):
    calls = []
    monkeypatch.setattr(related, "_cool_until", 0.0)
    monkeypatch.setattr(related, "_mem", {})

    class Client:
        def get_watch_playlist(self, **kw):
            calls.append(kw["videoId"])
            raise Exception("Server returned HTTP 429: Too Many Requests.")

    from src import config, ytmusic
    monkeypatch.setattr(config, "YTMUSIC_ENABLED", True)
    monkeypatch.setattr(ytmusic, "_get_client", lambda: Client())
    monkeypatch.setattr(related, "_fetch_ytdlp", lambda seed: None)
    monkeypatch.setattr(related, "_refresh_async", lambda seed: None)
    assert related.related_many(["thrSeed0001"], timeout=2) == {"thrSeed0001": []}
    assert related._cooling()
    assert related.related_many(["thrSeed0002"], timeout=2) == {"thrSeed0002": []}
    assert calls == ["thrSeed0001"]


def test_only_a_few_missing_seeds_are_waited_for(monkeypatch):
    asked = []
    monkeypatch.setattr(related, "_cool_until", 0.0)
    monkeypatch.setattr(related, "_mem", {})
    monkeypatch.setattr(related, "_refresh", lambda s, allow_slow: asked.append(s) or [{"video_id": "x"}])
    later = []
    monkeypatch.setattr(related, "_refresh_async", later.append)
    seeds = [f"fmSeed{i:05d}" for i in range(8)]
    t0 = time.time()
    out = related.related_many(seeds, timeout=2, fetch_max=3)
    assert time.time() - t0 < 2
    assert sorted(asked) == seeds[:3]
    assert later == seeds[3:]
    assert all(out[s] == [] for s in seeds[3:])
