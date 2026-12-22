"""YouTube Music history sync: what gets queued, what never comes back, and the
admin endpoints around it."""
import pytest
from fastapi import HTTPException

from src import db, youtube_account, ytm_sync
from src.api import routes
from src.auth import CurrentUser

ATV, OMV, UGC = "MUSIC_VIDEO_TYPE_ATV", "MUSIC_VIDEO_TYPE_OMV", "MUSIC_VIDEO_TYPE_UGC"


def _h(vid, kind=ATV):
    return {"videoId": vid, "videoType": kind, "title": f"song {vid}"}


def _seen(job_status, attempts=1):
    return {"job_id": "j", "attempts": attempts, "job_status": job_status}


def test_plan_keeps_music_once_oldest_first_and_skips_owned():
    history = [_h("new2"), _h("vid", UGC), _h("owned"), _h("new1", OMV), _h("new1"), _h(None)]
    p = ytm_sync.plan(history, owned={"owned"}, seen={})
    assert p.download == ["new1", "new2"]
    assert p.already_owned == ["owned"]


def test_plan_never_brings_back_what_the_user_had():
    history = [_h("removed_after_dl"), _h("owned_then_removed"), _h("cancelled"), _h("job_gone"), _h("busy")]
    seen = {
        "removed_after_dl": _seen(db.DONE),
        "owned_then_removed": {"job_id": None, "attempts": 0, "job_status": None},
        "cancelled": _seen(db.CANCELLED),
        "job_gone": _seen(None),
        "busy": _seen(db.QUEUED),
    }
    p = ytm_sync.plan(history, owned=set(), seen=seen)
    assert p.download == [] and p.already_owned == []


def test_plan_retries_failed_downloads_a_few_times():
    history = [_h("err"), _h("interrupted"), _h("gave_up")]
    seen = {
        "err": _seen(db.ERROR, attempts=1),
        "interrupted": _seen(db.INTERRUPTED, attempts=2),
        "gave_up": _seen(db.ERROR, attempts=ytm_sync.MAX_ATTEMPTS),
    }
    assert ytm_sync.plan(history, owned=set(), seen=seen).download == ["interrupted", "err"]


@pytest.fixture
def sync_user(monkeypatch):
    uid = "u-ytm-sync"
    with db._write() as c:
        c.execute("DELETE FROM ytm_sync")
        c.execute("DELETE FROM ytm_sync_seen")
        c.execute("DELETE FROM track_owners WHERE owner_id = ?", (uid,))
    db.register_track(
        video_id="ytmOwned001", codec="mp3", bitrate="320", title="t", artist="a",
        duration_sec=200, thumbnail_url=None, source_url="u", file_path="/nonexistent",
        file_size=1, sha256=None,
    )
    db.link_owner(owner_id=uid, video_id="ytmOwned001", codec="mp3", bitrate="320")
    db.set_ytm_sync(user_id=uid, username="rafa", enabled=True)
    return uid


def test_run_queues_new_songs_once_and_counts_them(monkeypatch, sync_user):
    history = [_h("ytmNew00002"), _h("ytmOwned001"), _h("ytmNew00001")]
    monkeypatch.setattr(ytm_sync, "fetch_history", lambda: history)
    queued = []

    def enqueue(uid, username, vid):
        queued.append((uid, username, vid))
        db.create_job(job_id=f"job-{vid}", url=vid, format_code="mp3-320", owner_id=uid)
        return f"job-{vid}"

    state = ytm_sync.run(enqueue)
    assert queued == [(sync_user, "rafa", "ytmNew00001"), (sync_user, "rafa", "ytmNew00002")]
    assert (state["last_added"], state["total_added"], state["last_error"]) == (2, 2, None)
    assert set(db.ytm_sync_seen(sync_user)) == {"ytmNew00001", "ytmNew00002", "ytmOwned001"}

    state = ytm_sync.run(enqueue)
    assert len(queued) == 2
    assert (state["last_added"], state["total_added"]) == (0, 2)


def test_run_records_a_failed_fetch_without_losing_the_counters(monkeypatch, sync_user):
    monkeypatch.setattr(ytm_sync, "fetch_history", lambda: [_h("ytmNew00003")])
    ytm_sync.run(lambda uid, u, vid: "job-x")

    def boom():
        raise RuntimeError("Server returned HTTP 401: Unauthorized")

    monkeypatch.setattr(ytm_sync, "fetch_history", boom)
    state = ytm_sync.run(lambda *a: pytest.fail("nothing should be queued"))
    assert state["last_error"] == "Server returned HTTP 401: Unauthorized"
    assert (state["last_added"], state["total_added"]) == (0, 1)
    assert state["last_ok_at"] is not None


def test_client_refuses_cookies_without_an_account(monkeypatch, tmp_path):
    jar = tmp_path / "cookies.txt"
    jar.write_text("# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tPREF\tx\n")
    monkeypatch.setattr(ytm_sync.config, "YTM_SYNC_COOKIES_FILE", str(jar))
    with pytest.raises(ytm_sync.SyncError, match="not signed in"):
        ytm_sync._client()


def _admin(uid="u-ytm-admin"):
    return CurrentUser(session_id="s", user_id=uid, username=uid, role=db.ROLE_ADMIN)


def test_enabling_needs_cookies(monkeypatch):
    monkeypatch.setattr(ytm_sync, "available", lambda: False)
    with pytest.raises(HTTPException) as e:
        routes.update_ytm_sync(routes.YtmSyncUpdate(enabled=True), user=_admin())
    assert e.value.status_code == 409


