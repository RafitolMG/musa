"""What to watch next and what to recommend (docs/VIDEO.md). YouTube's `next`
answers come from trimmed fixtures of real ones (tests/fixtures/yt_next_*.json),
served by an httpx MockTransport; nothing here goes to the network."""
import asyncio
import copy
import json
import pathlib
import time

import httpx
import pytest
from fastapi.testclient import TestClient

from src import db, media_token
from src import video_related as vr
from src import video_stream as vs
from src.api import video_routes
from src.api.routes import app
from src.auth import CurrentUser
from src.rate_limit import SlidingWindowLimiter

client = TestClient(app)
FIXTURES = pathlib.Path(__file__).parent / "fixtures"

VID = "TTrGxtm72bk"
# For the fallback: no other test has this one in a history.
LONELY = "fallback001"


def fixture(name: str) -> dict:
    return json.loads((FIXTURES / f"yt_next_{name}.json").read_text())


LOCKUP = fixture("lockup")
CONTINUATION = fixture("continuation")
COMPACT = fixture("compact")
FIRST_IDS = ["nb-ex_m8C4I", "ZtExgWIBMc4", "rKqpt1PFHyk", "IItAHqOa8ss"]
SECOND_IDS = ["ScloIFz2cs0", "pz_g0ZP7iSI", "dahyBA4TGto"]


def results(data: dict) -> list:
    return data["contents"]["twoColumnWatchNextResults"]["secondaryResults"]["secondaryResults"]["results"]


def ids(items: list[dict]) -> list[str]:
    return [i["video_id"] for i in items]


class YouTube:
    """InnerTube's `next` as far as these tests need it."""

    def __init__(self):
        self.requests: list[dict] = []
        self.answers: dict[str, dict] = {}
        self.status = 200
        self.delay = 0.0
        self.fail: Exception | None = None

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        body = json.loads(request.content)
        self.requests.append({"url": str(request.url), "body": body, "headers": request.headers})
        if self.delay:
            await asyncio.sleep(self.delay)
        if self.fail:
            raise self.fail
        if self.status != 200:
            return httpx.Response(self.status, text="nope")
        if "continuation" in body:
            return httpx.Response(200, json=CONTINUATION)
        return httpx.Response(200, json=self.answers.get(body["videoId"], LOCKUP))

    def calls(self, video_id: str | None = None) -> int:
        return sum(1 for r in self.requests if video_id is None or r["body"].get("videoId") == video_id)


@pytest.fixture(autouse=True)
def yt(monkeypatch):
    y = YouTube()
    monkeypatch.setattr(vr, "_transport", httpx.MockTransport(y))
    monkeypatch.setattr(video_routes, "_related_limiter", SlidingWindowLimiter(1000, 60))
    for state in (vr._cache, vr._inflight, vr._client_state):
        state.clear()
    yield y
    for state in (vr._cache, vr._inflight, vr._client_state):
        state.clear()


@pytest.fixture
def searched(monkeypatch):
    """The fallback search: what it was asked, and a canned answer."""
    asked = []

    def fake(q, limit=20):
        asked.append(q)
        return [
            {"id": "nb-ex_m8C4I", "title": "Found one", "channel": "Adrian", "duration_seconds": 3881,
             "url": "https://www.youtube.com/watch?v=nb-ex_m8C4I"},
            {"id": LONELY, "title": "The video itself", "channel": "Adrian", "duration_seconds": 3802, "url": ""},
            {"id": "liveliveliv", "title": "A live stream", "channel": "X", "duration_seconds": None, "url": ""},
            {"id": "shortshorts", "title": "A Short", "channel": "X", "duration_seconds": 30,
             "url": "https://www.youtube.com/shorts/shortshorts"},
            {"id": "not-an-id", "title": "Broken", "channel": "X", "duration_seconds": 10, "url": ""},
            {"id": "ZtExgWIBMc4", "title": "Found two", "channel": None, "duration_seconds": 8402, "url": ""},
        ]

    monkeypatch.setattr(vr.search_mod, "search", fake)
    return asked


