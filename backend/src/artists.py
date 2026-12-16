"""
Artists as YouTube Music knows them: by channel id, with the name and photo
from their own page.

A track's credits come from the watch-playlist entry, which lists each
performer with the id of their channel. Resolving every id to the name on its
page is what makes one artist out of a stage name, a legal name and a spelling
variant ("Natos" and "Natos y Waor" are the same channel; YT Music never credits
"Javier Simón" next to Rels B). The yt-dlp credit list, which mixes performers
with songwriters, stays the fallback for videos YT Music doesn't know.

The same page feeds the artist view: their releases and related artists are
kept for days, their most played songs (the playlist the page links to) for
hours, both in `ytm_cache`, so a busy artist costs Google a couple of requests
a day and not one per visit. The page only shows a shelf of each kind of
release; the whole list behind its "more" link is asked for when someone wants
to see it, and kept for days too.
"""
from __future__ import annotations

import asyncio
import json
import logging
import re
import threading
import time
import traceback
from concurrent.futures import Future, ThreadPoolExecutor
from typing import Any

from src import config, db, ytmusic

log = logging.getLogger(__name__)

PAGE_TTL_SEC = 30 * 86400
MISS_TTL_SEC = 7 * 86400
IMAGE_SIZE = 544
RELEASES_TTL_SEC = 3 * 86400
SONGS_TTL_SEC = 12 * 3600
SONGS_LIMIT = 100
DISCOGRAPHY_TTL_SEC = 3 * 86400
DISCOGRAPHY_LIMIT = 200
KINDS = ("albums", "singles")
# A request that waits on YouTube Music gives up after this; the answer still
# lands in the cache when it comes.
FETCH_TIMEOUT_SEC = 8.0
_RETRY_AFTER_SEC = 60
_REPAIR_EVERY_SEC = 60
_REPAIR_BATCH = 10

_pool = ThreadPoolExecutor(max_workers=2, thread_name_prefix="ytdl-artists")
_inflight: set[str] = set()
_inflight_lock = threading.Lock()

_fetch_pool = ThreadPoolExecutor(max_workers=3, thread_name_prefix="ytdl-artist-page")
_fetching: dict[str, Future] = {}
_fetching_lock = threading.Lock()
_page_cache: dict[str, tuple[float, Any]] = {}
_page_cache_lock = threading.Lock()
_PAGE_CACHE_MAX = 256
# key -> when its last fetch failed, so an outage isn't asked again on every request.
_miss_cache: dict[str, float] = {}


def _square(url: str | None) -> str | None:
    # Page images are wide banners; the size suffix with `-p` crops them, so the
    # same URL asked for a square gives the avatar YT Music shows in search.
    return re.sub(r"=w\d+-h\d+", f"=w{IMAGE_SIZE}-h{IMAGE_SIZE}", url) if url else None


def _thumb(thumbs) -> str | None:
    return _square(thumbs[-1].get("url")) if thumbs else None


def _song(t: dict) -> dict | None:
    vid = t.get("videoId")
    if not vid or t.get("isAvailable") is False:
        return None
    names = [a.get("name") for a in (t.get("artists") or []) if a.get("name")]
    return {
        "video_id": vid,
        "title": t.get("title"),
        "artist": ", ".join(names) or None,
        "thumbnail_url": _thumb(t.get("thumbnails")),
        "duration_sec": t.get("duration_seconds") or ytmusic._parse_length(t.get("duration")),
        "source_url": f"https://www.youtube.com/watch?v={vid}",
    }


def _release(r: dict, kind: str) -> dict | None:
    album_id = r.get("browseId") or ""
    if not album_id.startswith(("MPREb", "OLAK5uy_")):
        return None
    shown = (r.get("type") or "").strip().lower()
    return {
        "album_id": album_id,
        "title": r.get("title"),
        "year": r.get("year") or None,
        "thumbnail": _thumb(r.get("thumbnails")),
        "type": shown if shown in ("album", "single", "ep") else kind,
    }


def _more(shelf: dict) -> dict | None:
    """Where the whole list behind a release shelf is, when it has more."""
    browse_id, params = shelf.get("browseId"), shelf.get("params")
    return {"browse_id": browse_id, "params": params} if browse_id and params else None


