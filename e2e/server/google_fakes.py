"""Google, as far as «Conectar con Google» uses it (backend/src/google_youtube.py),
so the server's own /api/youtube/* and /api/video/* routes run for real:

  consent page      served here at /__e2e/google/auth, where google_youtube.AUTH_URL
                    points: it says yes, it says no (Cancel), or it shows a page
                    with both, as the test asks
  OAuth token       code exchange (PKCE checked) and refresh; revoke
  Data API          channels, subscriptions and liked videos, 50 a page
  RSS               each channel's uploads feed

Everything but the consent page goes through google_youtube._transport.

The account, "Dev en YouTube", follows the channels of world.json's
subscription_videos and some more with nothing new (48 in all), and has liked
1,204 videos (the server reads the newest 1,000).

The feature starts off, as on a server with no OAuth client.
`POST /__e2e/youtube` turns it on and sets the caller's account up:

  {"available": true, "consent": "allow" | "cancel" | "page", "sync_sec": 1.5,
   "link": {"state": "ok" | "revoked" | "error", "synced_ago_sec": 3600} | null}

`sync_sec` is how long Google takes to answer a sync's first call, so that
"Syncing" can be seen. `link` signs in and syncs through the server's own code,
dates that sync back, and for "revoked" or "error" syncs again with Google
refusing the grant or failing. `GET /__e2e/youtube` says how many sign-ins the
user has started, what they dismissed and what GET /api/youtube/link answers.
`reset` puts it all back.
"""
from __future__ import annotations

import asyncio
import base64
import hashlib
import html
import itertools
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs, urlencode, urlparse
from xml.sax.saxutils import escape, quoteattr

import httpx
from fastapi import APIRouter, Body, Depends, HTTPException, Request
from fastapi.responses import HTMLResponse, RedirectResponse

import world as W

CLIENT_ID = "e2e-musa.apps.googleusercontent.com"
CLIENT_SECRET = "GOCSPX-e2e-musa"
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
_codes: dict[str, tuple[str, str]] = {}  # code -> (PKCE challenge, redirect_uri)
_refresh: dict[str, bool] = {}  # refresh token -> still valid
_access: set[str] = set()
_mode = {"failing": False, "quick": False}
_n = itertools.count(1)


def _apply() -> None:
    from src import config

    on = bool(_cfg["available"])
    config.GOOGLE_OAUTH_CLIENT_ID = CLIENT_ID if on else ""
    config.GOOGLE_OAUTH_CLIENT_SECRET = CLIENT_SECRET if on else ""


def reset() -> None:
    from src import video_recommend as rec
    from src import youtube_account as ya

    _cfg.clear()
    _cfg.update(_DEFAULTS)
    _apply()
    _codes.clear()
    _refresh.clear()
    _access.clear()
    _mode.update(failing=False, quick=False)
    # The server's memory of the last test: tokens, the once-a-minute sync,
    # the cards it served.
    ya._access.clear()
    ya._syncing.clear()
    ya._last_manual.clear()
    rec._served.clear()


# ── Google's side ──────────────────────────────────────────────────────────────


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def _issue_code(challenge: str, redirect_uri: str) -> str:
    code = f"4/e2e-code-{next(_n)}"
    _codes[code] = (challenge, redirect_uri)
    return code


def _json(status: int, body: dict) -> httpx.Response:
    return httpx.Response(status, json=body)


def _api_error(status: int, reason: str) -> httpx.Response:
    return _json(status, {"error": {"code": status, "errors": [{"reason": reason}]}})


def _form(request: httpx.Request) -> dict[str, str]:
    return {k: v[0] for k, v in parse_qs(request.content.decode()).items()}


def _tokens(*, with_refresh: bool) -> dict:
    n = next(_n)
    body = {"access_token": f"ya29.e2e-{n}", "expires_in": 3599, "scope": SCOPE, "token_type": "Bearer"}
    _access.add(body["access_token"])
    if with_refresh:
        body["refresh_token"] = f"1//e2e-refresh-{n}"
        _refresh[body["refresh_token"]] = True
    return body


def _token(request: httpx.Request) -> httpx.Response:
    form = _form(request)
    if form.get("client_id") != CLIENT_ID or form.get("client_secret") != CLIENT_SECRET:
        return _json(401, {"error": "invalid_client"})
    grant = form.get("grant_type")
    if grant == "authorization_code":
        challenge, redirect = _codes.pop(form.get("code", ""), (None, None))
        proof = _b64(hashlib.sha256(form.get("code_verifier", "").encode()).digest())
        if challenge is None or proof != challenge or redirect != form.get("redirect_uri"):
            return _json(400, {"error": "invalid_grant", "error_description": "Bad Request"})
        return _json(200, _tokens(with_refresh=True))
    if grant == "refresh_token":
        if not _refresh.get(form.get("refresh_token", "")):
            return _json(400, {"error": "invalid_grant", "error_description": "Token has been expired or revoked."})
        return _json(200, _tokens(with_refresh=False))
    return _json(400, {"error": "unsupported_grant_type"})