@pytest.fixture
def user(new_session):
    def make(role="USER"):
        sid, uid = new_session(role=role)
        mt, _ = media_token.mint(uid, sid)
        return {"sid": sid, "uid": uid, "mt": mt, "cu": CurrentUser(sid, uid, uid, role)}
    return make


def related(u, video_id=VID, **params):
    r = client.get(f"/api/video/{video_id}/related", params={"mt": u["mt"], **params})
    assert r.status_code == 200, r.text
    return r.json()["items"]


# ── Parsing ────────────────────────────────────────────────────────────────────


def test_lockups_are_read_and_what_cant_play_is_dropped():
    items, token = vr.parse_next(LOCKUP, VID)
    # The mix (a playlist lockup) and the live stream are gone.
    assert ids(items) == FIRST_IDS
    assert items[0] == {
        "video_id": "nb-ex_m8C4I", "title": "I 100%'d Spectrobes, It Was Crazy.", "channel": "Adrian",
        "duration_sec": 3881, "thumbnail": "https://i.ytimg.com/vi/nb-ex_m8C4I/mqdefault.jpg",
    }
    assert items[2]["channel"] == "ReegTheTrophyGuy" and items[2]["duration_sec"] == 21258
    assert token == "CBQSDRILVFRyR3h0bTcyYmsYACqLAU1n-trimmed"
    # The video itself is never its own next.
    assert "nb-ex_m8C4I" not in ids(vr.parse_next(LOCKUP, "nb-ex_m8C4I")[0])


def test_a_continuation_is_read_too():
    items, token = vr.parse_next(CONTINUATION, VID)
    assert ids(items) == SECOND_IDS + ["nb-ex_m8C4I"] and token is None


def _lockup_like(changes) -> dict:
    data = copy.deepcopy(LOCKUP)
    vm = results(data)[0]["lockupViewModel"]
    changes(vm)
    return data


def _badge(vm) -> dict:
    return vm["contentImage"]["thumbnailViewModel"]["overlays"][0]["thumbnailBottomOverlayViewModel"]["badges"][0]["thumbnailBadgeViewModel"]


@pytest.mark.parametrize("change", [
    # A Short, the way yt-dlp tells one: a reel endpoint, or a /shorts/ URL.
    lambda vm: vm["rendererContext"]["commandContext"]["onTap"].update(
        innertubeCommand={"reelWatchEndpoint": {"videoId": "nb-ex_m8C4I"}}),
    lambda vm: vm["rendererContext"]["commandContext"]["onTap"]["innertubeCommand"]["commandMetadata"][
        "webCommandMetadata"].update(url="/shorts/nb-ex_m8C4I"),
    lambda vm: _badge(vm).update(badgeStyle="THUMBNAIL_OVERLAY_BADGE_STYLE_SHORTS"),
    # A premiere: a word where the length goes.
    lambda vm: _badge(vm).update(text="PRÓXIMAMENTE"),
    lambda vm: _badge(vm).update(text="UPCOMING"),
    lambda vm: _badge(vm).update(badgeStyle="THUMBNAIL_OVERLAY_BADGE_STYLE_UPCOMING"),
    # Live with the length still there.
    lambda vm: _badge(vm).update(icon={"sources": [{"clientResource": {"imageName": "LIVE"}}]}),
    lambda vm: vm.update(contentId="too-short"),
    lambda vm: vm.pop("contentId"),
])
def test_lockups_that_cant_play_here(change):
    items, _ = vr.parse_next(_lockup_like(change), VID)
    assert ids(items) == FIRST_IDS[1:]


def test_compact_renderers_are_read_and_what_cant_play_is_dropped():
    items, token = vr.parse_next(COMPACT, VID)
    # Out: the mix, the live stream, the premiere, the Short, the video itself,
    # a repeat and an entry without an id.
    assert ids(items) == ["nb-ex_m8C4I", "ZtExgWIBMc4"]
    assert items[0] == {
        "video_id": "nb-ex_m8C4I", "title": "I 100%'d Spectrobes, It Was Crazy.", "channel": "Adrian",
        "duration_sec": 3881, "thumbnail": "https://i.ytimg.com/vi/nb-ex_m8C4I/mqdefault.jpg",
    }
    assert items[1]["title"] == "I 100%'d Digimon Story Time Stranger, It Was Insane."  # from runs
    assert token == "CBQSDRILVFRyR3h0bTcyYmsYACqLAU1n-compact"


