"""Preview resolution: one shared cache entry per video, waits instead of
duplicate resolutions, 403 fallthrough between formats, and warm-ups."""
import asyncio
import threading
import time
from types import SimpleNamespace

import pytest
from fastapi import HTTPException

from src import rate_limit
from src import ytDownloaderFunctions as ytf
from src.api import routes
from src.auth import CurrentUser

ADMIN = CurrentUser("s", "u-admin", "admin", "ADMIN")
USER = CurrentUser("s", "u-user", "user", "USER")


def _formats(vid: str, expire: int | None = None) -> dict:
    q = f"?expire={expire}" if expire else ""
    return {
        "formats": [
            {"url": f"https://gv/{vid}/opus50{q}", "ext": "webm", "abr": 50, "acodec": "opus"},
            {"url": f"https://gv/{vid}/aac128{q}", "ext": "m4a", "abr": 128, "acodec": "mp4a.40.2"},
            {"url": f"https://gv/{vid}/opus140{q}", "ext": "webm", "abr": 140, "acodec": "opus"},
        ],
        "url": f"https://gv/{vid}/top",
        "ext": "webm",
        "duration": 200,
    }


@pytest.fixture(autouse=True)
def clean():
    routes._preview_cache.clear()
    routes._preview_inflight.clear()
    routes._preview_served.clear()
    yield
    routes._preview_cache.clear()
    routes._preview_inflight.clear()
    routes._preview_served.clear()


@pytest.fixture
def resolver(monkeypatch):
    calls = []

    def fake(url):
        vid = url.rsplit("=", 1)[1]
        calls.append(vid)
        return _formats(vid)

    monkeypatch.setattr(ytf, "get_audio_formats", fake)
    return calls


def test_one_resolution_serves_every_client(resolver):
    res = routes._resolve_formats("aaaaaaaaaaa")
    assert routes._resolve_formats("aaaaaaaaaaa") is res
    assert routes._pick_preview(res, "m4a") == ("https://gv/aaaaaaaaaaa/aac128", "audio/mp4")
    assert routes._pick_preview(res, None)[0] == "https://gv/aaaaaaaaaaa/aac128"
    res.refused.add("https://gv/aaaaaaaaaaa/aac128")
    assert routes._pick_preview(res, None) == ("https://gv/aaaaaaaaaaa/opus140", "audio/webm")
    assert resolver == ["aaaaaaaaaaa"]


def test_requests_during_a_resolution_wait_for_it(monkeypatch):
    gate = threading.Event()
    calls = []

    def slow(url):
        calls.append(url)
        gate.wait(5)
        return _formats("bbbbbbbbbbb")

    monkeypatch.setattr(ytf, "get_audio_formats", slow)
    got = []
    threads = [threading.Thread(target=lambda: got.append(routes._resolve_formats("bbbbbbbbbbb"))) for _ in range(3)]
    for t in threads:
        t.start()
    time.sleep(0.1)
    gate.set()
    for t in threads:
        t.join(5)
    assert len(calls) == 1
    assert len(got) == 3 and got[0] is not None and all(r is got[0] for r in got)
    assert routes._preview_inflight == {}


def test_a_failed_resolution_is_not_cached(monkeypatch):
    def boom(url):
        raise RuntimeError("Sign in to confirm you're not a bot")

    monkeypatch.setattr(ytf, "get_audio_formats", boom)
    assert routes._resolve_formats("ccccccccccc") is None
    assert not routes._preview_pending("ccccccccccc")


def test_urls_are_kept_until_shortly_before_they_expire():
    in_6h = int(time.time()) + 6 * 3600
    assert routes._preview_ttl(_formats("x", expire=in_6h)["formats"]) == routes._PREVIEW_TTL_MAX
    in_2h = int(time.time()) + 2 * 3600
    assert abs(routes._preview_ttl(_formats("x", expire=in_2h)["formats"]) - (2 * 3600 - 600)) < 5
    assert routes._preview_ttl(_formats("x")["formats"]) == routes._PREVIEW_TTL


class _Upstream:
    def __init__(self, status):
        self.status_code = status
        self.headers = {"Content-Type": "audio/webm", "Content-Length": "10"}

    def iter_bytes(self, n):
        yield b"0123456789"

    def close(self):
        pass