def _shape(artist_id: str, raw: dict) -> dict:
    songs = raw.get("songs") or {}
    related = []
    for r in (raw.get("related") or {}).get("results") or []:
        rid, rname = r.get("browseId") or "", (r.get("title") or "").strip()
        if rid.startswith("UC") and rname and rid != artist_id:
            related.append({"id": rid, "name": rname, "image": _thumb(r.get("thumbnails"))})
    return {
        "id": artist_id,
        "name": (raw.get("name") or "").strip(),
        "image": _thumb(raw.get("thumbnails")),
        "songs_id": songs.get("browseId"),
        "top": [s for s in map(_song, songs.get("results") or []) if s],
        "albums": [a for r in (raw.get("albums") or {}).get("results") or [] if (a := _release(r, "album"))],
        "singles": [a for r in (raw.get("singles") or {}).get("results") or [] if (a := _release(r, "single"))],
        "more": {kind: _more(raw.get(kind) or {}) for kind in KINDS},
        "related": related,
    }


# ── Cache ─────────────────────────────────────────────────────────────────────

def _load(key: str) -> tuple[float, Any] | None:
    with _page_cache_lock:
        hit = _page_cache.get(key)
    if hit is not None:
        return hit
    try:
        row = db.ytm_cache_get(key)
    except Exception:
        return None
    if row is None:
        return None
    hit = (row[0], json.loads(row[1]))
    with _page_cache_lock:
        _page_cache[key] = hit
    return hit


def _store(key: str, value: Any) -> None:
    now = time.time()
    with _page_cache_lock:
        _page_cache.pop(key, None)
        _page_cache[key] = (now, value)
        while len(_page_cache) > _PAGE_CACHE_MAX:
            _page_cache.pop(next(iter(_page_cache)), None)
    try:
        db.ytm_cache_put(key, now, json.dumps(value, separators=(",", ":"), ensure_ascii=False))
    except Exception:
        log.warning("artists: cache write failed for %s", key, exc_info=True)


def _fresh(key: str, ttl: float) -> tuple[Any, bool]:
    """(cached value or None, whether it is still fresh)."""
    hit = _load(key)
    if hit is None:
        return None, False
    return hit[1], time.time() - hit[0] < ttl


def _missed(key: str) -> bool:
    at = _miss_cache.get(key)
    return at is not None and time.monotonic() - at < _RETRY_AFTER_SEC


def _bounded(key: str, fn):
    """fn() on the page pool, shared by everyone asking for `key` meanwhile, and
    waited on for FETCH_TIMEOUT_SEC at most. None when it failed or is late."""
    with _fetching_lock:
        fut = _fetching.get(key)
        if fut is None or fut.done():
            fut = _fetch_pool.submit(fn)
            _fetching[key] = fut
    try:
        res = fut.result(timeout=FETCH_TIMEOUT_SEC)
    except Exception:
        res = None
    if res is None:
        _miss_cache[key] = time.monotonic()
    else:
        _miss_cache.pop(key, None)
    return res


# ── Page ──────────────────────────────────────────────────────────────────────

def _fetch_page(artist_id: str) -> dict | None:
    client = ytmusic._get_client()
    if client is None:
        return None
    try:
        raw = client.get_artist(artist_id)
    except Exception as e:
        log.info("artists: page %s failed: %s", artist_id, e)
        return None
    page = _shape(artist_id, raw or {})
    if not page["name"]:
        return None
    now = time.time()
    db.upsert_artist(artist_id=artist_id, name=page["name"], image_url=page["image"], fetched_at=now)
    db.map_artist_name(db.fold(page["name"]), artist_id, now)
    # Their related artists open by name too. A spelling already pointing at
    # someone stays: two artists can share one.
    for r in page["related"]:
        key = db.fold(r["name"])
        known = db.artist_name(key)
        if known is None or known["artist_id"] is None:
            db.map_artist_name(key, r["id"], now)
    _store(f"artist:{artist_id}", page)
    return page


def _read_page(artist_id: str) -> dict | None:
    if _fetch_page(artist_id) is None:
        return None
    return db.get_artist(artist_id)


def page(artist_id: str) -> dict | None:
    row = db.get_artist(artist_id)
    if row and time.time() - row["fetched_at"] < PAGE_TTL_SEC:
        return row
    return _read_page(artist_id) or row


