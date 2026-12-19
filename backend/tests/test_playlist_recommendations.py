"""Recommendations under a playlist, and adding a YouTube Music one to it."""
import asyncio

import pytest
from fastapi import HTTPException

from src import db
from src.api import routes
from src.auth import CurrentUser
from src.engine import recommend, related
from tests.test_engine import CATALOG, USER, _seed_catalog


def _user(uid=USER, role=db.ROLE_USER):
    return CurrentUser(session_id="s", user_id=uid, username=uid, role=role)


def _radio(monkeypatch, items):
    lists = {v: items for v, *_ in CATALOG}
    monkeypatch.setattr(related, "peek", lambda seed: None)
    monkeypatch.setattr(related, "related_many", lambda seeds, **_kw: {s: lists.get(s, []) for s in seeds})


def test_recommendations_are_like_the_playlist_and_not_in_it(monkeypatch):
    _seed_catalog()
    _radio(monkeypatch, [
        {"video_id": "recExt00001", "title": "Luna Nueva", "artist": "Luna Roja", "duration_sec": 200},
        {"video_id": "engB0000001", "title": "Asfalto", "artist": "Sol Negro"},
        {"video_id": "recOther001", "title": "Noche de Verano", "artist": "Luna Roja", "duration_sec": 200},
        {"video_id": "recTooLong1", "title": "Sesión", "artist": "Luna Roja", "duration_sec": 4000},
    ])
    playlist = ["engA0000001", "engA0000002"]
    out = recommend.for_playlist(USER, playlist, limit=6)
    vids = [o["video_id"] for o in out]

    assert not set(vids) & set(playlist)
    # another upload of a song already in the playlist is not a suggestion
    assert "recOther001" not in vids
    assert [o["video_id"] for o in out if o["source"] == "external"] == ["recExt00001"]
    catalog = [o for o in out if o["source"] == "catalog"]
    assert catalog and all(o["codec"] == "mp3" for o in catalog)
    assert len(out) <= 6


def test_what_fits_the_playlist_comes_first_wherever_it_lives(monkeypatch):
    _seed_catalog()
    _radio(monkeypatch, [
        {"video_id": "fitExt00001", "title": "Eclipse", "artist": "Marea Alta", "duration_sec": 200},
        {"video_id": "fitExt00002", "title": "Bajamar", "artist": "Faro", "duration_sec": 200},
        {"video_id": "engD0000002", "title": "Vals Lento", "artist": "Banda Lejana"},
        {"video_id": "fitExt00003", "title": "Resaca", "artist": "Puerto", "duration_sec": 200},
        *({"video_id": f"fitFill{i:04d}", "title": f"Relleno {i}", "artist": f"Banda {i}", "duration_sec": 200}
          for i in range(8)),
        {"video_id": "engC0000002", "title": "Párteme La Cara", "artist": "C. Tangana"},
    ])
    out = recommend.for_playlist(USER, ["engA0000001", "engA0000002"], limit=4)
    # not one of each: as the radio of the playlist ranks them, and a catalog
    # song far down it doesn't get in
    assert [o["video_id"] for o in out] == ["fitExt00001", "fitExt00002", "engD0000002", "fitExt00003"]


def test_each_refresh_brings_the_next_ones(monkeypatch):
    _seed_catalog()
    _radio(monkeypatch, [
        {"video_id": f"pgExt{i:06d}", "title": f"Canción {i}", "artist": f"Grupo {i}", "duration_sec": 200}
        for i in range(12)
    ])
    pages = [[o["video_id"] for o in recommend.for_playlist(USER, ["engA0000001"], limit=4, nonce=n)] for n in range(3)]
    assert all(len(p) == 4 for p in pages)
    assert len({v for p in pages for v in p}) == 12


def test_an_empty_playlist_has_no_recommendations():
    assert recommend.for_playlist(USER, []) == []


