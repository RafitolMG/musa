"""Keeping a preview: a song heard as a preview for as long as a play takes to
count lands in the catalog, downloaded once, and the plays and listens of
whoever heard it are logged when it does."""
import os
import time
import uuid
from types import SimpleNamespace

import pytest
from fastapi import HTTPException
from starlette.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from src import config, db, rate_limit
from src.api import routes
from src.api.routes import _ProgressHub
from src.auth import CurrentUser


def _user(uid: str | None = None) -> CurrentUser:
    uid = uid or f"u-keep-{uuid.uuid4().hex[:8]}"
    return CurrentUser(f"s-{uid}", uid, uid, "USER")


def _vid() -> str:
    return uuid.uuid4().hex[:11]


def _plays(vid: str) -> list[tuple]:
    return [tuple(r) for r in db._get_conn().execute(
        "SELECT user_id, codec, bitrate, played_at FROM plays WHERE video_id = ? ORDER BY rowid", (vid,),
    )]


def _listens(vid: str) -> list[tuple]:
    return [tuple(r) for r in db._get_conn().execute(
        "SELECT user_id, outcome, at FROM listen_events WHERE video_id = ? ORDER BY rowid", (vid,),
    )]


def _owners(vid: str) -> int:
    return db._get_conn().execute("SELECT COUNT(*) FROM track_owners WHERE video_id = ?", (vid,)).fetchone()[0]


def _listen(vid: str, user: CurrentUser, outcome: str = "skip") -> None:
    routes.track_listen(routes.ListenEvent(video_id=vid, listened_sec=25, duration_sec=200, outcome=outcome), user)


@pytest.fixture
def jobs(monkeypatch, tmp_path):
    """The downloads the endpoint queues, run when the test says, with yt-dlp
    faked. `fail` makes them fail."""
    queued: list = []
    state = {"fail": False}
    monkeypatch.setattr(config, "LIBRARY_DIR", str(tmp_path))
    monkeypatch.setattr(routes, "_submit_job", queued.append)
    monkeypatch.setattr(routes, "_defer_sha256", lambda *a: None)
    monkeypatch.setattr(routes.ytmusic, "clean_artists", lambda vid: None)
    monkeypatch.setattr(routes.ytDownloaderFunctions, "get_single_video_info", lambda url: {
        "id": url.rsplit("=", 1)[1], "title": "Kept", "uploader": "Someone",
        "duration_sec": 200, "thumbnail": None, "webpage_url": url, "is_music": True,
    })

    def download(url, codec, bitrate, dest, on_progress=None, apply_clean_artists=True):
        if state["fail"]:
            raise RuntimeError("Video unavailable")
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "wb") as f:
            f.write(b"ID3")
        return {"title": "Kept", "artist": "Someone"}

    monkeypatch.setattr(routes.ytDownloaderFunctions, "download_track_audio", download)

    def run():
        while queued:
            queued.pop(0)()

    before = set(routes._jobs)
    routes._keep_cache.clear()
    yield SimpleNamespace(queued=queued, state=state, run=run)
    routes._keep_cache.clear()
    for job_id in set(routes._jobs) - before:
        routes._jobs.pop(job_id, None)


