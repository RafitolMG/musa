"""Engine v2: text keys, library search, queue continuation, related cache."""
import dataclasses
import json
import math
import threading
import time
from datetime import UTC, datetime, timedelta

from src import config, db
from src.engine import model, queue, recommend, related, search, taste, text

USER = "u-engine"


def _track(vid, title, artist, *, album=None, owner=USER, duration=200):
    db.register_track(
        video_id=vid, codec="mp3", bitrate="320", title=title, artist=artist,
        duration_sec=duration, thumbnail_url=f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg",
        source_url=f"https://www.youtube.com/watch?v={vid}",
        file_path=f"/nonexistent/{vid}.mp3", file_size=1, sha256=None, album=album,
    )
    if owner:
        db.link_owner(owner_id=owner, video_id=vid, codec="mp3", bitrate="320")


def _plays(user, vids, *, start, gap_sec=200):
    with db._write() as c:
        for i, v in enumerate(vids):
            at = (start + timedelta(seconds=i * gap_sec)).isoformat(timespec="seconds")
            c.execute(
                "INSERT INTO plays (user_id, video_id, codec, bitrate, played_at) VALUES (?,?,?,?,?)",
                (user, v, "mp3", "320", at),
            )


CATALOG = [
    ("engA0000001", "Noche de Verano", "Luna Roja"),
    ("engA0000002", "Cielo Abierto", "Luna Roja"),
    ("engA0000003", "Marea", "Luna Roja, Sol Negro"),
    ("engB0000001", "Asfalto", "Sol Negro"),
    ("engB0000002", "Neón", "Sol Negro"),
    ("engC0000001", "Tú Me Dejaste De Querer", "C. Tangana, La Húngara"),
    ("engC0000002", "Párteme La Cara", "C. Tangana"),
    ("engD0000001", "Polka Rápida", "Banda Lejana"),
    ("engD0000002", "Vals Lento", "Banda Lejana"),
    ("engE0000001", "Nunca Escuchada", "Sol Negro"),
]


def _seed_catalog():
    if "engA0000001" in model.snapshot().tracks:
        return
    for vid, title, artist in CATALOG:
        _track(vid, title, artist)
    base = datetime.now(UTC) - timedelta(days=2)
    # Two sessions that move between the Luna Roja / Sol Negro scene.
    _plays(USER, ["engA0000001", "engB0000001", "engA0000002", "engB0000002"], start=base)
    _plays(USER, ["engA0000002", "engB0000001", "engA0000003", "engB0000002"], start=base + timedelta(hours=5))
    _plays(USER, ["engC0000001", "engC0000002"], start=base + timedelta(hours=10))


# ── snapshot ──────────────────────────────────────────────────────────────────

def _held_elsewhere():
    """Another request holding the snapshot lock, as while it rebuilds."""
    release = threading.Event()
    held = threading.Event()

    def hold():
        with model._lock:
            held.set()
            release.wait(5)

    t = threading.Thread(target=hold)
    t.start()
    held.wait(5)
    return release, t


def test_after_a_write_the_snapshot_waits_for_a_rebuild_in_flight():
    _seed_catalog()
    model.snapshot()
    release, holder = _held_elsewhere()
    # An artist of its own, so the queue tests' artist caps don't count it.
    _track("engF0000001", "Recién Bajada", "Nadie Más", owner=None)
    try:
        got = {}
        reader = threading.Thread(target=lambda: got.update(snap=model.snapshot()))
        reader.start()
        reader.join(0.3)
        assert reader.is_alive()  # waiting, not handing out the snapshot from before the write
        release.set()
        holder.join(5)
        reader.join(5)
        assert "engF0000001" in got["snap"].tracks
    finally:
        release.set()
        db.delete_track_master("engF0000001", "mp3", "320")


def test_with_no_write_a_rebuild_in_flight_does_not_hold_readers_up():
    _seed_catalog()
    before = model.snapshot()
    before.built_at = 0.0  # due for its periodic check
    release, holder = _held_elsewhere()
    try:
        assert model.snapshot() is before
    finally:
        release.set()
        holder.join(5)


# ── text ──────────────────────────────────────────────────────────────────────

