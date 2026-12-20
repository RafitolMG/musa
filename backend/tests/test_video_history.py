"""Watch history (docs/VIDEO.md): per user, upserted while a video plays, paged
by `watched_at`, capped at 500, and invisible to the music engine."""
import sqlite3

import pytest
from fastapi.testclient import TestClient

from src import config, db, explore, media_token
from src import video_stream as vs
from src.api.routes import app
from src.engine import model

client = TestClient(app)

VID = "TTrGxtm72bk"
OTHER = "dQw4w9WgXcQ"


@pytest.fixture
def user(new_session):
    def make():
        sid, uid = new_session(role="USER")
        mt, _ = media_token.mint(uid, sid)
        return {"sid": sid, "uid": uid, "mt": mt}
    return make


def put(u, video_id, position, duration=600, **extra):
    body = {"title": f"Video {video_id}", "channel": "Someone", "duration_sec": duration,
            "thumbnail": f"https://i.ytimg.com/vi/{video_id}/maxresdefault.jpg", "position_sec": position, **extra}
    return client.put(f"/api/video/history/{video_id}", params={"mt": u["mt"]}, json=body)


def listing(u, **params):
    r = client.get("/api/video/history", params={"mt": u["mt"], **params})
    assert r.status_code == 200, r.text
    return r.json()


def entry(u, video_id=VID):
    return client.get(f"/api/video/history/{video_id}", params={"mt": u["mt"]})


def test_every_endpoint_needs_a_session():
    for method, path in [
        ("put", f"/api/video/history/{VID}"),
        ("get", "/api/video/history"),
        ("get", f"/api/video/history/{VID}"),
        ("delete", f"/api/video/history/{VID}"),
        ("delete", "/api/video/history"),
        ("get", "/api/video/recommended"),
    ]:
        kw = {"json": {"position_sec": 1}} if method == "put" else {}
        assert getattr(client, method)(path, **kw).status_code == 401, path
        assert getattr(client, method)(path, params={"mt": "forged.token"}, **kw).status_code == 401, path


def test_bad_ids_are_refused(user):
    u = user()
    for bad in ("short", "has%20space", "x" * 12, "abc.DEF1234"):
        assert put(u, bad, 10).status_code == 400, bad
        assert entry(u, bad).status_code == 400, bad
        assert client.delete(f"/api/video/history/{bad}", params={"mt": u["mt"]}).status_code == 400, bad


def test_the_cookie_works_too(user):
    u = user()
    c = TestClient(app, cookies={config.SESSION_COOKIE_NAME: u["sid"]})
    assert c.put(f"/api/video/history/{VID}", json={"position_sec": 42, "duration_sec": 600}).status_code == 204
    assert c.get("/api/video/history").json()["items"][0]["position_sec"] == 42


def test_put_then_read_back(user):
    u = user()
    assert put(u, VID, 125.7, duration=3802.4).status_code == 204
    item = entry(u).json()
    assert item == {
        "video_id": VID, "title": f"Video {VID}", "channel": "Someone", "duration_sec": 3802,
        "thumbnail": f"https://i.ytimg.com/vi/{VID}/maxresdefault.jpg",
        "position_sec": 125, "finished": False, "watched_at": item["watched_at"],
    }
    assert item["watched_at"].endswith("Z")
    assert listing(u) == {"items": [item], "next": None}


def test_missing_entry_is_a_404(user):
    assert entry(user()).status_code == 404


def test_what_is_left_out_is_kept_and_a_local_thumbnail_is_not_shared(user):
    u = user()
    put(u, VID, 10)
    r = client.put(f"/api/video/history/{VID}", params={"mt": u["mt"]},
                   json={"position_sec": 70, "thumbnail": "capacitor://localhost/_capacitor_file_/v.jpg"})
    assert r.status_code == 204
    item = entry(u).json()
    assert (item["title"], item["duration_sec"], item["position_sec"]) == (f"Video {VID}", 600, 70)
    assert item["thumbnail"] == f"https://i.ytimg.com/vi/{VID}/maxresdefault.jpg"
    # Nothing at all to go on: YouTube's own thumbnail.
    client.put(f"/api/video/history/{OTHER}", params={"mt": u["mt"]}, json={"position_sec": 3, "thumbnail": "file:///x.jpg"})
    assert entry(u, OTHER).json()["thumbnail"] == f"https://i.ytimg.com/vi/{OTHER}/mqdefault.jpg"