def _revoke(request: httpx.Request) -> httpx.Response:
    token = _form(request).get("token", "")
    if token in _refresh:
        _refresh[token] = False
    elif token in _access:
        _access.discard(token)
    else:
        return _json(400, {"error": "invalid_token"})
    return _json(200, {})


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
    if host == "oauth2.googleapis.com" and path == "/token":
        return _token(request)
    if host == "oauth2.googleapis.com" and path == "/revoke":
        return _revoke(request)
    if host == "www.googleapis.com" and path.startswith("/youtube/v3/"):
        return await _api(request, path.rsplit("/", 1)[1])
    if host == "www.youtube.com" and path == "/feeds/videos.xml":
        return _feed(request)
    return httpx.Response(404, text=f"e2e: no fake Google at {host}{path}")


def _consent_page(allow: str, cancel: str) -> HTMLResponse:
    return HTMLResponse(
        "<!DOCTYPE html><html><head><title>Fake Google</title></head><body>"
        "<h1>Fake Google consent</h1><p>MUSA wants to view your YouTube account.</p>"
        f'<a href="{html.escape(allow)}">Allow</a> <a href="{html.escape(cancel)}">Cancel</a>'
        "</body></html>"
    )


# ── The launcher's routes ──────────────────────────────────────────────────────


def install(app, media_user, origin: str) -> None:
    """Point the server's Google client at the fakes above, and mount the
    consent page and the test controls. `origin` is where the browser reaches
    this backend directly, as it would reach accounts.google.com."""
    from src import db
    from src import google_youtube as google
    from src import youtube_account as ya

    google._transport = httpx.MockTransport(_google)
    google.AUTH_URL = f"{origin}/__e2e/google/auth"
    _apply()
    r = APIRouter()

    @r.get("/__e2e/google/auth")
    def consent(request: Request):
        q = request.query_params
        ok = (
            q.get("client_id") == CLIENT_ID and q.get("response_type") == "code" and q.get("scope") == SCOPE
            and q.get("access_type") == "offline" and q.get("prompt") == "consent"
            and q.get("code_challenge_method") == "S256" and q.get("code_challenge") and q.get("redirect_uri")
        )
        if not ok:
            return HTMLResponse("<h1>Error 400: invalid_request</h1>", status_code=400)
        redirect, state = q["redirect_uri"], q.get("state", "")

        def back(**params: str) -> str:
            return f"{redirect}?{urlencode({**params, 'state': state})}"

        cancel = back(error="access_denied")
        if _cfg["consent"] == "cancel":
            return RedirectResponse(cancel, status_code=302)
        allow = back(code=_issue_code(q["code_challenge"], redirect), scope=SCOPE)
        if _cfg["consent"] == "allow":
            return RedirectResponse(allow, status_code=302)
        return _consent_page(allow, cancel)

    async def link(user_id: str, spec: dict) -> None:
        state = spec.get("state", "ok")
        if state not in ("ok", "revoked", "error"):
            raise HTTPException(422, "link.state must be ok, revoked or error")
        url = ya.start_link(user_id, "web")
        q = {k: v[0] for k, v in parse_qs(urlparse(url).query).items()}
        code = _issue_code(q["code_challenge"], q["redirect_uri"])
        _mode["quick"] = True
        try:
            if not (await ya.finish_link(q["state"], code, None))[2]:
                raise HTTPException(500, "linking failed")
            await ya.sync(user_id)
            ago = float(spec.get("synced_ago_sec", 3600))
            at = (datetime.now(timezone.utc) - timedelta(seconds=ago)).isoformat(timespec="seconds")
            with db._write() as c:
                c.execute("UPDATE youtube_links SET synced_at = ? WHERE user_id = ?", (at, user_id))
            if state == "revoked":
                # The user removed MUSA at Google.
                for token in _refresh:
                    _refresh[token] = False
                _access.clear()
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
        _apply()
        if "link" in body:
            if body["link"] is None:
                await ya.unlink(user.user_id)
            else:
                await link(user.user_id, body["link"])
        return await asyncio.to_thread(control_get, user)

    @r.get("/__e2e/youtube")
    def control_get(user=Depends(media_user)):
        conn = db._get_conn()
        starts = conn.execute("SELECT COUNT(*) FROM youtube_oauth_states WHERE user_id = ?",
                              (user.user_id,)).fetchone()[0]
        dismissed = [row[0] for row in conn.execute(
            "SELECT video_id FROM video_dismissed WHERE user_id = ? ORDER BY dismissed_at", (user.user_id,))]
        return {"starts": starts, "dismissed": dismissed, "link": ya.view(user.user_id)}

    app.include_router(r)