def test_packaging_collapses_but_versions_stay_apart():
    a = text.fingerprint("Bad Bunny - Tití Me Preguntó (Video Oficial)", "Bad Bunny")
    b = text.fingerprint("Tití Me Preguntó", "Bad Bunny")
    remix = text.fingerprint("Tití Me Preguntó (Remix)", "Bad Bunny")
    assert text.same_recording(a, b)
    assert not text.same_recording(a, remix)


def test_artist_members_split_collabs_and_topic_channels():
    assert text.artist_members("Ysy A, Xina Mora & ONIRIA") == ["Ysy A", "Xina Mora", "ONIRIA"]
    assert text.artist_keys("Rosalía - Topic") == ["rosalia"]


# ── search ────────────────────────────────────────────────────────────────────

def _titles(q):
    return [r["title"] for r in search.search(USER, q, limit=10)]


def test_search_ignores_accents_and_word_order():
    _seed_catalog()
    assert _titles("tu me dejaste")[0] == "Tú Me Dejaste De Querer"
    assert _titles("querer tangana")[0] == "Tú Me Dejaste De Querer"


def test_search_completes_the_word_being_typed():
    _seed_catalog()
    assert _titles("parteme la ca")[0] == "Párteme La Cara"


def test_search_tolerates_typos_and_swapped_letters():
    _seed_catalog()
    assert "Asfalto" in _titles("asfatlo")
    assert "Polka Rápida" in _titles("bnada lejana")


def test_search_requires_most_of_a_multiword_query():
    _seed_catalog()
    # "de" alone matches several titles; it must not drag them in.
    assert _titles("noche de verano") == ["Noche de Verano"]


def test_whole_artist_query_ranks_that_artist_first():
    _seed_catalog()
    results = search.search(USER, "sol negro", limit=10)
    assert all("Sol Negro" in r["artist"] for r in results[:3])


# ── queue ─────────────────────────────────────────────────────────────────────

def _next(context, **kw):
    kw.setdefault("radio_lists", {})
    return queue.continue_queue(USER, context, count=5, **kw)


def test_queue_follows_the_session_scene():
    _seed_catalog()
    picks = [p.video_id for p in _next([("engA0000001", False), ("engB0000001", False)]).picks]
    assert picks, "a warm catalog must always continue"
    assert picks[0] in {"engA0000002", "engA0000003", "engB0000002", "engE0000001"}
    assert "engA0000001" not in picks and "engB0000001" not in picks


def test_queue_avoids_what_resembles_a_skip():
    _seed_catalog()
    ctx = [("engA0000001", False), ("engD0000001", True)]
    picks = [p.video_id for p in _next(ctx).picks]
    assert "engD0000002" not in picks[:3]


def test_queue_reserves_a_slot_for_never_played_tracks():
    _seed_catalog()
    res = queue.continue_queue(USER, [("engB0000001", False)], count=8, radio_lists={})
    assert "engE0000001" in [p.video_id for p in res.picks]


def test_queue_honours_exclusions_and_artist_cap():
    _seed_catalog()
    res = queue.continue_queue(
        USER, [("engA0000001", False)], count=6, radio_lists={},
        exclude={"engA0000002"},
    )
    vids = [p.video_id for p in res.picks]
    assert "engA0000002" not in vids
    prim = [model.snapshot().tracks[v].primary for v in vids]
    # The cap is a share of the queue, not a fixed 2: what this used to assert
    # held only for some contents of the shared test DB.
    assert max(prim.count(p) for p in set(prim)) <= math.ceil(6 * queue.DEFAULT.artist_share)


def test_upstream_radio_matches_other_uploads_of_owned_songs():
    _seed_catalog()
    upstream = {"engC0000001": [
        {"video_id": "zzOtherUp01", "title": "C. Tangana - Párteme La Cara (Video Oficial)", "artist": "C. Tangana"},
        {"video_id": "zzBrandNew1", "title": "Algo Nuevo", "artist": "Otra Banda", "duration_sec": 210},
    ]}
    res = queue.continue_queue(USER, [("engC0000001", False)], count=5, external=5, radio_lists=upstream)
    assert res.picks[0].video_id == "engC0000002"
    assert [e["video_id"] for e in res.external] == ["zzBrandNew1"]


