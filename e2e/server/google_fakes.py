"""HomeAuth's Google accounts and Google's YouTube, as far as «Conectar con
Google» uses them (backend/src/youtube_account.py), so the server's own
/api/youtube/* and /api/video/* routes run for real:

  HomeAuth, for apps   /api/apps/me and /api/apps/me/google/{user}[/token],
                       on the fake HomeAuth host of fakes.py, beside its
                       sign-in: what MUSA may use, each person's account, the
                       tokens it hands out and MUSA's grant
  HomeAuth, its pages  /__e2e/homeauth/connect/google (and /account), served
                       here, where HOMEAUTH_PUBLIC_URL points the browser: it
                       says yes, says no (Cancelar) or shows both, as the test
                       asks, and sends the browser back with ?google=…
  Data API             channels, subscriptions and liked videos, 50 a page,
                       behind google_youtube._transport
  RSS                  each channel's uploads feed, the same way

Google's sign-in is HomeAuth's business, so there's no fake of it: connecting
on the fake page is what HomeAuth's page, Google's consent and HomeAuth's
callback leave behind together.

The account, "Dev en YouTube", follows the channels of world.json's
subscription_videos and some more with nothing new (48 in all), and has liked
1,204 videos (the server reads the newest 1,000).

The feature starts off, as when HomeAuth has no Google client.
`POST /__e2e/youtube` turns it on and sets the caller's account up:

  {"available": true, "consent": "allow" | "cancel" | "page", "sync_sec": 1.5,
   "link": {"state": "ok" | "revoked" | "error", "synced_ago_sec": 3600} | null,
   "homeauth": {"connected": true, "granted": true, "state": "ok" | "revoked"}}

`sync_sec` is how long Google takes to answer a sync's first call, so that
"Syncing" can be seen. `link` connects in HomeAuth and syncs through the
server's own code, dates that sync back, and for "revoked" or "error" syncs
again with HomeAuth refusing the token or Google failing. `homeauth` changes
the account on HomeAuth's side only, as the person would on its account page.
`GET /__e2e/youtube` says how many times the server was asked where to
connect, what the user dismissed, what GET /api/youtube/link answers and what
HomeAuth has. `reset` puts it all back.
"""
from __future__ import annotations

import asyncio
import html
import itertools
from datetime import datetime, timedelta, timezone
from urllib.parse import urlencode
from xml.sax.saxutils import escape, quoteattr

import httpx
from fastapi import APIRouter, Body, Depends, HTTPException, Request
from fastapi.responses import HTMLResponse, RedirectResponse

import world as W

APP_NAME = "musa"
SCOPE = "https://www.googleapis.com/auth/youtube.readonly"
CHANNEL = {"title": "Dev en YouTube", "thumbnail": "https://yt3.ggpht.com/e2e-dev-channel=s88"}
SUBSCRIPTIONS = 48
LIKES = 1204


def channel_id(i: int) -> str:
    return f"UCe2e{i:019d}"


# The channels with uploads first, then the quiet ones.
_NAMES = list(dict.fromkeys(v["channel"] for v in W.SUBSCRIPTION_VIDEOS))
_NAMES += [f"Quiet Channel {i}" for i in range(len(_NAMES) + 1, SUBSCRIPTIONS + 1)]
_CHANNELS = {channel_id(i): name for i, name in enumerate(_NAMES)}
_CHANNEL_OF = {name: cid for cid, name in _CHANNELS.items()}


def _subscription_items() -> list[dict]:
    return [{"snippet": {
        "title": name,
        "resourceId": {"kind": "youtube#channel", "channelId": cid},
        "thumbnails": {"default": {"url": f"https://yt3.ggpht.com/e2e-{cid}=s88"}},
    }} for cid, name in _CHANNELS.items()]


def _like_items() -> list[dict]:
    """The newest like first, spread over the channels with uploads."""
    busy = _NAMES[:len(set(v["channel"] for v in W.SUBSCRIPTION_VIDEOS))]
    return [{
        "id": f"lk{i:09d}",
        "snippet": {"title": f"Liked video {i + 1}", "channelId": _CHANNEL_OF[busy[i % len(busy)]],
                    "channelTitle": busy[i % len(busy)]},
        "contentDetails": {"duration": "PT8M20S"},
    } for i in range(LIKES)]


_SUBS = _subscription_items()
_LIKES = _like_items()