def test_enabling_runs_a_first_pass_and_belongs_to_whoever_enabled_it(monkeypatch):
    monkeypatch.setattr(ytm_sync, "available", lambda: True)
    monkeypatch.setattr(ytm_sync, "fetch_history", lambda: [_h("ytmNew00009")])
    monkeypatch.setattr(routes, "_enqueue_ytm_play", lambda uid, u, vid: f"job-{uid}-{vid}")
    with db._write() as c:
        c.execute("DELETE FROM ytm_sync")

    view = routes.update_ytm_sync(routes.YtmSyncUpdate(enabled=True), user=_admin("a1"))
    assert view["enabled"] and view["last_added"] == 1 and view["last_run_at"]

    other = routes.get_ytm_sync(user=_admin("a2"))
    assert not other["enabled"] and other["total_added"] == 0
    with pytest.raises(HTTPException) as e:
        routes.run_ytm_sync(user=_admin("a2"))
    assert e.value.status_code == 409

    off = routes.update_ytm_sync(routes.YtmSyncUpdate(enabled=False), user=_admin("a1"))
    assert not off["enabled"] and off["total_added"] == 1


def test_sync_routes_are_admin_only():
    for path, method in (("/api/ytm-sync", "GET"), ("/api/ytm-sync", "PUT"), ("/api/ytm-sync/run", "POST")):
        route = next(r for r in routes.app.routes if getattr(r, "path", None) == path and method in r.methods)
        deps = [d.call for d in route.dependant.dependencies]
        assert routes.require_admin in deps, path


class _FakeClient:
    def get_library_playlists(self, limit=25):
        return [
            {"playlistId": "LM", "title": "Liked Music", "thumbnails": [{"url": "s"}, {"url": "big"}]},
            {"playlistId": "SE", "title": "Episodes for Later", "count": "1"},
            {"playlistId": "PLgym", "title": "Gym", "count": "1,204", "thumbnails": []},
            {"title": "no id"},
        ]


def test_library_playlists_leaves_out_podcasts(monkeypatch):
    monkeypatch.setattr(ytm_sync, "_client", lambda: _FakeClient())
    assert ytm_sync.library_playlists() == [
        {"id": "LM", "title": "Liked Music", "count": None, "thumbnail": "big"},
        {"id": "PLgym", "title": "Gym", "count": 1204, "thumbnail": None},
    ]


def test_account_playlists_need_cookies(monkeypatch):
    monkeypatch.setattr(ytm_sync, "available", lambda: False)
    with pytest.raises(HTTPException) as e:
        routes.ytm_playlists(user=_admin())
    assert e.value.status_code == 409


def test_account_playlists_point_at_the_copy_already_imported(monkeypatch):
    uid = "u-ytm-lists"
    db.create_playlist(
        playlist_id="pl-gym-copy", owner_id=uid, name="Gym",
        source_url="https://www.youtube.com/playlist?list=PLgym",
    )
    db.create_playlist(
        playlist_id="pl-someone-else", owner_id="u-other", name="Liked",
        source_url="https://music.youtube.com/playlist?list=LM",
    )
    monkeypatch.setattr(ytm_sync, "available", lambda: True)
    monkeypatch.setattr(ytm_sync, "_client", lambda: _FakeClient())
    got = {p["id"]: p for p in routes.ytm_playlists(user=_admin(uid))}
    assert got["PLgym"]["playlist_id"] == "pl-gym-copy"
    assert got["PLgym"]["url"] == "https://music.youtube.com/playlist?list=PLgym"
    assert got["LM"]["playlist_id"] is None


@pytest.mark.parametrize("url", [
    "https://music.youtube.com/playlist?list=LM",
    "https://www.youtube.com/playlist?list=LL",
    "https://www.youtube.com/playlist?list=WL",
])
def test_only_the_admin_reads_the_server_accounts_own_lists(url):
    member = CurrentUser(session_id="s", user_id="u-member", username="m", role=db.ROLE_USER)
    # A 400 with this reason, through the app's handler.
    with pytest.raises(youtube_account.PlaylistUnreadable) as e:
        routes.start_playlist_download(routes.PlaylistDownloadRequest(url=url), user=member, _rl=member)
    assert e.value.reason == "account_list"


def test_importing_the_same_playlist_again_adds_to_the_first_copy(monkeypatch, tmp_path):
    uid = "u-ytm-reimport"
    user = _admin(uid)
    audio = tmp_path / "a.mp3"
    audio.write_bytes(b"x")
    for vid in ("reimport001", "reimport002"):
        db.register_track(
            video_id=vid, codec="mp3", bitrate="320", title=vid, artist="a",
            duration_sec=200, thumbnail_url=None, source_url="u", file_path=str(audio),
            file_size=1, sha256=None,
        )
    listing = [["reimport001"], ["reimport001", "reimport002"]]

    def tracks(url):
        ids = listing.pop(0)
        return {"title": "Gym", "count": len(ids), "tracks": [{"id": v, "title": v} for v in ids]}

    monkeypatch.setattr(routes.ytDownloaderFunctions, "get_playlist_tracks", tracks)
    monkeypatch.setattr(routes, "_submit_job", lambda target: target())
    url = "https://music.youtube.com/playlist?list=PLreimport"
    routes.start_playlist_download(routes.PlaylistDownloadRequest(url=url, name="Mi gym"), user=user, _rl=user)
    routes.start_playlist_download(routes.PlaylistDownloadRequest(url=url), user=user, _rl=user)

    mine = [p for p in db.list_playlists(uid, owner_id=uid) if p["source_url"] == url]
    assert [p["name"] for p in mine] == ["Mi gym"]
    assert [t["video_id"] for t in db.list_playlist_tracks(mine[0]["id"])] == ["reimport001", "reimport002"]
