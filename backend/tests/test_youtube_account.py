"""«Conectar con Google» (docs/YOUTUBE-ACCOUNT.md). Google is a fake behind an
httpx MockTransport: its OAuth endpoints (PKCE checked), the Data API with
paging, and the RSS feeds, one of them a trimmed real one
(tests/fixtures/yt_feed_channel.xml). Nothing here goes to the network."""
import asyncio
import base64
import datetime as dt
import hashlib
import pathlib
import sqlite3
import time
from urllib.parse import parse_qs, urlparse

import httpx
import pytest
from fastapi.testclient import TestClient

from src import config, db, token_box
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
CALLBACK = "/api/youtube/oauth/callback"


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


class Google:
    """Google as far as MUSA uses it."""

    def __init__(self):
        self.n = 0
        self.codes: dict[str, tuple[str, str]] = {}  # code -> (challenge, redirect_uri)
        self.refresh_alive: dict[str, bool] = {}
        self.access: set[str] = set()
        self.revoked: list[str] = []
        self.revoke_status = 200
        self.requests: list[tuple[str, str, dict]] = []
        self.channel = {"snippet": {"title": "Rafa", "thumbnails": {"default": {"url": "https://yt3.ggpht.com/me"}}}}
        self.subs: list[dict] = []
        self.likes: list[dict] = []
        self.feeds: dict[str, bytes] = {}
        self.api_status: int | None = None
        self.api_reason = "backendError"
        self.scope = google.SCOPE
        self.give_refresh = True
        self.feed_delay = 0.0
        self.in_feed = 0
        self.max_in_feed = 0
        # Whose Google account signs in at the consent page, and whose each
        # token is: playlists are visible by owner.
        self.account = "main"
        self.owner: dict[str, str] = {}
        self.bearers: list[tuple[str, str | None]] = []  # (resource, account of the token)
        self.playlists: dict[str, dict] = {}
        self.liked_items: dict[str, list[tuple[str, str, str | None]]] = {}
        self.durations: dict[str, str] = {}
        self.items_status: int | None = None
        self.ll_status: int | None = None

    def authorize(self, url: str) -> tuple[str, str]:
        """The user says yes on the consent page: (state, code)."""
        q = {k: v[0] for k, v in parse_qs(urlparse(url).query).items()}
        self.n += 1
        code = f"code-{self.n}"
        self.codes[code] = (q["code_challenge"], q["redirect_uri"])
        return q["state"], code

    def kill(self) -> None:
        for k in self.refresh_alive:
            self.refresh_alive[k] = False
        self.access.clear()

    def calls(self, path: str) -> int:
        return sum(1 for _, p, _ in self.requests if p == path)

    def _tokens(self, *, with_refresh: bool, account: str) -> dict:
        self.n += 1
        access = f"at-{self.n}"
        self.access.add(access)
        self.owner[access] = account
        body = {"access_token": access, "expires_in": 3599, "scope": self.scope, "token_type": "Bearer"}
        if with_refresh:
            body["refresh_token"] = f"1//rt-{self.n}-secret"
            self.refresh_alive[body["refresh_token"]] = True
            self.owner[body["refresh_token"]] = account
        return body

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
        if path == "oauth2.googleapis.com/token":
            form = {k: v[0] for k, v in parse_qs(request.content.decode()).items()}
            assert form["client_id"] == "cid" and form["client_secret"] == "csecret"
            if form["grant_type"] == "authorization_code":
                challenge, redirect = self.codes.pop(form["code"], (None, None))
                verifier = form.get("code_verifier", "")
                proof = base64.urlsafe_b64encode(hashlib.sha256(verifier.encode()).digest()).rstrip(b"=").decode()
                if challenge is None or proof != challenge or redirect != form["redirect_uri"]:
                    return httpx.Response(400, json={"error": "invalid_grant"})
                return httpx.Response(200, json=self._tokens(with_refresh=self.give_refresh, account=self.account))
            if not self.refresh_alive.get(form["refresh_token"]):
                return httpx.Response(400, json={"error": "invalid_grant", "error_description": "Token has been expired or revoked."})
            return httpx.Response(200, json=self._tokens(with_refresh=False, account=self.owner[form["refresh_token"]]))
        if path == "oauth2.googleapis.com/revoke":
            token = parse_qs(request.content.decode())["token"][0]
            self.revoked.append(token)
            self.refresh_alive.pop(token, None)
            return httpx.Response(self.revoke_status, json={})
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