@pytest.mark.parametrize("data", [{}, {"contents": []}, {"contents": {"twoColumnWatchNextResults": None}},
                                  {"onResponseReceivedEndpoints": [None, {"appendContinuationItemsAction": 3}]}])
def test_odd_answers_are_just_empty(data):
    assert vr.parse_next(data, VID) == ([], None)


@pytest.mark.parametrize("text,sec", [("4:05", 245), ("1:04:41", 3881), ("10:00:00", 36000),
                                      ("0:00", None), ("EN DIRECTO", None), ("", None), (None, None)])
def test_durations(text, sec):
    assert vr._duration(text) == sec


# ── GET /api/video/{id}/related ────────────────────────────────────────────────


def test_needs_a_session_and_a_good_id(user):
    assert client.get(f"/api/video/{VID}/related").status_code == 401
    assert client.get(f"/api/video/{VID}/related", params={"mt": "forged.token"}).status_code == 401
    u = user()
    for bad in ("short", "x" * 12, "abc.DEF1234"):
        assert client.get(f"/api/video/{bad}/related", params={"mt": u["mt"]}).status_code == 400


def test_related_asks_youtube_once_and_shares_it(user, yt):
    a, b = user(), user()
    assert ids(related(a)) == FIRST_IDS
    assert ids(related(b, limit=2)) == FIRST_IDS[:2]
    assert yt.calls() == 1
    req = yt.requests[0]
    assert req["url"] == "https://www.youtube.com/youtubei/v1/next?prettyPrint=false"
    assert req["body"]["videoId"] == VID
    assert req["body"]["context"]["client"]["clientName"] == "WEB"
    assert req["headers"]["x-youtube-client-name"] == "1"
    assert "cookie" not in req["headers"]


def test_limit_is_clamped(user, yt):
    u = user()
    assert len(related(u, limit=0)) == 1
    assert len(related(u, limit=-5)) == 1
    assert len(related(u, limit=1000)) == 7  # 40 asked: the second page too, and that's all
    assert yt.calls() == 2


def test_more_than_a_page_follows_the_continuation_once(user, yt):
    u = user()
    assert ids(related(u, limit=20)) == FIRST_IDS
    assert yt.calls() == 1  # 20 or fewer never costs a second call
    items = related(u, limit=30)
    assert ids(items) == FIRST_IDS + SECOND_IDS  # the repeat is dropped
    assert related(u, limit=40) == items
    assert yt.calls() == 2
    assert yt.requests[1]["body"]["continuation"] == "CBQSDRILVFRyR3h0bTcyYmsYACqLAU1n-trimmed"


def test_concurrent_askers_share_one_call(yt):
    yt.delay = 0.05

    async def main():
        return await asyncio.gather(*(vr.related(VID, 20) for _ in range(8)))

    lists = asyncio.run(main())
    assert all(ids(x) == FIRST_IDS for x in lists)
    assert yt.calls() == 1


def test_the_cache_is_bounded_and_expires(user, yt, monkeypatch):
    monkeypatch.setattr(vr, "_CACHE_MAX", 2)
    u = user()
    for vid in ("aaaaaaaaaaa", "bbbbbbbbbbb", "ccccccccccc"):
        related(u, vid)
    assert list(vr._cache) == ["bbbbbbbbbbb", "ccccccccccc"]
    related(u, "aaaaaaaaaaa")
    assert yt.calls("aaaaaaaaaaa") == 2
    vr._cache["aaaaaaaaaaa"].expires = time.monotonic() - 1
    related(u, "aaaaaaaaaaa")
    assert yt.calls("aaaaaaaaaaa") == 3
    assert vr._cache["aaaaaaaaaaa"].expires > time.monotonic() + 3000  # about an hour