def test_what_the_client_leaves_out_comes_from_the_resolution(user, monkeypatch):
    u = user()
    v = vs.Video(video_id=VID, title="Resolved", channel="Adrian", duration=3802, thumbnail=None,
                 is_music=False, master=None, progressive=None, expires=2e9)
    monkeypatch.setitem(vs._cache, VID, v)
    client.put(f"/api/video/history/{VID}", params={"mt": u["mt"]}, json={"position_sec": 99999})
    item = entry(u).json()
    assert (item["title"], item["channel"], item["duration_sec"]) == ("Resolved", "Adrian", 3802)
    assert item["position_sec"] == 3802 and item["finished"] is True


def test_position_is_clamped_to_the_video(user):
    u = user()
    put(u, VID, -15)
    assert entry(u).json()["position_sec"] == 0
    put(u, VID, 9000, duration=600)
    assert entry(u).json()["position_sec"] == 600
    # Unknown length: only the lower bound.
    put(u, OTHER, 9000, duration=None)
    assert entry(u, OTHER).json()["position_sec"] == 9000
    assert entry(u, OTHER).json()["finished"] is False


@pytest.mark.parametrize("duration,position,finished", [
    (600, 569, False),   # 31 s left: outside both
    (600, 570, True),    # last 5 % (30 s) is wider than 20 s
    (3600, 3419, False),
    (3600, 3420, True),  # last 5 % = 180 s
    (200, 179, False),
    (200, 180, True),    # 5 % = 10 s, so the last 20 s rules
    (200, 200, True),
])
def test_finished_is_the_last_5_percent_or_20_seconds(user, duration, position, finished):
    u = user()
    put(u, VID, position, duration=duration)
    assert entry(u).json()["finished"] is finished


def test_going_back_unfinishes(user):
    u = user()
    put(u, VID, 600)
    assert entry(u).json()["finished"] is True
    put(u, VID, 12)
    item = entry(u).json()
    assert item["finished"] is False and item["position_sec"] == 12


def test_invalid_bodies(user):
    u = user()
    url = f"/api/video/history/{VID}"
    assert client.put(url, params={"mt": u["mt"]}, json={}).status_code == 422
    assert client.put(url, params={"mt": u["mt"]}, json={"position_sec": "soon"}).status_code == 422
    assert client.put(url, params={"mt": u["mt"]}, json={"position_sec": 1e300}).status_code == 422
    assert client.put(url, params={"mt": u["mt"]}, json={"position_sec": 1, "title": "x" * 5000}).status_code == 422


def test_newest_first_and_paged(user):
    u = user()
    ids = [f"vid{i:08d}" for i in range(7)]
    for vid in ids:
        put(u, vid, 40)
    put(u, ids[2], 50)  # watched again: back to the top
    order = [ids[2], ids[6], ids[5], ids[4], ids[3], ids[1], ids[0]]

    seen, before, pages = [], None, 0
    while True:
        page = listing(u, limit=3, **({"before": before} if before else {}))
        seen += [i["video_id"] for i in page["items"]]
        pages += 1
        before = page["next"]
        if before is None:
            break
    assert seen == order and pages == 3
    # An exact fit says there is nothing after it.
    assert listing(u, limit=7)["next"] is None
    assert len(listing(u, limit=1000)["items"]) == 7
    assert len(listing(u, limit=0)["items"]) == 1


def test_before_accepts_iso_spellings(user):
    u = user()
    put(u, VID, 40)
    put(u, OTHER, 40)
    newest = listing(u)["items"][0]["watched_at"]
    assert newest.endswith("Z")
    plus = newest.replace("Z", "+00:00")
    for before in (newest, plus, plus.replace("+", " "), newest.replace("Z", "+02:00")):
        items = listing(u, before=before)["items"]
        expected = [] if "+02:00" in before else [VID]
        assert [i["video_id"] for i in items] == expected, before
    for bad in ("yesterday", "2026-13-01T00:00:00Z", "1"):
        assert client.get("/api/video/history", params={"mt": u["mt"], "before": bad}).status_code == 400


def test_at_most_500_entries_the_oldest_go(user):
    u = user()
    for i in range(db.VIDEO_HISTORY_MAX + 3):
        db.put_video_history(u["uid"], f"cap{i:08d}", title=None, channel=None, thumbnail=None,
                             duration_sec=None, position_sec=1)
    ids = [i["video_id"] for i in listing(u, limit=200)["items"]]
    n = db._get_conn().execute("SELECT COUNT(*) FROM video_history WHERE user_id = ?", (u["uid"],)).fetchone()[0]
    assert n == 500
    assert ids[0] == f"cap{502:08d}"
    assert entry(u, f"cap{2:08d}").status_code == 404 and entry(u, f"cap{3:08d}").status_code == 200
    # Updating one already there drops nothing.
    put(u, f"cap{3:08d}", 5)
    assert entry(u, f"cap{4:08d}").status_code == 200


