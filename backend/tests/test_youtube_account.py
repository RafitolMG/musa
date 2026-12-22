"""«Conectar con Google» (docs/YOUTUBE-ACCOUNT.md). HomeAuth, which keeps the
link, is a fake behind an httpx MockTransport: what MUSA may use, each person's
Google account, the tokens it hands out and MUSA's grant. So is Google, for the
Data API with paging and the RSS feeds, one of them a trimmed real one
(tests/fixtures/yt_feed_channel.xml). Nothing here goes to the network."""
import asyncio
import datetime as dt
import pathlib
import re
import sqlite3
import time
from urllib.parse import parse_qs, unquote, urlparse

import httpx
import pytest
from fastapi.testclient import TestClient

from src import config, db, homeauth
from src import google_youtube as google
from src import video_recommend as rec
from src import video_related as vr
from src import youtube_account as ya
from src.api import video_routes
from src.api.routes import app
from src.rate_limit import SlidingWindowLimiter

FIXTURES = pathlib.Path(__file__).parent / "fixtures"
FEED = (FIXTURES / "yt_feed_channel.xml").read_bytes()
FEED_CHANNEL = "UCX6OQ3DkcsbYNE6H8uQQuVA"
API_KEY = "musa-test-api-key"
APP_URL = "https://musa.test"
HOMEAUTH_PUBLIC = "https://auth.test"


def cid(i: int) -> str:
    return f"UC{i:022d}"


def sub_item(i: int, title: str | None = None) -> dict:
    return {"snippet": {
        "title": title or f"Canal {i}",
        "resourceId": {"kind": "youtube#channel", "channelId": cid(i)},
        "thumbnails": {"default": {"url": f"https://yt3.ggpht.com/c{i}"}},
    }}


def like_item(vid: str, channel: int, title: str | None = None, channel_title: str | None = None) -> dict:
    return {"id": vid, "snippet": {
        "title": title or f"Like {vid}", "channelId": cid(channel),
        "channelTitle": channel_title or f"Canal {channel}",
    }, "contentDetails": {"duration": "PT10M5S"}}


def atom(channel_id: str, author: str, entries: list[tuple[str, str, str, bool]]) -> bytes:
    """A feed like YouTube's: (video_id, title, published, short)."""
    out = [
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns="http://www.w3.org/2005/Atom">'
        f"<title>{author}</title>"
    ]
    for vid, title, published, short in entries:
        href = f"https://www.youtube.com/{'shorts/' + vid if short else 'watch?v=' + vid}"
        out.append(
            f"<entry><yt:videoId>{vid}</yt:videoId><yt:channelId>{channel_id}</yt:channelId>"
            f'<title>{title}</title><link rel="alternate" href="{href}"/>'
            f"<author><name>{author}</name></author><published>{published}</published></entry>"
        )
    return ("".join(out) + "</feed>").encode()


def ago(days: float) -> str:
    return time.strftime("%Y-%m-%dT%H:%M:%S+00:00", time.gmtime(time.time() - days * 86400))


class HomeAuth:
    """HomeAuth's API for apps, as MUSA uses it (X-Api-Key, ApiError bodies
    with a `code`)."""

    def __init__(self, google: "Google"):
        self.g = google
        self.app = {"name": "musa", "appUrl": APP_URL, "googleScopes": [google_scope()], "googleAvailable": True}
        # user id -> their Google account in HomeAuth
        self.people: dict[str, dict] = {}
        self.unknown: set[str] = set()
        self.requests: list[tuple[str, str]] = []
        self.down = False
        self.token_refusal: tuple[int, str | None] | None = None
        self.unlink_status = 204
        # HomeAuth keeps a token per user until a minute before it expires,
        # unless asked with ?fresh=true.
        self.keep_tokens = False
        self.kept: dict[str, str] = {}
        self.fresh_asks = 0
        # Tokens Google refuses however fresh (a grant gone bad at Google
        # that HomeAuth hasn't noticed yet).
        self.dead_tokens = False

    def connect(self, uid: str, account: str = "main") -> None:
        """What HomeAuth's page, Google's consent and HomeAuth's callback
        leave behind: connected, and MUSA let use it."""
        self.people[uid] = {"connected": True, "granted": True, "state": "ok", "missing": [],
                            "email": f"{account}@gmail.test", "account": account}
        self.kept.pop(uid, None)

    def calls(self, method: str, pattern: str) -> int:
        return sum(1 for m, p in self.requests if m == method and re.fullmatch(pattern, p))

    @staticmethod
    def _error(status: int, code: str | None) -> httpx.Response:
        body = {"status": status, "error": "Error", "message": "refused", "path": "/api/apps/me"}
        if code:
            body["code"] = code
        return httpx.Response(status, json=body)

    def _token(self, uid: str, fresh: bool) -> httpx.Response:
        if not self.app["googleAvailable"]:
            return self._error(404, "feature_off")
        if self.token_refusal:
            return self._error(*self.token_refusal)
        p = self.people.get(uid)
        if not p or not p["connected"]:
            return self._error(404, "not_connected")
        if not p["granted"]:
            return self._error(403, "not_granted")
        if p["missing"]:
            return self._error(409, "missing_scopes")
        if p["state"] == "revoked":
            return self._error(410, "revoked")
        token = self.kept.get(uid) if self.keep_tokens and not fresh else None
        token = token or ("ya29.dead" if self.dead_tokens else self.g.issue(p["account"]))
        self.kept[uid] = token
        return httpx.Response(200, json={"accessToken": token, "expiresIn": 3599,
                                         "scopes": list(self.app["googleScopes"]), "email": p["email"]})

    def __call__(self, request: httpx.Request) -> httpx.Response:
        method, path = request.method, unquote(request.url.path)
        self.requests.append((method, path))
        if self.down:
            raise httpx.ConnectError("HomeAuth is down", request=request)
        if request.headers.get("x-api-key") != API_KEY:
            return self._error(401, None)
        if (method, path) == ("GET", "/api/apps/me"):
            return httpx.Response(200, json=self.app)
        m = re.fullmatch(r"/api/apps/me/google/([^/]+)(/token)?", path)
        if not m:
            return self._error(404, None)
        uid, token = m.group(1), m.group(2)
        if uid in self.unknown:
            return self._error(404, "unknown_user")
        if token and method == "POST":
            fresh = request.url.params.get("fresh") == "true"
            self.fresh_asks += fresh
            return self._token(uid, fresh)
        p = self.people.get(uid)
        if method == "GET":
            return httpx.Response(200, json={
                "connected": bool(p and p["connected"]), "granted": bool(p and p["granted"]),
                "email": p["email"] if p else None, "state": p["state"] if p else None,
                "missingScopes": list(p["missing"]) if p else [],
            })
        if method == "DELETE":
            if self.unlink_status != 204:
                return self._error(self.unlink_status, None)
            if p:
                p["granted"] = False
            return httpx.Response(204)
        return self._error(405, None)


def google_scope() -> str:
    return google.SCOPE