def credits(video_id: str) -> list[str] | None:
    """The performers of a track, by their page names. [] when YouTube Music
    answered but doesn't know the video; None when it couldn't be asked."""
    cached = db.get_artist_credits(video_id)
    if cached is not None:
        return cached
    if not config.YTMUSIC_ENABLED or not video_id:
        return None
    client = ytmusic._get_client()
    if client is None:
        return None
    try:
        wp = client.get_watch_playlist(videoId=video_id, limit=1)
    except Exception as e:
        log.info("artists: credits for %s failed: %s", video_id, e)
        return None
    first = (wp.get("tracks") or [None])[0] or {}
    names: list[str] = []
    if first.get("videoId") == video_id:
        seen: set[str] = set()
        now = time.time()
        for credit in first.get("artists") or []:
            name = (credit.get("name") or "").strip()
            artist_id = credit.get("id")
            if artist_id:
                db.map_artist_name(db.fold(name), artist_id, now)
                row = page(artist_id)
                if row:
                    name = row["name"]
            key = artist_id or db.fold(name)
            if name and key not in seen:
                seen.add(key)
                names.append(name)
    db.put_artist_credits(video_id, names, time.time())
    return names


# ── Photos ────────────────────────────────────────────────────────────────────

def _lookup(name: str) -> tuple[bool, str | None]:
    """(asked, channel id): whether YouTube Music answered, and the artist of
    that exact name. The answer, even "nobody", is remembered."""
    key = db.fold(name)
    client = ytmusic._get_client()
    if client is None:
        return False, None
    try:
        results = client.search(name, filter="artists", limit=5)
    except Exception as e:
        log.info("artists: search %r failed: %s", name, e)
        return False, None
    match = next((r for r in results if db.fold(r.get("artist") or "") == key and r.get("browseId")), None)
    artist_id = match["browseId"] if match else None
    db.map_artist_name(key, artist_id, time.time())
    return True, artist_id


def _search(name: str) -> None:
    _, artist_id = _lookup(name)
    if artist_id:
        _read_page(artist_id)


def _schedule(key: str, fn, *args) -> None:
    with _inflight_lock:
        if key in _inflight:
            return
        _inflight.add(key)

    def work() -> None:
        try:
            fn(*args)
        except Exception:
            traceback.print_exc()
        finally:
            with _inflight_lock:
                _inflight.discard(key)

    _pool.submit(work)


def images(names: list[str]) -> tuple[dict[str, str | None], list[str]]:
    """Photo per name as far as known now; names still being looked up come
    back in `pending` and are fetched behind the request."""
    found: dict[str, str | None] = {}
    pending: list[str] = []
    now = time.time()
    for name in names:
        key = db.fold(name)
        if not key:
            continue
        mapped = db.artist_name(key)
        if mapped is None or (mapped["artist_id"] is None and now - mapped["checked_at"] > MISS_TTL_SEC):
            _schedule(f"search:{key}", _search, name)
            pending.append(name)
            continue
        if mapped["artist_id"] is None:
            found[name] = None
            continue
        row = db.get_artist(mapped["artist_id"])
        if row is None:
            _schedule(f"page:{mapped['artist_id']}", _read_page, mapped["artist_id"])
            pending.append(name)
            continue
        if now - row["fetched_at"] > PAGE_TTL_SEC:
            _schedule(f"page:{row['id']}", _read_page, row["id"])
        found[name] = row["image_url"]
    return found, pending


# ── Artist view ───────────────────────────────────────────────────────────────

def resolve(name: str) -> tuple[str | None, bool]:
    """(channel id or None, whether YouTube Music could be asked). A name seen
    before answers from the DB, a miss included, until MISS_TTL_SEC."""
    key = db.fold(name)
    if not key:
        return None, True
    mapped = db.artist_name(key)
    if mapped is not None and (mapped["artist_id"] or time.time() - mapped["checked_at"] <= MISS_TTL_SEC):
        return mapped["artist_id"], True
    if not config.YTMUSIC_ENABLED or _missed(f"search:{key}"):
        return None, False

    def ask():
        asked, artist_id = _lookup(name)
        return (artist_id,) if asked else None

    found = _bounded(f"search:{key}", ask)
    if found is None:
        return None, False
    return found[0], True


def releases(artist_id: str) -> dict | None:
    """The artist's page as `_shape` leaves it: name, photo, a few top songs,
    albums, singles and EPs, related artists. A stale copy beats none."""
    key = f"artist:{artist_id}"
    cached, fresh = _fresh(key, RELEASES_TTL_SEC)
    if fresh or not config.YTMUSIC_ENABLED or _missed(key):
        return cached
    return _bounded(key, lambda: _fetch_page(artist_id)) or cached