def test_users_dont_see_each_other(user):
    a, b = user(), user()
    put(a, VID, 100)
    put(b, VID, 300)
    put(b, OTHER, 10)
    assert entry(a).json()["position_sec"] == 100
    assert [i["video_id"] for i in listing(a)["items"]] == [VID]
    assert client.delete(f"/api/video/history/{VID}", params={"mt": b["mt"]}).status_code == 204
    assert entry(a).status_code == 200 and entry(b).status_code == 404
    assert client.delete("/api/video/history", params={"mt": b["mt"]}).status_code == 204
    assert listing(b)["items"] == [] and entry(a).status_code == 200


def test_delete_one_and_clear_all(user):
    u = user()
    put(u, VID, 100)
    put(u, OTHER, 100)
    assert client.delete(f"/api/video/history/{VID}", params={"mt": u["mt"]}).status_code == 204
    assert client.delete(f"/api/video/history/{VID}", params={"mt": u["mt"]}).status_code == 204  # absent: still 204
    assert [i["video_id"] for i in listing(u)["items"]] == [OTHER]
    r = client.delete("/api/video/history", params={"mt": u["mt"]})
    assert r.status_code == 204 and r.content == b""
    assert listing(u) == {"items": [], "next": None}
    assert client.delete("/api/video/history", params={"mt": u["mt"]}).status_code == 204


def test_history_writes_leave_the_engine_alone(user, monkeypatch):
    u = user()
    snap = model.snapshot()
    reloads = []
    for name in ("_load_catalog", "_load_listening"):
        real = getattr(model, name)
        monkeypatch.setattr(model, name, lambda *a, _r=real, **k: (reloads.append(1), _r(*a, **k))[1])
    gen = db.generation
    put(u, VID, 100)
    put(u, VID, 115)
    client.delete(f"/api/video/history/{VID}", params={"mt": u["mt"]})
    client.delete("/api/video/history", params={"mt": u["mt"]})
    assert db.generation == gen
    assert not model._dirty
    assert model.snapshot() is snap and not reloads
    assert "video_history" not in db.WATCHED_TABLES


def test_history_writes_keep_explores_genre_tags_and_a_catalog_change_does_not(user, monkeypatch):
    computed = []
    monkeypatch.setattr(explore, "_tags_cache", None)
    # Without the time floor, only a newer snapshot can make them go.
    monkeypatch.setattr(explore, "_TAGS_MIN_INTERVAL", 0.0)
    monkeypatch.setattr(explore, "_compute_tags", lambda snap, seeds: computed.append(snap.generation) or {})
    monkeypatch.setattr(explore, "_prime_radio", lambda snap, tags: None)
    u = user()
    explore.tags(model.snapshot(), cats=[])
    for position in (15, 30, 45):
        assert put(u, VID, position).status_code == 204
    client.delete(f"/api/video/history/{VID}", params={"mt": u["mt"]})
    client.delete("/api/video/history", params={"mt": u["mt"]})
    explore.tags(model.snapshot(), cats=[])
    assert len(computed) == 1

    db.register_track(
        video_id="vzExplore01", codec="mp3", bitrate="320", title="Canción", artist="Alguien",
        duration_sec=200, thumbnail_url=None, source_url="https://www.youtube.com/watch?v=vzExplore01",
        file_path="/nonexistent/vzExplore01.mp3", file_size=1, sha256=None, album=None,
    )
    try:
        explore.tags(model.snapshot(), cats=[])
        assert len(computed) == 2
    finally:
        db.delete_track_master("vzExplore01", "mp3", "320")


def test_migration_creates_the_table_on_an_older_database():
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript(db._SCHEMA)
    db._run_migrations(conn)
    conn.execute("UPDATE schema_meta SET version = 14")
    conn.execute("DROP TABLE video_history")
    db._run_migrations(conn)
    assert conn.execute("SELECT version FROM schema_meta").fetchone()[0] == db._MIGRATIONS[-1][0]
    cols = {r["name"] for r in conn.execute("PRAGMA table_info(video_history)")}
    assert cols == {"user_id", "video_id", "title", "channel", "thumbnail", "duration_sec",
                    "position_sec", "finished", "watched_at"}
    assert conn.execute("SELECT 1 FROM sqlite_master WHERE name = 'idx_video_history_user_time'").fetchone()
