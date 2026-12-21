"""
Every call MUSA makes to Google for a user's YouTube account
(docs/YOUTUBE-ACCOUNT.md): the YouTube Data API v3 with that user's access
token, which HomeAuth hands out, and the public RSS feed of a channel's
uploads. Google's OAuth is HomeAuth's business; nothing here signs anyone in.

Nothing else talks to Google with a user's token. Tests put an
httpx.MockTransport in `_transport`, so nothing here reaches the network then.
"""
from __future__ import annotations

import asyncio
import contextvars
from collections.abc import Awaitable, Callable
from typing import Any, TypeVar

import httpx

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


class Unauthorized(GoogleError):
    """The access token was refused; a fresh one may do."""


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
    """The first `errors[].reason` of an API error, or its `status`."""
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


# ── YouTube Data API ───────────────────────────────────────────────────────────


async def api(access_token: str, resource: str, params: dict) -> dict:
    """One GET of the Data API (one unit of quota per call for the lists used
    here). Unauthorized on 401."""
    r = await _send("GET", f"{API_URL}/{resource}", params=params,
                    headers={"Authorization": f"Bearer {access_token}"})
    body = _json(r)
    if r.status_code == 200 and isinstance(body, dict):
        return body
    reason = _reason(body)
    message = f"{resource} answered {r.status_code} ({reason})"
    if r.status_code == 401:
        raise Unauthorized(message, status=401, reason=reason)
    # A token without the scope (insufficientPermissions) is an error like any
    # other: HomeAuth only hands out tokens that have it, and it alone says
    # whether the account is still connected.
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
