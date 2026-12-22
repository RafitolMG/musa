"""Importing a playlist the server's own YouTube account can't see: a linked
user's private playlists and their liked videos are listed with their own
account (docs/YOUTUBE-ACCOUNT.md); the tracks still download as always.
HomeAuth and Google are the fakes of test_youtube_account, yt-dlp's listing
and the downloads are faked here; nothing goes to the network."""
# The fixtures come from test_youtube_account, and the tests name them.
# ruff: noqa: F811
import os

import pytest

from src import config, db
from src import youtube_account as ya
from src.api import routes
from tests.test_youtube_account import g, link, rows, user  # noqa: F401

PRIVATE = "PLprivate0000000000000000000000001"
PUBLIC = "PLpublic00000000000000000000000001"


def url(list_id: str) -> str:
    return f"https://www.youtube.com/playlist?list={list_id}"


@pytest.fixture
def ytdlp(monkeypatch, tmp_path):
    """yt-dlp as the server's account sees things: `public` is what it can
    list; anything else is private to it. `listed` and `downloads` record the
    calls."""
    state = {"public": {}, "listed": [], "downloads": []}

    def tracks(u):
        state["listed"].append(u)
        lid = ya.list_id_of(u)
        if lid not in state["public"]:
            raise RuntimeError(f"ERROR: [youtube:tab] {lid}: This playlist is private")
        ids = state["public"][lid]
        return {"title": "Public one", "description": None, "owner": "Someone", "count": len(ids),
                "thumbnail_url": None, "tracks": [{"id": v, "title": v, "duration_sec": 200} for v in ids]}

    def download(u, codec, bitrate, dest, on_progress=None, apply_clean_artists=True):
        state["downloads"].append(u)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "wb") as f:
            f.write(b"ID3")
        return {"title": None, "artist": None}

    monkeypatch.setattr(routes.ytDownloaderFunctions, "get_playlist_tracks", tracks)
    monkeypatch.setattr(routes.ytDownloaderFunctions, "download_track_audio", download)
    monkeypatch.setattr(config, "LIBRARY_DIR", str(tmp_path))
    monkeypatch.setattr(routes, "_submit_job", lambda fn: fn())
    monkeypatch.setattr(routes, "_defer_sha256", lambda *a: None)
    monkeypatch.setattr(routes.ytmusic, "clean_artists", lambda vid: None)
    return state


def linked(user, g, account: str):
    g.account = account
    u = user()
    link(u, g)
    return u


def preview(u, list_id: str):
    return u["c"].post("/api/resolutions", json={"url": url(list_id)})


def import_(u, list_id: str, **body) -> dict:
    r = u["c"].post("/api/download-playlist", json={"url": url(list_id), **body})
    assert r.status_code == 200, r.text
    return db.get(r.json()["job_id"])


def end_of(job: dict) -> dict | None:
    """The job's last event, as a socket that comes late gets it."""
    return routes._recent_end(job["id"])[1]


def api_calls(g, resource: str) -> int:
    return sum(1 for res, _ in g.bearers if res == resource)


def test_a_linked_users_private_playlist_is_listed_with_their_account(user, g, ytdlp):
    g.playlists[PRIVATE] = {"owner": "ana", "privacy": "private", "title": "Solo mía", "items": [
        ("priv0000001", "Primera", "Artista - Topic"),
        ("priv0000002", "Segunda", "Otro canal"),
        ("priv0000003", "Deleted video", None),
    ]}
    g.durations["priv0000002"] = "PT1H2M3S"
    u = linked(user, g, "ana")
    r = preview(u, PRIVATE)
    assert r.status_code == 200, r.text
    info = r.json()
    assert (info["is_playlist"], info["title"], info["owner"], info["count"]) == (True, "Solo mía", "Ana", 2)
    assert info["tracks"][0] == {
        "id": "priv0000001", "title": "Primera", "uploader": "Artista", "artists": [], "album": None,
        "album_artist": None, "release_year": None, "url": "https://www.youtube.com/watch?v=priv0000001",
        "duration_sec": 180, "thumbnail": "https://i.ytimg.com/vi/priv0000001/hqdefault.jpg",
    }
    assert info["tracks"][1]["duration_sec"] == 3723
    assert ytdlp["listed"] == []

    job = import_(u, PRIVATE)
    assert job["status"] == db.DONE and job["playlist_title"] == "Solo mía"
    # Only the listing changed: the tracks download as always.
    assert ytdlp["downloads"] == ["https://www.youtube.com/watch?v=priv0000001",
                                  "https://www.youtube.com/watch?v=priv0000002"]
    assert ytdlp["listed"] == []
    mine = [p for p in db.list_playlists(u["uid"], owner_id=u["uid"]) if p["source_url"] == url(PRIVATE)]
    assert [t["video_id"] for t in db.list_playlist_tracks(mine[0]["id"])] == ["priv0000001", "priv0000002"]
    assert db.get_track("priv0000002", "mp3", "320")["duration_sec"] == 3723


