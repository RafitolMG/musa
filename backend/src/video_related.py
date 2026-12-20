"""
What to watch next (contract: docs/VIDEO.md).

yt-dlp no longer lists a video's related videos, so they come from InnerTube's
`next` endpoint, what youtube.com itself calls to fill the column beside the
player (WEB client, no cookies). When YouTube doesn't answer, or answers with
nothing that can be played here, a search by the video's title stands in.

One list per video, shared by every user and kept for an hour. Everyone asking
for a video while its list is being fetched waits for that one fetch.
"""
from __future__ import annotations

import asyncio
import functools
import json
import logging
import re
import time
from collections import OrderedDict
from collections.abc import Callable
from dataclasses import dataclass
from typing import Any

import httpx

from src import config, db
from src import search as search_mod
from src import video_stream as vs
from src.extraction_pool import run_extraction

log = logging.getLogger("uvicorn.error")

LIMIT_MAX = 40
# What one call to `next` brings: about 20, before dropping what can't play.
# A list is only followed past its first page for a client asking for more.
PAGE = 20
_TTL = 3600.0
# Nothing came back: asked again soon, but not by every player that opens it.
_EMPTY_TTL = 120.0
_CACHE_MAX = 512
_MAX_BYTES = 8 << 20
_NEXT_URL = "https://www.youtube.com/youtubei/v1/next?prettyPrint=false"
_WEB_VERSION = "2.20260708.00.00"


class _Failed(Exception):
    pass


def _web_version() -> str:
    # yt-dlp keeps the WEB client's version current; this module only follows it.
    try:
        from yt_dlp.extractor.youtube._base import INNERTUBE_CLIENTS

        v = INNERTUBE_CLIENTS["web"]["INNERTUBE_CONTEXT"]["client"]["clientVersion"]
        return v if isinstance(v, str) and v else _WEB_VERSION
    except Exception:
        return _WEB_VERSION


# ── Upstream ───────────────────────────────────────────────────────────────────

# Tests put an httpx.MockTransport here.
_transport: httpx.AsyncBaseTransport | None = None
_client_state: dict = {}


def _client() -> httpx.AsyncClient:
    loop = asyncio.get_running_loop()
    if _client_state.get("loop") is not loop:
        version = _web_version()
        _client_state["loop"] = loop
        _client_state["client"] = httpx.AsyncClient(
            transport=_transport,
            timeout=httpx.Timeout(8.0, connect=5.0),
            follow_redirects=False,
            headers={
                "User-Agent": "Mozilla/5.0 (X11; Linux x86_64) AppleWebKit/537.36 (KHTML, like Gecko) Chrome/131.0 Safari/537.36",
                "Origin": "https://www.youtube.com",
                "X-YouTube-Client-Name": "1",
                "X-YouTube-Client-Version": version,
            },
        )
        _client_state["context"] = {"client": {
            "clientName": "WEB", "clientVersion": version,
            "hl": config.EXPLORE_LANGUAGE, "gl": config.EXPLORE_REGION,
        }}
    return _client_state["client"]


async def _call_next(video_id: str, body: dict) -> tuple[list[dict], str | None]:
    client = _client()
    try:
        async with client.stream("POST", _NEXT_URL, json={"context": _client_state["context"], **body}) as r:
            if r.status_code != 200:
                raise _Failed(f"youtube answered {r.status_code}")
            buf = bytearray()
            async for chunk in r.aiter_bytes():
                buf += chunk
                if len(buf) > _MAX_BYTES:
                    raise _Failed("answer too large")
    except httpx.HTTPError as e:
        raise _Failed(f"request failed: {type(e).__name__}") from e
    # Half a megabyte of JSON: parsed off the event loop.
    return await asyncio.to_thread(_parse_answer, bytes(buf), video_id)


def _parse_answer(raw: bytes, video_id: str) -> tuple[list[dict], str | None]:
    try:
        data = json.loads(raw)
    except ValueError as e:
        raise _Failed("answer is not JSON") from e
    if not isinstance(data, dict):
        raise _Failed("answer is not an object")
    return parse_next(data, video_id)