class Google:
    """Google as far as MUSA uses it: the Data API with the tokens HomeAuth
    hands out, and the feeds."""

    def __init__(self):
        self.n = 0
        self.access: set[str] = set()
        self.requests: list[tuple[str, str, dict]] = []
        self.channel = {"snippet": {"title": "Rafa", "thumbnails": {"default": {"url": "https://yt3.ggpht.com/me"}}}}
        self.subs: list[dict] = []
        self.likes: list[dict] = []
        self.feeds: dict[str, bytes] = {}
        self.api_status: int | None = None
        self.api_reason = "backendError"
        self.feed_delay = 0.0
        self.in_feed = 0
        self.max_in_feed = 0
        # Whose Google account connects in HomeAuth, and whose each token is:
        # playlists are visible by owner.
        self.account = "main"
        self.owner: dict[str, str] = {}
        self.bearers: list[tuple[str, str | None]] = []  # (resource, account of the token)
        self.playlists: dict[str, dict] = {}
        self.liked_items: dict[str, list[tuple[str, str, str | None]]] = {}
        self.durations: dict[str, str] = {}
        self.items_status: int | None = None
        self.ll_status: int | None = None
        self.ha = HomeAuth(self)

    def issue(self, account: str) -> str:
        self.n += 1
        token = f"ya29.at-{self.n}"
        self.access.add(token)
        self.owner[token] = account
        return token

    def kill(self) -> None:
        """The user removed the access at Google: HomeAuth's next refresh is
        refused, and it marks the connection revoked."""
        for p in self.ha.people.values():
            p["state"] = "revoked"
        self.access.clear()

    def calls(self, path: str) -> int:
        return sum(1 for _, p, _ in self.requests if p == path)

    def _page(self, items: list[dict], params: dict) -> httpx.Response:
        start = int(params.get("pageToken") or 0)
        size = int(params["maxResults"])
        body = {"items": items[start:start + size]}
        if start + size < len(items):
            body["nextPageToken"] = str(start + size)
        return httpx.Response(200, json=body)

    def _visible(self, playlist_id: str, who: str | None) -> dict | None:
        pl = self.playlists.get(playlist_id)
        return pl if pl and (pl["privacy"] != "private" or pl["owner"] == who) else None

    def _playlists(self, params: dict, who: str | None) -> httpx.Response:
        assert params["part"] == "snippet,status"
        pl = self._visible(params["id"], who)
        if pl is None:
            return httpx.Response(200, json={"items": []})
        return httpx.Response(200, json={"items": [{
            "id": params["id"],
            "snippet": {"title": pl["title"], "description": pl.get("description", ""),
                        "channelTitle": pl["owner"].title(),
                        "thumbnails": {"high": {"url": f"https://i.ytimg.com/vi/{params['id']}/hq.jpg"}}},
            "status": {"privacyStatus": pl["privacy"]},
        }]})

    def _playlist_items(self, params: dict, who: str | None) -> httpx.Response:
        assert params["part"] == "snippet,contentDetails" and params["maxResults"] == "50"
        not_found = httpx.Response(404, json={"error": {"errors": [{"reason": "playlistNotFound"}]}})
        if params["playlistId"] == "LL":
            if self.ll_status:
                return not_found
            entries = self.liked_items.get(who or "", [])
        else:
            pl = self._visible(params["playlistId"], who)
            if pl is None:
                return not_found
            if self.items_status:
                return httpx.Response(self.items_status, json={"error": {"errors": [{"reason": "playlistItemsNotAccessible"}]}})
            entries = pl["items"]
        items = []
        for vid, title, channel in entries:
            snippet = {"title": title, "resourceId": {"kind": "youtube#video", "videoId": vid}}
            if channel:
                snippet["videoOwnerChannelTitle"] = channel
            items.append({"snippet": snippet, "contentDetails": {"videoId": vid}})
        return self._page(items, params)

    async def __call__(self, request: httpx.Request) -> httpx.Response:
        url = request.url
        path = url.host + url.path
        params = dict(url.params)
        self.requests.append((request.method, path, params))
        if url.host == "www.googleapis.com":
            if request.headers.get("authorization", "").removeprefix("Bearer ") not in self.access:
                return httpx.Response(401, json={"error": {"code": 401, "errors": [{"reason": "authError"}]}})
            if self.api_status:
                return httpx.Response(self.api_status, json={"error": {"errors": [{"reason": self.api_reason}]}})
            resource = url.path.rsplit("/", 1)[-1]
            who = self.owner.get(request.headers["authorization"].removeprefix("Bearer "))
            self.bearers.append((resource, who))
            if resource == "playlists":
                return self._playlists(params, who)
            if resource == "playlistItems":
                return self._playlist_items(params, who)
            if resource == "videos" and "id" in params:
                assert params["part"] == "contentDetails" and len(params["id"].split(",")) <= 50
                return httpx.Response(200, json={"items": [
                    {"id": v, "contentDetails": {"duration": self.durations.get(v, "PT3M")}}
                    for v in params["id"].split(",")
                ]})
            if resource == "channels":
                assert params == {"part": "snippet", "mine": "true"}
                return httpx.Response(200, json={"items": [self.channel] if self.channel else []})
            if resource == "subscriptions":
                assert params["mine"] == "true" and params["maxResults"] == "50"
                return self._page(self.subs, params)
            if resource == "videos":
                assert params["myRating"] == "like" and params["maxResults"] == "50"
                return self._page(self.likes, params)
        if path == "www.youtube.com/feeds/videos.xml":
            self.in_feed += 1
            self.max_in_feed = max(self.max_in_feed, self.in_feed)
            try:
                if self.feed_delay:
                    await asyncio.sleep(self.feed_delay)
            finally:
                self.in_feed -= 1
            feed = self.feeds.get(params["channel_id"])
            return httpx.Response(200, content=feed) if feed else httpx.Response(404, text="nope")
        raise AssertionError(f"unexpected request to {url}")


async def _no_youtube(request: httpx.Request) -> httpx.Response:
    raise AssertionError(f"related lists must come from the cache here, not {request.url}")


def _forget() -> None:
    """MUSA's memory of HomeAuth and of the last test."""
    for state in (google._client_state, vr._cache, vr._inflight, vr._client_state, ya._feeds,
                  ya._app_cache, ya._link_cache, ya._pending, ya._access, ya._last_manual):
        state.clear()


@pytest.fixture(autouse=True)
def g(monkeypatch):
    fake = Google()
    monkeypatch.setattr(config, "HOMEAUTH_APP_API_KEY", API_KEY)
    monkeypatch.setattr(config, "HOMEAUTH_PUBLIC_URL", HOMEAUTH_PUBLIC)
    monkeypatch.setattr(homeauth, "_transport", httpx.MockTransport(fake.ha))
    monkeypatch.setattr(google, "_transport", httpx.MockTransport(fake))
    monkeypatch.setattr(vr, "_transport", httpx.MockTransport(_no_youtube))
    monkeypatch.setattr(video_routes, "_related_limiter", SlidingWindowLimiter(1000, 60))
    _forget()
    # Feeds are shared by everyone who follows the channel: each test starts
    # with none read.
    with db._write(quiet=True) as conn:
        conn.execute("DELETE FROM youtube_feeds")
        conn.execute("DELETE FROM youtube_uploads")
    yield fake
    _forget()


@pytest.fixture
def ha(g) -> HomeAuth:
    return g.ha


@pytest.fixture
def user(new_session):
    def make():
        sid, uid = new_session()
        c = TestClient(app, cookies={config.SESSION_COOKIE_NAME: sid})
        return {"sid": sid, "uid": uid, "c": c}
    return make


def start(u, mode="web") -> str:
    r = u["c"].post("/api/youtube/link", json={"return": mode})
    assert r.status_code == 200, r.text
    return r.json()["url"]


def status(u) -> dict:
    r = u["c"].get("/api/youtube/link")
    assert r.status_code == 200, r.text
    return r.json()


def link(u, g, mode="app") -> dict:
    """Connect as a user would: MUSA sends them to HomeAuth, they connect
    Google there, and the app asks MUSA once they're back. That answer says
    it's syncing; the first sync has run by the time it returns."""
    start(u, mode)
    g.ha.connect(u["uid"], g.account)
    s = status(u)
    assert s["linked"] and s["state"] == "syncing", s
    return s