def test_a_preview_leads_the_queue_with_its_own_radio():
    _seed_catalog()
    # Someone with a long history (no previews for being new) heard their
    # usual scene, then picked a song that isn't in the catalog.
    warm = dataclasses.replace(taste.taste(model.snapshot(), USER), n_plays=100_000)
    context = [("engA0000001", False), ("engB0000001", False), ("ytmOnly0001", False)]
    upstream = {"ytmOnly0001": [
        {"video_id": "engD0000001", "title": "Polka Rápida", "artist": "Banda Lejana"},
        {"video_id": "ytmOnly0002", "title": "Polka Nueva", "artist": "Otra Banda", "duration_sec": 180},
        {"video_id": "ytmOnly0003", "title": "Mazurca", "artist": "Otra Banda", "duration_sec": 200},
    ]}
    res = queue.continue_queue(USER, context, count=6, previews=6, taste=warm, radio_lists=upstream)
    vids = [p.video_id for p in res.picks]
    # its radio's song first, and what is like that one gets in too
    assert vids[0] == "engD0000001" and "engD0000002" in vids
    assert [e["video_id"] for e in res.external] == ["ytmOnly0002", "ytmOnly0003"]

    # A song of the catalog brings no previews to the same listener.
    upstream = {"engD0000001": upstream["ytmOnly0001"][1:]}
    res = queue.continue_queue(USER, context[:2] + [("engD0000001", False)], count=6, previews=6,
                               taste=warm, radio_lists=upstream)
    assert res.external == []


def test_cold_user_still_gets_a_queue():
    _seed_catalog()
    res = queue.continue_queue("u-nobody", [("engD0000001", False)], count=3, radio_lists={})
    assert len(res.picks) == 3


# ── taste ─────────────────────────────────────────────────────────────────────

def test_recent_skips_count_against_a_track():
    _seed_catalog()
    snap = model.snapshot()
    before = taste.build(snap, USER).track["engD0000002"]
    db.record_listen(USER, "engD0000002", listened_sec=4, listened_frac=0.02,
                     outcome="skip", context="queue", session_id="s1")
    after = taste.build(model.snapshot(), USER).track["engD0000002"]
    assert after < before


# ── related cache ─────────────────────────────────────────────────────────────

def test_related_serves_stale_cache_when_upstream_is_down(monkeypatch):
    monkeypatch.setattr(config, "YTMUSIC_ENABLED", False)
    monkeypatch.setattr(related, "_fetch_ytdlp", lambda seed: None)
    monkeypatch.setattr(related, "_mem", {})
    items = [{"video_id": "relStale001", "title": "x", "artist": "y"}]
    db.related_cache_put("relSeed0001", time.time() - 30 * 86400, json.dumps(items))
    assert related.related_many(["relSeed0001"])["relSeed0001"] == items


def test_unknown_seed_with_upstream_down_degrades_to_empty(monkeypatch):
    monkeypatch.setattr(config, "YTMUSIC_ENABLED", False)
    monkeypatch.setattr(related, "_fetch_ytdlp", lambda seed: None)
    assert related.related_many(["relNever001"], timeout=0.5) == {"relNever001": []}


# ── suggestions ───────────────────────────────────────────────────────────────

def test_suggestions_rank_consensus_and_skip_owned(monkeypatch):
    _seed_catalog()
    lists = {
        s: [
            {"video_id": "sugShared01", "title": "Compartida", "artist": "Nadie", "duration_sec": 200},
            {"video_id": "engA0000001", "title": "Noche de Verano", "artist": "Luna Roja"},
            {"video_id": f"sugOnly{s[-4:]}", "title": f"Solo {s}", "artist": f"Art {s}", "duration_sec": 200},
        ]
        for s in [v for v, *_ in CATALOG]
    }
    monkeypatch.setattr(recommend.related_mod, "related_many", lambda seeds, timeout=0: {s: lists.get(s, []) for s in seeds})
    out = recommend.suggestions(USER, limit=5)
    vids = [o["video_id"] for o in out]
    assert "engA0000001" not in vids
    assert vids.count("sugShared01") == 1
    assert "sugShared01" in vids[:3]