@pytest.mark.parametrize("trouble", ["status", "network", "garbage", "nothing playable"])
def test_youtube_trouble_falls_back_to_a_search_by_title(user, yt, searched, monkeypatch, trouble):
    if trouble == "status":
        yt.status = 429
    elif trouble == "network":
        yt.fail = httpx.ConnectError("down")
    elif trouble == "garbage":
        monkeypatch.setattr(vr, "_parse_answer", lambda raw, vid: (_ for _ in ()).throw(vr._Failed("not JSON")))
    else:
        yt.answers[LONELY] = {"contents": {"twoColumnWatchNextResults": {"secondaryResults": {"secondaryResults": {
            "results": [results(LOCKUP)[4], results(LOCKUP)[5]]}}}}}  # a mix and a live stream
    u = user()
    db.put_video_history(u["uid"], LONELY, title="I 100%'d Spectrobes Origins", channel=None,
                         thumbnail=None, duration_sec=3802, position_sec=10)
    items = related(u, LONELY)
    assert searched == ["I 100%'d Spectrobes Origins"]
    assert ids(items) == ["nb-ex_m8C4I", "ZtExgWIBMc4"]
    assert items[0] == {"video_id": "nb-ex_m8C4I", "title": "Found one", "channel": "Adrian",
                        "duration_sec": 3881, "thumbnail": "https://i.ytimg.com/vi/nb-ex_m8C4I/mqdefault.jpg"}
    db.delete_video_history(u["uid"])


def test_the_fallback_title_comes_from_the_players_resolution_first(user, yt, searched, monkeypatch):
    yt.status = 500
    v = vs.Video(video_id=VID, title="Resolved title", channel=None, duration=None, thumbnail=None,
                 is_music=False, master=None, progressive=None, expires=2e9)
    monkeypatch.setitem(vs._cache, VID, v)
    related(user())
    assert searched == ["Resolved title"]


def test_no_source_at_all_is_an_empty_list_kept_briefly(user, yt, searched):
    yt.status = 500
    u = user()
    assert related(u, "nohistory01") == []
    assert searched == []  # no title known: nothing to search for
    assert related(u, "nohistory01") == []
    assert yt.calls() == 1
    assert vr._cache["nohistory01"].expires < time.monotonic() + 300


def test_a_failed_search_is_an_empty_list_too(user, yt, monkeypatch):
    yt.status = 500
    monkeypatch.setattr(vr.search_mod, "search", lambda q, limit=20: (_ for _ in ()).throw(RuntimeError("yt-dlp")))
    monkeypatch.setattr(vr, "_title_for", lambda vid: asyncio.sleep(0, "Some title"))
    assert related(user()) == []


def test_past_the_users_budget_only_the_cache_answers(user, yt, monkeypatch):
    monkeypatch.setattr(video_routes, "_related_limiter", SlidingWindowLimiter(2, 60))
    u = user()
    assert ids(related(u, "aaaaaaaaaaa")) == FIRST_IDS
    assert ids(related(u, "bbbbbbbbbbb")) == FIRST_IDS
    assert related(u, "ccccccccccc") == []
    assert ids(related(u, "aaaaaaaaaaa")) == FIRST_IDS  # cached: free
    assert yt.calls() == 2
    # Somebody else's budget is their own, and admins have none.
    assert ids(related(user(), "ccccccccccc")) == FIRST_IDS
    admin = user(role="ADMIN")
    for vid in ("ddddddddddd", "eeeeeeeeeee", "fffffffffff"):
        assert ids(related(admin, vid)) == FIRST_IDS


# ── GET /api/video/recommended ─────────────────────────────────────────────────


def _watch(u, *video_ids):
    for vid in video_ids:
        db.put_video_history(u["uid"], vid, title=f"t {vid}", channel=None, thumbnail=None,
                             duration_sec=600, position_sec=100)


def _recommended(u, **params) -> list[dict]:
    r = client.get("/api/video/recommended", params={"mt": u["mt"], **params})
    assert r.status_code == 200, r.text
    return r.json()["items"]