def later(u=None) -> None:
    """A minute on: MUSA asks HomeAuth again."""
    if u is None:
        ya._link_cache.clear()
    else:
        ya._link_cache.pop(u["uid"], None)


def rows(table: str, uid: str) -> list[dict]:
    return [dict(r) for r in db._get_conn().execute(f"SELECT * FROM {table} WHERE user_id = ?", (uid,))]


# ── Whether it's on ────────────────────────────────────────────────────────────


@pytest.mark.parametrize("why", ["no api key", "no google in homeauth", "no youtube scope", "homeauth never answered"])
def test_the_feature_is_off_until_homeauth_lets_musa_read_youtube(user, ha, monkeypatch, why):
    if why == "no api key":
        monkeypatch.setattr(config, "HOMEAUTH_APP_API_KEY", "")
    elif why == "no google in homeauth":
        ha.app["googleAvailable"] = False
    elif why == "no youtube scope":
        ha.app["googleScopes"] = ["openid", "email"]
    else:
        ha.down = True
    u = user()
    assert status(u) == {"available": False, "linked": False}
    assert u["c"].post("/api/youtube/link", json={"return": "web"}).status_code == 404
    assert u["c"].post("/api/youtube/sync").status_code == 404
    assert u["c"].get("/api/video/subscriptions").json() == {"items": []}
    if why == "no api key":
        assert ha.requests == []


def test_everything_but_the_return_page_needs_a_session():
    c = TestClient(app)
    assert c.get("/api/youtube/link").status_code == 401
    assert c.post("/api/youtube/link", json={"return": "web"}).status_code == 401
    assert c.delete("/api/youtube/link").status_code == 401
    assert c.post("/api/youtube/sync").status_code == 401
    assert c.get("/api/video/subscriptions").status_code == 401
    assert c.post("/api/video/recommended/nb-ex_m8C4I/dismiss").status_code == 401
    assert c.delete("/api/video/recommended/dismissed").status_code == 401
    assert c.get("/api/youtube/return", params={"google": "connected"}).status_code == 200


def test_on_but_not_linked(user):
    u = user()
    assert status(u) == {"available": True, "linked": False}
    assert u["c"].post("/api/youtube/sync").status_code == 409


def test_what_homeauth_says_about_musa_is_kept_a_minute(user, ha):
    u = user()
    for _ in range(5):
        status(u)
    assert ha.calls("GET", "/api/apps/me") == 1
    ya._app_cache["at"] -= ya._APP_FRESH_SEC
    status(u)
    assert ha.calls("GET", "/api/apps/me") == 2
    # HomeAuth down: what it said last stands, asked again every 15 s at most.
    ha.down = True
    ya._app_cache["at"] -= ya._APP_FRESH_SEC
    for _ in range(3):
        assert u["c"].post("/api/youtube/link", json={"return": "web"}).status_code == 200
    assert ha.calls("GET", "/api/apps/me") == 3
    ya._app_cache["failed"] -= ya._APP_RETRY_SEC
    ha.down = False
    ha.app["googleAvailable"] = False
    assert status(u) == {"available": False, "linked": False}
    assert ha.calls("GET", "/api/apps/me") == 4


# ── Connecting ─────────────────────────────────────────────────────────────────


def test_connect_goes_to_homeauths_page(user, ha):
    u = user()
    for mode, back in (("web", f"{APP_URL}/videos"), ("app", f"{APP_URL}/api/youtube/return")):
        parsed = urlparse(start(u, mode))
        assert f"{parsed.scheme}://{parsed.netloc}{parsed.path}" == f"{HOMEAUTH_PUBLIC}/connect/google"
        assert parse_qs(parsed.query) == {"app": ["musa"], "return": [back], "user": [u["uid"]]}
    # Nothing to send back to: HomeAuth keeps them on its account page.
    ha.app["appUrl"] = None
    ya._app_cache.clear()
    assert parse_qs(urlparse(start(u, "app")).query) == {"app": ["musa"], "user": [u["uid"]]}
    # Nothing about it is kept but that the user is on their way.
    assert ha.calls("GET", r"/api/apps/me/google/.+") == 0


def test_connect_names_the_user_it_is_for(user):
    # A2: the browser HomeAuth's page opens in may be signed in as someone
    # else; each user's link says who MUSA sent, so that page can tell.
    u, v = user(), user()
    assert u["uid"] != v["uid"]
    for who in (u, v):
        assert parse_qs(urlparse(start(who, "app")).query)["user"] == [who["uid"]]


def test_link_body_is_checked(user):
    u = user()
    assert u["c"].post("/api/youtube/link", json={"return": "tv"}).status_code == 422
    url = u["c"].post("/api/youtube/link").json()["url"]
    assert parse_qs(urlparse(url).query)["return"] == [f"{APP_URL}/videos"]  # web by default


def test_connecting_shows_the_account_and_syncs(user, g):
    g.subs = [sub_item(1), sub_item(2)]
    g.likes = [like_item("lk000000001", 1)]
    g.feeds[cid(1)] = atom(cid(1), "Canal 1", [("up000000001", "Nuevo", ago(1), False)])
    u = user()
    start(u, "app")
    assert status(u) == {"available": True, "linked": False}
    g.ha.connect(u["uid"])
    first = status(u)
    assert first["linked"] and first["state"] == "syncing" and first["channel"] is None
    s = status(u)
    assert s["available"] and s["linked"] and s["state"] == "ok"
    assert s["channel"] == {"title": "Rafa", "thumbnail": "https://yt3.ggpht.com/me"}
    assert (s["subscriptions"], s["likes"]) == (2, 1)
    assert s["synced_at"].endswith("Z") and "+" not in s["synced_at"]
    # The first sync read the new channels' feeds too.
    assert g.calls("www.youtube.com/feeds/videos.xml") == 2


def test_while_connecting_homeauth_is_asked_every_time(user, ha):
    u = user()
    start(u, "web")
    for _ in range(3):
        assert status(u)["linked"] is False
    assert ha.calls("GET", f"/api/apps/me/google/{u['uid']}") == 3
    ha.connect(u["uid"])
    assert status(u)["linked"] is True
    # Linked, the answer is kept a minute again.
    for _ in range(3):
        status(u)
    assert ha.calls("GET", f"/api/apps/me/google/{u['uid']}") == 4


def test_otherwise_homeauths_answer_is_kept_a_minute(user, ha):
    u = user()
    assert status(u)["linked"] is False
    # Connected in HomeAuth without going through MUSA: seen a minute later.
    ha.connect(u["uid"])
    assert status(u)["linked"] is False
    later(u)
    assert status(u)["linked"] is True
    assert ha.calls("GET", f"/api/apps/me/google/{u['uid']}") == 2


def test_a_google_account_musa_was_never_let_use_isnt_linked(user, ha):
    u = user()
    ha.connect(u["uid"])
    ha.people[u["uid"]]["granted"] = False  # connected for another app
    assert status(u) == {"available": True, "linked": False}
    ha.unknown.add(u["uid"])
    later(u)
    assert status(u) == {"available": True, "linked": False}
    assert rows("youtube_links", u["uid"]) == []


@pytest.mark.parametrize("change", ["disconnected", "musa removed", "missing scopes", "revoked at google",
                                    "unknown to homeauth"])
