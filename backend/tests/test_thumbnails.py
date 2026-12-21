"""The frame a track keeps as its cover: downloads store the biggest one.
Nothing goes to the network."""
import os
import uuid

import pytest

from src import db
from src.api import routes
from src.auth import CurrentUser

HQ = "https://i.ytimg.com/vi/{}/hqdefault.jpg"
MAX = "https://i.ytimg.com/vi/{}/maxresdefault.jpg"
# As production has them: a playlist entry's copy and yt-dlp's pick.
CUT = "https://i.ytimg.com/vi/{}/hqdefault.jpg?sqp=-oaymwEcCNACELwBSFXyq4qpAw4IARUAAIhCGAFwAcABBg==&rs=AOn4CLBT"
WEBP = "https://i.ytimg.com/vi_webp/{}/maxresdefault.webp"


def vid() -> str:
    return uuid.uuid4().hex[:11]


def cover(v: str, codec: str = "mp3", bitrate: str = "320") -> str:
    return db.get_track(v, codec, bitrate)["thumbnail_url"]


def _user() -> CurrentUser:
    uid = f"user-{uuid.uuid4()}"
    return CurrentUser(session_id=f"s-{uid}", user_id=uid, username=uid, role="USER")


@pytest.fixture
def downloads(monkeypatch, tmp_path):
    """download_track_audio writes a file and answers with `meta`."""
    meta: dict = {}

    def download(url, codec, bitrate, dest, on_progress=None, apply_clean_artists=True):
        os.makedirs(os.path.dirname(dest), exist_ok=True)
        with open(dest, "wb") as f:
            f.write(b"ID3")
        return dict(meta)

    monkeypatch.setattr(routes.ytDownloaderFunctions, "download_track_audio", download)
    monkeypatch.setattr(routes.config, "LIBRARY_DIR", str(tmp_path))
    monkeypatch.setattr(routes, "_submit_job", lambda fn: fn())
    monkeypatch.setattr(routes, "_defer_sha256", lambda *a: None)
    monkeypatch.setattr(routes.ytmusic, "clean_artists", lambda v: None)
    return meta


def test_a_playlist_download_keeps_the_big_frame_not_the_entrys_copy(monkeypatch, downloads):
    v = vid()
    monkeypatch.setattr(routes.ytDownloaderFunctions, "get_playlist_tracks", lambda url: {
        "title": "List", "description": None, "owner": None, "count": 1, "thumbnail_url": None,
        "tracks": [{"id": v, "title": "T", "duration_sec": 200, "thumbnail": CUT.format(v)}]})
    downloads["thumbnail"] = WEBP.format(v)
    user = _user()
    body = routes.PlaylistDownloadRequest(url="https://www.youtube.com/playlist?list=PLabcdefghijklmnopqrstuvwxyz012345")
    job = routes.start_playlist_download(body, user=user, _rl=user)["job_id"]
    assert db.get(job)["status"] == db.DONE
    assert cover(v) == WEBP.format(v)


def test_a_tracklist_import_keeps_the_big_frame(monkeypatch, downloads):
    from src import spotify
    from src.spotify import WantedTrack, WishList

    found = iter([vid(), vid()])
    wl = WishList(name="Mix", tracks=[WantedTrack(artist="A", title="T", duration_sec=None),
                                      WantedTrack(artist="B", title="U", duration_sec=None)],
                  capped=False, source_url="https://open.spotify.com/playlist/abc")
    monkeypatch.setattr(spotify, "resolve", lambda source: wl)
    ids: list[str] = []

    def match(*a):
        ids.append(next(found))
        downloads["thumbnail"] = MAX.format(ids[-1]) if len(ids) == 1 else None
        return type("M", (), {"video_id": ids[-1], "duration": 1})()

    monkeypatch.setattr(routes.ytmusic, "search_match", match)
    user = _user()
    routes.start_tracklist_import(routes.TrackImportRequest(source=wl.source_url), user=user, _rl=user)
    # yt-dlp's pick when it has one; the plain frame by the id when it hasn't.
    assert cover(ids[0]) == MAX.format(ids[0]) and cover(ids[1]) == HQ.format(ids[1])
