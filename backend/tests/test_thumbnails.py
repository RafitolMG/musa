"""The frame a track keeps as its cover: downloads store the biggest one, and
the repair moves the rows that stored a small one. Nothing goes to the network:
the frames that exist are a set here."""
import os
import uuid

import httpx
import pytest

from src import db, thumbnails
from src.api import routes
from src.auth import CurrentUser

HQ = "https://i.ytimg.com/vi/{}/hqdefault.jpg"
SD = "https://i.ytimg.com/vi/{}/sddefault.jpg"
MAX = "https://i.ytimg.com/vi/{}/maxresdefault.jpg"
# As production has them: a playlist entry's copy, a version-stamped frame and yt-dlp's pick.
CUT = "https://i.ytimg.com/vi/{}/hqdefault.jpg?sqp=-oaymwEcCNACELwBSFXyq4qpAw4IARUAAIhCGAFwAcABBg==&rs=AOn4CLBT"
SD_V = "https://i.ytimg.com/vi/{}/sddefault.jpg?v=693c1029"
WEBP = "https://i.ytimg.com/vi_webp/{}/maxresdefault.webp"


def vid() -> str:
    return uuid.uuid4().hex[:11]


def test_which_frames_are_small_and_what_beats_them():
    v = "F9viEDm36uk"
    assert thumbnails.better_frames(HQ.format(v)) == [MAX.format(v), SD.format(v)]
    assert thumbnails.better_frames(CUT.format(v)) == [MAX.format(v), SD.format(v), HQ.format(v)]
    assert thumbnails.better_frames(SD_V.format(v)) == [MAX.format(v)]
    assert thumbnails.better_frames(f"https://i.ytimg.com/vi/{v}/mqdefault.jpg") == [
        MAX.format(v), SD.format(v), HQ.format(v)]
    for fine in (MAX.format(v), WEBP.format(v), f"https://i.ytimg.com/vi/{v}/hq720.jpg",
                 "https://lh3.googleusercontent.com/abc=w544-h544-l90-rj", "/api/playlist-covers/x.jpg", None):
        assert not thumbnails.is_low_res(fine), fine
        assert thumbnails.better_frames(fine) == []
    assert thumbnails.is_low_res(f"https://i.ytimg.com/vi/{v}/hq720.jpg?sqp=-oaymwEXCNAFEJQDSFryq4qpAwkIARUAAIhCGAE=")


@pytest.fixture
def catalog(monkeypatch):
    """Tracks registered for one test, and the repair seeing only those (the
    test database is shared)."""
    mine: set[str] = set()

    def add(url: str, video_id: str | None = None, codec: str = "mp3", bitrate: str = "320") -> str:
        v = video_id or vid()
        mine.add(v)
        db.register_track(video_id=v, codec=codec, bitrate=bitrate, title=v, artist="A", duration_sec=200,
                          thumbnail_url=url.format(v), source_url=f"https://www.youtube.com/watch?v={v}",
                          file_path=f"/nowhere/{v}.mp3", file_size=1, sha256=None)
        return v

    listed = db.list_track_covers
    monkeypatch.setattr(db, "list_track_covers", lambda: [r for r in listed() if r["video_id"] in mine])
    return add


class Frames:
    """i.ytimg.com as a set of the frames that exist; `refuse_at` answers 429
    from that request on."""

    def __init__(self, *exist: str, refuse_at: int | None = None):
        self.exist, self.asked, self.refuse_at = set(exist), [], refuse_at

    def __call__(self, url: str) -> bool:
        self.asked.append(url)
        if self.refuse_at is not None and len(self.asked) >= self.refuse_at:
            raise thumbnails.ProbeRefused(f"HTTP 429 on {url}")
        return url in self.exist


def cover(v: str, codec: str = "mp3", bitrate: str = "320") -> str:
    return db.get_track(v, codec, bitrate)["thumbnail_url"]


def run(probe, **kw):
    return thumbnails.repair(probe=probe, sleep=lambda s: None, **kw)