def test_whatever_homeauth_takes_away_is_revoked_until_connected_again(user, g, change):
    g.subs = [sub_item(1)]
    u = user()
    link(u, g)
    p = g.ha.people[u["uid"]]
    if change == "disconnected":
        p["connected"] = False
    elif change == "musa removed":
        p["granted"] = False
    elif change == "missing scopes":
        p["missing"] = ["https://www.googleapis.com/auth/youtube.force-ssl"]
    elif change == "unknown to homeauth":
        g.ha.unknown.add(u["uid"])
    else:
        p["state"] = "revoked"
    later(u)
    s = status(u)
    assert s["linked"] and s["state"] == "revoked"
    assert s["subscriptions"] == 1, "what was read stays until disconnected"
    # Revoked links wait for their owner; connecting again brings it back.
    assert u["uid"] not in db.youtube_due(time.time() + 10 * 86400, 1000)
    before = g.calls("www.googleapis.com/youtube/v3/channels")
    g.ha.unknown.discard(u["uid"])
    link(u, g)
    assert status(u)["state"] == "ok"
    assert g.calls("www.googleapis.com/youtube/v3/channels") == before + 1


def test_homeauth_down_leaves_the_link_as_it_was(user, g):
    u, v = user(), user()
    link(u, g)
    g.ha.down = True
    later()
    assert status(u)["state"] == "ok"
    assert status(v) == {"available": True, "linked": False}


def test_the_return_page(user):
    c = TestClient(app)
    for google_says, code, text in (
        ("connected", 200, "Cuenta conectada. Ya puedes volver a MUSA."),
        ("denied", 200, "No se ha conectado la cuenta. Ya puedes volver a MUSA."),
        ("error", 400, "No se ha podido conectar la cuenta. Vuelve a MUSA e inténtalo de nuevo."),
        (None, 400, "No se ha podido conectar la cuenta."),
    ):
        r = c.get("/api/youtube/return", params={"google": google_says} if google_says else {})
        assert r.status_code == code and text in r.text, google_says
        assert r.headers["content-type"].startswith("text/html")
        assert "<script" not in r.text and "#0d0420" in r.text
        assert "default-src 'none'" in r.headers["content-security-policy"]
        # The app's own Inter, from where the web build serves it.
        assert "url(/fonts/inter-latin.woff2)" in r.text and "font-family:Inter" in r.text
        assert "font-src 'self'" in r.headers["content-security-policy"]
        assert r.headers["cache-control"] == "no-store"
        assert r.headers["referrer-policy"] == "no-referrer"
    # Whatever it's told, the page changes nothing.
    u = user()
    c.get("/api/youtube/return", params={"google": "connected"})
    assert status(u)["linked"] is False
    assert TestClient(app).get("/api/youtube/oauth/callback").status_code == 404


def test_the_return_page_speaks_the_apps_language(user):
    # C10: the app says its language when it starts the link; without it, the
    # browser's Accept-Language decides, and Spanish when neither helps.
    c = TestClient(app)

    def page(params: dict, accept: str | None = None):
        r = c.get("/api/youtube/return", params=params, headers={"Accept-Language": accept} if accept else {})
        return r.status_code, r.text

    code, text = page({"google": "connected", "lang": "en"}, "es-ES,es;q=0.9")
    assert code == 200 and "Account connected. You can go back to MUSA now." in text and '<html lang="en">' in text
    code, text = page({"google": "denied"}, "en-GB,en;q=0.9,es;q=0.8")
    assert "The account wasn&#x27;t connected." in text and '<html lang="en">' in text
    code, text = page({"google": "error", "lang": "es"}, "en-US")
    assert code == 400 and "No se ha podido conectar la cuenta." in text and '<html lang="es">' in text
    assert "Cuenta conectada." in page({"google": "connected"}, "fr-FR,es;q=0.5,en;q=0.4")[1]
    assert "Account connected." in page({"google": "connected"}, "fr-FR, en;q=0.5")[1]
    for junk in ({"lang": "de"}, {"lang": "<script>"}):
        code, text = page({"google": "connected", **junk}, "x" * 2000)
        assert "Cuenta conectada." in text and "<script>" not in text

    # The app's language rides on the return URL HomeAuth sends the browser to.
    u = user()
    for lang, back in (("en", f"{APP_URL}/api/youtube/return?lang=en"), ("de", f"{APP_URL}/api/youtube/return"),
                       (None, f"{APP_URL}/api/youtube/return")):
        body = {"return": "app"} | ({"lang": lang} if lang else {})
        url = u["c"].post("/api/youtube/link", json=body).json()["url"]
        assert parse_qs(urlparse(url).query)["return"] == [back]
    web = u["c"].post("/api/youtube/link", json={"return": "web", "lang": "en"}).json()["url"]
    assert parse_qs(urlparse(web).query)["return"] == [f"{APP_URL}/videos"]


# ── Tokens ─────────────────────────────────────────────────────────────────────


def test_access_tokens_come_from_homeauth_and_stay_in_memory(user, g):
    u = user()
    link(u, g)
    token_path = f"/api/apps/me/google/{u['uid']}/token"
    assert g.ha.calls("POST", token_path) == 1
    asyncio.run(ya.sync(u["uid"], warm=False))
    assert g.ha.calls("POST", token_path) == 1, "kept in memory until a minute before it expires"
    ya._access[u["uid"]] = (ya._access[u["uid"]][0], time.monotonic() + 59)
    asyncio.run(ya.sync(u["uid"], warm=False))
    assert g.ha.calls("POST", token_path) == 2
    # Nothing about it is written: no column, and not in the database files.
    token = ya._access[u["uid"]][0]
    assert not {"refresh_token", "access_token"} & set(rows("youtube_links", u["uid"])[0])
    raw = pathlib.Path(db._DB_PATH).read_bytes() + pathlib.Path(db._DB_PATH + "-wal").read_bytes()
    assert token.encode() not in raw and b"ya29." not in raw


def test_a_token_google_refuses_is_asked_for_again_once(user, g):
    u = user()
    link(u, g)
    token_path = f"/api/apps/me/google/{u['uid']}/token"
    # HomeAuth keeps the token it gave: asked again, it must skip it.
    g.ha.keep_tokens = True
    before = g.ha.calls("POST", token_path)
    g.access.clear()
    asyncio.run(ya.sync(u["uid"], warm=False))
    assert g.ha.calls("POST", token_path) == before + 1 and g.ha.fresh_asks == 1
    assert status(u)["state"] == "ok"
    # Google refuses the fresh one too: an error, tried again in an hour, and
    # not revoked, which only HomeAuth says.
    g.ha.dead_tokens = True
    g.access.clear()
    g.ha.kept.clear()
    asyncio.run(ya.sync(u["uid"], warm=False))
    assert g.ha.fresh_asks == 2
    row = rows("youtube_links", u["uid"])[0]
    assert row["state"] == "error" and 3500 < row["next_sync_at"] - time.time() <= 3600


@pytest.mark.parametrize("http,code", [(404, "not_connected"), (403, "not_granted"), (409, "missing_scopes"),
                                       (410, "revoked"), (404, "unknown_user"), (410, None), (403, None)])
def test_tokens_homeauth_refuses_for_good_leave_it_revoked(user, g, http, code):
    g.subs = [sub_item(1)]
    u = user()
    link(u, g)
    ya._access.clear()
    g.ha.token_refusal = (http, code)
    asyncio.run(ya.sync(u["uid"], warm=False))
    row = rows("youtube_links", u["uid"])[0]
    assert row["state"] == "revoked" and row["subscriptions"] == 1


@pytest.mark.parametrize("http,code", [(503, "google_unavailable"), (429, None), (429, "rate_limited"),
                                       (500, None), (401, None)])