# ── Parsing ────────────────────────────────────────────────────────────────────
# Two shapes: `lockupViewModel`, what the column is made of now, and the older
# `compactVideoRenderer`, still read in case a request lands in an experiment
# that gets it.

_DURATION_RE = re.compile(r"^(?:(\d{1,3}):)?(\d{1,2}):(\d{2})$")


def _get(node: Any, *path: str | int) -> Any:
    for key in path:
        if isinstance(key, int):
            if not isinstance(node, list) or not -len(node) <= key < len(node):
                return None
        elif not isinstance(node, dict):
            return None
        node = node[key] if isinstance(key, int) else node.get(key)
    return node


def _list(node: Any) -> list:
    return node if isinstance(node, list) else []


def _text(node: Any) -> str | None:
    """`{"simpleText"}`, `{"runs": [{"text"}]}` or `{"content"}`."""
    if not isinstance(node, dict):
        return None
    for key in ("simpleText", "content"):
        if isinstance(node.get(key), str):
            return node[key].strip() or None
    runs = "".join(r.get("text", "") for r in _list(node.get("runs")) if isinstance(r, dict))
    return runs.strip() or None


def _duration(text: str | None) -> int | None:
    m = _DURATION_RE.match((text or "").strip())
    if not m:
        return None
    h, mi, s = m.groups()
    return int(h or 0) * 3600 + int(mi) * 60 + int(s) or None


def thumbnail(video_id: str) -> str:
    """The plain mqdefault (320x180, 16:9). YouTube's own URLs come signed, in
    sizes that change; every video has this one."""
    return f"https://i.ytimg.com/vi/{video_id}/mqdefault.jpg"


def card(video_id: str, title: str | None, channel: str | None, duration: int | None) -> dict:
    """A VideoCard."""
    return {
        "video_id": video_id,
        "title": title,
        "channel": channel,
        "duration_sec": duration,
        "thumbnail": thumbnail(video_id),
    }


def _is_short(command: dict) -> bool:
    url = _get(command, "commandMetadata", "webCommandMetadata", "url")
    return "reelWatchEndpoint" in command or (isinstance(url, str) and url.startswith("/shorts/"))


def _from_lockup(vm: dict) -> dict | None:
    if vm.get("contentType") != "LOCKUP_CONTENT_TYPE_VIDEO":
        return None  # mixes, playlists, podcasts
    vid = vm.get("contentId")
    if not isinstance(vid, str) or not vs.VIDEO_ID_RE.match(vid):
        return None
    if _is_short(_get(vm, "rendererContext", "commandContext", "onTap", "innertubeCommand") or {}):
        return None
    badges = [
        b.get("thumbnailBadgeViewModel") or {}
        for overlay in _list(_get(vm, "contentImage", "thumbnailViewModel", "overlays"))
        if isinstance(overlay, dict)
        for holder, key in (("thumbnailBottomOverlayViewModel", "badges"), ("thumbnailOverlayBadgeViewModel", "thumbnailBadges"))
        for b in _list(_get(overlay, holder, key))
        if isinstance(b, dict)
    ]
    for b in badges:
        style = str(b.get("badgeStyle") or "")
        icons = {_get(s, "clientResource", "imageName") for s in _list(_get(b, "icon", "sources"))}
        if any(k in style for k in ("LIVE", "UPCOMING", "SHORTS")) or "LIVE" in icons:
            return None
    # On-demand videos carry their length; live streams and premieres a word.
    duration = next((d for b in badges if (d := _duration(b.get("text")))), None)
    if duration is None:
        return None
    meta = _get(vm, "metadata", "lockupMetadataViewModel") or {}
    channel = None
    for row in _list(_get(meta, "metadata", "contentMetadataViewModel", "metadataRows")):
        parts = [p for p in _list(_get(row, "metadataParts")) if isinstance(p, dict)]
        # The views-and-age row has labels and icons; the channel's has neither.
        if parts and not any("accessibilityLabel" in p or "leadingIcon" in p for p in parts):
            channel = _text(parts[0].get("text"))
            break
    return card(vid, _text(meta.get("title")), channel, duration)