@pytest.fixture(autouse=True)
def g(monkeypatch):
    fake = Google()
    monkeypatch.setattr(config, "GOOGLE_OAUTH_CLIENT_ID", "cid")
    monkeypatch.setattr(config, "GOOGLE_OAUTH_CLIENT_SECRET", "csecret")
    monkeypatch.setattr(google, "_transport", httpx.MockTransport(fake))
    monkeypatch.setattr(vr, "_transport", httpx.MockTransport(_no_youtube))
    monkeypatch.setattr(video_routes, "_related_limiter", SlidingWindowLimiter(1000, 60))
    for state in (google._client_state, vr._cache, vr._inflight, vr._client_state, ya._feeds):
        state.clear()
    # Feeds are shared by everyone who follows the channel: each test starts
    # with none read.
    with db._write(quiet=True) as conn:
        conn.execute("DELETE FROM youtube_feeds")
        conn.execute("DELETE FROM youtube_uploads")
    yield fake
    for state in (google._client_state, vr._cache, vr._inflight, vr._client_state, ya._feeds):
        state.clear()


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


def callback(state, code=None, *, client=None, **extra):
    params = {"state": state, **({"code": code} if code else {}), **extra}
    return (client or TestClient(app)).get(CALLBACK, params=params, follow_redirects=False)


def link(u, g, mode="app") -> httpx.Response:
    state, code = g.authorize(start(u, mode))
    r = callback(state, code)
    assert r.status_code == (200 if mode == "app" else 303), r.text
    return r


def status(u) -> dict:
    r = u["c"].get("/api/youtube/link")
    assert r.status_code == 200, r.text
    return r.json()


def rows(table: str, uid: str) -> list[dict]:
    return [dict(r) for r in db._get_conn().execute(f"SELECT * FROM {table} WHERE user_id = ?", (uid,))]


# ── Link and status ────────────────────────────────────────────────────────────


def test_unconfigured_the_feature_is_off(user, monkeypatch):
    monkeypatch.setattr(config, "GOOGLE_OAUTH_CLIENT_SECRET", "")
    u = user()
    assert status(u) == {"available": False, "linked": False}
    assert u["c"].post("/api/youtube/link", json={"return": "web"}).status_code == 404
    assert u["c"].post("/api/youtube/sync").status_code == 404
    assert u["c"].get("/api/video/subscriptions").json() == {"items": []}


def test_everything_but_the_callback_needs_a_session():
    c = TestClient(app)
    assert c.get("/api/youtube/link").status_code == 401
    assert c.post("/api/youtube/link", json={"return": "web"}).status_code == 401
    assert c.delete("/api/youtube/link").status_code == 401
    assert c.post("/api/youtube/sync").status_code == 401
    assert c.get("/api/video/subscriptions").status_code == 401
    assert c.post("/api/video/recommended/nb-ex_m8C4I/dismiss").status_code == 401
    assert c.delete("/api/video/recommended/dismissed").status_code == 401


def test_configured_but_not_linked(user):
    u = user()
    assert status(u) == {"available": True, "linked": False}
    assert u["c"].post("/api/youtube/sync").status_code == 409


def test_the_consent_url(user):
    u = user()
    url = start(u)
    parsed = urlparse(url)
    assert f"{parsed.scheme}://{parsed.netloc}{parsed.path}" == "https://accounts.google.com/o/oauth2/v2/auth"
    q = {k: v[0] for k, v in parse_qs(parsed.query).items()}
    assert q["client_id"] == "cid"
    assert q["redirect_uri"] == f"{config.PUBLIC_ORIGIN}/api/youtube/oauth/callback"
    assert q["scope"] == "https://www.googleapis.com/auth/youtube.readonly"
    assert (q["response_type"], q["access_type"], q["prompt"]) == ("code", "offline", "consent")
    assert q["code_challenge_method"] == "S256" and len(q["code_challenge"]) == 43
    assert len(q["state"]) >= 40
    # Random every time, and only its hash is kept.
    assert parse_qs(urlparse(start(u)).query)["state"][0] != q["state"]
    kept = {r["state"] for r in rows("youtube_oauth_states", u["uid"])}
    assert q["state"] not in kept and hashlib.sha256(q["state"].encode()).hexdigest() in kept