def test_trouble_getting_a_token_is_an_error_tried_again_in_an_hour(user, g, http, code):
    u = user()
    link(u, g)
    ya._access.clear()
    g.ha.token_refusal = (http, code)
    asyncio.run(ya.sync(u["uid"], warm=False))
    row = rows("youtube_links", u["uid"])[0]
    assert row["state"] == "error"
    assert 3500 < row["next_sync_at"] - time.time() <= 3600
    g.ha.token_refusal = None
    asyncio.run(ya.sync(u["uid"], warm=False))
    assert status(u)["state"] == "ok"


def test_homeauth_unreachable_for_a_token_is_an_error(user, g):
    u = user()
    link(u, g)
    ya._access.clear()
    g.ha.down = True
    asyncio.run(ya.sync(u["uid"], warm=False))
    assert rows("youtube_links", u["uid"])[0]["state"] == "error"


def test_feature_turned_off_in_homeauth_asks_what_musa_may_use_again(user, g):
    u = user()
    link(u, g)
    ya._access.clear()
    g.ha.app["googleAvailable"] = False
    asyncio.run(ya.sync(u["uid"], warm=False))
    assert rows("youtube_links", u["uid"])[0]["state"] == "error"
    assert status(u) == {"available": False, "linked": False}


def test_trouble_at_google_is_an_error_tried_again_in_an_hour(user, g):
    u = user()
    link(u, g)
    for reason in ("quotaExceeded", "insufficientPermissions"):
        g.api_status = 403
        g.api_reason = reason
        asyncio.run(ya.sync(u["uid"], warm=False))
        assert status(u)["state"] == "error"
        row = rows("youtube_links", u["uid"])[0]
        assert reason in row["error"]
        assert 3500 < row["next_sync_at"] - time.time() <= 3600
        g.api_status = None
        asyncio.run(ya.sync(u["uid"], warm=False))
        assert status(u)["state"] == "ok"


# ── Disconnect ─────────────────────────────────────────────────────────────────


def test_disconnecting_takes_musa_off_in_homeauth_and_wipes_everything(user, g):
    g.subs = [sub_item(1), sub_item(2)]
    g.likes = [like_item("lk000000001", 1)]
    g.feeds[cid(1)] = atom(cid(1), "Canal 1", [("up000000001", "Nuevo", ago(1), False)])
    u, other = user(), user()
    link(u, g)
    link(other, g)
    assert u["c"].post("/api/video/recommended/up000000001/dismiss").status_code == 204
    r = u["c"].delete("/api/youtube/link")
    assert r.status_code == 204 and r.content == b""
    assert g.ha.calls("DELETE", f"/api/apps/me/google/{u['uid']}") == 1
    # MUSA's grant goes; the Google connection stays in HomeAuth for the
    # user's other apps.
    assert g.ha.people[u["uid"]]["granted"] is False and g.ha.people[u["uid"]]["connected"] is True
    for table in ("youtube_links", "youtube_subscriptions", "youtube_likes", "video_dismissed"):
        assert rows(table, u["uid"]) == [], table
    assert u["uid"] not in ya._access
    assert status(u) == {"available": True, "linked": False}
    assert u["c"].get("/api/video/subscriptions").json() == {"items": []}
    # The other user keeps theirs, and the channels they follow keep their feeds.
    assert status(other)["subscriptions"] == 2
    assert db._get_conn().execute("SELECT 1 FROM youtube_uploads WHERE channel_id = ?", (cid(1),)).fetchone()


def test_disconnecting_while_homeauth_cant_be_told_changes_nothing(user, g):
    u = user()
    link(u, g)
    for trouble in ("down", 503):
        g.ha.down = trouble == "down"
        g.ha.unlink_status = 503 if trouble == 503 else 204
        assert u["c"].delete("/api/youtube/link").status_code == 503
        assert rows("youtube_links", u["uid"])
    g.ha.down, g.ha.unlink_status = False, 204
    assert u["c"].delete("/api/youtube/link").status_code == 204
    assert status(u)["linked"] is False
    assert u["c"].delete("/api/youtube/link").status_code == 204  # nothing left: still 204
    # HomeAuth not knowing the user, or the feature off there: nothing to undo.
    g.ha.unlink_status = 404
    assert u["c"].delete("/api/youtube/link").status_code == 204


def test_a_sync_that_ends_after_a_disconnect_writes_nothing(user, g):
    g.subs = [sub_item(1)]
    u = user()
    link(u, g)
    link_id = rows("youtube_links", u["uid"])[0]["link_id"]
    db.youtube_unlink(u["uid"])
    assert not db.youtube_store_sync(u["uid"], link_id, channel_title="x", channel_thumbnail=None,
                                     subscriptions=[{"channel_id": cid(9)}], likes=[], next_sync_at=0)
    assert rows("youtube_subscriptions", u["uid"]) == []


# ── Sync ───────────────────────────────────────────────────────────────────────


def test_sync_follows_the_pages_up_to_the_caps(user, g):
    u = user()
    link(u, g)
    g.subs = [sub_item(i) for i in range(2100)]
    g.subs.insert(60, sub_item(3))  # a repeat across pages
    g.likes = [like_item(f"lk{i:09d}", i % 7) for i in range(1100)]
    g.requests.clear()
    asyncio.run(ya.sync(u["uid"], warm=False))
    assert g.calls("www.googleapis.com/youtube/v3/subscriptions") == 41
    assert g.calls("www.googleapis.com/youtube/v3/videos") == 20
    tokens = [p.get("pageToken") for _, path, p in g.requests if path.endswith("/videos")]
    assert tokens == [None] + [str(50 * i) for i in range(1, 20)]
    s = status(u)
    assert (s["subscriptions"], s["likes"]) == (2000, 1000)
    likes = db.youtube_likes(u["uid"])
    assert likes[0] == {"video_id": "lk000000000", "title": "Like lk000000000", "channel_id": cid(0),
                        "channel": "Canal 0", "duration_sec": 605}
    assert len({r["channel_id"] for r in rows("youtube_subscriptions", u["uid"])}) == 2000


def test_an_account_without_a_channel_has_nothing_to_list(user, g):
    g.channel = None
    u = user()
    link(u, g)
    s = status(u)
    assert s["state"] == "ok" and s["channel"] is None and (s["subscriptions"], s["likes"]) == (0, 0)


def test_sync_now_is_at_most_once_a_minute(user, g):
    u = user()
    link(u, g)
    before = g.calls("www.googleapis.com/youtube/v3/channels")
    r = u["c"].post("/api/youtube/sync")
    assert r.status_code == 202
    assert g.calls("www.googleapis.com/youtube/v3/channels") == before + 1
    assert u["c"].post("/api/youtube/sync").status_code == 202
    assert g.calls("www.googleapis.com/youtube/v3/channels") == before + 1
    # A minute later it syncs again; someone else's limit is their own.
    ya._last_manual[u["uid"]] -= ya.MANUAL_SYNC_EVERY_SEC
    assert u["c"].post("/api/youtube/sync").status_code == 202
    assert g.calls("www.googleapis.com/youtube/v3/channels") == before + 2
    other = user()
    link(other, g)
    assert other["c"].post("/api/youtube/sync").status_code == 202
    assert g.calls("www.googleapis.com/youtube/v3/channels") == before + 4


def test_syncing_shows_while_it_runs(user, g):
    u = user()
    link(u, g)
    ya._syncing.add(u["uid"])
    try:
        assert status(u)["state"] == "syncing"
        assert u["c"].post("/api/youtube/sync").status_code == 202
    finally:
        ya._syncing.discard(u["uid"])


