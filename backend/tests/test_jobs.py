"""The user-facing job list and what retry leaves behind."""
import uuid

from src import db
from src.api import routes
from src.auth import CurrentUser


def _user(uid: str, role: str = "USER") -> CurrentUser:
    return CurrentUser(session_id=f"s-{uid}", user_id=uid, username=uid, role=role)


def _job(owner: str, **over) -> str:
    jid = f"job-{uuid.uuid4()}"
    db.create_job(job_id=jid, url="https://www.youtube.com/watch?v=abc", format_code="mp3-320", owner_id=owner)
    if over:
        sets = ", ".join(f"{k}=?" for k in over)
        with db._write() as c:
            c.execute(f"UPDATE jobs SET {sets} WHERE id=?", (*over.values(), jid))
    return jid


def test_the_job_list_only_holds_your_own_jobs_even_for_an_admin():
    admin = f"admin-{uuid.uuid4()}"
    other = f"user-{uuid.uuid4()}"
    mine = _job(admin)
    theirs = _job(other)

    ids = {j["id"] for j in routes.list_jobs(user=_user(admin, role=db.ROLE_ADMIN))["jobs"]}
    assert mine in ids
    assert theirs not in ids

    ids = {j["id"] for j in routes.list_jobs(user=_user(other))["jobs"]}
    assert ids == {theirs}


def test_a_finished_file_waiting_to_be_fetched_is_listed_with_its_name(tmp_path):
    owner = f"user-{uuid.uuid4()}"
    waiting = _job(owner, status=db.DONE, as_file=1)
    fetched = _job(owner, status=db.DONE, as_file=1)
    library = _job(owner, status=db.DONE)
    path = tmp_path / "Song.mp3"
    path.write_bytes(b"x")
    routes._jobs[waiting] = {"queue": None, "file_path": str(path), "tmp_dir": str(tmp_path)}
    try:
        jobs = {j["id"]: j for j in routes.list_jobs(user=_user(owner))["jobs"]}
    finally:
        routes._jobs.pop(waiting, None)

    assert jobs[waiting]["file_name"] == "Song.mp3"
    assert jobs[fetched]["file_name"] is None
    assert jobs[library]["file_name"] is None


def _stub_starters(monkeypatch, calls):
    for name in ("start_download", "start_playlist_download", "start_tracklist_import"):
        def record(body, user, _name=name):
            calls.append((_name, body, user))
            return {"job_id": f"new-{len(calls)}"}
        monkeypatch.setattr(routes, name, record)


def _playlist(owner: str) -> str:
    pid = f"pl-{uuid.uuid4()}"
    db.create_playlist(playlist_id=pid, owner_id=owner, name="Mine", description=None, visibility="private")
    return pid


def test_a_retried_job_is_marked_and_cannot_be_retried_again(monkeypatch):
    import pytest
    from fastapi import HTTPException

    owner = f"user-{uuid.uuid4()}"
    jid = _job(owner, status=db.ERROR)
    calls = []
    _stub_starters(monkeypatch, calls)
    user = _user(owner)

    assert routes.retry_job(jid, user=user, _rl=user) == {"job_id": "new-1"}
    assert db.get(jid)["retried_as"] == "new-1"
    with pytest.raises(HTTPException) as exc:
        routes.retry_job(jid, user=user, _rl=user)
    assert exc.value.status_code == 409
    assert len(calls) == 1


def test_an_admin_retrying_someone_elses_job_runs_it_as_its_owner(monkeypatch):
    owner = f"user-{uuid.uuid4()}"
    db.create_session(session_id=f"s-{owner}", user_id=owner, username="marta", role=db.ROLE_USER,
                      access_token="t", refresh_cookie=None, access_expires_at="2999-01-01T00:00:00+00:00")
    pid = _playlist(owner)
    jid = _job(owner, status=db.ERROR, playlist_id=pid)
    calls = []
    _stub_starters(monkeypatch, calls)
    admin = _user(f"admin-{uuid.uuid4()}", role=db.ROLE_ADMIN)

    routes.retry_job(jid, user=admin, _rl=admin)
    _, body, ran_as = calls[0]
    assert (ran_as.user_id, ran_as.username, ran_as.role) == (owner, "marta", db.ROLE_USER)
    # Into the owner's playlist, and the failed row is spent.
    assert body.playlist_id == pid
    assert db.get(jid)["retried_as"] == "new-1"