def _playlist(pid, owner):
    if db.get_playlist(pid) is None:
        db.create_playlist(playlist_id=pid, owner_id=owner, name=pid)


def test_only_the_owner_gets_recommendations():
    _playlist("pl-rec-theirs", "u-someone-else")
    with pytest.raises(HTTPException) as e:
        asyncio.run(routes.playlist_recommendations("pl-rec-theirs", user=_user(), _rl=_user()))
    assert e.value.status_code == 403


@pytest.mark.parametrize("body, status", [
    ({"playlist_id": "pl-rec-theirs"}, 403),
    ({"playlist_id": "pl-rec-missing"}, 404),
    ({"playlist_id": "pl-rec-mine", "as_file": True}, 400),
])
def test_a_download_only_goes_into_a_playlist_of_yours(body, status):
    _playlist("pl-rec-theirs", "u-someone-else")
    _playlist("pl-rec-mine", USER)
    req = routes.DownloadRequest(url="https://www.youtube.com/watch?v=recExt00001", format_code="mp3-320", **body)
    with pytest.raises(HTTPException) as e:
        routes.start_download(req, user=_user(), _rl=_user())
    assert e.value.status_code == status


def test_a_download_lands_in_the_playlist(monkeypatch, tmp_path):
    vid = "recInLib001"
    audio = tmp_path / "a.mp3"
    audio.write_bytes(b"x")
    db.register_track(
        video_id=vid, codec="mp3", bitrate="320", title="t", artist="a", duration_sec=200,
        thumbnail_url=None, source_url="u", file_path=str(audio), file_size=1, sha256=None,
    )
    _playlist("pl-rec-land", USER)
    monkeypatch.setattr(routes.ytDownloaderFunctions, "get_single_video_info", lambda url: {
        "id": vid, "title": "t", "uploader": "a", "thumbnail": None, "duration_sec": 200,
        "webpage_url": f"https://www.youtube.com/watch?v={vid}", "is_music": True,
    })
    monkeypatch.setattr(routes, "_submit_job", lambda target: target())
    req = routes.DownloadRequest(url=f"https://www.youtube.com/watch?v={vid}", format_code="mp3-320", playlist_id="pl-rec-land")
    routes.start_download(req, user=_user(), _rl=_user())
    assert [t["video_id"] for t in db.list_playlist_tracks("pl-rec-land")] == [vid]


def _queue(body):
    return asyncio.run(routes.queue_next(routes.QueueNextRequest(**body), user=_user(), _rl=_user()))


def test_a_queue_from_the_recommendations_goes_on_with_more_of_them(monkeypatch):
    _seed_catalog()
    _radio(monkeypatch, [
        {"video_id": "recExt00001", "title": "Luna Nueva", "artist": "Luna Roja", "duration_sec": 200},
        {"video_id": "recExt00002", "title": "Polvo", "artist": "Sol Negro", "duration_sec": 200},
    ])
    _playlist("pl-rec-queue", USER)
    for vid in ("engA0000001", "engA0000002"):
        db.add_track_to_playlist("pl-rec-queue", vid, "mp3", "320")
    res = _queue({"playlist_id": "pl-rec-queue", "exclude": ["recExt00001"], "count": 6})

    picked = {it["video_id"] for it in res["items"]} | {e["video_id"] for e in res["external"]}
    assert res["order"] and set(res["order"]) == picked
    # never a song of the playlist, nor one already offered
    assert not picked & {"engA0000001", "engA0000002", "recExt00001"}
    assert "recExt00002" in picked


def test_someone_elses_playlist_leaves_the_queue_to_the_radio(monkeypatch):
    _seed_catalog()
    _radio(monkeypatch, [])
    _playlist("pl-rec-theirs", "u-someone-else")
    res = _queue({"playlist_id": "pl-rec-theirs", "context": [{"video_id": "engA0000001"}], "count": 4})
    assert "order" not in res and res["items"]