def test_each_small_frame_moves_to_the_biggest_one_its_video_has(catalog):
    hq, cut, sd_only, gone = catalog(HQ), catalog(CUT), catalog(HQ), catalog(CUT)
    good, webp = catalog(MAX), catalog(WEBP)
    frames = Frames(MAX.format(hq), MAX.format(cut), SD.format(sd_only), HQ.format(sd_only))
    out = run(frames)
    assert cover(hq) == MAX.format(hq) and cover(cut) == MAX.format(cut)
    assert cover(sd_only) == SD.format(sd_only)
    # A video that's gone has no frame at all: it keeps what it had.
    assert cover(gone) == CUT.format(gone)
    assert cover(good) == MAX.format(good) and cover(webp) == WEBP.format(webp)
    assert not any(good in u or webp in u for u in frames.asked)
    assert out["upgraded"] == {"maxresdefault": 2, "sddefault": 1}
    assert (out["nothing_better"], out["rows_updated"], out["requests"], out["stopped"]) == (1, 3, 7, None)


def test_a_cut_down_copy_falls_back_to_the_plain_frame():
    v = vid()
    probe = Frames(HQ.format(v))
    assert [u for u in thumbnails.better_frames(CUT.format(v)) if probe(u)] == [HQ.format(v)]


def test_the_dry_run_counts_without_asking_or_writing(catalog):
    a, b = catalog(HQ), catalog(CUT)
    catalog(MAX)
    frames = Frames()
    out = run(frames, dry_run=True)
    assert frames.asked == [] and cover(a) == HQ.format(a) and cover(b) == CUT.format(b)
    assert out == {"low_res_rows": 2, "videos": 2, "by_kind": {"hqdefault": 1, "hqdefault (cut down)": 1},
                   "to_ask": 2, "requests_at_most": 5, "seconds_at_least": 0}


def test_a_second_run_only_asks_about_what_had_nothing_better(catalog):
    fixed, gone = catalog(HQ), catalog(HQ)
    run(Frames(MAX.format(fixed)))
    again = Frames(MAX.format(fixed))
    out = run(again)
    assert again.asked == [MAX.format(gone), SD.format(gone)]
    assert out["rows_updated"] == 0 and cover(fixed) == MAX.format(fixed)


def test_a_429_stops_the_run_and_the_next_one_resumes(catalog):
    first, second, third = catalog(HQ), catalog(HQ), catalog(HQ)
    out = run(Frames(MAX.format(first), MAX.format(second), refuse_at=2))
    assert out["stopped"].startswith("HTTP 429") and out["rows_updated"] == 1
    assert cover(first) == MAX.format(first) and cover(second) == HQ.format(second)
    out = run(Frames(MAX.format(second), MAX.format(third)))
    assert out["stopped"] is None and out["rows_updated"] == 2
    assert cover(second) == MAX.format(second) and cover(third) == MAX.format(third)


def test_requests_are_paced_and_limited(catalog):
    for _ in range(5):
        catalog(HQ)
    now, slept = [0.0], []

    def sleep(s):
        slept.append(s)
        now[0] += s

    out = thumbnails.repair(probe=Frames(), rate=4, limit=3, sleep=sleep, clock=lambda: now[0])
    # Three videos with nothing better: two questions each, a quarter second apart.
    assert out["requests"] == 6 and len(slept) == 5 and all(s == pytest.approx(0.25) for s in slept)


def test_copies_of_one_video_are_asked_about_once(catalog):
    v = catalog(HQ)
    catalog(HQ, video_id=v, codec="opus", bitrate="160")
    frames = Frames(MAX.format(v))
    out = run(frames)
    assert frames.asked == [MAX.format(v)] and out["rows_updated"] == 2
    assert cover(v) == cover(v, "opus", "160") == MAX.format(v)


def test_a_cover_that_changed_meanwhile_is_left_alone(catalog):
    v = catalog(HQ)
    assert db.set_track_cover(v, CUT.format(v), MAX.format(v)) == 0
    assert cover(v) == HQ.format(v)


def test_the_http_probe_tells_missing_from_refused(monkeypatch):
    answers = {"/a": 200, "/b": 404, "/c": 429, "/d": 503}

    def handle(req: httpx.Request) -> httpx.Response:
        assert req.method == "HEAD"
        if req.url.path == "/e":
            raise httpx.ConnectError("down", request=req)
        return httpx.Response(answers[req.url.path])

    real = httpx.Client
    monkeypatch.setattr(httpx, "Client", lambda **kw: real(transport=httpx.MockTransport(handle), **kw))
    probe = thumbnails.http_probe()
    assert probe("https://i.ytimg.com/a") is True and probe("https://i.ytimg.com/b") is False
    for path in ("/c", "/d", "/e"):
        with pytest.raises(thumbnails.ProbeRefused):
            probe(f"https://i.ytimg.com{path}")


# ── Downloads store the full extraction's frame ──────────────────────────────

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
