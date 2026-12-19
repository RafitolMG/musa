"""Videos that aren't music stay out of the library, and so out of the shared
catalog."""
import os
import time
import uuid

import pytest
from fastapi import HTTPException

from src import config, db
from src import ytDownloaderFunctions as ytf
from src.api import routes
from src.auth import CurrentUser


def _user() -> CurrentUser:
    uid = f"u-vid-{uuid.uuid4().hex[:8]}"
    return CurrentUser(f"s-{uid}", uid, uid, "USER")


def _vid() -> str:
    return uuid.uuid4().hex[:11]


def _download(fmt: str, vid: str, user: CurrentUser, **kw) -> str:
    body = routes.DownloadRequest(url=f"https://www.youtube.com/watch?v={vid}", format_code=fmt, **kw)
    return routes.start_download(body, user=user, _rl=user)["job_id"]


# What yt-dlp's extractor hands back with process=False (checked against
# YouTube): the legacy `artist` string isn't there, `artists` is.
GAMEPLAY = {
    "id": "TTrGxtm72bk", "title": "I 100%'d Spectrobes Origins, 17 Years Later.",
    "categories": ["Gaming"], "uploader": "Adrian", "channel": "Adrian", "duration": 3802,
}
SONG = {
    "id": "DsRzQCf4XQo", "title": "Linaje", "categories": ["Music"], "uploader": "YSY A",
    "channel": "YSY A", "artists": ["Ysy A"], "track": "Linaje",
    "album": "Antezana 247 (Deluxe Edition)", "release_year": 2018, "duration": 166,
}


class _RawYDL:
    """yt-dlp answering a metadata-only extraction with `info`."""

    def __init__(self, info, calls):
        self.info, self.calls = info, calls

    def __call__(self, params):
        return self

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def extract_info(self, url, download=True, process=True):
        self.calls.append({"download": download, "process": process})
        return dict(self.info)


@pytest.mark.parametrize("info, music", [
    (GAMEPLAY, False),
    (SONG, True),
    ({**GAMEPLAY, "categories": None, "artists": ["Someone"]}, True),
    ({**GAMEPLAY, "categories": [], "channel": "Someone - Topic"}, True),
])
def test_the_metadata_lookup_of_an_import_says_whether_it_is_music(monkeypatch, info, music):
    calls = []
    monkeypatch.setattr(ytf.yt_dlp, "YoutubeDL", _RawYDL(info, calls))
    got = ytf.get_single_video_info(f"https://www.youtube.com/watch?v={info['id']}")
    assert got["is_music"] is music
    assert calls == [{"download": False, "process": False}]


@pytest.fixture
def library(monkeypatch, tmp_path):
    """Library imports run inline, with yt-dlp faked: `info` is what the
    metadata lookup returns, `downloads` the urls actually downloaded."""
    state = {"info": {}, "downloads": []}
    monkeypatch.setattr(config, "LIBRARY_DIR", str(tmp_path))
    monkeypatch.setattr(routes, "_submit_job", lambda fn: fn())
    monkeypatch.setattr(routes, "_defer_sha256", lambda *a: None)
    monkeypatch.setattr(routes.ytmusic, "clean_artists", lambda vid: None)

    def info(url):
        vid = url.rsplit("=", 1)[1]
        return {"id": vid, "title": "Some title", "uploader": "Someone", "duration_sec": 200,
                "thumbnail": None, "webpage_url": url, **state["info"]}

    def download(url, codec, bitrate, dest, on_progress=None, apply_clean_artists=True):
        state["downloads"].append(url)
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "wb") as f:
            f.write(b"ID3")
        return {"title": "Some title", "artist": "Someone"}

    monkeypatch.setattr(ytf, "get_single_video_info", info)
    monkeypatch.setattr(ytf, "download_track_audio", download)
    state["dir"] = tmp_path
    return state


def test_a_library_import_of_a_video_that_isnt_music_fails_and_leaves_nothing(library):
    library["info"] = {"title": GAMEPLAY["title"], "is_music": False}
    vid = _vid()
    job_id = _download("mp3-320", vid, _user())

    row = db.get(job_id)
    assert row["status"] == db.ERROR
    assert row["error_message"] == routes.NOT_MUSIC_ERROR
    # The job still says what it was.
    assert row["title"] == GAMEPLAY["title"]
    _meta, end = routes._recent_end(job_id)
    assert end == {"type": "error", "message": routes.NOT_MUSIC_ERROR, "reason": "not_music"}
    assert library["downloads"] == []
    assert db.get_track(vid, "mp3", "320") is None
    assert os.listdir(library["dir"]) == []
    assert job_id not in routes._jobs


def test_music_is_still_imported(library):
    library["info"] = {"is_music": True}
    vid = _vid()
    job_id = _download("mp3-320", vid, _user())
    assert db.get(job_id)["status"] == db.DONE
    assert db.get_track(vid, "mp3", "320") is not None


@pytest.fixture
def keeps(library, monkeypatch):
    """Keep jobs queued until the test runs them."""
    queued = []
    monkeypatch.setattr(routes, "_submit_job", queued.append)
    routes._keep_cache.clear()
    routes._preview_cache.clear()
    library["queued"] = queued
    yield library
    routes._keep_cache.clear()
    routes._preview_cache.clear()


def test_a_kept_preview_that_isnt_music_ends_failed(keeps):
    keeps["info"] = {"is_music": False}
    vid, user = _vid(), _user()
    first = routes.keep_preview(vid, user=user)
    assert first["status"] == "pending"
    while keeps["queued"]:
        keeps["queued"].pop(0)()

    assert routes.preview_keep_state(vid, user=user) == {"status": "failed"}
    # Asked again, it isn't tried again.
    assert routes.keep_preview(vid, user=user) == {"status": "failed"}
    assert keeps["queued"] == []
    assert keeps["downloads"] == []
    assert db.get_track(vid, "mp3", "320") is None
    assert db.get(first["job_id"])["status"] == db.ERROR


def test_a_preview_already_known_not_to_be_music_is_refused_at_once(keeps):
    vid, song, user = _vid(), _vid(), _user()
    later = time.time() + 600
    routes._preview_cache[vid] = routes._Resolved([], None, later, is_music=False)
    routes._preview_cache[song] = routes._Resolved([], None, later, is_music=True)

    assert routes.keep_preview(vid, user=user) == {"status": "failed"}
    assert keeps["queued"] == []
    assert routes.keep_preview(song, user=user)["status"] == "pending"
    assert len(keeps["queued"]) == 1


def test_a_preview_resolution_remembers_whether_it_is_music(monkeypatch):
    routes._preview_cache.clear()
    monkeypatch.setattr(ytf, "get_audio_formats", lambda url: {
        "formats": [{"url": "https://gv/a", "ext": "m4a", "abr": 128, "acodec": "mp4a.40.2"}],
        "url": None, "ext": None, "duration": 3802, "is_music": False,
    })
    try:
        assert routes._resolve_formats("TTrGxtm72bk").is_music is False
        assert routes._preview_not_music("TTrGxtm72bk")
    finally:
        routes._preview_cache.clear()


def test_only_a_library_import_can_go_into_a_playlist():
    user = _user()
    for fmt, as_file in (("mp3-320", True), ("137", False)):
        with pytest.raises(HTTPException) as e:
            _download(fmt, _vid(), user, as_file=as_file, playlist_id="pl-mine")
        assert e.value.status_code == 400