def test_a_preview_is_downloaded_once_however_many_ask(jobs):
    a, b, c = _user(), _user(), _user()
    vid = _vid()
    first = routes.keep_preview(vid, user=a)
    second = routes.keep_preview(vid, user=b)
    assert first["status"] == second["status"] == "pending"
    assert first["job_id"] == second["job_id"]
    assert len(jobs.queued) == 1
    # Nobody's job, so it's in nobody's list; those who asked may follow it.
    assert db.get(first["job_id"])["owner_id"] is None
    assert routes.list_jobs(user=a)["jobs"] == []
    assert routes._keep_followed_by(first["job_id"], b.user_id)
    assert not routes._keep_followed_by(first["job_id"], c.user_id)
    assert routes.preview_keep_state(vid, user=c) == {"status": "pending", "job_id": first["job_id"]}

    jobs.run()
    state = routes.preview_keep_state(vid, user=a)
    assert state["status"] == "ready"
    assert (state["track"]["video_id"], state["track"]["codec"], state["track"]["bitrate"]) == (vid, "mp3", "320")
    assert sorted(p[0] for p in _plays(vid)) == sorted([a.user_id, b.user_id])
    # In the catalog, in nobody's library.
    assert _owners(vid) == 0

    # Asked once it's there, the play counts at once and nothing downloads.
    assert routes.keep_preview(vid, user=c)["status"] == "ready"
    assert jobs.queued == []
    assert [p[0] for p in _plays(vid)].count(c.user_id) == 1


def test_a_download_someone_has_running_is_waited_for_instead_of_starting_another(jobs):
    owner, u = _user(), _user()
    vid = _vid()
    mine = routes.start_download(
        routes.DownloadRequest(url=f"https://music.youtube.com/watch?v={vid}", format_code="mp3-320"),
        user=owner, _rl=owner,
    )["job_id"]
    assert routes.keep_preview(vid, user=u) == {"status": "pending", "job_id": mine}
    assert len(jobs.queued) == 1

    jobs.run()
    assert [p[0] for p in _plays(vid)] == [u.user_id]
    # Theirs, in their library.
    assert _owners(vid) == 1


def test_a_song_already_in_the_catalog_counts_the_play_at_once(jobs, tmp_path):
    vid = _vid()
    db.register_track(
        video_id=vid, codec="m4a", bitrate="0", title="There", artist="Someone", duration_sec=200,
        thumbnail_url=None, source_url=f"https://music.youtube.com/watch?v={vid}",
        file_path=str(tmp_path / "x.m4a"), file_size=3, sha256=None,
    )
    u = _user()
    r = routes.keep_preview(vid, user=u)
    assert r["status"] == "ready" and r["track"]["codec"] == "m4a"
    assert [(p[0], p[1]) for p in _plays(vid)] == [(u.user_id, "m4a")]
    assert jobs.queued == []


def test_what_was_heard_before_the_song_landed_is_logged_when_it_does(jobs, monkeypatch):
    u = _user()
    vid = _vid()
    monkeypatch.setattr(routes, "_utc_now", lambda: "2026-03-04T05:06:07+00:00")
    routes.keep_preview(vid, user=u)
    # Skipped before the download was over.
    _listen(vid, u, "skip")
    assert _listens(vid) == [] and _plays(vid) == []

    monkeypatch.setattr(routes, "_utc_now", lambda: "2026-03-04T05:09:00+00:00")
    jobs.run()
    # Dated when they happened, not when the song landed.
    assert _plays(vid) == [(u.user_id, "mp3", "320", "2026-03-04T05:06:07+00:00")]
    assert _listens(vid) == [(u.user_id, "skip", "2026-03-04T05:06:07+00:00")]

    # Once it's there, a listen goes straight in.
    _listen(vid, u, "complete")
    assert [x[1] for x in _listens(vid)] == ["skip", "complete"]


def test_a_failed_download_logs_nothing_and_is_not_tried_again_for_a_while(jobs):
    u = _user()
    vid = _vid()
    jobs.state["fail"] = True
    routes.keep_preview(vid, user=u)
    _listen(vid, u)
    jobs.run()
    assert _plays(vid) == [] and _listens(vid) == []

    assert routes.keep_preview(vid, user=_user()) == {"status": "failed"}
    assert routes.preview_keep_state(vid, user=u) == {"status": "failed"}
    assert jobs.queued == []

    routes._keep_cache[vid].failed_at = time.monotonic() - routes._KEEP_RETRY_AFTER_SEC - 1
    jobs.state["fail"] = False
    assert routes.keep_preview(vid, user=u)["status"] == "pending"
    assert len(jobs.queued) == 1