def test_a_user_cannot_retry_someone_elses_job(monkeypatch):
    import pytest
    from fastapi import HTTPException

    jid = _job(f"user-{uuid.uuid4()}", status=db.ERROR)
    calls = []
    _stub_starters(monkeypatch, calls)
    other = _user(f"user-{uuid.uuid4()}")
    with pytest.raises(HTTPException) as exc:
        routes.retry_job(jid, user=other, _rl=other)
    assert exc.value.status_code == 403
    assert calls == []


def test_an_admin_retry_lands_in_the_owners_library(monkeypatch):
    """The real download handler, with yt-dlp faked: the song is linked to the
    job's owner, and the new job is theirs."""
    owner = f"user-{uuid.uuid4()}"
    jid = _job(owner, status=db.ERROR)
    linked = []
    monkeypatch.setattr(routes, "_submit_job", lambda fn: fn())
    monkeypatch.setattr(routes.ytDownloaderFunctions, "get_single_video_info", lambda url: {"id": "abc", "title": "T", "is_music": True})
    monkeypatch.setattr(routes.db, "get_track", lambda *a: {"video_id": "abc", "file_path": __file__})
    monkeypatch.setattr(routes.db, "link_owner", lambda **k: linked.append(k["owner_id"]))
    admin = _user(f"admin-{uuid.uuid4()}", role=db.ROLE_ADMIN)

    new = routes.retry_job(jid, user=admin, _rl=admin)["job_id"]
    assert db.get(new)["owner_id"] == owner
    assert linked == [owner]


def test_a_retry_goes_into_the_same_playlist_while_it_exists(monkeypatch):
    owner = f"user-{uuid.uuid4()}"
    pid = _playlist(owner)
    download = _job(owner, status=db.ERROR, playlist_id=pid)
    gone = _job(owner, status=db.ERROR, playlist_id="pl-deleted")
    tracklist = _job(owner, status=db.ERROR, url=routes._TRACKLIST_IMPORT_URL, is_playlist=1,
                     import_source="Artist - Title", playlist_title="Gym", playlist_id=pid)
    calls = []
    _stub_starters(monkeypatch, calls)
    user = _user(owner)

    for jid in (download, gone, tracklist):
        routes.retry_job(jid, user=user, _rl=user)
    assert [c[1].playlist_id for c in calls] == [pid, None, pid]
    assert calls[2][0] == "start_tracklist_import" and calls[2][1].name == "Gym"


def test_a_tracklist_import_records_and_reuses_its_playlist(monkeypatch):
    from src import spotify
    from src.spotify import WantedTrack, WishList

    owner = f"user-{uuid.uuid4()}"
    user = _user(owner)
    link = "https://open.spotify.com/playlist/abc"
    wl = WishList(name="Mix", tracks=[WantedTrack(artist="A", title="T", duration_sec=None)], capped=False,
                  source_url=link)
    monkeypatch.setattr(spotify, "resolve", lambda source: wl)
    monkeypatch.setattr(routes.ytmusic, "search_match", lambda *a: type("M", (), {"video_id": "vid1", "duration": 1})())
    track = {"video_id": "vid1", "file_path": __file__}
    monkeypatch.setattr(routes.db, "get_track", lambda *a: track)
    monkeypatch.setattr(routes.db, "link_owner", lambda **k: None)
    monkeypatch.setattr(routes.db, "add_track_to_playlist", lambda *a: None)
    monkeypatch.setattr(routes, "_submit_job", lambda fn: fn())

    first = routes.start_tracklist_import(routes.TrackImportRequest(source=link), user=user, _rl=user)["job_id"]
    made = db.get(first)["playlist_id"]
    assert made and db.get_playlist(made)["source_url"] == link

    again = routes.start_tracklist_import(routes.TrackImportRequest(source=link), user=user, _rl=user)["job_id"]
    assert db.get(again)["playlist_id"] == made
    mine = [p for p in db.list_playlists(owner, owner_id=owner, limit=100) if p["source_url"] == link]
    assert len(mine) == 1