def _from_compact(r: dict) -> dict | None:
    vid = r.get("videoId")
    if not isinstance(vid, str) or not vs.VIDEO_ID_RE.match(vid):
        return None
    if _is_short(r.get("navigationEndpoint") or {}) or r.get("upcomingEventData"):
        return None
    if any("LIVE" in str(_get(b, "metadataBadgeRenderer", "style") or "") for b in _list(r.get("badges"))):
        return None
    overlays = [_get(o, "thumbnailOverlayTimeStatusRenderer") or {} for o in _list(r.get("thumbnailOverlays"))]
    if any(o.get("style") in ("LIVE", "UPCOMING", "SHORTS") for o in overlays):
        return None
    duration = _duration(_text(r.get("lengthText"))) or next(
        (d for o in overlays if (d := _duration(_text(o.get("text"))))), None)
    if duration is None:
        return None
    channel = _text(r.get("longBylineText")) or _text(r.get("shortBylineText"))
    return card(vid, _text(r.get("title")), channel, duration)


def parse_next(data: dict, video_id: str) -> tuple[list[dict], str | None]:
    """The playable videos of a `next` answer (a first page or a continuation),
    and the token of the page after it."""
    items = _list(_get(data, "contents", "twoColumnWatchNextResults", "secondaryResults", "secondaryResults", "results"))
    for endpoint in _list(data.get("onResponseReceivedEndpoints")):
        for action in ("appendContinuationItemsAction", "reloadContinuationItemsCommand"):
            items = items + _list(_get(endpoint, action, "continuationItems"))
    flat: list = []
    for it in items:
        section = _get(it, "itemSectionRenderer", "contents")
        flat.extend(_list(section) if section is not None else [it])
    cards: list[dict] = []
    token = None
    for it in flat:
        if not isinstance(it, dict):
            continue
        c = None
        if isinstance(it.get("lockupViewModel"), dict):
            c = _from_lockup(it["lockupViewModel"])
        elif isinstance(it.get("compactVideoRenderer"), dict):
            c = _from_compact(it["compactVideoRenderer"])
        elif "continuationItemRenderer" in it:
            t = _get(it, "continuationItemRenderer", "continuationEndpoint", "continuationCommand", "token")
            token = t if isinstance(t, str) and t else token
        if c is not None:
            cards.append(c)
    return _usable(cards, video_id), token


def _usable(cards: list[dict], video_id: str, have: list[dict] | None = None) -> list[dict]:
    seen = {video_id, *(c["video_id"] for c in have or ())}
    out = []
    for c in cards:
        if c["video_id"] not in seen:
            seen.add(c["video_id"])
            out.append(c)
    return out


# ── Fallback ───────────────────────────────────────────────────────────────────


async def _title_for(video_id: str) -> str | None:
    """The video's title, from what the server already has: the player's
    resolution, or anyone's history."""
    v = vs.cached(video_id)
    if v is not None and v.title:
        return v.title
    try:
        return await asyncio.to_thread(db.video_title, video_id)
    except Exception:
        log.warning("related %s: no title from the history", video_id, exc_info=True)
        return None


async def _search(video_id: str, title: str | None) -> list[dict]:
    title = title or await _title_for(video_id)
    if not title:
        return []
    try:
        results = await run_extraction(
            lambda: search_mod.search(title, limit=PAGE), timeout=config.EXTRACTION_TIMEOUT_SEC,
        )
    except Exception as e:
        log.warning("related %s: search fallback failed: %s", video_id, e)
        return []
    cards = []
    for r in results:
        vid, duration = r.get("id"), r.get("duration_seconds")
        # Live streams have no duration in a search; Shorts have their own URL.
        if not isinstance(vid, str) or not vs.VIDEO_ID_RE.match(vid) or not duration:
            continue
        if "/shorts/" in str(r.get("url") or ""):
            continue
        cards.append(card(vid, r.get("title"), r.get("channel"), int(duration)))
    return _usable(cards, video_id)


