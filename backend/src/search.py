"""
YouTube search: autocomplete suggestions (text strings) + full video results.

Two upstreams:
  - suggestqueries.google.com (with client=firefox returns clean JSON) for the
    typeahead dropdown. No API key.
  - yt-dlp's ytsearch:<N> for the result grid (flat extraction — listing-level
    metadata only, no per-video page fetch).

Both endpoints are cached in-memory with a short TTL because users type the
same prefixes constantly and the results don't shift second-by-second.
"""
from __future__ import annotations

import logging
import re
import threading
import time
import unicodedata
from concurrent.futures import ThreadPoolExecutor
from typing import Any
from urllib.parse import quote

import httpx
import yt_dlp

from src.ytDownloaderFunctions import _get_cookie_opts

log = logging.getLogger(__name__)


# ── TTL cache ─────────────────────────────────────────────────────────────────

class _TTLCache:
    """Tiny TTL cache with a hard size cap. Keys are user-controlled (search
    queries, video ids), so without `max_entries` the store grows unbounded over
    a long-running process — a real OOM risk on the small Oracle ARM box. The cap
    evicts oldest-first (dicts preserve insertion order)."""

    def __init__(self, ttl_seconds: int, max_entries: int = 512) -> None:
        self.ttl = ttl_seconds
        self.max_entries = max_entries
        self._store: dict[str, tuple[Any, float]] = {}
        # Every caller of these caches fans out over a thread pool, so reads and
        # evictions race: an unguarded eviction while another thread iterates
        # raises "dictionary changed size during iteration".
        self._lock = threading.Lock()

    def get(self, key: str) -> Any | None:
        with self._lock:
            entry = self._store.get(key)
            if entry is None:
                return None
            value, ts = entry
            if time.time() - ts > self.ttl:
                self._store.pop(key, None)
                return None
            return value

    def set(self, key: str, value: Any) -> None:
        with self._lock:
            # Refresh recency on re-set, then drop the oldest entries over the cap.
            self._store.pop(key, None)
            self._store[key] = (value, time.time())
            while len(self._store) > self.max_entries:
                self._store.pop(next(iter(self._store)), None)


class UpstreamUnavailable(Exception):
    """The upstream extraction failed — as opposed to succeeding with no
    results. Endpoints on a user-initiated path surface this as a 502 so the
    client can tell an outage from an empty catalog; at-rest feeds may still
    degrade to an empty list. It must never be cached."""


_SUGGEST_CACHE = _TTLCache(ttl_seconds=60)
_SEARCH_CACHE = _TTLCache(ttl_seconds=300)
# Mixes barely shift over a session and each call is a 1-3s yt-dlp round-trip,
# so cache them longer than plain searches.
_RELATED_CACHE = _TTLCache(ttl_seconds=900)
# Album search fans out one yt-dlp call per album just to fetch its title/cover,
# so it's the slowest endpoint — cache results (and individual albums) for long.
_ALBUM_SEARCH_CACHE = _TTLCache(ttl_seconds=1800, max_entries=200)
_ALBUM_CACHE = _TTLCache(ttl_seconds=1800, max_entries=200)


# ── Suggest (autocomplete strings) ────────────────────────────────────────────

_SUGGEST_URL = "https://suggestqueries.google.com/complete/search"


def suggest(q: str, hl: str = "es") -> list[str]:
    """
    Return up to ~10 autocomplete strings for the query. Empty list on any
    error — this is a UX nicety, not a critical path.
    """
    q = q.strip()
    if not q:
        return []

    cache_key = f"{hl}:{q.lower()}"
    cached = _SUGGEST_CACHE.get(cache_key)
    if cached is not None:
        return cached

    try:
        # client=firefox returns plain JSON: ["q", ["s1", "s2", ...]]
        # Other clients wrap in JSONP / extra metadata — harder to parse.
        r = httpx.get(
            _SUGGEST_URL,
            params={"client": "firefox", "ds": "yt", "q": q, "hl": hl},
            timeout=5.0,
            headers={"User-Agent": "Mozilla/5.0"},
        )
        r.raise_for_status()
        data = r.json()
        suggestions = data[1] if isinstance(data, list) and len(data) > 1 else []
        suggestions = [s for s in suggestions if isinstance(s, str)]
    except Exception as e:
        # Best-effort (it's a typeahead), but don't cache the miss — that kept
        # the dropdown empty for a minute after the upstream recovered.
        log.warning("suggest failed for q=%r: %s", q, e)
        return []

    _SUGGEST_CACHE.set(cache_key, suggestions)
    return suggestions