def test_link_body_is_checked(user):
    u = user()
    assert u["c"].post("/api/youtube/link", json={"return": "tv"}).status_code == 422
    assert u["c"].post("/api/youtube/link").status_code == 200  # web by default


def test_a_user_keeps_few_sign_ins_in_progress(user):
    u = user()
    for _ in range(8):
        start(u)
    assert len(rows("youtube_oauth_states", u["uid"])) == ya._STATES_PER_USER


def test_linking_from_the_app_syncs_and_shows_the_account(user, g):
    g.subs = [sub_item(1), sub_item(2)]
    g.likes = [like_item("lk000000001", 1)]
    g.feeds[cid(1)] = atom(cid(1), "Canal 1", [("up000000001", "Nuevo", ago(1), False)])
    u = user()
    r = link(u, g, "app")
    assert r.headers["content-type"].startswith("text/html")
    assert "Cuenta conectada. Ya puedes volver a MUSA." in r.text
    assert "<script" not in r.text and "#0d0420" in r.text
    assert "default-src 'none'" in r.headers["content-security-policy"]
    # The app's own Inter, from where the web build serves it.
    assert "url(/fonts/inter-latin.woff2)" in r.text and "font-family:Inter" in r.text
    assert "font-src 'self'" in r.headers["content-security-policy"]
    assert r.headers["cache-control"] == "no-store"
    s = status(u)
    assert s["available"] and s["linked"] and s["state"] == "ok"
    assert s["channel"] == {"title": "Rafa", "thumbnail": "https://yt3.ggpht.com/me"}
    assert (s["subscriptions"], s["likes"]) == (2, 1)
    assert s["synced_at"].endswith("Z") and "+" not in s["synced_at"]
    # The first sync read the new channels' feeds too.
    assert g.calls("www.youtube.com/feeds/videos.xml") == 2


def test_linking_from_the_web_goes_back_to_the_videos_zone(user, g):
    u = user()
    r = link(u, g, "web")
    assert r.status_code == 303 and r.headers["location"] == "/videos?youtube=linked"
    assert r.headers["referrer-policy"] == "no-referrer"
    assert status(u)["linked"]


def test_a_failed_callback_says_so_both_ways(user, g):
    u = user()
    state, _ = g.authorize(start(u, "web"))
    r = callback(state, error="access_denied")
    assert r.status_code == 303 and r.headers["location"] == "/videos?youtube=error"
    state, _ = g.authorize(start(u, "app"))
    r = callback(state, "a-code-google-never-gave")
    assert r.status_code == 400 and "No se ha podido conectar la cuenta" in r.text
    assert "<script" not in r.text
    assert status(u) == {"available": True, "linked": False}


def test_the_state_is_used_once(user, g):
    u = user()
    state, code = g.authorize(start(u, "app"))
    assert callback(state, code).status_code == 200
    # The same state again, even with a code Google would take: refused.
    g.codes["fresh-code"] = next(iter(g.codes.values()), ("x", "y"))
    r = callback(state, "fresh-code")
    assert r.status_code == 400 and "No se ha podido" in r.text


def test_the_state_expires_after_ten_minutes(user, g):
    assert ya.STATE_TTL_SEC == 600
    u = user()
    state, code = g.authorize(start(u, "web"))
    with db._write() as conn:
        conn.execute("UPDATE youtube_oauth_states SET expires_at = ? WHERE user_id = ?", (time.time() - 1, u["uid"]))
    r = callback(state, code)
    # Expired, the state names nobody: the neutral page, and it is gone.
    assert r.status_code == 400 and "No se ha podido" in r.text
    assert rows("youtube_oauth_states", u["uid"]) == []
    assert status(u)["linked"] is False