def test_a_cancelled_download_is_asked_for_again_by_the_next_play(jobs, monkeypatch):
    u = _user()
    vid = _vid()
    job_id = routes.keep_preview(vid, user=u)["job_id"]
    # Cancelled from the admin page: it stops at its first progress tick.
    routes._cancelled.add(job_id)
    monkeypatch.setattr(routes.ytDownloaderFunctions, "download_track_audio",
                        lambda url, codec, bitrate, dest, on_progress=None, **k: on_progress(1.0))
    jobs.run()
    assert db.get(job_id)["status"] == db.CANCELLED
    assert routes.preview_keep_state(vid, user=u) == {"status": "none"}
    assert routes.keep_preview(vid, user=u)["status"] == "pending"


def test_only_starting_a_download_spends_the_budget(jobs, monkeypatch):
    monkeypatch.setattr(routes, "_extraction_limiter", rate_limit.SlidingWindowLimiter(1, 60))
    u = _user()
    vid = _vid()
    assert routes.keep_preview(vid, user=u)["status"] == "pending"
    assert routes.keep_preview(vid, user=u)["status"] == "pending"
    with pytest.raises(HTTPException) as exc:
        routes.keep_preview(_vid(), user=u)
    assert exc.value.status_code == 429
    assert len(jobs.queued) == 1


def test_no_more_on_their_way_than_there_are_download_slots(jobs, monkeypatch):
    monkeypatch.setattr(config, "MAX_CONCURRENT_DOWNLOADS", 1)
    u = _user()
    assert routes.keep_preview(_vid(), user=u)["status"] == "pending"
    assert routes.keep_preview(_vid(), user=u) == {"status": "busy"}
    assert len(jobs.queued) == 1


def test_an_invalid_video_id_is_refused(jobs):
    with pytest.raises(HTTPException) as exc:
        routes.keep_preview("../etc", user=_user())
    assert exc.value.status_code == 400


def test_whoever_asked_can_follow_the_download_and_nobody_else(jobs, new_session):
    sid, uid = new_session()
    other, _ = new_session()
    vid = _vid()
    job_id = routes.keep_preview(vid, user=_user(uid))["job_id"]
    hub = routes._jobs[job_id]["queue"]
    # Not entered as a context: the app's startup sweeps ytdl_* temp dirs,
    # this test DB's among them.
    try:
        with pytest.raises(WebSocketDisconnect) as exc:
            with TestClient(routes.app, cookies={config.SESSION_COOKIE_NAME: other}).websocket_connect(
                f"/ws/progress/{job_id}"
            ) as ws:
                ws.receive_json()
        assert exc.value.code == 4403

        with TestClient(routes.app, cookies={config.SESSION_COOKIE_NAME: sid}).websocket_connect(
            f"/ws/progress/{job_id}"
        ) as ws:
            snapshot = ws.receive_json()
            # How it goes, and nothing else of a job that isn't theirs.
            assert snapshot["type"] == "snapshot"
            assert set(snapshot["job"]) == {"id", "status", "progress_pct"}
            for _ in range(200):
                if hub._subs:
                    break
                time.sleep(0.01)
            jobs.run()
            while ws.receive_json()["type"] != "done":
                pass
    finally:
        routes._jobs.pop(job_id, None)


def test_the_end_hook_runs_once_and_right_away_when_set_late():
    hub = _ProgressHub()
    seen: list = []
    hub.on_end(lambda e: seen.append(("hook", e["type"])))
    hub.put({"type": "progress", "value": 10})
    assert seen == []
    hub.put({"type": "done"})
    hub.put({"type": "done"})
    assert seen == [("hook", "done")]
    # Set once it's over, it runs right away.
    hub.on_end(lambda e: seen.append(("late", e["type"])))
    assert seen[-1] == ("late", "done")