def test_the_background_syncs_who_is_due_and_spreads_them(user, g):
    a, b = user(), user()
    link(a, g)
    link(b, g)
    for row in (rows("youtube_links", a["uid"])[0], rows("youtube_links", b["uid"])[0]):
        assert abs(row["next_sync_at"] - time.time() - ya.SYNC_EVERY_SEC) <= 3600 + 5
    with db._write() as conn:
        conn.execute("UPDATE youtube_links SET next_sync_at = 0 WHERE user_id = ?", (a["uid"],))
    before = g.calls("www.googleapis.com/youtube/v3/channels")
    asyncio.run(ya.tick())
    assert g.calls("www.googleapis.com/youtube/v3/channels") == before + 1
    assert rows("youtube_links", a["uid"])[0]["next_sync_at"] > time.time() + 20 * 3600


def test_writes_leave_the_engine_and_explore_alone(user, g):
    g.subs = [sub_item(1)]
    g.feeds[cid(1)] = atom(cid(1), "Canal 1", [("up000000001", "Nuevo", ago(1), False)])
    u = user()
    status(u)  # the session's own "last seen", written once a while, is not ours
    gen = db.generation
    link(u, g)
    u["c"].post("/api/youtube/sync")
    u["c"].get("/api/video/subscriptions")
    u["c"].post("/api/video/recommended/up000000001/dismiss")
    u["c"].delete("/api/video/recommended/dismissed")
    u["c"].delete("/api/youtube/link")
    assert db.generation == gen


# ── Subscriptions ──────────────────────────────────────────────────────────────


def test_the_feed_fixture_is_read():
    items = ya.parse_feed(FEED)
    assert [i["video_id"] for i in items] == ["_ZUqEla8nko", "hUYP14z7zOQ", "pFWvGjPg9Us", "6C-xmYnZ_Rc", "q6fgVVmdpgY"]
    assert [i["short"] for i in items] == [True, False, True, False, False]
    assert items[1] == {"video_id": "hUYP14z7zOQ", "title": "I Recreated Video Games in Real Life",
                        "channel": "MrBeast", "published_at": "2026-12-16T17:00:07Z", "short": False}
    upcoming = FEED.replace(b'<media:statistics views="67795564"/>', b'<media:statistics views="0"/>')
    assert "_ZUqEla8nko" not in [i["video_id"] for i in ya.parse_feed(upcoming)]
    assert ya.parse_feed(b"<html>nope</html>") is None
    assert ya.parse_feed(b"not xml at all") is None


def test_subscriptions_newest_first_without_shorts_or_what_was_finished(user, g):
    g.subs = [sub_item(0, "MrBeast"), sub_item(1)]
    g.subs[0]["snippet"]["resourceId"]["channelId"] = FEED_CHANNEL
    g.feeds[FEED_CHANNEL] = FEED
    g.feeds[cid(1)] = atom(cid(1), "Canal 1", [
        ("up000000001", "Lo último", ago(0.5), False),
        ("up000000002", "Algo #Shorts", ago(0.6), False),
        ("up000000003", "Visto entero", ago(0.7), False),
        ("up000000004", "A medias", ago(0.8), False),
    ])
    u = user()
    link(u, g)
    db.put_video_history(u["uid"], "up000000003", title=None, channel=None, thumbnail=None,
                         duration_sec=600, position_sec=600)
    db.put_video_history(u["uid"], "up000000004", title=None, channel=None, thumbnail=None,
                         duration_sec=600, position_sec=100)
    r = u["c"].get("/api/video/subscriptions")
    assert r.status_code == 200
    items = r.json()["items"]
    assert [i["video_id"] for i in items] == ["up000000001", "up000000004", "hUYP14z7zOQ", "6C-xmYnZ_Rc", "q6fgVVmdpgY"]
    assert items[2] == {
        "video_id": "hUYP14z7zOQ", "title": "I Recreated Video Games in Real Life", "channel": "MrBeast",
        "duration_sec": None, "thumbnail": "https://i.ytimg.com/vi/hUYP14z7zOQ/mqdefault.jpg",
        "published_at": "2026-12-16T17:00:07Z",
    }
    assert items[1]["duration_sec"] == 600  # known from the history
    assert [i["video_id"] for i in u["c"].get("/api/video/subscriptions", params={"limit": 2}).json()["items"]] == \
        ["up000000001", "up000000004"]


def test_feeds_are_cached_per_channel_and_shared(user, g):
    g.subs = [sub_item(1)]
    g.feeds[cid(1)] = atom(cid(1), "Canal 1", [("up000000001", "Nuevo", ago(1), False)])
    a, b = user(), user()
    link(a, g)
    link(b, g)
    assert g.calls("www.youtube.com/feeds/videos.xml") == 1
    for u in (a, b, a):
        assert len(u["c"].get("/api/video/subscriptions").json()["items"]) == 1
    assert g.calls("www.youtube.com/feeds/videos.xml") == 1
    # An hour on, the shelf reads it again.
    with db._write() as conn:
        conn.execute("UPDATE youtube_feeds SET fetched_at = fetched_at - 3601")
    a["c"].get("/api/video/subscriptions")
    assert g.calls("www.youtube.com/feeds/videos.xml") == 2


def test_the_shelf_reads_a_few_stale_feeds_a_few_at_a_time(user, g):
    g.subs = [sub_item(i) for i in range(30)]
    for i in range(30):
        g.feeds[cid(i)] = atom(cid(i), f"Canal {i}", [(f"up{i:09d}", "Nuevo", ago(1 + i), False)])
    u = user()
    link(u, g)
    assert g.max_in_feed <= ya._FEED_PARALLEL
    with db._write() as conn:
        conn.execute("UPDATE youtube_feeds SET fetched_at = 0")
    g.requests.clear()
    g.feed_delay = 0.02
    g.max_in_feed = 0
    assert len(u["c"].get("/api/video/subscriptions").json()["items"]) == 30
    assert g.calls("www.youtube.com/feeds/videos.xml") == ya._FEEDS_PER_REQUEST
    assert 1 < g.max_in_feed <= ya._FEED_PARALLEL


def test_a_feed_that_fails_keeps_what_was_there(user, g):
    g.subs = [sub_item(1)]
    g.feeds[cid(1)] = atom(cid(1), "Canal 1", [("up000000001", "Nuevo", ago(1), False)])
    u = user()
    link(u, g)
    g.feeds[cid(1)] = b"<html>busy</html>"
    with db._write() as conn:
        conn.execute("UPDATE youtube_feeds SET fetched_at = 0")
    assert [i["video_id"] for i in u["c"].get("/api/video/subscriptions").json()["items"]] == ["up000000001"]


def test_subscriptions_are_each_users_own(user, g):
    g.subs = [sub_item(1)]
    g.feeds[cid(1)] = atom(cid(1), "Canal 1", [("up000000001", "Nuevo", ago(1), False)])
    a = user()
    link(a, g)
    g.subs = [sub_item(2)]
    g.feeds[cid(2)] = atom(cid(2), "Canal 2", [("up000000002", "Otro", ago(1), False)])
    b, c = user(), user()
    link(b, g)
    assert [i["video_id"] for i in a["c"].get("/api/video/subscriptions").json()["items"]] == ["up000000001"]
    assert [i["video_id"] for i in b["c"].get("/api/video/subscriptions").json()["items"]] == ["up000000002"]
    assert c["c"].get("/api/video/subscriptions").json() == {"items": []}
    assert status(c) == {"available": True, "linked": False}


# ── Para ti ────────────────────────────────────────────────────────────────────


def related_cached(video_id: str, items: list[dict]) -> None:
    vr._put(video_id, vr._Entry(items, None, time.monotonic() + 3600))