def test_unknown_or_missing_states_are_refused():
    for params in ({"state": "made-up", "code": "x"}, {"code": "x"}, {}):
        r = TestClient(app).get(CALLBACK, params=params, follow_redirects=False)
        assert r.status_code == 400 and "No se ha podido" in r.text


def test_pkce_the_verifier_must_match(user, g, monkeypatch):
    u = user()
    state, code = g.authorize(start(u, "app"))
    with db._write() as conn:
        conn.execute("UPDATE youtube_oauth_states SET verifier = 'not-the-one' WHERE user_id = ?", (u["uid"],))
    assert callback(state, code).status_code == 400
    assert status(u)["linked"] is False


def test_without_the_scope_or_a_refresh_token_nothing_is_linked(user, g):
    u = user()
    g.scope = "openid"
    state, code = g.authorize(start(u, "app"))
    assert callback(state, code).status_code == 400
    assert g.revoked, "a grant without the scope is given back"
    g.scope, g.give_refresh = google.SCOPE, False
    state, code = g.authorize(start(u, "app"))
    assert callback(state, code).status_code == 400
    assert status(u)["linked"] is False


def test_the_state_links_its_own_user_and_a_web_session_must_match(user, g):
    a, b = user(), user()
    state, code = g.authorize(start(a, "app"))
    # Whoever's browser finishes it, the state names a.
    assert callback(state, code, client=b["c"]).status_code == 200
    assert status(a)["linked"] and not status(b)["linked"]
    # On the web, the browser coming back is the one that asked.
    state, code = g.authorize(start(a, "web"))
    r = callback(state, code, client=b["c"])
    assert r.headers["location"] == "/videos?youtube=error"


# ── Tokens ─────────────────────────────────────────────────────────────────────


def test_refresh_tokens_are_encrypted_in_the_database(user, g):
    u = user()
    link(u, g)
    plain = next(t for t in g.refresh_alive)
    stored = rows("youtube_links", u["uid"])[0]["refresh_token"]
    assert stored.startswith("v1.") and plain not in stored and "secret" not in stored
    raw = pathlib.Path(db._DB_PATH).read_bytes() + pathlib.Path(db._DB_PATH + "-wal").read_bytes()
    assert plain.encode() not in raw
    assert token_box.open_(stored, u["uid"]) == plain
    # Bound to its owner: on another user's row it doesn't open.
    assert token_box.open_(stored, "someone-else") is None


def test_access_tokens_are_refreshed_when_needed(user, g):
    u = user()
    link(u, g)
    ya._access.pop(u["uid"])  # a restart
    before = g.calls("oauth2.googleapis.com/token")
    asyncio.run(ya.sync(u["uid"], warm=False))
    assert g.calls("oauth2.googleapis.com/token") == before + 1
    assert status(u)["state"] == "ok"
    # An access token Google stops taking: refreshed once, and the call goes on.
    g.access.clear()
    asyncio.run(ya.sync(u["uid"], warm=False))
    assert g.calls("oauth2.googleapis.com/token") == before + 2
    assert status(u)["state"] == "ok"


def test_a_dead_refresh_token_is_revoked(user, g):
    g.subs = [sub_item(1)]
    u = user()
    link(u, g)
    g.kill()
    ya._access.pop(u["uid"])
    asyncio.run(ya.sync(u["uid"], warm=False))
    s = status(u)
    assert s["linked"] and s["state"] == "revoked"
    assert s["subscriptions"] == 1, "what was read stays until disconnected"
    assert rows("youtube_links", u["uid"])[0]["refresh_token"] is None
    # Revoked links wait for their owner; connecting again brings it back.
    assert u["uid"] not in db.youtube_due(time.time() + 10 * 86400, 1000)
    link(u, g)
    assert status(u)["state"] == "ok"