_DEFAULTS = {"available": False, "consent": "allow", "sync_sec": 1.5}
_cfg: dict = dict(_DEFAULTS)
_app = {"url": ""}  # the app's origin in HomeAuth: where the browser loads it
_accounts: dict[str, dict] = {}  # user id -> the Google account HomeAuth has for them
_access: set[str] = set()
_mode = {"failing": False, "quick": False}
_starts = {"n": 0}
_n = itertools.count(1)


def reset() -> None:
    from src import video_recommend as rec
    from src import youtube_account as ya

    _cfg.clear()
    _cfg.update(_DEFAULTS)
    _accounts.clear()
    _access.clear()
    _mode.update(failing=False, quick=False)
    _starts["n"] = 0
    _forget_server()
    # The cards the server served the last test.
    rec._served.clear()
    ya._last_manual.clear()


def _forget_server() -> None:
    """What the server remembers of HomeAuth and of its tokens: asked again."""
    from src import youtube_account as ya

    for memory in (ya._app_cache, ya._link_cache, ya._pending, ya._access):
        memory.clear()
    ya._syncing.clear()


# ── HomeAuth, for apps ─────────────────────────────────────────────────────────


def _ha(request: httpx.Request, status: int, body: dict | None = None) -> httpx.Response:
    return httpx.Response(status, json=body, request=request) if body is not None \
        else httpx.Response(status, request=request)


def _refused(request: httpx.Request, status: int, code: str) -> httpx.Response:
    return _ha(request, status, {"status": status, "error": "Refused", "code": code,
                                 "message": code, "path": request.url.path})


def _token(request: httpx.Request, account: dict | None) -> httpx.Response:
    if not _cfg["available"]:
        return _refused(request, 404, "feature_off")
    if not account or not account["connected"]:
        return _refused(request, 404, "not_connected")
    if not account["granted"]:
        return _refused(request, 403, "not_granted")
    if account["state"] == "revoked":
        return _refused(request, 410, "revoked")
    token = f"ya29.e2e-{next(_n)}"
    _access.add(token)
    return _ha(request, 200, {"accessToken": token, "expiresIn": 3599, "scopes": [SCOPE],
                              "email": "dev@gmail.example"})


def homeauth_apps(request: httpx.Request) -> httpx.Response:
    """HomeAuth's API for apps (X-Api-Key), as far as MUSA uses it."""
    import os

    if request.headers.get("x-api-key") != os.environ.get("HOMEAUTH_APP_API_KEY"):
        return _ha(request, 401, {"status": 401, "error": "Unauthorized"})
    parts = request.url.path.strip("/").split("/")  # api apps me [google user [token]]
    if parts == ["api", "apps", "me"]:
        on = bool(_cfg["available"])
        return _ha(request, 200, {"name": APP_NAME, "appUrl": _app["url"] or None,
                                  "googleScopes": [SCOPE] if on else [], "googleAvailable": on})
    if len(parts) not in (5, 6) or parts[3] != "google":
        return _ha(request, 404, {"status": 404})
    uid = parts[4]
    account = _accounts.get(uid)
    if len(parts) == 6:
        return _token(request, account) if request.method == "POST" and parts[5] == "token" \
            else _ha(request, 404, {"status": 404})
    if request.method == "GET":
        return _ha(request, 200, {
            "connected": bool(account and account["connected"]),
            "granted": bool(account and account["granted"]),
            "email": "dev@gmail.example" if account else None,
            "state": account["state"] if account else None,
            "missingScopes": [],
        })
    if request.method == "DELETE":
        if account:
            account["granted"] = False
        return _ha(request, 204)
    return _ha(request, 405, {"status": 405})


def _connect(user_id: str) -> None:
    """What HomeAuth's page, Google's consent and HomeAuth's callback leave
    behind: connected, and MUSA let use it."""
    _accounts[user_id] = {"connected": True, "granted": True, "state": "ok"}


# ── Google ─────────────────────────────────────────────────────────────────────


def _json(status: int, body: dict) -> httpx.Response:
    return httpx.Response(status, json=body)


def _api_error(status: int, reason: str) -> httpx.Response:
    return _json(status, {"error": {"code": status, "errors": [{"reason": reason}]}})


def _page_of(items: list[dict], params: dict) -> httpx.Response:
    start = int(params.get("pageToken") or 0)
    size = min(int(params.get("maxResults") or 5), 50)
    body: dict = {"items": items[start:start + size], "pageInfo": {"totalResults": len(items), "resultsPerPage": size}}
    if start + size < len(items):
        body["nextPageToken"] = str(start + size)
    return _json(200, body)