def card(vid: str, channel: str | None) -> dict:
    return vr.card(vid, f"t {vid}", channel, 600)


def recommended(u, **params) -> list[dict]:
    r = u["c"].get("/api/video/recommended", params=params)
    assert r.status_code == 200, r.text
    return r.json()["items"]


def ids(items: list[dict]) -> list[str]:
    return [i["video_id"] for i in items]


def test_ranking_follows_channel_affinity(user, g):
    g.subs = [sub_item(1, "Seguido")]
    g.likes = [like_item("lk000000001", 2, channel_title="Gustado"), like_item("lk000000002", 2, channel_title="Gustado")]
    u = user()
    link(u, g)
    db.put_video_history(u["uid"], "seen0000001", title="t", channel="Visto", thumbnail=None,
                         duration_sec=1200, position_sec=1200)
    # Further down the related list, but from channels the user is close to.
    related_cached("seen0000001", [card("ra000000001", "Nadie"), card("ra000000002", "Otro"),
                                   card("ra000000003", "Seguido"), card("ra000000004", "Gustado"),
                                   card("ra000000005", "Visto")])
    related_cached("lk000000001", [])
    related_cached("lk000000002", [])
    items = recommended(u)
    # Subscribed, then liked twice, then watched and finished in MUSA.
    assert ids(items) == ["ra000000003", "ra000000004", "ra000000005", "ra000000001", "ra000000002"]
    assert set(items[0]) == {"video_id", "title", "channel", "duration_sec", "thumbnail"}


def test_ranking_mixes_fresh_uploads_and_drops_whats_watched_liked_or_dismissed(user, g):
    g.subs = [sub_item(1, "Seguido")]
    g.likes = [like_item("lk000000001", 3, channel_title="Otro")]
    g.feeds[cid(1)] = atom(cid(1), "Seguido", [
        ("up000000001", "Hoy", ago(0.2), False),
        ("up000000002", "Visto", ago(0.3), False),
        ("up000000003", "Short", ago(0.1), True),
        ("up000000004", "Hace un año", ago(365), False),
    ])
    u = user()
    link(u, g)
    db.put_video_history(u["uid"], "up000000002", title="t", channel="Seguido", thumbnail=None,
                         duration_sec=600, position_sec=30)
    related_cached("up000000002", [card("lk000000001", "Otro"), card("rw000000001", "Otro"),
                                   card("rw000000002", "Tercero")])
    related_cached("lk000000001", [card("rl000000001", "Cuarto"), card("up000000002", "Seguido")])
    assert u["c"].post("/api/video/recommended/rw000000002/dismiss").status_code == 204
    items = ids(recommended(u))
    assert items[0] == "up000000001"
    assert set(items) == {"up000000001", "rw000000001", "rl000000001"}


def test_at_most_two_per_channel_in_the_first_24(user, g):
    g.subs = [sub_item(1, "Prolífico")]
    g.feeds[cid(1)] = atom(cid(1), "Prolífico", [(f"pp{i:09d}", "x", ago(i / 10), False) for i in range(15)])
    u = user()
    link(u, g)
    db.put_video_history(u["uid"], "seen0000001", title="t", channel="Otro", thumbnail=None,
                         duration_sec=600, position_sec=60)
    related_cached("seen0000001", [card(f"rr{i:09d}", f"Canal {i // 3}") for i in range(60)])
    items = recommended(u, limit=48)
    first = [i["channel"] for i in items[:24]]
    assert len(items[:24]) == 24
    assert max(first.count(c) for c in set(first)) == 2
    assert first.count("Prolífico") == 2
    assert len(items) == 48
    # Fewer than 24 different enough: the list stops short instead.
    v = user()
    link(v, g)
    db.put_video_history(v["uid"], "seen0000002", title="t", channel="Otro", thumbnail=None,
                         duration_sec=600, position_sec=60)
    related_cached("seen0000002", [card(f"ss{i:09d}", "Uno") for i in range(10)])
    got = recommended(v)
    assert [i["channel"] for i in got].count("Uno") == 2 and len(got) == 4


def signals(dismissed: dict) -> rec.Signals:
    return rec.Signals.of(subscriptions=[], likes=[], history=[], dismissed=dismissed)


def test_dismissing_a_channel_again_and_again_sinks_it():
    lists = [(1.0, [card("aa000000001", "Pesado"), card("bb000000001", "Otro")])]
    assert ids(rec.rank([], lists, signals({}), 24)) == ["aa000000001", "bb000000001"]
    once = {"xx000000001": "Pesado"}
    assert ids(rec.rank([], lists, signals(once), 24)) == ["bb000000001", "aa000000001"]
    thrice = {**once, "xx000000002": "Pesado", "xx000000003": "pesado"}
    assert signals(thrice).affinity("pesado") < signals(once).affinity("pesado") < 0


def test_like_seeds_are_the_latest_and_two_that_change_daily():
    likes = [{"video_id": f"lk{i:09d}", "title": None} for i in range(60)]
    day1 = rec.like_seeds("u", likes, dt.date(2026, 12, 20))
    assert [v for v, _ in day1[:3]] == ["lk000000000", "lk000000001", "lk000000002"]
    assert len(day1) == 5 and all(3 <= int(v[2:]) < 50 for v, _ in day1[3:])
    assert day1 == rec.like_seeds("u", likes, dt.date(2026, 12, 20))
    assert rec.like_seeds("u", [], dt.date(2026, 12, 20)) == []


def test_without_a_link_recommended_is_as_before_minus_dismissed(user, g):
    u = user()
    db.put_video_history(u["uid"], "seen0000001", title="t", channel=None, thumbnail=None,
                         duration_sec=600, position_sec=60)
    related_cached("seen0000001", [card("aa000000001", "Pesado"), card("bb000000001", "Otro"),
                                   card("cc000000001", "Pesado"), card("dd000000001", "Tercero")])
    assert ids(recommended(u)) == ["aa000000001", "bb000000001", "cc000000001", "dd000000001"]
    assert u["c"].post("/api/video/recommended/aa000000001/dismiss").status_code == 204
    assert ids(recommended(u)) == ["bb000000001", "cc000000001", "dd000000001"]
    # The channel came from what the user was shown.
    assert db.video_dismissed(u["uid"]) == {"aa000000001": "Pesado"}
    # Twice from one channel: the rest of it goes last.
    assert u["c"].post("/api/video/recommended/zz000000001/dismiss").status_code == 204
    with db._write() as conn:
        conn.execute("UPDATE video_dismissed SET channel = 'Pesado' WHERE user_id = ?", (u["uid"],))
    assert ids(recommended(u)) == ["bb000000001", "dd000000001", "cc000000001"]
    r = u["c"].delete("/api/video/recommended/dismissed")
    assert r.status_code == 204 and r.content == b""
    assert ids(recommended(u))[0] == "aa000000001"


def test_recommended_counts_the_users_dismissals(user, g):
    a, b = user(), user()
    count = lambda u: u["c"].get("/api/video/recommended").json()["dismissed"]
    assert count(a) == 0
    for vid in ("aa000000001", "bb000000001", "aa000000001"):
        assert a["c"].post(f"/api/video/recommended/{vid}/dismiss").status_code == 204
    # Each video once, with nothing to recommend, and nobody else's.
    assert count(a) == 2 and count(b) == 0
    g.subs = [sub_item(1, "Seguido")]
    link(a, g)
    assert count(a) == 2
    assert a["c"].delete("/api/video/recommended/dismissed").status_code == 204
    assert count(a) == 0


