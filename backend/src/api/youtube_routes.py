"""
Routes of «Conectar con Google». Contract: docs/YOUTUBE-ACCOUNT.md; the work is
in src/youtube_account.py, and the link itself in HomeAuth.

Everything takes the session cookie except the return page, where HomeAuth
sends the apps' browser at the end.
"""
from __future__ import annotations

import html
import re
from typing import Literal

from fastapi import APIRouter, BackgroundTasks, Depends, Header, HTTPException
from fastapi.responses import HTMLResponse, Response
from pydantic import BaseModel, Field

from src import db
from src import youtube_account as ya
from src.auth import CurrentUser, current_user

router = APIRouter()


def _require_available() -> None:
    if not ya.available():
        raise HTTPException(status_code=404, detail="YouTube accounts are not set up on this server")


class LinkStart(BaseModel):
    return_mode: Literal["web", "app"] = Field(default="web", alias="return")
    # The app's language, for the return page; one it doesn't speak is ignored.
    lang: str | None = Field(default=None, max_length=16)


@router.get("/api/youtube/link")
async def link_status(background: BackgroundTasks, user: CurrentUser = Depends(current_user)):
    """The link, after asking HomeAuth whether the account is still connected
    and let to MUSA. Just connected, its first sync runs once the answer is
    out."""
    out, first_sync = await ya.status(user.user_id)
    if first_sync:
        background.add_task(ya.sync, user.user_id)
    return out


@router.post("/api/youtube/link")
def link_start(body: LinkStart | None = None, user: CurrentUser = Depends(current_user)):
    """HomeAuth's page that connects the account; it goes on to Google's."""
    body = body or LinkStart()
    url = ya.connect_url(user.user_id, body.return_mode, body.lang)
    if url is None:
        raise HTTPException(status_code=404, detail="YouTube accounts are not set up on this server")
    return {"url": url}


@router.delete("/api/youtube/link", status_code=204)
async def link_delete(user: CurrentUser = Depends(current_user)):
    try:
        await ya.unlink(user.user_id)
    except ya.HomeAuthDown:
        raise HTTPException(status_code=503, detail="auth service unreachable") from None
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


# ── Return page ─────────────────────────────────────────────────────────────────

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
# page is in Spanish or English. Without the build, the system's sans takes over.
_INTER = (
    "@font-face{font-family:Inter;font-style:normal;font-weight:400 700;font-display:swap;"
    "src:url(/fonts/inter-latin.woff2) format('woff2');"
    "unicode-range:U+0000-00FF,U+0131,U+0152-0153,U+02BB-02BC,U+02C6,U+02DA,U+02DC,U+0304,U+0308,"
    "U+0329,U+2000-206F,U+20AC,U+2122,U+2191,U+2193,U+2212,U+2215,U+FEFF,U+FFFD}"
)
_TEXTS = {
    "es": {
        "connected": "Cuenta conectada. Ya puedes volver a MUSA.",
        "denied": "No se ha conectado la cuenta. Ya puedes volver a MUSA.",
        "error": "No se ha podido conectar la cuenta. Vuelve a MUSA e inténtalo de nuevo.",
    },
    "en": {
        "connected": "Account connected. You can go back to MUSA now.",
        "denied": "The account wasn't connected. You can go back to MUSA now.",
        "error": "The account couldn't be connected. Go back to MUSA and try again.",
    },
}
_ACCEPT_RE = re.compile(r"^\s*([A-Za-z]{1,8})(?:-[A-Za-z0-9]{1,8})*\s*(?:;\s*q\s*=\s*([01](?:\.\d{0,3})?))?\s*$")


def _lang(asked: str | None, accept: str | None) -> str:
    """The app's language when it said one (?lang=), else the browser's
    (Accept-Language), else Spanish."""
    if asked in ya.RETURN_LANGS:
        return asked
    best, best_q = ya.RETURN_LANGS[0], 0.0
    for part in (accept or "")[:512].split(","):
        m = _ACCEPT_RE.match(part)
        if not m:
            continue
        code, q = m.group(1).lower(), float(m.group(2)) if m.group(2) else 1.0
        if code in ya.RETURN_LANGS and q > best_q:
            best, best_q = code, q
    return best


def _page(text: str, lang: str, status: int = 200) -> HTMLResponse:
    """What the app's browser shows at the end: no scripts, and nothing to
    load but the app's own font."""
    body = (
        f'<!DOCTYPE html><html lang="{lang}"><head><meta charset="utf-8">'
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


@router.get(ya.RETURN_PATH)
def link_return(google: str | None = None, lang: str | None = None,
                accept_language: str | None = Header(default=None)):
    """Where HomeAuth sends the phone and desktop apps' browser once it's
    done, with `?google=connected`, `denied` or `error`. It says nothing about
    whose account: the app asks the server itself when it comes back."""
    chosen = _lang(lang, accept_language)
    if google in ("connected", "denied"):
        return _page(_TEXTS[chosen][google], chosen)
    return _page(_TEXTS[chosen]["error"], chosen, 400)
