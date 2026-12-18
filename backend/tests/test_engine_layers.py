"""Plays and listens reach the engine snapshot without rebuilding it, and the
result is what a rebuild would read."""
import random
from datetime import UTC, datetime, timedelta

import pytest

from src import db
from src.engine import graph, model, reach, taste

USERS = ["lay-u1", "lay-u2", "lay-u3"]
VIDS = [f"lay{i:08d}" for i in range(12)]


def _track(vid, *, duration=200, owner="lay-u1"):
    db.register_track(
        video_id=vid, codec="mp3", bitrate="320", title=f"Song {vid}", artist=f"Band {vid[-1]}",
        duration_sec=duration, thumbnail_url=None, source_url=f"https://www.youtube.com/watch?v={vid}",
        file_path=f"/nonexistent/{vid}.mp3", file_size=1, sha256=None, album=None,
    )
    db.link_owner(owner_id=owner, video_id=vid, codec="mp3", bitrate="320")


@pytest.fixture(scope="module", autouse=True)
def catalog():
    for v in VIDS:
        _track(v)
    model.snapshot()


_reading_fresh = []


def _fresh() -> model.Snapshot:
    conn = db._get_conn()
    _reading_fresh.append(1)
    try:
        return model._load(conn, model._fingerprint(conn))
    finally:
        _reading_fresh.pop()


def _same(live: model.Snapshot, fresh: model.Snapshot):
    assert live.plays == fresh.plays
    assert live.skips == fresh.skips
    assert live.sessions == fresh.sessions
    assert live.listen_fp == fresh.listen_fp
    assert live.fingerprint == fresh.fingerprint
    assert live.tracks.keys() == fresh.tracks.keys()


def _iso(dt):
    return dt.isoformat(timespec="seconds")


@pytest.fixture
def no_reload(monkeypatch):
    """Fails the test if anything reads the listening history again."""
    calls = []
    real = model._load_listening
    def counting(*a, **k):
        if not _reading_fresh:
            calls.append(1)
        return real(*a, **k)

    monkeypatch.setattr(model, "_load_listening", counting)
    return calls


def test_plays_and_listens_match_a_rebuild_without_one(no_reload):
    model.snapshot()
    rnd = random.Random(7)
    base = datetime.now(UTC) - timedelta(hours=6)
    for i in range(160):
        user = rnd.choice(USERS)
        vid = rnd.choice(VIDS)
        # Mostly in order, now and then hours late (a kept preview, ago_sec).
        at = base + timedelta(minutes=2 * i - (rnd.choice([0, 0, 0, 90, 400]) if i > 50 else 0))
        r = rnd.random()
        if r < 0.55:
            db.record_play(user, vid, "mp3", "320", at=_iso(at))
        else:
            outcome = "skip" if r < 0.8 else rnd.choice(["complete", "partial"])
            db.record_listen(user, vid, listened_sec=5, listened_frac=rnd.random(), outcome=outcome,
                             context=None, session_id="s", at=_iso(at))
        if i % 40 == 39:
            _same(model.snapshot(), _fresh())
    _same(model.snapshot(), _fresh())
    assert no_reload == []


def test_a_play_drops_only_its_listeners_taste_and_keeps_the_graph():
    snap = model.snapshot()
    g = graph.graph(snap)
    t1, t2 = taste.taste(snap, "lay-u1"), taste.taste(snap, "lay-u2")
    db.record_play("lay-u1", VIDS[0], "mp3", "320")
    after = model.snapshot()
    assert after is not snap
    assert graph.graph(after) is g
    assert taste.taste(after, "lay-u2") is t2
    assert taste.taste(after, "lay-u1") is not t1
    assert after.tracks is snap.tracks  # catalog shared, not reloaded


def test_a_write_the_engine_cannot_follow_rebuilds():
    model.snapshot()
    with db._write() as c:
        c.execute("INSERT INTO plays (user_id, video_id, codec, bitrate, played_at) VALUES (?,?,?,?,?)",
                  ("lay-u3", VIDS[3], "mp3", "320", _iso(datetime.now(UTC))))
    _same(model.snapshot(), _fresh())


def test_a_new_track_reloads_the_catalog_and_keeps_the_history(no_reload):
    before = model.snapshot()
    _track("layNEW00001")
    after = model.snapshot()
    assert "layNEW00001" in after.tracks
    assert after.plays is before.plays
    assert no_reload == []
    _same(after, _fresh())


def test_a_play_of_a_track_the_snapshot_has_not_seen_yet_is_kept():
    model.snapshot()
    _track("layNEW00002")  # catalog now dirty; no snapshot read in between
    db.record_play("lay-u2", "layNEW00002", "mp3", "320")
    snap = model.snapshot()
    assert any(e.video_id == "layNEW00002" for e in snap.plays["lay-u2"])
    _same(snap, _fresh())


def test_a_new_duration_infers_the_listen_lengths_again():
    model.snapshot()
    db.record_play("lay-u3", VIDS[5], "mp3", "320", at=_iso(datetime.now(UTC) - timedelta(seconds=150)))
    db.record_play("lay-u3", VIDS[6], "mp3", "320")
    with db._write() as c:
        c.execute("UPDATE tracks SET duration_sec = 400 WHERE video_id = ?", (VIDS[5],))
    _same(model.snapshot(), _fresh())