def _fetch_songs(songs_id: str) -> list[dict] | None:
    client = ytmusic._get_client()
    if client is None:
        return None
    try:
        data = client.get_playlist(songs_id, limit=SONGS_LIMIT)
    except Exception as e:
        log.info("artists: songs %s failed: %s", songs_id, e)
        return None
    songs = [s for s in map(_song, (data or {}).get("tracks") or []) if s]
    return songs or None


def songs(artist_id: str, page: dict | None) -> list[dict]:
    """Their songs, most played first: the whole list the page links to, or the
    handful on the page itself when that can't be had."""
    top = list((page or {}).get("top") or [])
    songs_id = (page or {}).get("songs_id")
    if not songs_id:
        return top
    key = f"artist-songs:{artist_id}"
    cached, fresh = _fresh(key, SONGS_TTL_SEC)
    if fresh or not config.YTMUSIC_ENABLED or _missed(key):
        return cached or top

    def fetch():
        got = _fetch_songs(songs_id)
        if got is not None:
            _store(key, got)
        return got

    return _bounded(key, fetch) or cached or top


def _fetch_discography(more: dict, kind: str) -> list[dict] | None:
    client = ytmusic._get_client()
    if client is None:
        return None
    try:
        raw = client.get_artist_albums(more["browse_id"], more["params"], limit=DISCOGRAPHY_LIMIT)
    except Exception as e:
        log.info("artists: %s of %s failed: %s", kind, more["browse_id"], e)
        return None
    shown = "album" if kind == "albums" else "single"
    got = [a for r in raw or [] if (a := _release(r, shown))]
    return got or None


def discography(artist_id: str, kind: str) -> list[dict] | None:
    """Every album (`kind` "albums") or single and EP ("singles") of the artist,
    newest first as YouTube Music lists them. Just the page's shelf when that
    is all there is; None when YouTube Music can't be asked and nothing is
    kept. A stale copy beats none."""
    key = f"artist-{kind}:{artist_id}"
    cached, fresh = _fresh(key, DISCOGRAPHY_TTL_SEC)
    if fresh:
        return cached
    page = releases(artist_id)
    if page is None:
        return cached
    more = (page.get("more") or {}).get(kind)
    if more is None:
        return page.get(kind) or []
    if not config.YTMUSIC_ENABLED or _missed(key):
        return cached

    def fetch():
        got = _fetch_discography(more, kind)
        if got is not None:
            _store(key, got)
        return got

    return _bounded(key, fetch) or cached


def discography_needs_network(artist_id: str, kind: str) -> bool:
    if not config.YTMUSIC_ENABLED:
        return False
    key = f"artist-{kind}:{artist_id}"
    if _fresh(key, DISCOGRAPHY_TTL_SEC)[1]:
        return False
    return not _missed(key) or not _fresh(f"artist:{artist_id}", RELEASES_TTL_SEC)[1]


def needs_network(name: str, artist_id: str | None) -> bool:
    """Whether the artist view for this name would ask YouTube Music now."""
    if not config.YTMUSIC_ENABLED:
        return False
    if artist_id is None:
        key = db.fold(name)
        if not key:
            return False
        mapped = db.artist_name(key)
        if mapped is None or (mapped["artist_id"] is None and time.time() - mapped["checked_at"] > MISS_TTL_SEC):
            return not _missed(f"search:{key}")
        artist_id = mapped["artist_id"]
        if artist_id is None:
            return False
    page, fresh = _fresh(f"artist:{artist_id}", RELEASES_TTL_SEC)
    if not fresh:
        return not _missed(f"artist:{artist_id}")
    if not (page or {}).get("songs_id"):
        return False
    _, fresh = _fresh(f"artist-songs:{artist_id}", SONGS_TTL_SEC)
    return not fresh and not _missed(f"artist-songs:{artist_id}")


# ── Library repair ────────────────────────────────────────────────────────────

def repair_once(limit: int = _REPAIR_BATCH) -> int:
    """Resolve credits for tracks downloaded before this existed, or whose
    lookup failed at download time. Returns how many rows changed."""
    changed = 0
    for video_id in db.tracks_without_credits(limit):
        names = credits(video_id)
        if names:
            changed += db.set_track_artist(video_id, ", ".join(names))
    return changed


async def repair_loop() -> None:
    if not config.YTMUSIC_ENABLED:
        return
    while True:
        await asyncio.sleep(_REPAIR_EVERY_SEC)
        try:
            changed = await asyncio.to_thread(repair_once)
            if changed:
                log.info("artists: rewrote the credits of %d track row(s)", changed)
        except Exception:
            traceback.print_exc()