async def _api(request: httpx.Request, resource: str) -> httpx.Response:
    auth = request.headers.get("authorization", "")
    if not auth.startswith("Bearer ") or auth.removeprefix("Bearer ") not in _access:
        return _api_error(401, "authError")
    if _mode["failing"]:
        return _api_error(500, "backendError")
    params = dict(request.url.params)
    if resource == "channels" and params.get("mine") == "true":
        if _cfg["sync_sec"] and not _mode["quick"]:
            await asyncio.sleep(float(_cfg["sync_sec"]))
        return _json(200, {"items": [{"id": "UCe2e-dev-own-channel00", "snippet": {
            "title": CHANNEL["title"], "thumbnails": {"default": {"url": CHANNEL["thumbnail"]}},
        }}]})
    if resource == "subscriptions" and params.get("mine") == "true":
        return _page_of(_SUBS, params)
    if resource == "videos" and params.get("myRating") == "like":
        return _page_of(_LIKES, params)
    if resource == "playlists":
        # Nobody's private playlists in this world.
        return _json(200, {"items": []})
    return _api_error(404, "notFound")


def _feed(request: httpx.Request) -> httpx.Response:
    cid = request.url.params.get("channel_id", "")
    name = _CHANNELS.get(cid)
    if name is None:
        return httpx.Response(404, text="Not Found")
    now = datetime.now(timezone.utc)
    out = [
        '<?xml version="1.0" encoding="UTF-8"?>'
        '<feed xmlns:yt="http://www.youtube.com/xml/schemas/2015" xmlns:media="http://search.yahoo.com/mrss/"'
        f' xmlns="http://www.w3.org/2005/Atom"><title>{escape(name)}</title><yt:channelId>{cid}</yt:channelId>'
    ]
    for v in sorted((v for v in W.SUBSCRIPTION_VIDEOS if v["channel"] == name), key=lambda v: v["age_min"]):
        at = (now - timedelta(minutes=v["age_min"])).isoformat(timespec="seconds")
        out.append(
            f"<entry><id>yt:video:{v['id']}</id><yt:videoId>{v['id']}</yt:videoId><yt:channelId>{cid}</yt:channelId>"
            f"<title>{escape(v['title'])}</title>"
            f"<link rel=\"alternate\" href={quoteattr('https://www.youtube.com/watch?v=' + v['id'])}/>"
            f"<author><name>{escape(name)}</name></author><published>{at}</published><updated>{at}</updated>"
            f"<media:group><media:title>{escape(v['title'])}</media:title><media:community>"
            f"<media:statistics views=\"{1000 + v['duration']}\"/></media:community></media:group></entry>"
        )
    return httpx.Response(200, text="".join(out) + "</feed>", headers={"content-type": "text/xml; charset=UTF-8"})


async def _google(request: httpx.Request) -> httpx.Response:
    host, path = request.url.host, request.url.path
    if host == "www.googleapis.com" and path.startswith("/youtube/v3/"):
        return await _api(request, path.rsplit("/", 1)[1])
    if host == "www.youtube.com" and path == "/feeds/videos.xml":
        return _feed(request)
    return httpx.Response(404, text=f"e2e: no fake Google at {host}{path}")


# ── HomeAuth, its pages ────────────────────────────────────────────────────────


def _back(return_to: str | None, result: str) -> str:
    if not return_to:
        return f"/__e2e/homeauth/account?google={result}"
    return f"{return_to}{'&' if '?' in return_to else '?'}google={result}"


def _connect_page(allow: str, cancel: str) -> HTMLResponse:
    return HTMLResponse(
        "<!DOCTYPE html><html><head><title>Fake HomeAuth</title></head><body>"
        "<h1>Fake HomeAuth</h1><p>MUSA quiere leer tus suscripciones y tus «me gusta» de YouTube.</p>"
        f'<a href="{html.escape(allow)}">Continuar con Google</a> <a href="{html.escape(cancel)}">Cancelar</a>'
        "</body></html>"
    )


# ── The launcher's routes ──────────────────────────────────────────────────────