def _preview(monkeypatch, refuse, range_="bytes=0-"):
    """Run the endpoint with YouTube refusing the URLs `refuse` says; returns
    (status, urls tried)."""
    tried = []

    def open_upstream(direct, range_header):
        tried.append(direct)
        return SimpleNamespace(close=lambda: None), _Upstream(403 if refuse(direct) else 206)

    monkeypatch.setattr(routes, "_open_preview_upstream", open_upstream)
    req = SimpleNamespace(headers={"range": range_})
    try:
        resp = asyncio.run(routes.preview_track("ddddddddddd", req, fmt=None, user=ADMIN))
    except HTTPException as e:
        return e.status_code, tried
    return resp.status_code, tried


def test_a_refused_format_gives_way_to_the_next_one(monkeypatch, resolver):
    status, tried = _preview(monkeypatch, lambda u: u.endswith("aac128"))
    assert status == 206
    assert tried == ["https://gv/ddddddddddd/aac128", "https://gv/ddddddddddd/opus140"]
    assert resolver == ["ddddddddddd"]


def test_everything_refused_resolves_once_more_then_gives_up(monkeypatch, resolver):
    status, tried = _preview(monkeypatch, lambda u: True)
    assert status == 502
    assert resolver == ["ddddddddddd", "ddddddddddd"]
    assert len(tried) == 2 * routes._PREVIEW_FORMAT_TRIES


def test_a_seek_stays_on_the_format_it_started_with(monkeypatch, resolver):
    # Started on opus140, the AAC one being refused.
    status, tried = _preview(monkeypatch, lambda u: u.endswith("aac128"))
    assert status == 206 and tried[-1].endswith("opus140")
    # Seeking: opus140 is refused this time. Another format from that byte on
    # would be garbage, so it resolves again for opus140 itself.
    resolutions = len(resolver)
    status, tried = _preview(monkeypatch, lambda u: u.endswith("opus140") and len(resolver) == resolutions,
                             range_="bytes=50000-")
    assert status == 206
    assert tried == ["https://gv/ddddddddddd/opus140", "https://gv/ddddddddddd/opus140"]
    assert len(resolver) == resolutions + 1


def test_a_seek_on_a_format_gone_for_good_fails_instead_of_switching(monkeypatch, resolver):
    _preview(monkeypatch, lambda u: False)
    status, tried = _preview(monkeypatch, lambda u: u.endswith("aac128"), range_="bytes=50000-")
    assert status == 502
    assert all(u.endswith("aac128") for u in tried)


def test_a_fresh_resolution_after_stale_urls_plays(monkeypatch, resolver):
    def refuse(u):
        # Only the first resolution's URLs are stale.
        return len(resolver) == 1

    status, _ = _preview(monkeypatch, refuse)
    assert status == 206 and len(resolver) == 2


def _wait_warm(ids, timeout=5):
    end = time.time() + timeout
    while time.time() < end:
        if all(routes._preview_fresh(v) for v in ids) and routes._warm_queued["n"] == 0:
            return True
        time.sleep(0.02)
    return False


def test_warming_resolves_ahead_and_skips_what_it_has(resolver):
    routes._resolve_formats("eeeeeeeeeee")
    body = routes.PreviewWarmRequest(ids=["fffffffffff", "eeeeeeeeeee", "not-an-id", "ggggggggggg", "fffffffffff"])
    assert routes.warm_previews(body, ADMIN) == {"queued": 2}
    assert _wait_warm(["fffffffffff", "ggggggggggg"])
    assert sorted(resolver) == ["eeeeeeeeeee", "fffffffffff", "ggggggggggg"]
    # A tap after the warm-up resolves nothing new.
    routes._resolve_formats("fffffffffff")
    assert len(resolver) == 3


def test_warming_is_capped_per_user(monkeypatch, resolver):
    monkeypatch.setattr(routes, "_warm_user_limiter", rate_limit.SlidingWindowLimiter(2, 60))
    body = routes.PreviewWarmRequest(ids=["hhhhhhhhhhh", "iiiiiiiiiii", "jjjjjjjjjjj"])
    assert routes.warm_previews(body, USER) == {"queued": 2}
    assert _wait_warm(["hhhhhhhhhhh", "iiiiiiiiiii"])
    assert "jjjjjjjjjjj" not in resolver