def test_a_key_that_changed_reads_as_revoked(user, g, monkeypatch):
    u = user()
    link(u, g)
    ya._access.pop(u["uid"])
    monkeypatch.setattr(config, "GOOGLE_OAUTH_TOKEN_KEY", "another key")
    monkeypatch.setattr(token_box, "_box", {})
    asyncio.run(ya.sync(u["uid"], warm=False))
    assert status(u)["state"] == "revoked"


def test_trouble_at_google_is_an_error_tried_again_in_an_hour(user, g):
    u = user()
    link(u, g)
    g.api_status = 403
    g.api_reason = "quotaExceeded"
    asyncio.run(ya.sync(u["uid"], warm=False))
    assert status(u)["state"] == "error"
    row = rows("youtube_links", u["uid"])[0]
    assert "quotaExceeded" in row["error"]
    assert 3500 < row["next_sync_at"] - time.time() <= 3600
    g.api_status = None
    asyncio.run(ya.sync(u["uid"], warm=False))
    assert status(u)["state"] == "ok"


def test_linking_again_revokes_the_previous_grant(user, g):
    u = user()
    link(u, g)
    first = next(iter(g.refresh_alive))
    link(u, g)
    assert first in g.revoked


# ── Disconnect ─────────────────────────────────────────────────────────────────


def test_disconnecting_revokes_and_wipes_everything(user, g):
    g.subs = [sub_item(1), sub_item(2)]
    g.likes = [like_item("lk000000001", 1)]
    g.feeds[cid(1)] = atom(cid(1), "Canal 1", [("up000000001", "Nuevo", ago(1), False)])
    u, other = user(), user()
    link(u, g)
    link(other, g)
    token = token_box.open_(rows("youtube_links", u["uid"])[0]["refresh_token"], u["uid"])
    assert u["c"].post("/api/video/recommended/up000000001/dismiss").status_code == 204
    start(u)
    r = u["c"].delete("/api/youtube/link")
    assert r.status_code == 204 and r.content == b""
    assert token in g.revoked
    for table in ("youtube_links", "youtube_subscriptions", "youtube_likes", "youtube_oauth_states", "video_dismissed"):
        assert rows(table, u["uid"]) == [], table
    assert status(u) == {"available": True, "linked": False}
    assert u["c"].get("/api/video/subscriptions").json() == {"items": []}
    # The other user keeps theirs, and the channels they follow keep their feeds.
    assert status(other)["subscriptions"] == 2
    assert db._get_conn().execute("SELECT 1 FROM youtube_uploads WHERE channel_id = ?", (cid(1),)).fetchone()


def test_a_failed_revoke_still_disconnects(user, g):
    u = user()
    link(u, g)
    g.revoke_status = 503
    assert u["c"].delete("/api/youtube/link").status_code == 204
    assert status(u)["linked"] is False
    assert u["c"].delete("/api/youtube/link").status_code == 204  # nothing left: still 204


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


def test_migration_creates_the_tables_on_an_older_database():
    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript(db._SCHEMA)
    db._run_migrations(conn)
    conn.execute("UPDATE schema_meta SET version = 15")
    for t in ("youtube_links", "youtube_oauth_states", "youtube_subscriptions", "youtube_likes",
              "youtube_feeds", "youtube_uploads", "video_dismissed"):
        conn.execute(f"DROP TABLE {t}")
    db._run_migrations(conn)
    assert conn.execute("SELECT version FROM schema_meta").fetchone()[0] >= 16
    names = {r[0] for r in conn.execute("SELECT name FROM sqlite_master")}
    assert {"youtube_links", "youtube_oauth_states", "youtube_subscriptions", "youtube_likes",
            "youtube_feeds", "youtube_uploads", "video_dismissed", "idx_youtube_uploads_time"} <= names
    assert not {"youtube_links", "video_dismissed"} & set(db.WATCHED_TABLES)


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
        with pytest.raises(google.Revoked):
            await google.api("t", "channels", {})
        with pytest.raises(google.Unauthorized):
            await google.api("t", "videos", {})
        with pytest.raises(google.GoogleError) as e:
            await google.api("t", "subscriptions", {})
        assert e.value.reason == "quotaExceeded" and not isinstance(e.value, google.Revoked)

    asyncio.run(main())