def test_public_and_unlisted_playlists_mixes_and_unlinked_users_keep_ytdlp(user, g, ytdlp):
    g.playlists[PUBLIC] = {"owner": "bea", "privacy": "public", "title": "Pública", "items": []}
    g.playlists["PLunlisted000000000000000000000001"] = {"owner": "bea", "privacy": "unlisted", "title": "Oculta",
                                                         "items": []}
    for lid in (PUBLIC, "PLunlisted000000000000000000000001", "RDmix0000001", "OLAK5uy_album"):
        ytdlp["public"][lid] = ["pub00000001"]
    u = linked(user, g, "ana")
    for lid in (PUBLIC, "PLunlisted000000000000000000000001", "RDmix0000001", "OLAK5uy_album"):
        r = preview(u, lid)
        assert r.status_code == 200 and r.json()["title"] == "Public one", lid
    assert len(ytdlp["listed"]) == 4
    # One look at the playlist each, for the two that aren't a mix or an album.
    assert api_calls(g, "playlists") == 2 and api_calls(g, "playlistItems") == 0
    assert import_(u, PUBLIC)["status"] == db.DONE

    g.bearers.clear()
    plain = user()
    assert preview(plain, PUBLIC).status_code == 200
    assert import_(plain, PUBLIC)["status"] == db.DONE
    assert g.bearers == []


def test_google_trouble_falls_back_to_ytdlp(user, g, ytdlp):
    ytdlp["public"][PUBLIC] = ["pub00000001"]
    u = linked(user, g, "ana")
    g.api_status = 503
    r = preview(u, PUBLIC)
    assert r.status_code == 200 and r.json()["title"] == "Public one"


def test_someone_elses_private_playlist_says_so(user, g, ytdlp):
    g.playlists[PRIVATE] = {"owner": "bea", "privacy": "private", "title": "De Bea", "items": [
        ("priv0000001", "Primera", "Canal")]}
    u = linked(user, g, "ana")
    r = preview(u, PRIVATE)
    assert r.status_code == 400 and r.json() == {"detail": ya.NOT_YOURS, "reason": "private_not_yours"}
    job = import_(u, PRIVATE)
    assert job["status"] == db.ERROR and job["error_message"] == ya.NOT_YOURS
    assert end_of(job) == {"type": "error", "message": ya.NOT_YOURS, "reason": "private_not_yours"}
    job = import_(u, PRIVATE, as_file=True)
    assert end_of(job) == {"type": "error", "message": ya.NOT_YOURS, "reason": "private_not_yours"}
    assert ytdlp["downloads"] == []
    # Seen as private by the account, but Google refuses its items: the same.
    g.playlists[PRIVATE]["owner"] = "ana"
    g.items_status = 403
    r = preview(u, PRIVATE)
    assert r.status_code == 400 and r.json()["detail"] == ya.NOT_YOURS
    # Without a linked account, the way to read it is to link one.
    r = preview(user(), PRIVATE)
    assert r.status_code == 400 and r.json() == {"detail": ya.LINK_TO_IMPORT, "reason": "link_to_import"}
    assert end_of(import_(user(), PRIVATE))["reason"] == "link_to_import"


def test_any_other_failure_has_no_reason(user, g, ytdlp, monkeypatch):
    def broken(u):
        raise RuntimeError("ERROR: [youtube:tab] HTTP Error 500")

    monkeypatch.setattr(routes.ytDownloaderFunctions, "get_playlist_tracks", broken)
    r = preview(user(), PUBLIC)
    assert r.status_code == 400 and r.json() == {"detail": "ERROR: [youtube:tab] HTTP Error 500"}
    assert end_of(import_(user(), PUBLIC)) == {"type": "error", "message": "ERROR: [youtube:tab] HTTP Error 500"}


def test_liked_videos_come_from_the_users_account(user, g, ytdlp):
    g.liked_items["ana"] = [("like0000001", "Me gusta", "Canal A"), ("like0000002", "También", "Canal B")]
    u = linked(user, g, "ana")
    r = preview(u, "LL")
    assert r.status_code == 200, r.text
    info = r.json()
    assert (info["title"], info["owner"], info["count"]) == ("Liked videos", "Rafa", 2)
    job = import_(u, "LL")
    assert job["status"] == db.DONE
    assert ytdlp["listed"] == []
    assert ytdlp["downloads"] == ["https://www.youtube.com/watch?v=like0000001",
                                  "https://www.youtube.com/watch?v=like0000002"]


