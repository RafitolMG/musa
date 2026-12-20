"""Stand-ins for «Conectar con Google» (each user links their own YouTube
account, read only), so the client can be tested before the backend has it:

  GET    /api/youtube/link
  POST   /api/youtube/link                      {"return": "web" | "app"}
  GET    /api/youtube/oauth/callback?code=…&state=…
  DELETE /api/youtube/link
  POST   /api/youtube/sync
  GET    /api/video/subscriptions?limit=30
  POST   /api/video/recommended/{id}/dismiss
  DELETE /api/video/recommended/dismissed
  GET    /api/video/recommended                 the list it wraps, minus what was
                                                dismissed, plus what a link adds

Google's consent is skipped: the URL POST /api/youtube/link answers goes
straight to the callback (or to a bare consent page, or to the callback with
an error, as the spec asks). The feature starts off, as on a server with no
Google client; `POST /__e2e/youtube` turns it on and sets the user's link:

  {"available": true, "consent": "allow" | "deny" | "page",
   "sync_sec": 1.5, "sync_every_sec": 60,
   "link": {"state": "ok" | "syncing" | "revoked" | "error", "synced_ago_sec": 120} | null}

`GET /__e2e/youtube` says how many times linking started and what the user
dismissed. Everything lives in memory and `reset` empties it. `install` adds
only what the app doesn't define itself: once the real routes land, they win.
"""
from __future__ import annotations

import html
import inspect
import re
import secrets
import time
from datetime import datetime, timedelta, timezone

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Request, Response
from fastapi.responses import HTMLResponse, RedirectResponse

import world as W

_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")
_STATE_TTL = 600
_CHANNEL = {"title": "Dev en YouTube", "thumbnail": "https://yt3.ggpht.com/e2e-dev-channel=s88"}
_COUNTS = {"subscriptions": 48, "likes": 1204}

_DEFAULTS = {"available": False, "consent": "allow", "sync_sec": 1.5, "sync_every_sec": 60.0}
_cfg: dict = dict(_DEFAULTS)
# user_id -> link
_links: dict[str, dict] = {}
# OAuth state -> who asked and where they go back
_pending: dict[str, dict] = {}
# user_id -> dismissed video ids, in order
_dismissed: dict[str, list[str]] = {}
_starts = {"n": 0}


def reset() -> None:
    _cfg.clear()
    _cfg.update(_DEFAULTS)
    _links.clear()
    _pending.clear()
    _dismissed.clear()
    _starts["n"] = 0