def install(app, media_user, origin: str, app_url: str) -> None:
    """Answer HomeAuth's API for apps beside its sign-in, point the server's
    Google client at the fakes above, and mount HomeAuth's connect page and
    the test controls. `origin` is where the browser reaches this backend
    directly, as it would reach HomeAuth; `app_url` is where it loads the app,
    MUSA's origin as HomeAuth knows it."""
    import fakes
    from src import db
    from src import google_youtube as google
    from src import youtube_account as ya

    signin = fakes.HTTP_ROUTES[fakes.FAKE_HOMEAUTH_HOST]

    def homeauth(request: httpx.Request) -> httpx.Response:
        if request.url.path.startswith("/api/apps/me"):
            return homeauth_apps(request)
        return signin(request)

    fakes.HTTP_ROUTES[fakes.FAKE_HOMEAUTH_HOST] = homeauth
    google._transport = httpx.MockTransport(_google)
    _app["url"] = app_url.rstrip("/")
    r = APIRouter()

    @app.middleware("http")
    async def count_starts(request: Request, call_next):
        response = await call_next(request)
        if request.method == "POST" and request.url.path == "/api/youtube/link" and response.status_code == 200:
            _starts["n"] += 1
        return response

    @r.get("/__e2e/homeauth/connect/google")
    def connect_page(request: Request, user=Depends(media_user)):
        q = request.query_params
        return_to = q.get("return")
        if q.get("app") != APP_NAME or (return_to and not return_to.startswith(_app["url"] + "/")):
            return HTMLResponse("<h1>400: not an app HomeAuth knows, or not its address</h1>", status_code=400)
        cancel = _back(return_to, "denied")
        if _cfg["consent"] == "cancel":
            return RedirectResponse(cancel, status_code=302)
        if _cfg["consent"] == "allow":
            _connect(user.user_id)
            return RedirectResponse(_back(return_to, "connected"), status_code=302)
        allow = "/__e2e/homeauth/connect/google/allow?" + urlencode({"return": return_to or ""})
        return _connect_page(allow, cancel)

    @r.get("/__e2e/homeauth/connect/google/allow")
    def connect_allow(request: Request, user=Depends(media_user)):
        _connect(user.user_id)
        return RedirectResponse(_back(request.query_params.get("return"), "connected"), status_code=302)

    @r.get("/__e2e/homeauth/account")
    def account_page():
        return HTMLResponse("<!DOCTYPE html><html><body><h1>Fake HomeAuth account</h1></body></html>")

    async def link(user_id: str, spec: dict) -> None:
        state = spec.get("state", "ok")
        if state not in ("ok", "revoked", "error"):
            raise HTTPException(422, "link.state must be ok, revoked or error")
        _connect(user_id)
        ya._link_cache.pop(user_id, None)
        _mode["quick"] = True
        try:
            out, _ = await ya.status(user_id)
            if not out.get("linked"):
                raise HTTPException(500, "linking failed")
            await ya.sync(user_id)
            ago = float(spec.get("synced_ago_sec", 3600))
            at = (datetime.now(timezone.utc) - timedelta(seconds=ago)).isoformat(timespec="seconds")
            with db._write() as c:
                c.execute("UPDATE youtube_links SET synced_at = ? WHERE user_id = ?", (at, user_id))
            if state == "revoked":
                # The user removed the access at Google: HomeAuth's next
                # refresh was refused, and it marked the connection revoked.
                _accounts[user_id]["state"] = "revoked"
                _access.clear()
                ya._access.clear()
                await ya.sync(user_id)
            elif state == "error":
                _mode["failing"] = True
                try:
                    await ya.sync(user_id)
                finally:
                    _mode["failing"] = False
        finally:
            _mode["quick"] = False

    @r.post("/__e2e/youtube")
    async def control(body: dict = Body(default={}), user=Depends(media_user)):
        for k in ("available", "consent", "sync_sec"):
            if k in body:
                _cfg[k] = body[k]
        if _cfg["consent"] not in ("allow", "cancel", "page"):
            raise HTTPException(422, "consent must be allow, cancel or page")
        # What MUSA may use changed: the server asks HomeAuth again.
        ya._app_cache.clear()
        if "link" in body:
            if body["link"] is None:
                await ya.unlink(user.user_id)
            else:
                await link(user.user_id, body["link"])
        if "homeauth" in body:
            account = _accounts.setdefault(user.user_id, {"connected": False, "granted": False, "state": None})
            account.update({k: v for k, v in body["homeauth"].items() if k in ("connected", "granted", "state")})
            ya._link_cache.pop(user.user_id, None)
        return await asyncio.to_thread(control_get, user)

    @r.get("/__e2e/youtube")
    def control_get(user=Depends(media_user)):
        dismissed = [row[0] for row in db._get_conn().execute(
            "SELECT video_id FROM video_dismissed WHERE user_id = ? ORDER BY dismissed_at", (user.user_id,))]
        return {"starts": _starts["n"], "dismissed": dismissed, "link": ya.view(user.user_id),
                "homeauth": _accounts.get(user.user_id)}

    app.include_router(r)
