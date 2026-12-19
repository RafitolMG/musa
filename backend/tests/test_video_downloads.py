"""Videos that aren't music stay out of the library (and so out of the shared
catalog), and the `video` preset downloads one MP4 to save as a file."""
import os
import shutil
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


# ── the `video` preset ────────────────────────────────────────────────────────

def test_the_video_preset_is_not_an_audio_preset():
    assert ytf.VIDEO_PRESET == "video"
    assert not ytf.is_audio_quality("video")


class _MergingYDL:
    """yt-dlp downloading `bestvideo+bestaudio` and merging into an MP4, or a
    single file it then remuxes: either way the file ends up as .mp4 while the
    info's own `ext` may still name the source container."""

    seen: list[dict] = []

    def __init__(self, params):
        self.params = params
        _MergingYDL.seen.append(params)

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def _out(self):
        return os.path.dirname(self.params["outtmpl"])

    def prepare_filename(self, info):
        return os.path.join(self._out(), f"A_Video.{info['ext']}")

    def extract_info(self, url, download=True):
        path = os.path.join(self._out(), "A_Video.mp4")
        with open(path, "wb") as f:
            f.write(b"\0\0\0\x18ftypmp42")
        merged = "+" in self.params["format"]
        return {
            "id": "x", "title": "A Video", "duration": 10, "fps": 30,
            "ext": "mp4" if merged else "webm",
            "format_id": "137+140" if merged else "43",
            "vcodec": "avc1.640028", "acodec": "mp4a.40.2",
            "requested_downloads": [{"filepath": path, "ext": "mp4"}],
        }


@pytest.fixture
def ydl(monkeypatch):
    _MergingYDL.seen = []
    monkeypatch.setattr(ytf.yt_dlp, "YoutubeDL", _MergingYDL)
    monkeypatch.setattr(ytf, "_get_ffmpeg_path", lambda: "/usr/bin/ffmpeg")
    return _MergingYDL.seen


def test_the_video_preset_asks_for_h264_and_aac_up_to_1080p_merged_into_an_mp4(ydl, tmp_path):
    path, _ext, acodec, _frames = ytf.download_video("https://www.youtube.com/watch?v=x", "video", str(tmp_path))
    params = ydl[0]
    first = params["format"].split("/")[0]
    assert first == "bestvideo[vcodec^=avc1]+bestaudio[ext=m4a]"
    # Something is always there to fall back to.
    assert params["format"].endswith("/best")
    assert params["format_sort"] == ["res:1080"]
    assert params["merge_output_format"] == "mp4"
    assert params["ffmpeg_location"] == "/usr/bin/ffmpeg"
    assert path == str(tmp_path / "A_Video.mp4")
    assert acodec != "none"


def test_without_ffmpeg_the_preset_takes_a_file_that_has_both_streams(ydl, tmp_path, monkeypatch):
    monkeypatch.setattr(ytf, "_get_ffmpeg_path", lambda: None)
    ytf.download_video("https://www.youtube.com/watch?v=x", "video", str(tmp_path))
    assert "+" not in ydl[0]["format"]
    assert "merge_output_format" not in ydl[0]


def test_a_format_id_is_passed_through_as_before(ydl, tmp_path):
    ytf.download_video("https://www.youtube.com/watch?v=x", "137", str(tmp_path))
    assert ydl[0]["format"] == "137"
    assert "merge_output_format" not in ydl[0] and "format_sort" not in ydl[0]


@pytest.mark.parametrize("as_file", [True, False])
def test_the_video_preset_is_served_as_one_mp4_file(ydl, monkeypatch, as_file):
    monkeypatch.setattr(routes, "_submit_job", lambda fn: fn())
    monkeypatch.setattr(ytf, "get_basic_info", lambda url: {
        "title": "A Video", "uploader": "Someone", "duration_sec": 10, "thumbnail_url": None,
    })
    monkeypatch.setattr(ytf, "get_video_codec", lambda path: "h264")

    def unexpected(*a, **k):
        raise AssertionError("yt-dlp already merged the audio in")

    monkeypatch.setattr(ytf, "download_audio", unexpected)
    monkeypatch.setattr(ytf, "merge_audio_video", unexpected)
    monkeypatch.setattr(ytf, "transcode_video_to_h264", unexpected)

    vid = _vid()
    job_id = _download("video", vid, _user(), as_file=as_file)
    try:
        row = db.get(job_id)
        assert row["status"] == db.DONE
        path = routes._jobs[job_id]["file_path"]
        assert path.endswith("/A_Video.mp4") and os.path.isfile(path)
        _meta, end = routes._recent_end(job_id)
        assert end["type"] == "done" and end["filename"] == "A_Video.mp4"
        assert db.get_track(vid, "mp3", "320") is None
    finally:
        runtime = routes._jobs.pop(job_id, None)
        if runtime and runtime.get("tmp_dir"):
            shutil.rmtree(runtime["tmp_dir"], ignore_errors=True)


def test_only_a_library_import_can_go_into_a_playlist():
    user = _user()
    for fmt, as_file in (("video", True), ("video", False), ("mp3-320", True), ("137", False)):
        with pytest.raises(HTTPException) as e:
            _download(fmt, _vid(), user, as_file=as_file, playlist_id="pl-mine")
        assert e.value.status_code == 400