def _iso(t: float) -> str:
    return datetime.fromtimestamp(t, timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _thumb(video_id: str) -> str:
    return f"https://i.ytimg.com/vi/{video_id}/mqdefault.jpg"


def _card(item: dict) -> dict:
    return {"video_id": item["id"], "title": item["title"], "channel": item.get("channel"),
            "duration_sec": item["duration"], "thumbnail": _thumb(item["id"])}


def _new_link(now: float, *, state: str = "ok", synced_ago: float | None = None) -> dict:
    link = {"state": state, "synced_at": None, "sync_until": None, "last_sync": now}
    if state == "syncing" or synced_ago is None:
        # The first sync, still running.
        link["state"] = "ok"
        link["sync_until"] = now + _cfg["sync_sec"]
    else:
        link["synced_at"] = now - synced_ago
        link["last_sync"] = now - synced_ago
    return link


def _settle(link: dict, now: float) -> None:
    if link["sync_until"] is not None and now >= link["sync_until"]:
        link["synced_at"] = link["sync_until"]
        link["sync_until"] = None


def _view(link: dict | None) -> dict:
    if not _cfg["available"]:
        return {"available": False, "linked": False}
    if link is None:
        return {"available": True, "linked": False}
    now = time.time()
    _settle(link, now)
    syncing = link["sync_until"] is not None
    first = link["synced_at"] is None
    return {
        "available": True,
        "linked": True,
        # Nothing is known of the account before its first sync.
        "channel": None if first else dict(_CHANNEL),
        "subscriptions": 0 if first else _COUNTS["subscriptions"],
        "likes": 0 if first else _COUNTS["likes"],
        "synced_at": None if first else _iso(link["synced_at"]),
        "state": "syncing" if syncing and link["state"] != "revoked" else link["state"],
    }


def _synced(user_id: str) -> bool:
    link = _links.get(user_id)
    if link is None or not _cfg["available"]:
        return False
    _settle(link, time.time())
    return link["synced_at"] is not None


_PAGE = """<!DOCTYPE html>
<html lang="es"><head><meta charset="utf-8">
<meta name="viewport" content="width=device-width, initial-scale=1">
<title>MUSA</title>
<style>
html,body{{margin:0;height:100%;background:#0d0420;color:#fdf4ff;
font-family:Inter,system-ui,-apple-system,"Segoe UI",Roboto,sans-serif}}
main{{min-height:100%;display:flex;flex-direction:column;align-items:center;
justify-content:center;gap:20px;padding:24px;box-sizing:border-box;text-align:center}}
p{{margin:0;font-size:17px;line-height:1.5;max-width:22rem}}
.err{{color:#ff7885}}
</style></head>
<body><main>
<svg width="48" height="48" viewBox="0 0 16 16" shape-rendering="crispEdges" aria-hidden="true">
<g fill="#fdf4ff"><rect x="2" y="2" width="1" height="1"/><rect x="13" y="2" width="1" height="1"/><rect x="3" y="3" width="1" height="1"/><rect x="12" y="3" width="1" height="1"/><rect x="1" y="4" width="14" height="1"/><rect x="3" y="5" width="1" height="2"/><rect x="12" y="5" width="1" height="2"/><rect x="2" y="7" width="1" height="5"/><rect x="13" y="7" width="1" height="5"/><rect x="3" y="12" width="1" height="1"/><rect x="12" y="12" width="1" height="1"/><rect x="4" y="13" width="2" height="1"/><rect x="10" y="13" width="2" height="1"/><rect x="6" y="14" width="4" height="1"/></g>
<g fill="#ff2975"><rect x="5" y="5" width="1" height="8"/><rect x="7" y="5" width="2" height="9"/><rect x="10" y="5" width="1" height="8"/></g></svg>
<p{cls}>{text}</p>
</main></body></html>
"""


_FAILED = "No se ha podido conectar la cuenta. Vuelve a MUSA e inténtalo de nuevo."


def _page(text: str, *, error: bool = False, status: int = 200) -> HTMLResponse:
    body = _PAGE.format(text=html.escape(text), cls=' class="err"' if error else "")
    return HTMLResponse(body, status_code=status, headers={"Cache-Control": "no-store"})


def _flat(routes):
    """Every route, those of included routers too (FastAPI keeps them nested)."""
    for route in routes:
        inner = getattr(route, "original_router", None)
        if inner is not None:
            yield from _flat(inner.routes)
        else:
            yield route


def install(app, media_user) -> None:
    routes = list(_flat(app.router.routes))
    if any(getattr(x, "path", None) == "/api/youtube/link" for x in routes):
        return
    from src import db

    # The recommended list this wraps, and whose watch history it reads:
    # video_fakes' while it stands in for the server's, or the server's own.
    base_recommended = next(
        x.endpoint for x in routes
        if getattr(x, "path", None) == "/api/video/recommended" and "GET" in getattr(x, "methods", ())
    )
    fake_history = getattr(base_recommended, "__module__", None) == "video_fakes"

    def history(user_id: str) -> list[dict]:
        if fake_history:
            import video_fakes
            return list(video_fakes._history.get(user_id, {}).values())
        return db.list_video_history(user_id, limit=500)[0]

    r = APIRouter()

    @r.get("/api/youtube/link")
    def link_get(user=Depends(media_user)):
        return _view(_links.get(user.user_id))

    @r.post("/api/youtube/link")
    def link_start(body: dict | None = Body(default=None), user=Depends(media_user)):
        if not _cfg["available"]:
            raise HTTPException(404, "YouTube linking is not configured")
        back = (body or {}).get("return", "web")
        if back not in ("web", "app"):
            raise HTTPException(422, "return must be web or app")
        _starts["n"] += 1
        state = secrets.token_urlsafe(16)
        _pending[state] = {"user": user.user_id, "return": back, "expires": time.time() + _STATE_TTL}
        consent = _cfg["consent"]
        if consent == "page":
            return {"url": f"/api/youtube/oauth/fake-consent?state={state}"}
        if consent == "deny":
            return {"url": f"/api/youtube/oauth/callback?error=access_denied&state={state}"}
        return {"url": f"/api/youtube/oauth/callback?code=e2e-code&state={state}"}

    @r.get("/api/youtube/oauth/fake-consent")
    def fake_consent(state: str = ""):
        s = html.escape(state)
        return HTMLResponse(
            "<!DOCTYPE html><html><head><title>Fake Google</title></head><body>"
            "<h1>Fake Google consent</h1>"
            f'<a href="/api/youtube/oauth/callback?code=e2e-code&amp;state={s}">Allow</a> '
            f'<a href="/api/youtube/oauth/callback?error=access_denied&amp;state={s}">Cancel</a>'
            "</body></html>"
        )

    @r.get("/api/youtube/oauth/callback")
    def callback(state: str = "", code: str | None = None, error: str | None = None):
        p = _pending.pop(state, None)
        if p is None or p["expires"] < time.time():
            # No telling where it came from.
            return _page(_FAILED, error=True, status=400)
        web = p["return"] == "web"
        if error or not code:
            if web:
                return RedirectResponse("/videos?youtube=error", status_code=303)
            return _page(_FAILED, error=True, status=400)
        _links[p["user"]] = _new_link(time.time())
        if web:
            return RedirectResponse("/videos?youtube=linked", status_code=303)
        return _page("Cuenta conectada. Ya puedes volver a MUSA.")

    @r.delete("/api/youtube/link", status_code=204)
    def link_delete(user=Depends(media_user)):
        _links.pop(user.user_id, None)
        _dismissed.pop(user.user_id, None)
        return Response(status_code=204)

    @r.post("/api/youtube/sync", status_code=202)
    def sync(user=Depends(media_user)):
        if not _cfg["available"]:
            raise HTTPException(404, "YouTube linking is not configured")
        link = _links.get(user.user_id)
        if link is None:
            raise HTTPException(409, "no YouTube account linked")
        now = time.time()
        if link["state"] != "revoked" and now - link["last_sync"] >= _cfg["sync_every_sec"]:
            _settle(link, now)
            link["state"] = "ok"
            link["last_sync"] = now
            link["sync_until"] = now + _cfg["sync_sec"]
        return Response(status_code=202)

    @r.get("/api/video/subscriptions")
    def subscriptions(limit: int = Query(30), user=Depends(media_user)):
        if not _synced(user.user_id):
            return {"items": []}
        limit = max(1, min(limit, 60))
        now = time.time()
        finished = {e["video_id"] for e in history(user.user_id) if e["finished"]}
        out = []
        for v in sorted(W.SUBSCRIPTION_VIDEOS, key=lambda x: x["age_min"]):
            if v["id"] in finished:
                continue
            # RSS has no length.
            out.append({**_card(v), "duration_sec": None, "published_at": _iso(now - v["age_min"] * 60)})
        return {"items": out[:limit]}

    @r.post("/api/video/recommended/{video_id}/dismiss", status_code=204)
    def dismiss(video_id: str, user=Depends(media_user)):
        if not _ID.match(video_id):
            raise HTTPException(400, "invalid video id")
        mine = _dismissed.setdefault(user.user_id, [])
        if video_id not in mine:
            mine.append(video_id)
        return Response(status_code=204)

    @r.delete("/api/video/recommended/dismissed", status_code=204)
    def dismissed_clear(user=Depends(media_user)):
        _dismissed.pop(user.user_id, None)
        return Response(status_code=204)

    @r.get("/api/video/recommended")
    async def recommended(limit: int = Query(24), user=Depends(media_user)):
        limit = max(1, min(limit, 48))
        base = base_recommended(limit=48, user=user)
        if inspect.isawaitable(base):
            base = await base
        items = list(base["items"])
        if _synced(user.user_id):
            # From the account: what YouTube suggests next to the liked
            # videos (the fake world's first three), watched ones left out.
            seen = {e["video_id"] for e in history(user.user_id)}
            have = {c["video_id"] for c in items}
            for v in W.RELATED_VIDEOS:
                if v["id"] not in seen and v["id"] not in have:
                    items.append(_card(v))
                    have.add(v["id"])
        gone = set(_dismissed.get(user.user_id, []))
        return {"items": [c for c in items if c["video_id"] not in gone][:limit]}

    # Test controls, only in this launcher.
    @r.post("/__e2e/youtube")
    def control(body: dict = Body(default={}), user=Depends(media_user)):
        for k in ("available", "consent", "sync_sec", "sync_every_sec"):
            if k in body:
                _cfg[k] = body[k]
        if "link" in body:
            spec = body["link"]
            if spec is None:
                _links.pop(user.user_id, None)
            else:
                state = spec.get("state", "ok")
                ago = spec.get("synced_ago_sec", 3600)
                _links[user.user_id] = _new_link(time.time(), state=state, synced_ago=None if state == "syncing" else ago)
        return control_get(user)

    @r.get("/__e2e/youtube")
    def control_get(user=Depends(media_user)):
        return {"starts": _starts["n"], "dismissed": list(_dismissed.get(user.user_id, [])),
                "link": _view(_links.get(user.user_id))}

    # Ahead of the app's own routes: GET /api/video/{video_id} would take
    # "subscriptions" for a malformed id, and the recommended list is wrapped.
    for route in reversed(r.routes):
        app.router.routes.insert(0, route)