def test_dismiss_checks_the_id_and_is_each_users_own(user, g):
    a, b = user(), user()
    assert a["c"].post("/api/video/recommended/not-an-id/dismiss").status_code == 400
    assert a["c"].post("/api/video/recommended/aa000000001/dismiss").status_code == 204
    assert a["c"].post("/api/video/recommended/aa000000001/dismiss").status_code == 204  # again: still 204
    assert db.video_dismissed(b["uid"]) == {}
    db.put_video_history(b["uid"], "seen0000001", title="t", channel=None, thumbnail=None,
                         duration_sec=600, position_sec=60)
    related_cached("seen0000001", [card("aa000000001", "X")])
    assert ids(recommended(b)) == ["aa000000001"]


def test_recommended_is_each_users_own(user, g):
    g.subs = [sub_item(1, "Seguido")]
    g.feeds[cid(1)] = atom(cid(1), "Seguido", [("up000000001", "Hoy", ago(0.2), False)])
    a, b = user(), user()
    link(a, g)
    assert ids(recommended(a)) == ["up000000001"]
    assert recommended(b) == []
    g.subs = []
    link(b, g)
    assert recommended(b) == []


# ── Database ──────────────────────────────────────────────────────────────────


def test_dismissed_are_capped(user, monkeypatch):
    monkeypatch.setattr(db, "VIDEO_DISMISSED_MAX", 3)
    u = user()
    for i in range(5):
        db.video_dismiss(u["uid"], f"dd{i:09d}", None)
    assert set(db.video_dismissed(u["uid"])) == {"dd000000002", "dd000000003", "dd000000004"}


def test_migrations_create_the_tables_and_keep_no_google_token():
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript(db._SCHEMA)
    db._run_migrations(conn)
    conn.execute("UPDATE schema_meta SET version = 15")
    for t in ("youtube_links", "youtube_subscriptions", "youtube_likes",
              "youtube_feeds", "youtube_uploads", "video_dismissed"):
        conn.execute(f"DROP TABLE {t}")
    db._run_migrations(conn)
    assert conn.execute("SELECT version FROM schema_meta").fetchone()[0] >= 17
    names = {r[0] for r in conn.execute("SELECT name FROM sqlite_master")}
    assert {"youtube_links", "youtube_subscriptions", "youtube_likes",
            "youtube_feeds", "youtube_uploads", "video_dismissed", "idx_youtube_uploads_time"} <= names
    assert "youtube_oauth_states" not in names
    assert "refresh_token" not in {r[1] for r in conn.execute("PRAGMA table_info(youtube_links)")}
    assert not {"youtube_links", "video_dismissed"} & set(db.WATCHED_TABLES)


def test_the_move_to_homeauth_keeps_what_was_synced():
    """A database from when MUSA did its own sign-in: the sign-ins in
    progress and the refresh tokens go; the rest stays."""
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript(db._SCHEMA)
    for version, fn in db._MIGRATIONS:
        if version <= 16:
            fn(conn)
    conn.execute("CREATE TABLE schema_meta (version INTEGER NOT NULL)")
    conn.execute("INSERT INTO schema_meta (version) VALUES (16)")
    conn.execute(
        "INSERT INTO youtube_links (user_id, link_id, refresh_token, channel_title, state, subscriptions, likes,"
        " linked_at, next_sync_at) VALUES ('u1', 'l1', 'v1.sealed', 'Rafa', 'ok', 3, 4, '2026-12-20', 0)")
    conn.execute("INSERT INTO youtube_oauth_states VALUES ('h', 'u1', 'web', 'v', 0)")
    conn.execute("INSERT INTO youtube_subscriptions (user_id, channel_id) VALUES ('u1', ?)", (cid(1),))
    db._run_migrations(conn)
    row = dict(conn.execute("SELECT * FROM youtube_links").fetchone())
    assert "refresh_token" not in row
    assert (row["link_id"], row["channel_title"], row["subscriptions"], row["likes"]) == ("l1", "Rafa", 3, 4)
    assert conn.execute("SELECT COUNT(*) FROM youtube_subscriptions").fetchone()[0] == 1


def test_the_client_module_reads_google_errors(monkeypatch):
    answers = {
        "channels": (403, {"error": {"errors": [{"reason": "insufficientPermissions"}]}}),
        "videos": (401, {"error": {"errors": [{"reason": "authError"}]}}),
        "subscriptions": (403, {"error": {"errors": [{"reason": "quotaExceeded"}]}}),
    }

    async def h(request):
        status, body = answers[request.url.path.rsplit("/", 1)[-1]]
        return httpx.Response(status, json=body)

    monkeypatch.setattr(google, "_transport", httpx.MockTransport(h))

    async def main():
        google._client_state.clear()
        with pytest.raises(google.GoogleError) as e:
            await google.api("t", "channels", {})
        assert e.value.reason == "insufficientPermissions" and not isinstance(e.value, google.Unauthorized)
        with pytest.raises(google.Unauthorized):
            await google.api("t", "videos", {})
        with pytest.raises(google.GoogleError) as e:
            await google.api("t", "subscriptions", {})
        assert e.value.reason == "quotaExceeded"

    asyncio.run(main())


def test_the_homeauth_client_reads_its_answers(monkeypatch):
    answers = {
        "/api/apps/me": (200, {"name": "musa", "appUrl": "https://musa.test/", "googleScopes": ["a", 3, "b"],
                               "googleAvailable": True}),
        "/api/apps/me/google/u%2F1": (200, {"connected": True, "granted": True, "email": "a@b.c", "state": "ok",
                                            "missingScopes": []}),
        "/api/apps/me/google/gone": (404, {"status": 404}),
        "/api/apps/me/google/u%2F1/token": (200, {"accessToken": "ya29.x", "expiresIn": 1200, "scopes": ["a"],
                                                  "email": "a@b.c"}),
        "/api/apps/me/google/off/token": (404, {"status": 404, "code": "feature_off"}),
        "/api/apps/me/google/old/token": (410, {"status": 410, "error": "Gone"}),
        "/api/apps/me/google/busy/token": (429, {"status": 429}),
        "/api/apps/me/google/u%2F1/token?fresh=true": (200, {"accessToken": "ya29.y", "expiresIn": 0}),
    }
    seen = []

    def h(request):
        seen.append(request.headers.get("x-api-key"))
        status, body = answers[request.url.raw_path.decode()]
        return httpx.Response(status, json=body)

    monkeypatch.setattr(config, "HOMEAUTH_APP_API_KEY", "k")
    monkeypatch.setattr(homeauth, "_transport", httpx.MockTransport(h))
    assert homeauth.app_info() == homeauth.AppInfo("musa", "https://musa.test", ("a", "b"), True)
    got = homeauth.google_link("u/1")
    assert got.usable and got.email == "a@b.c"
    assert homeauth.google_link("gone") is None
    assert homeauth.google_token("u/1") == homeauth.GoogleToken("ya29.x", 1200, ("a",))
    assert homeauth.google_token("u/1", fresh=True) == homeauth.GoogleToken("ya29.y", 300, ())
    for who, code in (("off", "feature_off"), ("old", "revoked"), ("busy", "google_unavailable")):
        with pytest.raises(homeauth.HomeAuthError) as e:
            homeauth.google_token(who)
        assert e.value.reason == code, who
    assert set(seen) == {"k"}
    for link, why in ((homeauth.GoogleLink(False, False, None, None, ()), "not_connected"),
                      (homeauth.GoogleLink(True, False, None, "ok", ()), "not_granted"),
                      (homeauth.GoogleLink(True, True, None, "ok", ("x",)), "missing_scopes"),
                      (homeauth.GoogleLink(True, True, None, "revoked", ()), "revoked")):
        assert not link.usable and link.why_not == why