def test_a_play_that_lands_while_a_rebuild_reads_is_not_lost(monkeypatch):
    model.snapshot()
    with db._write() as c:  # forces a listening rebuild
        c.execute("INSERT INTO plays (user_id, video_id, codec, bitrate, played_at) VALUES (?,?,?,?,?)",
                  ("lay-u1", VIDS[1], "mp3", "320", _iso(datetime.now(UTC))))
    real = model._load_listening

    def reading(conn, tracks):
        out = real(conn, tracks)
        # Another request records a play after the rebuild read the table.
        import threading
        th = threading.Thread(target=db.record_play, args=("lay-u2", VIDS[2], "mp3", "320"))
        th.start()
        th.join()
        return out

    monkeypatch.setattr(model, "_load_listening", reading)
    model.snapshot()
    monkeypatch.setattr(model, "_load_listening", real)
    _same(model.snapshot(), _fresh())


def test_a_lagging_graph_is_rebuilt_and_reach_follows():
    snap = model.snapshot()
    g = graph.graph(snap)
    t = taste.taste(snap, "lay-u2")
    r = reach.reach(snap, g, t)
    assert model.refresh_lagging(max_age=0) == 0  # nothing played since
    db.record_play("lay-u1", VIDS[4], "mp3", "320")
    assert model.refresh_lagging(max_age=0) >= 1
    now = model.snapshot()
    g2 = graph.graph(now)
    assert g2 is not g and g2.serial != g.serial
    t2 = taste.taste(now, "lay-u2")
    assert t2 is t  # another listener's taste survives
    assert reach.reach(now, g2, t2) is not r


def test_writes_elsewhere_keep_the_snapshot_current():
    snap = model.snapshot()
    db.create_session(session_id="lay-sid", user_id="lay-u1", username="lay", role="USER",
                      access_token="t", refresh_cookie=None, access_expires_at="2999-01-01T00:00:00+00:00")
    assert model.snapshot() is snap


def test_a_download_keeps_the_graph_and_the_other_listeners_tastes():
    snap = model.snapshot()
    g = graph.graph(snap)
    t2, t3 = taste.taste(snap, "lay-u2"), taste.taste(snap, "lay-u3")
    _track("layNEW00003", owner="lay-u3")
    after = model.snapshot()
    assert "layNEW00003" in after.tracks
    assert graph.graph(after) is g  # refreshed in the background, not on the request
    assert taste.taste(after, "lay-u2") is t2
    assert taste.taste(after, "lay-u3") is not t3  # their library changed
    assert model.refresh_lagging(max_age=0) >= 1
    g2 = graph.graph(model.snapshot())
    assert g2 is not g and g2.snap.tracks.get("layNEW00003")


def test_a_playlist_edit_rebuilds_the_graph_on_the_spot():
    snap = model.snapshot()
    g = graph.graph(snap)
    db.create_playlist(playlist_id="lay-list", owner_id="lay-u1", name="lay list")
    db.add_track_to_playlist("lay-list", VIDS[0], "mp3", "320")
    assert graph.graph(model.snapshot()) is not g


def test_plays_from_many_threads_while_others_read():
    import threading
    model.snapshot()
    stop = threading.Event()
    errors = []

    def reader():
        while not stop.is_set():
            try:
                snap = model.snapshot()
                graph.graph(snap)
                for u in USERS:
                    taste.taste(snap, u)
            except Exception as e:  # pragma: no cover - reported below
                errors.append(e)
            stop.wait(0.002)

    def writer(user, seed):
        rnd = random.Random(seed)
        for _ in range(40):
            if rnd.random() < 0.6:
                db.record_play(user, rnd.choice(VIDS), "mp3", "320")
            else:
                db.record_listen(user, rnd.choice(VIDS), listened_sec=3, listened_frac=0.1,
                                 outcome="skip", context=None, session_id="s")
            if rnd.random() < 0.03:
                model.refresh_lagging(max_age=0)

    readers = [threading.Thread(target=reader) for _ in range(3)]
    writers = [threading.Thread(target=writer, args=(u, i)) for i, u in enumerate(USERS)]
    for t in readers + writers:
        t.start()
    for t in writers:
        t.join()
    stop.set()
    for t in readers:
        t.join()
    assert errors == []
    _same(model.snapshot(), _fresh())


def test_deleted_plays_stay_deleted_when_their_rowids_come_back():
    # Removing the newest plays (an account deleted, the e2e reset) hands
    # their rowids to the next ones: the rebuild must not bring them back.
    model.snapshot()
    keep = db._get_conn().execute("SELECT COALESCE(MAX(rowid), 0) FROM plays").fetchone()[0]
    for v in VIDS[:3]:
        db.record_play("lay-u2", v, "mp3", "320")
    model.snapshot()
    with db._write() as c:
        c.execute("DELETE FROM plays WHERE rowid > ?", (keep,))
    model.snapshot()
    db.record_play("lay-u3", VIDS[5], "mp3", "320")
    live = model.snapshot()
    _same(live, _fresh())
    assert live.fingerprint == model._fingerprint(db._get_conn())
