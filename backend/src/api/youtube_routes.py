"""
Routes of «Conectar con Google». Contract: docs/YOUTUBE-ACCOUNT.md; the work is
in src/youtube_account.py.

Everything takes the session cookie except the OAuth callback, where Google
sends the browser back and `state` says whose sign-in it was.
"""
from __future__ import annotations

import asyncio
import html
import logging
from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Cookie, Depends, HTTPException
from fastapi.responses import HTMLResponse, RedirectResponse, Response
from pydantic import BaseModel, Field

from src import auth, config, db
from src import youtube_account as ya
from src.auth import CurrentUser, current_user

router = APIRouter()
log = logging.getLogger("uvicorn.error")


def _require_available() -> None:
    if not ya.available():
        raise HTTPException(status_code=404, detail="YouTube accounts are not set up on this server")


class LinkStart(BaseModel):
    return_mode: Literal["web", "app"] = Field(default="web", alias="return")


@router.get("/api/youtube/link")
def link_status(user: CurrentUser = Depends(current_user)):
    return ya.view(user.user_id)


@router.post("/api/youtube/link")
def link_start(body: LinkStart | None = None, user: CurrentUser = Depends(current_user)):
    """The URL of Google's consent page, valid for 10 minutes."""
    _require_available()
    return {"url": ya.start_link(user.user_id, (body or LinkStart()).return_mode)}


@router.delete("/api/youtube/link", status_code=204)
async def link_delete(user: CurrentUser = Depends(current_user)):
    await ya.unlink(user.user_id)
    return Response(status_code=204)


@router.post("/api/youtube/sync", status_code=202)
def sync_now(background: BackgroundTasks, user: CurrentUser = Depends(current_user)):
    """Read the account again now; more than once a minute does nothing."""
    _require_available()
    if db.youtube_link(user.user_id) is None:
        raise HTTPException(status_code=409, detail="no YouTube account linked")
    if ya.request_sync(user.user_id):
        background.add_task(ya.sync, user.user_id)
    return Response(status_code=202)


# ── Callback ───────────────────────────────────────────────────────────────────

_NO_TRACE = {"Cache-Control": "no-store", "Referrer-Policy": "no-referrer"}
_PAGE_HEADERS = {
    **_NO_TRACE,
    "Content-Security-Policy": "default-src 'none'; style-src 'unsafe-inline'; font-src 'self'; frame-ancestors 'none'",
    "X-Content-Type-Options": "nosniff",
}
_LYRE = (
    '<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 16 16" shape-rendering="crispEdges" aria-hidden="true">'
    '<rect width="16" height="16" rx="3" fill="#ff2975"/><g fill="#fdf4ff">'
    '<rect x="5" y="5" width="1" height="8"/><rect x="7" y="5" width="2" height="9"/>'
    '<rect x="10" y="5" width="1" height="8"/><rect x="2" y="2" width="1" height="1"/>'
    '<rect x="13" y="2" width="1" height="1"/><rect x="3" y="3" width="1" height="1"/>'
    '<rect x="12" y="3" width="1" height="1"/><rect x="1" y="4" width="14" height="1"/>'
    '<rect x="3" y="5" width="1" height="2"/><rect x="12" y="5" width="1" height="2"/>'
    '<rect x="2" y="7" width="1" height="5"/><rect x="13" y="7" width="1" height="5"/>'
    '<rect x="3" y="12" width="1" height="1"/><rect x="12" y="12" width="1" height="1"/>'
    '<rect x="4" y="13" width="2" height="1"/><rect x="10" y="13" width="2" height="1"/>'
    '<rect x="6" y="14" width="4" height="1"/></g></svg>'
)
# The app's Inter, from the web build's fonts (frontend/public/fonts, served at
# /fonts/ beside the app; see frontend/src/fonts.css). Only the Latin file: the
# page is in Spanish. Without the build, the system's sans takes over.
_INTER = (
    "@font-face{font-family:Inter;font-style:normal;font-weight:400 700;font-display:swap;"
    "src:url(/fonts/inter-latin.woff2) format('woff2');"
    "unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,"
    "U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}"
)
LINKED_TEXT = "Cuenta conectada. Ya puedes volver a MUSA."
FAILED_TEXT = "No se ha podido conectar la cuenta. Vuelve a MUSA e inténtalo de nuevo."


def _page(text: str, status: int = 200) -> HTMLResponse:
    """What the app's browser shows at the end: no scripts, and nothing to
    load but the app's own font."""
    body = (
        '<!DOCTYPE html><html lang="es"><head><meta charset="utf-8">'
        '<meta name="viewport" content="width=device-width, initial-scale=1">'
        '<meta name="color-scheme" content="dark"><title>MUSA</title><style>'
        f"{_INTER}html,body{{margin:0;height:100%;background:#0d0420;color:#fdf4ff}}"
        "body{display:flex;align-items:center;justify-content:center;padding:24px;box-sizing:border-box;"
        "font:17px/1.5 Inter,system-ui,-apple-system,'Segoe UI',Roboto,sans-serif;text-align:center}"
        "main{display:flex;flex-direction:column;align-items:center;gap:20px;max-width:22em}"
        "svg{width:56px;height:56px}p{margin:0}"
        f"</style></head><body><main>{_LYRE}<p>{html.escape(text)}</p></main></body></html>"
    )
    return HTMLResponse(body, status_code=status, headers=_PAGE_HEADERS)


def _back_to_web(linked: bool) -> RedirectResponse:
    return RedirectResponse(
        f"{config.FRONTEND_ORIGIN}/videos?youtube={'linked' if linked else 'error'}",
        status_code=303, headers=_NO_TRACE,
    )


@router.get("/api/youtube/oauth/callback")
async def oauth_callback(
    background: BackgroundTasks,
    code: str | None = None,
    state: str | None = None,
    error: str | None = None,
    ytdl_session: str | None = Cookie(default=None, alias=config.SESSION_COOKIE_NAME),
):
    """Google sends the user back here. No session needed: `state` names the
    user and how they came. The first sync runs once the answer is out."""
    session_user = None
    if ytdl_session:
        session = await asyncio.to_thread(auth._get_live_session, ytdl_session)
        session_user = session["user_id"] if session else None
    try:
        mode, user_id, ok = await ya.finish_link(state, code, error, session_user)
    except Exception:
        log.exception("youtube callback")
        mode, user_id, ok = None, None, False
    if ok and user_id:
        background.add_task(ya.sync, user_id)
    if mode == "web":
        return _back_to_web(ok)
    # The app's browser, or a state nobody knows (expired, used, made up).
    return _page(LINKED_TEXT if ok else FAILED_TEXT, 200 if ok else 400)