def _answer(*video_ids) -> dict:
    """A first page with these videos, made from the fixture's first lockup."""
    data = copy.deepcopy(LOCKUP)
    template = results(data)[0]
    out = []
    for vid in video_ids:
        item = copy.deepcopy(template)
        item["lockupViewModel"]["contentId"] = vid
        out.append(item)
    results(data)[:] = out
    return data


def test_recommended_is_empty_without_history(user, yt):
    assert _recommended(user()) == []
    assert yt.calls() == 0


def test_recommended_takes_turns_skips_repeats_and_what_was_watched(user, yt):
    u = user()
    yt.answers["seed0000001"] = _answer("aaaaaaaaaa1", "shared00001", "aaaaaaaaaa2", "seed0000002")
    yt.answers["seed0000002"] = _answer("shared00001", "bbbbbbbbbb1", "bbbbbbbbbb2", "aaaaaaaaaa1")
    _watch(u, "seed0000001", "seed0000002")  # seed0000002 is the newest
    items = _recommended(u)
    assert ids(items) == ["shared00001", "aaaaaaaaaa1", "bbbbbbbbbb1", "bbbbbbbbbb2", "aaaaaaaaaa2"]
    assert set(items[0]) == {"video_id", "title", "channel", "duration_sec", "thumbnail"}
    assert ids(_recommended(u, limit=2)) == ["shared00001", "aaaaaaaaaa1"]
    assert yt.calls() == 2


def test_recommended_uses_the_last_five_and_calls_youtube_three_times_at_most(user, yt):
    u = user()
    seeds = [f"seed000000{i}" for i in range(7)]
    for i, s in enumerate(seeds):
        yt.answers[s] = _answer(f"rec{i:08d}")
    _watch(u, *seeds)
    first = _recommended(u)
    assert yt.calls() == 3
    assert {r["body"]["videoId"] for r in yt.requests} == set(seeds[-1:-4:-1])
    assert len(first) == 3
    # The cache filled: the next asks for the other two of the last five.
    assert len(_recommended(u)) == 5
    assert yt.calls() == 5
    assert {r["body"]["videoId"] for r in yt.requests} == set(seeds[2:])
    assert len(_recommended(u)) == 5 and yt.calls() == 5


def test_recommended_doesnt_wait_for_a_slow_youtube(user, yt, monkeypatch):
    monkeypatch.setattr(video_routes, "_RECOMMENDED_WAIT_SEC", 0.1)
    yt.delay = 0.5
    u = user()
    yt.answers["seed0000001"] = _answer("aaaaaaaaaa1")
    _watch(u, "seed0000001")

    async def main():
        t = time.monotonic()
        first = await video_routes.video_recommended(limit=24, user=u["cu"])
        took = time.monotonic() - t
        await asyncio.sleep(0.6)  # the fetch goes on and fills the cache
        return first, took, await video_routes.video_recommended(limit=24, user=u["cu"])

    first, took, later = asyncio.run(main())
    assert first == {"items": [], "dismissed": 0} and took < 0.4
    assert ids(later["items"]) == ["aaaaaaaaaa1"]
    assert yt.calls() == 1


def test_recommended_past_the_budget_uses_only_the_cache(user, yt, monkeypatch):
    monkeypatch.setattr(video_routes, "_related_limiter", SlidingWindowLimiter(1, 60))
    u = user()
    yt.answers["seed0000001"] = _answer("aaaaaaaaaa1")
    yt.answers["seed0000002"] = _answer("bbbbbbbbbb1")
    _watch(u, "seed0000001", "seed0000002")
    assert ids(_recommended(u)) == ["bbbbbbbbbb1"]
    assert yt.calls() == 1


def test_routes_named_like_ids_are_not_taken_for_videos(user):
    u = user()
    # "recommended" has eleven characters; it must not reach the player route.
    r = client.get("/api/video/recommended", params={"mt": u["mt"]})
    assert r.status_code == 200 and r.json() == {"items": [], "dismissed": 0}
    assert client.get("/api/video/history", params={"mt": u["mt"]}).json() == {"items": [], "next": None}