# ── Search (video results) ────────────────────────────────────────────────────

def _shape_entry(entry: dict) -> dict | None:
    """Pick the SPA-relevant fields. Skip entries missing an id (shouldn't happen)."""
    vid = entry.get("id")
    if not vid:
        return None

    # Pick the best thumbnail: prefer the medium-sized one (around 320px wide)
    # when available — yt-dlp returns several sizes in `thumbnails`.
    thumbnail = entry.get("thumbnail")
    if not thumbnail:
        thumbs = entry.get("thumbnails") or []
        if thumbs:
            thumbnail = thumbs[-1].get("url")  # last is usually highest-res

    return {
        "id": vid,
        "title": entry.get("title") or "(untitled)",
        "channel": entry.get("channel") or entry.get("uploader"),
        "channel_url": entry.get("channel_url") or entry.get("uploader_url"),
        "thumbnail": thumbnail,
        "duration_seconds": int(entry["duration"]) if entry.get("duration") else None,
        "view_count": entry.get("view_count"),
        "url": entry.get("url") or f"https://www.youtube.com/watch?v={vid}",
    }


# How far a search pages. YouTube hands results 20 at a time and ytsearch
# can't start part-way down the list, so a page n deep fetches the ones before
# it too.
SEARCH_DEPTH = 100
_SEARCH_STEP = 20


def search(q: str, limit: int = 20) -> list[dict]:
    """
    Run a YouTube search via yt-dlp. Flat extraction — listing-level metadata
    only (no per-video page fetch), so the call takes 1-3s for 20 results
    instead of 20-30s.
    """
    q = q.strip()
    if not q:
        return []
    limit = max(1, min(limit, SEARCH_DEPTH))

    cache_key = f"{limit}:{q.lower()}"
    cached = _SEARCH_CACHE.get(cache_key)
    if cached is not None:
        return cached

    ydl_opts = {
        "quiet": True,
        "no_warnings": True,
        "extract_flat": "in_playlist",
        "skip_download": True,
        "ignore_no_formats_error": True,
        **_get_cookie_opts(),
    }

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(f"ytsearch{limit}:{q}", download=False)
    except Exception as e:
        log.warning("search failed for q=%r: %s", q, e)
        raise

    entries = (info or {}).get("entries") or []
    results = [shaped for e in entries if (shaped := _shape_entry(e)) is not None]
    _SEARCH_CACHE.set(cache_key, results)
    return results