def test_two_retries_at_once_run_the_job_once(monkeypatch):
    import pytest
    from fastapi import HTTPException

    owner = f"user-{uuid.uuid4()}"
    jid = _job(owner, status=db.ERROR)
    user = _user(owner)
    second = []

    def start(body, user):
        # The other tap arrives while this one is still starting the job.
        with pytest.raises(HTTPException) as exc:
            routes.retry_job(jid, user=user, _rl=user)
        second.append(exc.value.status_code)
        return {"job_id": "new-1"}

    monkeypatch.setattr(routes, "start_download", start)
    assert routes.retry_job(jid, user=user, _rl=user) == {"job_id": "new-1"}
    assert second == [409]
    assert db.get(jid)["retried_as"] == "new-1"


def test_a_retry_that_fails_to_start_can_be_tried_again(monkeypatch):
    import pytest
    from fastapi import HTTPException

    owner = f"user-{uuid.uuid4()}"
    jid = _job(owner, status=db.ERROR)
    user = _user(owner)

    def refuse(body, user):
        raise HTTPException(status_code=429, detail="slow down")

    monkeypatch.setattr(routes, "start_download", refuse)
    with pytest.raises(HTTPException):
        routes.retry_job(jid, user=user, _rl=user)
    assert db.get(jid)["retried_as"] is None

    calls = []
    _stub_starters(monkeypatch, calls)
    assert routes.retry_job(jid, user=user, _rl=user) == {"job_id": "new-1"}


def test_deleting_the_retry_lets_the_job_be_retried_again(monkeypatch):
    owner = f"user-{uuid.uuid4()}"
    jid = _job(owner, status=db.ERROR)
    calls = []
    _stub_starters(monkeypatch, calls)
    user = _user(owner)
    retry = _job(owner, status=db.ERROR)
    monkeypatch.setattr(routes, "start_download", lambda body, user: {"job_id": retry})

    routes.retry_job(jid, user=user, _rl=user)
    assert db.get(jid)["retried_as"] == retry
    routes.delete_job(retry, user=user)
    assert db.get(jid)["retried_as"] is None
    monkeypatch.setattr(routes, "start_download", lambda body, user: {"job_id": "new-2"})
    assert routes.retry_job(jid, user=user, _rl=user) == {"job_id": "new-2"}


def test_a_song_on_its_way_to_a_playlist_deleted_meanwhile_still_lands(monkeypatch):
    owner = f"user-{uuid.uuid4()}"
    user = _user(owner)
    vid = "p9Track0001"
    db.register_track(
        video_id=vid, codec="mp3", bitrate="320", title="song", artist="a", album=None,
        duration_sec=200, thumbnail_url=None, source_url="u", file_path=__file__, file_size=1, sha256=None,
    )
    pid = f"pl-{uuid.uuid4().hex[:8]}"
    db.create_playlist(playlist_id=pid, owner_id=owner, name="Gone")
    monkeypatch.setattr(routes.ytDownloaderFunctions, "get_single_video_info",
                        lambda url: {"id": vid, "title": "song", "is_music": True})

    def run_after_delete(fn):
        # The list is deleted from another device while the job starts.
        db.delete_playlist(pid)
        fn()

    monkeypatch.setattr(routes, "_submit_job", run_after_delete)
    body = routes.DownloadRequest(url=f"https://www.youtube.com/watch?v={vid}", format_code="mp3-320", playlist_id=pid)
    jid = routes.start_download(body, user=user, _rl=user)["job_id"]
    assert db.get(jid)["status"] == db.DONE
    assert db.add_track_to_playlist(pid, vid, "mp3", "320") is False
    routes._jobs.pop(jid, None)