# ── Cache ──────────────────────────────────────────────────────────────────────


@dataclass
class _Entry:
    items: list[dict]
    more: str | None  # the next page's token, until it has been followed
    expires: float  # monotonic


_cache: OrderedDict[str, _Entry] = OrderedDict()
_inflight: dict[str, asyncio.Future] = {}


def _cached(video_id: str) -> _Entry | None:
    e = _cache.get(video_id)
    if e is None:
        return None
    if e.expires <= time.monotonic():
        _cache.pop(video_id, None)
        return None
    _cache.move_to_end(video_id)
    return e


def _put(video_id: str, e: _Entry) -> _Entry:
    _cache[video_id] = e
    _cache.move_to_end(video_id)
    while len(_cache) > _CACHE_MAX:
        _cache.popitem(last=False)
    return e


async def _first(video_id: str, title: str | None) -> _Entry:
    """Never raises: a failure is an empty list, kept for a short while."""
    items: list[dict] = []
    token = None
    try:
        items, token = await _call_next(video_id, {"videoId": video_id})
    except _Failed as e:
        log.warning("related %s: %s", video_id, e)
    except Exception:
        log.exception("related %s: next failed", video_id)
    if not items:
        token = None
        items = await _search(video_id, title)
    return _put(video_id, _Entry(items, token, time.monotonic() + (_TTL if items else _EMPTY_TTL)))


async def _second(video_id: str, e: _Entry) -> _Entry:
    token, e.more = e.more, None  # followed once, whatever happens
    try:
        more, _ = await _call_next(video_id, {"continuation": token})
        e.items = e.items + _usable(more, video_id, e.items)
    except Exception as err:
        log.warning("related %s: second page failed: %s", video_id, err)
    return e


def _settled(key: str, fut: asyncio.Future) -> None:
    if _inflight.get(key) is fut:
        _inflight.pop(key, None)
    if not fut.cancelled():
        fut.exception()


def _start(key: str, make: Callable[[], Any]) -> asyncio.Future:
    fut = _inflight.get(key)
    if fut is None:
        fut = asyncio.ensure_future(make())
        _inflight[key] = fut
        fut.add_done_callback(functools.partial(_settled, key))
    return fut


def _wants_more(e: _Entry, limit: int) -> bool:
    return limit > PAGE and len(e.items) < limit and e.more is not None


def costs_a_call(video_id: str, limit: int = PAGE) -> bool:
    """Whether answering would call YouTube: not cached, nor being fetched."""
    e = _cached(video_id)
    if e is None:
        return video_id not in _inflight
    return _wants_more(e, limit) and f"{video_id}+" not in _inflight


def peek(video_id: str, limit: int = PAGE) -> list[dict]:
    e = _cached(video_id)
    return e.items[:limit] if e else []


def start(video_id: str, title: str | None = None) -> asyncio.Future:
    """The fetch of a video's first page, started unless cached or running.
    The future resolves to the entry and never raises."""
    e = _cached(video_id)
    if e is not None:
        fut = asyncio.get_running_loop().create_future()
        fut.set_result(e)
        return fut
    return _start(video_id, lambda: _first(video_id, title))


async def related(video_id: str, limit: int = PAGE, *, title: str | None = None) -> list[dict]:
    """Up to `limit` videos to watch after this one; [] when there are none."""
    # Shielded: someone hanging up doesn't cancel it for the others.
    e = await asyncio.shield(start(video_id, title))
    if _wants_more(e, limit):
        e = await asyncio.shield(_start(f"{video_id}+", lambda: _second(video_id, e)))
    return e.items[:limit]
