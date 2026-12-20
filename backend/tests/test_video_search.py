"""Paging through a YouTube search (Search → Vídeos): `offset` and
`next_offset`, at most SEARCH_DEPTH deep, without touching YouTube."""
import asyncio

import pytest
import yt_dlp

from src import search as search_mod
from src.api import routes
from src.auth import CurrentUser

USER = CurrentUser("s-search-paging", "u-search-paging", "u-search-paging", "USER")


@pytest.fixture
def youtube(monkeypatch):
    """ytsearch<n>: the first n of `total` results, and every n asked for."""
    state = {"total": 1000, "asked": []}

    def fake(q, limit=20):
        state["asked"].append(limit)
        return [{"id": f"v{i:010d}", "title": q} for i in range(min(limit, state["total"]))]

    monkeypatch.setattr(search_mod, "search", fake)
    return state


def page(offset=0, limit=20, q="lofi"):
    return asyncio.run(routes.search_videos(q=q, limit=limit, offset=offset, user=USER, _rl=USER))


def test_pages_follow_on_until_the_depth(youtube):
    got, offset, pages = [], 0, 0
    while offset is not None:
        r = page(offset)
        got += [x["id"] for x in r["results"]]
        offset = r["next_offset"]
        pages += 1
    assert got == [f"v{i:010d}" for i in range(search_mod.SEARCH_DEPTH)]
    assert pages == 5 and youtube["asked"] == [20, 40, 60, 80, 100]


def test_the_first_page_is_asked_as_before(youtube):
    r = page(0, limit=12)
    assert len(r["results"]) == 12 and r["next_offset"] == 12
    assert youtube["asked"] == [12]


def test_later_pages_ask_in_steps_of_twenty(youtube):
    r = page(12, limit=12)
    assert [x["id"] for x in r["results"]] == [f"v{i:010d}" for i in range(12, 24)]
    assert r["next_offset"] == 24 and youtube["asked"] == [40]


def test_the_end_of_the_results_has_no_next(youtube):
    youtube["total"] = 33
    r = page(20)
    assert len(r["results"]) == 13 and r["next_offset"] is None
    youtube["total"] = 20
    assert page(0)["next_offset"] == 20  # as many as asked: there may be more
    assert page(20) == {"results": [], "next_offset": None}


def test_past_the_depth_is_empty_without_asking(youtube):
    assert page(search_mod.SEARCH_DEPTH) == {"results": [], "next_offset": None}
    assert page(90)["next_offset"] is None
    assert youtube["asked"] == [100]


def test_a_negative_offset_is_the_first_page(youtube):
    assert page(-40)["results"][0]["id"] == "v0000000000"


def test_search_itself_goes_up_to_the_depth(monkeypatch):
    seen = {}

    class FakeYDL:
        def __init__(self, opts):
            pass

        def __enter__(self):
            return self

        def __exit__(self, *a):
            return False

        def extract_info(self, url, download=False):
            seen["url"] = url
            return {"entries": []}

    monkeypatch.setattr(yt_dlp, "YoutubeDL", FakeYDL)
    search_mod.search("depth check paging", limit=500)
    assert seen["url"] == f"ytsearch{search_mod.SEARCH_DEPTH}:depth check paging"
