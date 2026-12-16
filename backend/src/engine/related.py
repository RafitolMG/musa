"""Upstream "related" lists (YouTube Music radio), persisted and matched to the
catalog.

YT Music's watch-playlist radio answers in under a second; yt-dlp's RD mix took
11s from the datacenter or failed outright, which left autoplay with nothing.
Lists are stored in SQLite: fresh ones are served directly, stale ones are
served immediately and refreshed in the background, and only a seed never seen
before waits on the network. When YouTube says "too many requests", nothing
goes to it for a while: the cache answers alone.
"""
from __future__ import annotations

import json
import logging
import threading
import time
from concurrent.futures import ThreadPoolExecutor, wait

from src import config, db
from src.engine import text
from src.engine.model import Snapshot

log = logging.getLogger(__name__)

FRESH_SEC = 3 * 86400
COOL_SEC = 600
_FETCH_LIMIT = 50
_cool_until = 0.0
_refresh_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="ytdl-related")
_fetch_pool = ThreadPoolExecutor(max_workers=4, thread_name_prefix="ytdl-related-fetch")
_inflight: set[str] = set()
_inflight_lock = threading.Lock()

_mem: dict[str, tuple[float, list[dict]]] = {}
_mem_lock = threading.Lock()
_MEM_MAX = 2048


def _cooling() -> bool:
    return time.time() < _cool_until


def _throttled(e: Exception) -> None:
    global _cool_until
    msg = str(e)
    if "429" in msg or "Too Many Requests" in msg:
        _cool_until = time.time() + COOL_SEC
        log.warning("upstream radio throttled, cache only for %ds", COOL_SEC)


def _fetch_ytm(seed: str) -> list[dict] | None:
    if not config.YTMUSIC_ENABLED or _cooling():
        return None
    from src import ytmusic

    client = ytmusic._get_client()
    if client is None:
        return None
    try:
        data = client.get_watch_playlist(videoId=seed, radio=True, limit=_FETCH_LIMIT)
    except Exception as e:
        log.info("ytm radio failed for %s: %s", seed, e)
        _throttled(e)
        return None
    out = []
    for t in (data or {}).get("tracks") or []:
        vid = t.get("videoId")
        if not vid or vid == seed:
            continue
        thumbs = t.get("thumbnail") or []
        out.append({
            "video_id": vid,
            "title": t.get("title"),
            "artist": ", ".join(a.get("name") for a in (t.get("artists") or []) if a.get("name")) or None,
            "thumbnail_url": thumbs[-1].get("url") if thumbs else None,
            "duration_sec": ytmusic._parse_length(t.get("length")),
            "video_type": t.get("videoType") or "",
            "source_url": f"https://www.youtube.com/watch?v={vid}",
        })
    return out


def _fetch_ytdlp(seed: str) -> list[dict] | None:
    from src import search as search_mod

    if _cooling():
        return None
    try:
        rel = search_mod.related(seed, limit=40)
    except Exception as e:
        _throttled(e)
        return None
    if not rel:
        return None
    return [{
        "video_id": e.get("id"),
        "title": e.get("title"),
        "artist": e.get("channel"),
        "thumbnail_url": e.get("thumbnail"),
        "duration_sec": e.get("duration_seconds"),
        "video_type": "",
        "source_url": e.get("url"),
    } for e in rel if e.get("id")]


def _store(seed: str, items: list[dict]) -> None:
    now = time.time()
    with _mem_lock:
        _mem[seed] = (now, items)
        if len(_mem) > _MEM_MAX:
            for k in list(_mem)[: len(_mem) - _MEM_MAX]:
                _mem.pop(k, None)
    try:
        db.related_cache_put(seed, now, json.dumps(items, separators=(",", ":")))
    except Exception:
        log.warning("related cache write failed for %s", seed, exc_info=True)


def _refresh(seed: str, *, allow_slow: bool) -> list[dict] | None:
    items = _fetch_ytm(seed)
    if items is None and allow_slow:
        items = _fetch_ytdlp(seed)
    if items is not None:
        _store(seed, items)
    return items


def _refresh_async(seed: str) -> None:
    if _cooling():
        return
    with _inflight_lock:
        if seed in _inflight:
            return
        _inflight.add(seed)

    def run():
        try:
            _refresh(seed, allow_slow=True)
        finally:
            with _inflight_lock:
                _inflight.discard(seed)

    _refresh_pool.submit(run)


def _cached(seed: str) -> tuple[float, list[dict]] | None:
    with _mem_lock:
        hit = _mem.get(seed)
    if hit is not None:
        return hit
    try:
        row = db.related_cache_get(seed)
    except Exception:
        return None
    if row is None:
        return None
    hit = (row[0], json.loads(row[1]))
    with _mem_lock:
        _mem[seed] = hit
    return hit


def related_many(seeds: list[str], *, timeout: float = 4.0,
                 fetch_max: int | None = None) -> dict[str, list[dict]]:
    """{seed: related items in upstream relevance order}. Missing seeds are
    fetched concurrently up to `timeout`; whatever doesn't make it is left to a
    background refresh and comes back empty this time. With `fetch_max`, only
    that many missing seeds are waited for; the rest go to the background
    refresh (two at a time) for the next ask."""
    seeds = [s for s in dict.fromkeys(seeds) if s]
    out: dict[str, list[dict]] = {}
    missing: list[str] = []
    now = time.time()
    for s in seeds:
        hit = _cached(s)
        if hit is None:
            missing.append(s)
            continue
        out[s] = hit[1]
        if now - hit[0] > FRESH_SEC:
            _refresh_async(s)
    if fetch_max is not None and len(missing) > fetch_max:
        for s in missing[fetch_max:]:
            out[s] = []
            _refresh_async(s)
        missing = missing[:fetch_max]
    if missing and _cooling():
        for s in missing:
            out[s] = []
        missing = []
    if missing:
        # A shared pool, not a `with` block: leaving one would wait for the
        # stragglers and defeat the timeout. Late answers still land in the cache.
        futs = {_fetch_pool.submit(_refresh, s, allow_slow=False): s for s in missing}
        done, pending = wait(futs, timeout=timeout)
        for f in done:
            res = f.result()
            out[futs[f]] = res or []
            if res is None:
                _refresh_async(futs[f])
        for f in pending:
            out[futs[f]] = []
    return out


def peek(seed: str) -> list[dict] | None:
    """The cached list for a seed, without going to the network."""
    hit = _cached(seed)
    return hit[1] if hit else None


def prime(seeds: list[str]) -> None:
    """Warm the cache for seeds likely to be asked for soon."""
    for s in seeds:
        if _cached(s) is None:
            _refresh_async(s)


def match_catalog(snap: Snapshot, item: dict) -> str | None:
    """Catalog video_id holding the same recording as an upstream item, by id
    or by (title key, shared artist)."""
    vid = item.get("video_id")
    if vid in snap.tracks:
        return vid
    tk = text.title_key(text.strip_artist_prefix(item.get("title"), item.get("artist")))
    cands = snap.by_title_key.get(tk)
    if not cands:
        return None
    keys = set(text.artist_keys(item.get("artist")))
    dur = item.get("duration_sec")
    for c in cands:
        t = snap.tracks[c]
        if keys & set(t.members):
            return c
        if not keys and dur and t.duration_sec and abs(dur - t.duration_sec) <= 4:
            return c
    return None