def test_liked_videos_through_the_rating_when_ll_doesnt_answer(user, g, ytdlp):
    from tests.test_youtube_account import like_item

    u = linked(user, g, "ana")
    g.ll_status = 404
    g.likes = [like_item("like0000003", 1)]
    r = preview(u, "LL")
    assert r.status_code == 200, r.text
    assert [t["id"] for t in r.json()["tracks"]] == ["like0000003"]
    assert r.json()["tracks"][0]["duration_sec"] == 605


def test_liked_videos_need_a_linked_account(user, g, ytdlp, monkeypatch):
    plain = user()
    for r in (preview(plain, "LL"), plain["c"].post("/api/download-playlist", json={"url": url("LL")})):
        assert r.status_code == 400 and r.json() == {
            "detail": "link your YouTube account in Settings to import your liked videos", "reason": "link_for_likes"}
    assert ytdlp["listed"] == []
    # Liked Music and Watch later, and anything with the feature off: as before.
    server_list = {"detail": "that list belongs to the account signed in on the server; share a playlist link instead",
                   "reason": "account_list"}
    for lid in ("LM", "WL"):
        r = preview(plain, lid)
        assert r.status_code == 400 and r.json() == server_list
    r = plain["c"].post("/api/download-playlist", json={"url": url("WL")})
    assert r.status_code == 400 and r.json() == server_list
    g.ha.app["googleAvailable"] = False
    ya._app_cache.clear()
    assert preview(plain, "LL").json() == server_list


def test_a_revoked_account_says_to_connect_again(user, g, ytdlp):
    u = linked(user, g, "ana")
    g.kill()
    ya._access.pop(u["uid"])
    r = preview(u, "LL")
    assert r.status_code == 400 and r.json() == {"detail": ya.RELINK, "reason": "relink"}
    assert rows("youtube_links", u["uid"])[0]["state"] == "revoked"
    # Revoked, it can no longer get past the check either.
    assert preview(u, "LL").json()["reason"] == "link_for_likes"


def test_a_revoked_account_fails_the_import_with_its_reason(user, g, ytdlp):
    u = linked(user, g, "ana")
    g.kill()
    ya._access.pop(u["uid"])
    job = import_(u, "LL")
    assert job["status"] == db.ERROR and job["error_message"] == ya.RELINK
    assert end_of(job) == {"type": "error", "message": ya.RELINK, "reason": "relink"}


def test_google_not_answering_for_the_likes_says_to_try_later(user, g, ytdlp):
    u = linked(user, g, "ana")
    g.api_status = 503
    r = preview(u, "LL")
    assert r.status_code == 400 and r.json() == {"detail": ya.GOOGLE_DOWN, "reason": "google_down"}
    job = import_(u, "LL")
    assert job["error_message"] == ya.GOOGLE_DOWN
    assert end_of(job) == {"type": "error", "message": ya.GOOGLE_DOWN, "reason": "google_down"}


def test_one_users_token_is_never_used_for_another(user, g, ytdlp):
    g.playlists[PRIVATE] = {"owner": "ana", "privacy": "private", "title": "De Ana",
                            "items": [("priv0000001", "Primera", "Canal")]}
    g.playlists["PLprivate0000000000000000000000002"] = {
        "owner": "bea", "privacy": "private", "title": "De Bea", "items": [("priv0000002", "Segunda", "Canal")]}
    g.liked_items = {"ana": [("like0000001", "De Ana", "Canal")], "bea": [("like0000002", "De Bea", "Canal")]}
    ana = linked(user, g, "ana")
    bea = linked(user, g, "bea")
    assert preview(ana, PRIVATE).status_code == 200  # ana's token is warm in memory
    g.bearers.clear()

    assert preview(bea, "PLprivate0000000000000000000000002").json()["title"] == "De Bea"
    assert [t["id"] for t in preview(bea, "LL").json()["tracks"]] == ["like0000002"]
    assert preview(bea, PRIVATE).json()["detail"] == ya.NOT_YOURS
    assert import_(bea, "LL")["status"] == db.DONE
    assert g.bearers and {who for _, who in g.bearers} == {"bea"}

    # Someone with no account of their own reads nothing through anyone's.
    g.bearers.clear()
    carl = user()
    assert preview(carl, PRIVATE).json()["detail"] == ya.LINK_TO_IMPORT
    assert import_(carl, PRIVATE)["status"] == db.ERROR
    assert g.bearers == []
