"""
Every call to Google for «Conectar con Google» (docs/YOUTUBE-ACCOUNT.md): the
OAuth endpoints, the YouTube Data API v3 with a user's own access token, and
the public RSS feed of a channel's uploads.

Nothing else talks to Google with a user's token. Tests put an
httpx.MockTransport in `_transport`, so nothing here reaches the network then.
"""
from __future__ import annotations

import asyncio
import contextvars
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from typing import Any, TypeVar
from urllib.parse import urlencode

import httpx

from src import config

AUTH_URL = "https://accounts.google.com/o/oauth2/v2/auth"
TOKEN_URL = "https://oauth2.googleapis.com/token"
REVOKE_URL = "https://oauth2.googleapis.com/revoke"
API_URL = "https://www.googleapis.com/youtube/v3"
FEED_URL = "https://www.youtube.com/feeds/videos.xml"
SCOPE = "https://www.googleapis.com/auth/youtube.readonly"
_FEED_MAX_BYTES = 2 << 20


class GoogleError(Exception):
    """Google answered with an error, or didn't answer."""

    def __init__(self, message: str, *, status: int | None = None, reason: str | None = None):
        super().__init__(message)
        self.status = status
        self.reason = reason


class Revoked(GoogleError):
    """The grant is gone: removed by the user at Google, expired, or without
    the scope. Only connecting again brings it back."""


class Unauthorized(GoogleError):
    """The access token was refused; a fresh one may do."""


@dataclass
class Tokens:
    access_token: str
    expires_in: int
    refresh_token: str | None
    scope: str


# ── HTTP ───────────────────────────────────────────────────────────────────────

_transport: httpx.AsyncBaseTransport | None = None
_client_state: dict = {}
# A client of its own for calls made from a worker thread (see `run`).
_scoped: contextvars.ContextVar[httpx.AsyncClient | None] = contextvars.ContextVar("google_client", default=None)
T = TypeVar("T")


def _new_client() -> httpx.AsyncClient:
    return httpx.AsyncClient(
        transport=_transport,
        timeout=httpx.Timeout(10.0, connect=5.0),
        follow_redirects=False,
        headers={"User-Agent": "MUSA (self-hosted)"},
    )


def _client() -> httpx.AsyncClient:
    scoped = _scoped.get()
    if scoped is not None:
        return scoped
    loop = asyncio.get_running_loop()
    if _client_state.get("loop") is not loop:
        _client_state["loop"] = loop
        _client_state["client"] = _new_client()
    return _client_state["client"]


def run(work: Callable[[], Awaitable[T]]) -> T:
    """Run Google calls from a thread with no event loop (an import job, the
    extraction pool): on a loop and a client of their own, closed afterwards,
    so the app's shared client is left alone."""
    async def main() -> T:
        client = _new_client()
        token = _scoped.set(client)
        try:
            return await work()
        finally:
            _scoped.reset(token)
            await client.aclose()

    return asyncio.run(main())


def _reason(body: Any) -> str | None:
    """`error` of an OAuth answer, or the first `errors[].reason` of an API one."""
    if not isinstance(body, dict):
        return None
    err = body.get("error")
    if isinstance(err, str):
        return err
    if isinstance(err, dict):
        for e in err.get("errors") or ():
            if isinstance(e, dict) and isinstance(e.get("reason"), str):
                return e["reason"]
        if isinstance(err.get("status"), str):
            return err["status"]
    return None


def _json(r: httpx.Response) -> Any:
    try:
        return r.json()
    except ValueError:
        return None


async def _send(method: str, url: str, **kw) -> httpx.Response:
    try:
        return await _client().request(method, url, **kw)
    except httpx.HTTPError as e:
        raise GoogleError(f"request failed: {type(e).__name__}") from e


# ── OAuth ──────────────────────────────────────────────────────────────────────


