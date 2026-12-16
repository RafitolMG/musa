"""A track's square cover costs from the extraction budget only when it has to
be looked up: the player asks for the covers around every song."""
import asyncio

import pytest
from fastapi import HTTPException

from src import rate_limit, ytmusic
from src.api import routes
from src.auth import CurrentUser

USER = CurrentUser("s", "u-covers", "covers", "USER")


@pytest.fixture(autouse=True)
def budget(monkeypatch):
    monkeypatch.setattr(routes, "_extraction_limiter", rate_limit.SlidingWindowLimiter(2, 60))
    monkeypatch.setattr(ytmusic, "square_cover", lambda vid: f"https://lh3/{vid}")
    monkeypatch.setattr(routes, "_cover_cache", {})


def _cover(vid):
    return asyncio.run(routes.track_cover(vid, USER))


def test_a_cached_cover_is_free():
    assert _cover("covA0000001") == {"cover_url": "https://lh3/covA0000001"}
    for _ in range(10):
        assert _cover("covA0000001") == {"cover_url": "https://lh3/covA0000001"}


def test_lookups_are_still_limited():
    _cover("covB0000001")
    _cover("covB0000002")
    with pytest.raises(HTTPException) as e:
        _cover("covB0000003")
    assert e.value.status_code == 429
    # What's already known keeps coming.
    assert _cover("covB0000001") == {"cover_url": "https://lh3/covB0000001"}