def search_page(q: str, offset: int, limit: int) -> tuple[list[dict], int | None]:
    """`limit` results from `offset` on, and the offset of the next page (None
    at the end or at SEARCH_DEPTH). Past the first page the search is asked
    for whole steps of 20, so pages of any size share the cache."""
    if offset <= 0:
        want = results = search(q, limit=limit)
        n = limit
    else:
        n = min(SEARCH_DEPTH, -(-(offset + limit) // _SEARCH_STEP) * _SEARCH_STEP)
        results = search(q, limit=n)
        want = results[offset:offset + limit]
    end = max(0, offset) + len(want)
    more = len(results) > end or (len(results) >= n and end < SEARCH_DEPTH)
    return want, end if want and more and end < SEARCH_DEPTH else None


def related(video_id: str, limit: int = 20) -> list[dict]:
    """
    Return the YouTube Mix ("radio") for a video — the related tracks YouTube
    would auto-queue after it. Implemented as a flat extraction of the RD<id>
    auto-playlist, so it's the same cheap listing-level fetch as search().

    The seed video itself is filtered out. Best-effort: returns an empty list
    on any failure rather than raising, since this feeds at-rest suggestions,
    not a user-initiated action.
    """
    video_id = (video_id or "").strip()
    if not video_id:
        return []
    limit = max(1, min(limit, 50))

    cache_key = f"{limit}:{video_id}"
    cached = _RELATED_CACHE.get(cache_key)
    if cached is not None:
        return cached

    # RD<id> is YouTube's deterministic "start a radio from this video" mix.
    mix_url = f"https://www.youtube.com/watch?v={video_id}&list=RD{video_id}"
    ydl_opts = {
        "quiet": True,
        "no_warnings": True,
        "extract_flat": "in_playlist",
        "skip_download": True,
        "ignore_no_formats_error": True,
        # +1 leaves room to drop the seed without coming up short.
        "playlist_items": f"1-{limit + 1}",
        **_get_cookie_opts(),
    }

    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(mix_url, download=False)
    except Exception as e:
        log.warning("related failed for video_id=%r: %s", video_id, e)
        return []

    entries = (info or {}).get("entries") or []
    results = [
        shaped
        for e in entries
        if (shaped := _shape_entry(e)) is not None and shaped["id"] != video_id
    ]
    _RELATED_CACHE.set(cache_key, results)
    return results


def related_many(video_ids: list[str], limit: int = 12) -> dict[str, list[dict]]:
    """Fetch `related()` for several seeds concurrently → {video_id: results}.

    Each seed is individually cached (15min), but a cold daily-mixes/suggestions
    request would otherwise pay 4-6 yt-dlp round-trips *serially* (~1-3s each),
    blocking a threadpool worker the whole time. Overlapping them cuts the wall
    time to roughly one round-trip. Per-seed failures degrade to an empty list.
    """
    ids = [v for v in dict.fromkeys(video_ids) if v]  # de-dupe, preserve order
    if not ids:
        return {}

    def _one(vid: str) -> tuple[str, list[dict]]:
        try:
            return vid, related(vid, limit=limit)
        except Exception:
            log.warning("related failed for %r", vid, exc_info=True)
            return vid, []

    out: dict[str, list[dict]] = {}
    with ThreadPoolExecutor(max_workers=min(6, len(ids))) as ex:
        for vid, res in ex.map(_one, ids):
            out[vid] = res
    return out


# ── Albums (YouTube Music) ────────────────────────────────────────────────────
# YouTube Music models an album as a browse page (id `MPREb…`) or a playlist
# (id `OLAK5uy_…`), both of which yt-dlp extracts as a normal playlist of the
# album's tracks. Album *search* is the `#albums` filter on the YTM search URL —
# it returns album browse ids with no titles, so we fetch each album's metadata
# (title/cover/artist) with a second flat extraction, fanned out across threads.

_ALBUM_TITLE_PREFIXES = ("Album - ", "Single - ", "EP - ", "Playlist - ")


def _is_album_id(vid: str) -> bool:
    return vid.startswith("MPREb") or vid.startswith("OLAK5uy_")


def album_browse_url(album_id: str) -> str:
    """Canonical URL yt-dlp resolves into the album's track playlist. Also what
    the frontend hands to the playlist-download flow to grab the whole album."""
    if album_id.startswith("OLAK5uy_"):
        return f"https://music.youtube.com/playlist?list={album_id}"
    return f"https://music.youtube.com/browse/{album_id}"


def _strip_album_prefix(title: str | None) -> str | None:
    if not title:
        return title
    for p in _ALBUM_TITLE_PREFIXES:
        if title.startswith(p):
            return title[len(p):].strip() or title
    return title


def _entry_thumb(entry: dict) -> str | None:
    thumb = entry.get("thumbnail")
    if not thumb:
        thumbs = entry.get("thumbnails") or []
        if thumbs:
            thumb = thumbs[-1].get("url")
    vid = entry.get("id")
    if not thumb and vid:
        # i.ytimg always has a thumbnail for a real video id — reliable fallback.
        thumb = f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg"
    return thumb


def _extract_album_raw(album_id: str) -> dict | None:
    """Flat-extract an album's track playlist. Returns the raw yt-dlp info, or
    raises `UpstreamUnavailable` — `None` from here used to be indistinguishable
    from "no such album", which the API then reported as a 404."""
    ydl_opts = {
        "quiet": True,
        "no_warnings": True,
        "extract_flat": "in_playlist",
        "skip_download": True,
        "ignore_no_formats_error": True,
        **_get_cookie_opts(),
    }
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            return ydl.extract_info(album_browse_url(album_id), download=False)
    except Exception as e:
        log.warning("album extract failed for %r: %s", album_id, e)
        raise UpstreamUnavailable(str(e)) from e


def _album_header(album_id: str, info: dict, entries: list[dict]) -> dict:
    first = entries[0] if entries else {}
    return {
        "album_id": album_id,
        "title": _strip_album_prefix(info.get("title")),
        "artist": first.get("channel") or first.get("uploader") or first.get("artist"),
        "thumbnail": _entry_thumb(first) if entries else info.get("thumbnail"),
        "track_count": info.get("playlist_count") or len(entries),
        "url": album_browse_url(album_id),
    }


def _ytm_client():
    from src import config, ytmusic

    if not config.YTMUSIC_ENABLED:
        return None
    return ytmusic._get_client()


def _ytm_album(album_id: str) -> dict | None:
    """Album header + tracklist straight from YouTube Music's API (~0.3s),
    shaped like the yt-dlp path. None when YT Music can't answer."""
    client = _ytm_client()
    if client is None:
        return None
    try:
        browse_id = album_id
        if album_id.startswith("OLAK5uy_"):
            browse_id = client.get_album_browse_id(album_id)
            if not browse_id:
                return None
        data = client.get_album(browse_id)
    except Exception as e:
        log.info("ytm album failed for %r: %s", album_id, e)
        return None
    thumbs = data.get("thumbnails") or []
    cover = thumbs[-1].get("url") if thumbs else None
    album_artist = ", ".join(a.get("name") for a in (data.get("artists") or []) if a.get("name")) or None
    tracks = []
    for t in data.get("tracks") or []:
        vid = t.get("videoId")
        if not vid:
            continue  # unavailable in this region
        artists = ", ".join(a.get("name") for a in (t.get("artists") or []) if a.get("name"))
        tracks.append({
            "id": vid,
            "title": t.get("title") or "(untitled)",
            "channel": artists or album_artist,
            "channel_url": None,
            "thumbnail": cover or f"https://i.ytimg.com/vi/{vid}/hqdefault.jpg",
            "duration_seconds": t.get("duration_seconds"),
            "view_count": None,
            "url": f"https://www.youtube.com/watch?v={vid}",
        })
    if not tracks:
        return None
    return {
        "album_id": album_id,
        "title": data.get("title"),
        "artist": album_artist or tracks[0]["channel"],
        "thumbnail": cover or tracks[0]["thumbnail"],
        "track_count": data.get("trackCount") or len(tracks),
        "url": album_browse_url(album_id),
        "tracks": tracks,
    }


def _ytm_album_ids(q: str, limit: int) -> list[str] | None:
    client = _ytm_client()
    if client is None:
        return None
    try:
        results = client.search(q, filter="albums", limit=limit)
    except Exception as e:
        log.info("ytm album search failed for %r: %s", q, e)
        return None
    ids = []
    for r in results or []:
        bid = r.get("browseId")
        if bid and _is_album_id(bid) and bid not in ids:
            ids.append(bid)
    return ids[:limit]


def _album_card(album_id: str) -> dict | None:
    """Album header for the search grid. Goes through get_album so opening the
    card afterwards is a cache hit."""
    album = get_album(album_id)
    return {k: v for k, v in album.items() if k != "tracks"} if album else None


def _search_album_ids(q: str, limit: int) -> list[str]:
    """The `#albums` YouTube Music search → album browse ids, relevance-ordered.

    Flat mode returns ids only (no titles), so callers fetch each album's
    metadata separately. Raises `UpstreamUnavailable` if the search itself
    failed — an empty list means the query genuinely matched no albums.
    """
    ydl_opts = {
        "quiet": True,
        "no_warnings": True,
        "extract_flat": "in_playlist",
        "skip_download": True,
        "ignore_no_formats_error": True,
        **_get_cookie_opts(),
    }
    ids = _ytm_album_ids(q, limit)
    if ids is not None:
        return ids
    url = f"https://music.youtube.com/search?q={quote(q)}#albums"
    try:
        with yt_dlp.YoutubeDL(ydl_opts) as ydl:
            info = ydl.extract_info(url, download=False)
    except Exception as e:
        log.warning("album search failed for q=%r: %s", q, e)
        raise UpstreamUnavailable(str(e)) from e

    album_ids: list[str] = []
    for e in (info or {}).get("entries") or []:
        if not e:
            continue
        vid = e.get("id") or ""
        if _is_album_id(vid) and vid not in album_ids:
            album_ids.append(vid)
        if len(album_ids) >= limit:
            break
    return album_ids


def albums_cached(q: str, limit: int = 12) -> bool:
    """Whether search_albums(q, limit) would answer from its cache."""
    limit = max(1, min(limit, 16))
    return _ALBUM_SEARCH_CACHE.get(f"{limit}:{q.strip().lower()}") is not None


def search_albums(q: str, limit: int = 12) -> list[dict]:
    """Search YouTube Music for albums matching `q`.

    Two-stage: the `#albums` search filter yields album browse ids (no titles in
    flat mode), then each album's title/cover/artist is fetched concurrently.
    Best-effort and heavily cached — returns [] on any upstream failure.
    """
    q = q.strip()
    if not q:
        return []
    limit = max(1, min(limit, 16))

    cache_key = f"{limit}:{q.lower()}"
    cached = _ALBUM_SEARCH_CACHE.get(cache_key)
    if cached is not None:
        return cached

    # Not cached and not swallowed: the caller needs to tell "youtube music is
    # unreachable" from "this query has no albums".
    album_ids = _search_album_ids(q, limit)

    if not album_ids:
        _ALBUM_SEARCH_CACHE.set(cache_key, [])
        return []

    def _safe(aid: str) -> dict | None:
        try:
            return _album_card(aid)
        except Exception:
            log.warning("album card failed for %r", aid, exc_info=True)
            return None

    with ThreadPoolExecutor(max_workers=6) as ex:
        cards = [c for c in ex.map(_safe, album_ids) if c]

    _ALBUM_SEARCH_CACHE.set(cache_key, cards)
    return cards


def _album_copy(album: dict) -> dict:
    """Copy of a cached album, with its own track list. The cache hands the same
    dict to every request for 30 minutes, so a caller that reshapes what it gets
    back would empty the album for everyone until the entry expires."""
    return {**album, "tracks": list(album.get("tracks") or [])}


def get_album(album_id: str) -> dict | None:
    """Full album: header + the ordered tracklist (shaped like search results)."""
    album_id = (album_id or "").strip()
    if not album_id:
        return None

    cached = _ALBUM_CACHE.get(album_id)
    if cached is not None:
        return _album_copy(cached)

    fast = _ytm_album(album_id)
    if fast is not None:
        _ALBUM_CACHE.set(album_id, fast)
        return _album_copy(fast)

    info = _extract_album_raw(album_id)
    if not info:
        return None
    entries = [e for e in (info.get("entries") or []) if e and e.get("id")]
    tracks = [shaped for e in entries if (shaped := _shape_entry(e)) is not None]

    result = {**_album_header(album_id, info, entries), "tracks": tracks}
    _ALBUM_CACHE.set(album_id, result)
    return _album_copy(result)


_TITLE_STRIP_RE = re.compile(r"\(.*?\)|\[.*?\]")


def normalize_title(title: str | None) -> str:
    """Fold a track title to a comparison key: accents dropped, bracketed asides
    removed, punctuation flattened. Lets a track we own be recognised on an
    album's tracklist even when its video id is different.

    Non-Latin scripts are kept — an ASCII-only filter folded every Cyrillic
    title to the empty string, i.e. to "never matches". The frontend mirrors
    this exactly; the two keys have to agree."""
    text = unicodedata.normalize("NFKD", title or "")
    text = "".join(c for c in text if not unicodedata.combining(c)).lower()
    text = _TITLE_STRIP_RE.sub(" ", text)
    text = "".join(c if c.isalnum() else " " for c in text)
    return " ".join(text.split())


def resolve_album(
    q: str,
    owned_ids: set[str] | None = None,
    limit: int = 6,
    owned_titles: set[str] | None = None,
    fallback_q: str | None = None,
) -> dict | None:
    """Resolve a free-text "artist title" query to the best-matching YouTube
    Music album and return its full detail (header + ordered tracklist), same
    shape as `get_album()`. `None` if nothing resolves.

    A *library* album is only a title-grouped bag of the tracks a user owns — it
    carries no album id, so to show the tracks they're *missing* we re-find the
    album on YTM. The candidate whose tracklist overlaps what the caller owns
    the most wins; this disambiguates the many same-titled editions /
    re-releases / karaoke versions a search returns.

    Overlap counts ids *and* normalized titles. Ids alone were blind to the
    common case: a track grabbed from plain YouTube has a different video id
    than its YouTube Music twin, so a library built that way scored 0 against
    every candidate and the fullest unrelated result won — resolving
    "Dillom Por cesárea" to the 18-track album that merely *contains* that song.
    With no signal at all the fullest result is still used, and the caller
    decides whether to trust it.

    `fallback_q` is tried when the first query turns up nothing we own. Naming
    the artist normally sharpens the search, but it narrows it against anything
    YouTube Music credits differently: "Tsukasa Saitoh ELDEN RING SHADOW OF THE
    ERDTREE ORIGINAL SOUND TRACK" returned exactly one album — the base game's,
    with none of the DLC tracks — while the bare title returned the right one,
    36 tracks, holding both the caller owned.
    """
    q = q.strip()
    if not q:
        return None
    owned = set(owned_ids or ())
    titles = {t for t in (normalize_title(t) for t in (owned_titles or ())) if t}
    limit = max(1, min(limit, 10))

    def _one(aid: str) -> dict | None:
        try:
            return get_album(aid)  # per-album cached (30min)
        except Exception:
            log.warning("resolve: album fetch failed for %r", aid, exc_info=True)
            return None

    def _score(d: dict) -> tuple[int, int]:
        tracks = d.get("tracks") or []
        ids = {t.get("id") for t in tracks}
        by_id = ids & owned
        # Don't count a track twice when both signals agree on it.
        by_title = {
            normalize_title(t.get("title"))
            for t in tracks
            if t.get("id") not in by_id
        } & titles
        overlap = len(by_id) + len(by_title)
        return (overlap, d.get("track_count") or len(tracks))

    # Widen only when the precise query found nothing we own, and only when
    # there is something to recognise — with no signal every candidate scores 0
    # and a second search would just cost a round-trip.
    queries = [q]
    if fallback_q and fallback_q != q and (owned or titles):
        queries.append(fallback_q)

    best: dict | None = None
    for query in queries:
        album_ids = _search_album_ids(query, limit)
        if not album_ids:
            continue
        with ThreadPoolExecutor(max_workers=min(6, len(album_ids))) as ex:
            details = [d for d in ex.map(_one, album_ids) if d]
        for d in details:
            if best is None or _score(d) > _score(best):
                best = d
        if best is not None and _score(best)[0] > 0:
            break  # it holds something we own — no need to widen
    return best
