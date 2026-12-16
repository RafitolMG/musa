"""Sliding-window limiter: enforcement, retry-after, and idle-key eviction."""
import time

from src.rate_limit import SlidingWindowLimiter


def test_enforces_cap():
    lim = SlidingWindowLimiter(3, 100)
    assert [lim.check("k")[0] for _ in range(4)] == [True, True, True, False]


def test_retry_after_is_positive_when_blocked():
    lim = SlidingWindowLimiter(1, 100)
    lim.check("k")
    allowed, retry = lim.check("k")
    assert allowed is False and retry >= 1


def test_separate_keys_are_independent():
    lim = SlidingWindowLimiter(1, 100)
    assert lim.check("a")[0] is True
    assert lim.check("b")[0] is True   # different key, own budget
    assert lim.check("a")[0] is False  # a is now over


def test_evicts_idle_keys():
    lim = SlidingWindowLimiter(3, 100)
    lim._events["idle"].append(time.monotonic() - 500)  # older than the window
    lim._last_prune = time.monotonic() - 500            # force the periodic sweep
    lim.check("fresh")
    assert "idle" not in lim._events
    assert "fresh" in lim._events


# ── what the search box spends of the extraction budget ──────────────────────

import asyncio  # noqa: E402

import pytest  # noqa: E402
from fastapi import HTTPException  # noqa: E402

from src import search as search_mod, ytmusic  # noqa: E402
from src.api import routes  # noqa: E402
from src.auth import CurrentUser  # noqa: E402

USER = CurrentUser("s-budget", "u-budget", "budget", "USER")


@pytest.fixture(autouse=True)
def one_extraction(monkeypatch):
    """The user's budget allows a single extraction."""
    monkeypatch.setattr(routes, "_extraction_limiter", SlidingWindowLimiter(1, 100))


def _status(coro) -> int:
    try:
        asyncio.run(coro)
        return 200
    except HTTPException as e:
        return e.status_code


def test_cached_album_search_is_free(monkeypatch):
    monkeypatch.setattr(search_mod, "search_albums", lambda q, limit=12: [])
    search_mod._ALBUM_SEARCH_CACHE.set("12:already asked", [])
    ask = lambda q: _status(routes.albums_search(q=q, limit=12, user=USER))  # noqa: E731
    assert [ask("already asked") for _ in range(3)] == [200, 200, 200]
    assert ask("first miss") == 200
    assert ask("second miss") == 429


def test_cached_song_search_is_free(monkeypatch):
    monkeypatch.setattr(routes, "_external_search", lambda uid, q, limit: ([], []))
    monkeypatch.setattr(ytmusic, "songs_cached", lambda q, limit: q == "already asked")
    ask = lambda q: _status(routes.catalog_discover(q=q, scope="external", external_limit=20, user=USER))  # noqa: E731
    assert [ask("already asked") for _ in range(3)] == [200, 200, 200]
    assert ask("first miss") == 200
    assert ask("second miss") == 429


def test_suggestions_never_spend_the_budget(monkeypatch):
    monkeypatch.setattr(search_mod, "suggest", lambda q, hl="es": [q])
    assert [_status(routes.search_suggest(q=f"typing {i}", hl="es", user=USER)) for i in range(5)] == [200] * 5


def test_suggestions_have_a_limit_of_their_own(monkeypatch):
    monkeypatch.setattr(search_mod, "suggest", lambda q, hl="es": [q])
    monkeypatch.setattr(routes, "_suggest_limiter", SlidingWindowLimiter(3, 60))
    assert [_status(routes.search_suggest(q=f"script {i}", hl="es", user=USER)) for i in range(4)] == [200] * 3 + [429]
    # Searching still works: the extraction budget is untouched.
    assert routes._extraction_limiter.check(USER.user_id)[0]


def test_song_cache_check_matches_the_cache(monkeypatch):
    monkeypatch.setattr(ytmusic, "_song_search_cache", {})
    assert not ytmusic.songs_cached("Bad Bunny", 50)
    ytmusic._song_search_cache["40:bad bunny"] = ([{"id": "x"}], __import__("time").time())
    assert ytmusic.songs_cached(" Bad Bunny ", 50)
    ytmusic._song_search_cache["40:nothing"] = ([], __import__("time").time())
    assert not ytmusic.songs_cached("nothing", 40)