def auth_url(*, state: str, challenge: str, redirect_uri: str) -> str:
    """Google's consent page: read-only YouTube, a refresh token every time
    (offline access, consent asked again), PKCE with S256."""
    return AUTH_URL + "?" + urlencode({
        "client_id": config.GOOGLE_OAUTH_CLIENT_ID,
        "redirect_uri": redirect_uri,
        "response_type": "code",
        "scope": SCOPE,
        "access_type": "offline",
        "prompt": "consent",
        "state": state,
        "code_challenge": challenge,
        "code_challenge_method": "S256",
    })


async def _token(form: dict) -> Tokens:
    r = await _send("POST", TOKEN_URL, data={
        "client_id": config.GOOGLE_OAUTH_CLIENT_ID,
        "client_secret": config.GOOGLE_OAUTH_CLIENT_SECRET,
        **form,
    })
    body = _json(r)
    if r.status_code != 200 or not isinstance(body, dict):
        reason = _reason(body)
        cls = Revoked if reason == "invalid_grant" else GoogleError
        raise cls(f"token endpoint answered {r.status_code} ({reason})", status=r.status_code, reason=reason)
    access = body.get("access_token")
    if not isinstance(access, str) or not access:
        raise GoogleError("token endpoint answered without an access token")
    refresh = body.get("refresh_token")
    try:
        expires = int(body.get("expires_in") or 3600)
    except (TypeError, ValueError):
        expires = 3600
    return Tokens(access, expires, refresh if isinstance(refresh, str) and refresh else None,
                  str(body.get("scope") or ""))


async def exchange(code: str, verifier: str, redirect_uri: str) -> Tokens:
    return await _token({
        "grant_type": "authorization_code", "code": code,
        "code_verifier": verifier, "redirect_uri": redirect_uri,
    })


async def refresh(refresh_token: str) -> Tokens:
    """Raises Revoked when the refresh token is dead."""
    return await _token({"grant_type": "refresh_token", "refresh_token": refresh_token})


async def revoke(token: str) -> None:
    r = await _send("POST", REVOKE_URL, data={"token": token})
    if r.status_code != 200:
        raise GoogleError(f"revoke answered {r.status_code}", status=r.status_code, reason=_reason(_json(r)))


# ── YouTube Data API ───────────────────────────────────────────────────────────


async def api(access_token: str, resource: str, params: dict) -> dict:
    """One GET of the Data API (one unit of quota per call for the lists used
    here). Unauthorized on 401; Revoked when the token lacks the scope."""
    r = await _send("GET", f"{API_URL}/{resource}", params=params,
                    headers={"Authorization": f"Bearer {access_token}"})
    body = _json(r)
    if r.status_code == 200 and isinstance(body, dict):
        return body
    reason = _reason(body)
    message = f"{resource} answered {r.status_code} ({reason})"
    if r.status_code == 401:
        raise Unauthorized(message, status=401, reason=reason)
    if r.status_code == 403 and reason in ("insufficientPermissions", "ACCESS_TOKEN_SCOPE_INSUFFICIENT"):
        raise Revoked(message, status=403, reason=reason)
    raise GoogleError(message, status=r.status_code, reason=reason)


# ── RSS ────────────────────────────────────────────────────────────────────────


async def feed(channel_id: str) -> bytes | None:
    """A channel's uploads feed (the latest 15), costing no quota. None when
    the channel has none (gone, or no uploads); GoogleError on trouble."""
    try:
        async with _client().stream("GET", FEED_URL, params={"channel_id": channel_id}) as r:
            if r.status_code == 404:
                return None
            if r.status_code != 200:
                raise GoogleError(f"feed answered {r.status_code}", status=r.status_code)
            buf = bytearray()
            async for chunk in r.aiter_bytes():
                buf += chunk
                if len(buf) > _FEED_MAX_BYTES:
                    raise GoogleError("feed too large")
            return bytes(buf)
    except httpx.HTTPError as e:
        raise GoogleError(f"feed failed: {type(e).__name__}") from e
