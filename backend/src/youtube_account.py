"""
«Conectar con Google» (docs/YOUTUBE-ACCOUNT.md): each user links their own
Google account, read-only, and MUSA reads their subscriptions and liked videos
once a day to shape their Vídeos zone.

- The link lives in HomeAuth: its page signs the user in with Google, and it
  keeps the refresh token. MUSA sends the user there and asks HomeAuth whether
  the account is connected and let to MUSA, and for an access token when it
  needs one. Access tokens live in memory only; MUSA never sees a refresh
  token.
- A user's token is only ever used to read that user's channel, subscriptions
  and likes, through src/google_youtube.py. Never for yt-dlp, search or anyone
  else.
- New uploads come from each followed channel's RSS feed, shared by everyone
  who follows it, so they cost no quota.
"""
from __future__ import annotations

import asyncio
import functools
import logging
import random
import re
import threading
import time
import uuid
import xml.etree.ElementTree as ET
from collections.abc import Awaitable, Callable
from dataclasses import dataclass
from datetime import datetime, timezone
from typing import Any
from urllib.parse import parse_qs, urlencode, urlparse

from src import config, db, homeauth
from src import google_youtube as google
from src import video_stream as vs

log = logging.getLogger("uvicorn.error")

SUBSCRIPTIONS_MAX = 2000
LIKES_MAX = 1000
_PAGE = 50
# Once a day, give or take an hour so the users linked at the same moment drift
# apart; a failed sync tries again in an hour.
SYNC_EVERY_SEC = 24 * 3600
_SYNC_SPREAD_SEC = 3600
_ERROR_RETRY_SEC = 3600
MANUAL_SYNC_EVERY_SEC = 60
# A feed asked for by the shelf is read again past an hour; the background
# keeps every followed channel within six.
FEED_FRESH_SEC = 3600
FEED_BACKGROUND_SEC = 6 * 3600
_FEEDS_PER_REQUEST = 12
_FEED_WAIT_SEC = 2.5
_FEED_PARALLEL = 6
# The background loop: who is due for their daily sync, and the stalest feeds.
_TICK_SEC = 300
_FIRST_TICK_SEC = 60
_SYNCS_PER_TICK = 5
_FEEDS_PER_TICK = 150

_CHANNEL_ID_RE = re.compile(r"^UC[A-Za-z0-9_-]{22}$")
_DURATION_RE = re.compile(r"^P(?:(\d+)D)?(?:T(?:(\d+)H)?(?:(\d+)M)?(?:(\d+)S)?)?$")
_SHORT_TITLE_RE = re.compile(r"#shorts?\b", re.IGNORECASE)


def _iso(value: str | None) -> str | None:
    """`2026-12-20T10:53:00Z`, from any ISO 8601 time."""
    if not value:
        return None
    try:
        dt = datetime.fromisoformat(value.replace("Z", "+00:00"))
    except ValueError:
        return None
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%SZ")


def _describe(e: BaseException) -> str:
    return (" ".join(str(e).split()) or type(e).__name__)[:200]


class Revoked(google.GoogleError):
    """HomeAuth won't give MUSA a token for the user any more: they
    disconnected Google there, took MUSA off it, Google refused the grant, or
    MUSA now needs a scope they didn't give. Only connecting again fixes it."""


# ── HomeAuth ───────────────────────────────────────────────────────────────────

# What HomeAuth says about this app (GET /api/apps/me), asked again after a
# minute. While HomeAuth doesn't answer, the last answer stands, and it is
# tried again every 15 seconds at most.
_APP_FRESH_SEC = 60
_APP_RETRY_SEC = 15
_app_cache: dict[str, Any] = {}
_app_lock = threading.Lock()

# What HomeAuth says about each user's account, kept a minute; not while they
# are on their way to connect it (`_pending`), so the app sees it at once.
_LINK_FRESH_SEC = 60
_PENDING_SEC = 600
_LINKS_KEPT = 4096
_link_cache: dict[str, tuple[float, homeauth.GoogleLink | None]] = {}
_pending: dict[str, float] = {}
_UNKNOWN = object()

# Where HomeAuth sends the phone and desktop apps' browser at the end, and
# the languages that page speaks (the first one when nothing says otherwise).
RETURN_PATH = "/api/youtube/return"
RETURN_LANGS = ("es", "en")
_GONE = {homeauth.NOT_CONNECTED, homeauth.NOT_GRANTED, homeauth.MISSING_SCOPES, homeauth.REVOKED,
         homeauth.UNKNOWN_USER}


def _app_info() -> homeauth.AppInfo | None:
    """This app as HomeAuth knows it; None when it was never heard from."""
    if not config.HOMEAUTH_APP_API_KEY:
        return None
    now = time.monotonic()
    known = _app_cache.get("info")
    if known is not None and now - _app_cache["at"] < _APP_FRESH_SEC:
        return known
    if now - _app_cache.get("failed", -_APP_RETRY_SEC) < _APP_RETRY_SEC:
        return known
    # One asks; the rest go on with what is known, or wait when nothing is.
    if not _app_lock.acquire(blocking=known is None):
        return known
    try:
        if _app_cache.get("info") is not None and time.monotonic() - _app_cache["at"] < _APP_FRESH_SEC:
            return _app_cache["info"]
        try:
            info = homeauth.app_info()
        except homeauth.HomeAuthError as e:
            log.warning("HomeAuth didn't say what MUSA may use: %s", _describe(e))
            _app_cache["failed"] = time.monotonic()
            return _app_cache.get("info")
        _app_cache.update(info=info, at=time.monotonic())
        _app_cache.pop("failed", None)
        return info
    finally:
        _app_lock.release()


def _forget_app() -> None:
    """Ask HomeAuth again next time."""
    _app_cache.pop("failed", None)
    if "info" in _app_cache:
        _app_cache["at"] = -_APP_FRESH_SEC


def available() -> bool:
    """HomeAuth has a Google client, and lets MUSA read YouTube with it."""
    info = _app_info()
    return bool(info and info.google_available and info.name and google.SCOPE in info.google_scopes)


def connect_page() -> str:
    """HomeAuth's page that connects a Google account to an app."""
    return f"{config.HOMEAUTH_PUBLIC_URL}/connect/google"


def connect_url(user_id: str, return_mode: str, lang: str | None = None) -> str | None:
    """Where to send the user to connect their account: HomeAuth's page,
    which goes on to Google's and then back to the web's Vídeos zone or, for
    the apps, to the return page (in the app's `lang`, when it says one).
    None when the feature is off."""
    info = _app_info()
    if not available() or info is None:
        return None
    query = {"app": info.name}
    # HomeAuth only sends people back under the app_url it has for MUSA.
    # Without one, they end on HomeAuth's account page.
    if info.app_url:
        if return_mode == "web":
            query["return"] = info.app_url + "/videos"
        else:
            query["return"] = info.app_url + RETURN_PATH + (f"?lang={lang}" if lang in RETURN_LANGS else "")
    # The page acts on whatever HomeAuth session that browser has, which can
    # be someone else's. Told who MUSA sent (MUSA's user id is HomeAuth's),
    # it links nothing for another session and offers to switch instead.
    query["user"] = user_id
    now = time.monotonic()
    if len(_pending) > _LINKS_KEPT:
        for k in [k for k, until in _pending.items() if until <= now]:
            _pending.pop(k, None)
    _pending[user_id] = now + _PENDING_SEC
    return f"{connect_page()}?{urlencode(query)}"


def _homeauth_link(user_id: str) -> homeauth.GoogleLink | None | object:
    """HomeAuth's word on the user's account: None for a user it doesn't
    know, _UNKNOWN when it didn't answer."""
    now = time.monotonic()
    hit = _link_cache.get(user_id)
    if hit and now - hit[0] < _LINK_FRESH_SEC and _pending.get(user_id, 0) <= now:
        return hit[1]
    try:
        got = homeauth.google_link(user_id)
    except homeauth.HomeAuthError as e:
        log.info("HomeAuth didn't say whether %s is connected: %s", user_id, _describe(e))
        return _UNKNOWN
    if len(_link_cache) >= _LINKS_KEPT:
        _link_cache.clear()
    _link_cache[user_id] = (now, got)
    return got


async def _reconcile(user_id: str) -> bool:
    """Bring MUSA's link in line with HomeAuth's. True when it just became
    usable (new, or connected again) and wants its first sync."""
    got = await asyncio.to_thread(_homeauth_link, user_id)
    if got is _UNKNOWN:
        return False  # what MUSA has stands until HomeAuth answers
    link = await asyncio.to_thread(db.youtube_link, user_id)
    if isinstance(got, homeauth.GoogleLink) and got.usable:
        _pending.pop(user_id, None)
        if link is None:
            return await asyncio.to_thread(
                db.youtube_link_create, user_id, link_id=uuid.uuid4().hex, next_sync_at=time.time())
        if link["state"] == db.YOUTUBE_REVOKED:
            return await asyncio.to_thread(
                db.youtube_link_update, user_id, link["link_id"],
                state=db.YOUTUBE_OK, error=None, next_sync_at=time.time())
        return False
    # Not (or no longer) usable. Never linked here: nothing to say. Linked:
    # revoked, with what was read kept, until they connect again or
    # disconnect.
    if link is not None and link["state"] != db.YOUTUBE_REVOKED:
        why = got.why_not if isinstance(got, homeauth.GoogleLink) else homeauth.NOT_CONNECTED
        await _mark_revoked(user_id, link, why)
    return False


async def status(user_id: str) -> tuple[dict, bool]:
    """GET /api/youtube/link, and whether a first sync should start now."""
    if not await asyncio.to_thread(available):
        return {"available": False, "linked": False}, False
    start = await _reconcile(user_id)
    out = await asyncio.to_thread(_view, user_id)
    if start and out["linked"]:
        out["state"] = "syncing"
    return out, start


class HomeAuthDown(Exception):
    pass


async def unlink(user_id: str) -> None:
    """MUSA stops using the account: HomeAuth drops MUSA's grant (the Google
    connection stays there, for the user's other apps), then everything read
    from it goes. When HomeAuth can't be told, nothing changes."""
    if config.HOMEAUTH_APP_API_KEY:
        try:
            await asyncio.to_thread(homeauth.google_unlink, user_id)
        except homeauth.HomeAuthError as e:
            log.warning("HomeAuth didn't take MUSA off %s's Google account: %s", user_id, _describe(e))
            raise HomeAuthDown(str(e)) from e
    await asyncio.to_thread(db.youtube_unlink, user_id)
    for memory in (_access, _last_manual, _link_cache, _pending):
        memory.pop(user_id, None)
    await asyncio.to_thread(db.youtube_prune_feeds)


def _view(user_id: str) -> dict:
    link = db.youtube_link(user_id)
    if link is None:
        return {"available": True, "linked": False}
    title = link["channel_title"]
    return {
        "available": True,
        "linked": True,
        "channel": {"title": title, "thumbnail": link["channel_thumbnail"]} if title else None,
        "subscriptions": link["subscriptions"],
        "likes": link["likes"],
        "synced_at": _iso(link["synced_at"]),
        "state": "syncing" if user_id in _syncing else link["state"],
    }


def view(user_id: str) -> dict:
    """The link as MUSA has it, without asking HomeAuth about the user."""
    return _view(user_id) if available() else {"available": False, "linked": False}


def linked(user_id: str) -> bool:
    return available() and db.youtube_link(user_id) is not None


# ── Tokens ─────────────────────────────────────────────────────────────────────

# user_id -> (access token, monotonic expiry). Never written to disk.
_access: dict[str, tuple[str, float]] = {}


async def _access_token(user_id: str, *, fresh: bool = False) -> str:
    hit = _access.get(user_id)
    if not fresh and hit and hit[1] > time.monotonic() + 60:
        return hit[0]
    try:
        token = await asyncio.to_thread(functools.partial(homeauth.google_token, user_id, fresh=fresh))
    except homeauth.HomeAuthError as e:
        _access.pop(user_id, None)
        if e.reason in _GONE:
            raise Revoked(f"homeauth: {e.reason}", status=e.status_code, reason=e.reason) from e
        if e.reason == homeauth.FEATURE_OFF:
            _forget_app()
        raise google.GoogleError(f"homeauth: {_describe(e)} ({e.reason})", status=e.status_code,
                                 reason=e.reason) from e
    _access[user_id] = (token.access_token, time.monotonic() + token.expires_in)
    return token.access_token


# ── Sync ───────────────────────────────────────────────────────────────────────

_syncing: set[str] = set()
_last_manual: dict[str, float] = {}


def _duration(text: Any) -> int | None:
    m = _DURATION_RE.match(text) if isinstance(text, str) else None
    if not m:
        return None
    d, h, mi, s = (int(x or 0) for x in m.groups())
    return d * 86400 + h * 3600 + mi * 60 + s or None


def _thumb(snippet: dict) -> str | None:
    thumbs = snippet.get("thumbnails") or {}
    for size in ("medium", "high", "default"):
        url = (thumbs.get(size) or {}).get("url") if isinstance(thumbs, dict) else None
        if isinstance(url, str) and url.startswith("https://"):
            return url
    return None


def _subscription(item: dict) -> dict | None:
    snippet = item.get("snippet") or {}
    cid = (snippet.get("resourceId") or {}).get("channelId")
    if not isinstance(cid, str) or not _CHANNEL_ID_RE.match(cid):
        return None
    return {"channel_id": cid, "title": snippet.get("title"), "thumbnail": _thumb(snippet)}


def _liked_video(item: dict) -> dict | None:
    vid = item.get("id")
    if not isinstance(vid, str) or not vs.VIDEO_ID_RE.match(vid):
        return None
    snippet = item.get("snippet") or {}
    cid = snippet.get("channelId")
    return {
        "video_id": vid,
        "title": snippet.get("title"),
        "channel_id": cid if isinstance(cid, str) and _CHANNEL_ID_RE.match(cid) else None,
        "channel": snippet.get("channelTitle"),
        "duration_sec": _duration((item.get("contentDetails") or {}).get("duration")),
    }


Call = Callable[[str, dict], Awaitable[dict]]


async def _pages(call: Call, resource: str, params: dict, cap: int, parse, key: str) -> list[dict]:
    """Every page of a list, up to `cap` items (one unit of quota a page)."""
    out: list[dict] = []
    seen: set[str] = set()
    token = None
    for _ in range(cap // _PAGE + 1):
        page = await call(resource, {**params, "maxResults": _PAGE, **({"pageToken": token} if token else {})})
        for item in page.get("items") or ():
            got = parse(item) if isinstance(item, dict) else None
            if got and got[key] not in seen:
                seen.add(got[key])
                out.append(got)
        token = page.get("nextPageToken")
        if len(out) >= cap or not isinstance(token, str) or not token:
            break
    return out[:cap]


async def _caller(user_id: str) -> Call:
    """Data API calls with this user's own token, asked of HomeAuth again
    (past the one it keeps) when Google refuses it. Never anyone else's.
    Refused twice, it's an error like any other: only HomeAuth says the
    account is gone."""
    token = await _access_token(user_id)

    async def call(resource: str, params: dict) -> dict:
        nonlocal token
        try:
            return await google.api(token, resource, params)
        except google.Unauthorized:
            token = await _access_token(user_id, fresh=True)
            return await google.api(token, resource, params)

    return call


async def _mark_revoked(user_id: str, link: dict, why: object) -> None:
    log.info("youtube account of %s revoked: %s", user_id, why)
    _access.pop(user_id, None)
    # HomeAuth is asked afresh next time, so connecting again shows at once.
    _link_cache.pop(user_id, None)
    await asyncio.to_thread(db.youtube_link_update, user_id, link["link_id"],
                            state=db.YOUTUBE_REVOKED, error=None)


async def _read_account(user_id: str) -> dict:
    call = await _caller(user_id)

    async def or_nothing(resource: str, params: dict, cap: int, parse, key: str) -> list[dict]:
        # An account with no YouTube channel has nothing to list.
        try:
            return await _pages(call, resource, params, cap, parse, key)
        except google.GoogleError as e:
            if isinstance(e, Revoked) or e.reason not in ("youtubeSignupRequired", "channelNotFound"):
                raise
            return []

    me = await call("channels", {"part": "snippet", "mine": "true"})
    snippet = next(iter(me.get("items") or ()), {}).get("snippet") or {}
    return {
        "channel_title": snippet.get("title"),
        "channel_thumbnail": _thumb(snippet),
        "subscriptions": await or_nothing(
            "subscriptions", {"part": "snippet", "mine": "true"}, SUBSCRIPTIONS_MAX, _subscription, "channel_id"),
        "likes": await or_nothing(
            "videos", {"part": "snippet,contentDetails", "myRating": "like"}, LIKES_MAX, _liked_video, "video_id"),
    }


def _next_sync() -> float:
    return time.time() + SYNC_EVERY_SEC + random.uniform(-_SYNC_SPREAD_SEC, _SYNC_SPREAD_SEC)


async def sync(user_id: str, *, warm: bool = True) -> None:
    """Read the user's account again. Never raises: a dead grant leaves the
    link `revoked`, anything else `error`, to be tried again in an hour."""
    if user_id in _syncing:
        return
    _syncing.add(user_id)
    stored = False
    try:
        link = await asyncio.to_thread(db.youtube_link, user_id)
        if link is None or not await asyncio.to_thread(available):
            return
        try:
            account = await _read_account(user_id)
        except Revoked as e:
            await _mark_revoked(user_id, link, e)
            return
        except Exception as e:
            log.warning("youtube sync of %s failed: %s", user_id, _describe(e))
            await asyncio.to_thread(db.youtube_link_update, user_id, link["link_id"], state=db.YOUTUBE_ERROR,
                                    error=_describe(e), next_sync_at=time.time() + _ERROR_RETRY_SEC)
            return
        stored = await asyncio.to_thread(
            db.youtube_store_sync, user_id, link["link_id"], next_sync_at=_next_sync(), **account,
        )
    except Exception:
        log.exception("youtube sync of %s", user_id)
    finally:
        _syncing.discard(user_id)
    if stored:
        await asyncio.to_thread(db.youtube_prune_feeds)
        if warm:
            # The channels just followed, so the shelf has something to show.
            stale = await asyncio.to_thread(
                db.youtube_stale_feeds, time.time() - FEED_BACKGROUND_SEC, SUBSCRIPTIONS_MAX, user_id)
            await refresh_feeds(stale)


def request_sync(user_id: str) -> bool:
    """A sync the user asked for: at most one a minute, and not while one runs."""
    now = time.monotonic()
    last = _last_manual.get(user_id)
    if user_id in _syncing or (last is not None and now - last < MANUAL_SYNC_EVERY_SEC):
        return False
    if len(_last_manual) > 1024:
        for k in [k for k, t in _last_manual.items() if now - t >= MANUAL_SYNC_EVERY_SEC]:
            _last_manual.pop(k, None)
    _last_manual[user_id] = now
    return True


# ── Uploads (RSS) ──────────────────────────────────────────────────────────────

_NS = {
    "atom": "http://www.w3.org/2005/Atom",
    "yt": "http://www.youtube.com/xml/schemas/2015",
    "media": "http://search.yahoo.com/mrss/",
}


def parse_feed(raw: bytes) -> list[dict] | None:
    """The uploads in a channel's feed, Shorts marked when the link or the
    title gives them away. None when it isn't a feed.

    An entry nobody has viewed yet is left out: that is a premiere or a live
    stream still to come, which the player refuses. (A brand-new upload comes
    back the next time the feed is read.)"""
    try:
        root = ET.fromstring(raw)
    except ET.ParseError:
        return None
    if root.tag != f"{{{_NS['atom']}}}feed":
        return None
    out = []
    for entry in root.findall("atom:entry", _NS):
        vid = entry.findtext("yt:videoId", default="", namespaces=_NS).strip()
        published = _iso(entry.findtext("atom:published", default="", namespaces=_NS).strip())
        if not vs.VIDEO_ID_RE.match(vid) or not published:
            continue
        stats = entry.find("media:group/media:community/media:statistics", _NS)
        if stats is not None and stats.get("views") == "0":
            continue
        title = entry.findtext("atom:title", default="", namespaces=_NS).strip() or None
        links = [ln.get("href") or "" for ln in entry.findall("atom:link", _NS) if ln.get("rel") == "alternate"]
        out.append({
            "video_id": vid,
            "title": title,
            "channel": entry.findtext("atom:author/atom:name", default="", namespaces=_NS).strip() or None,
            "published_at": published,
            "short": any("/shorts/" in h for h in links) or bool(title and _SHORT_TITLE_RE.search(title)),
        })
    return out


# Feeds being read, per event loop (futures and semaphores belong to one).
_feeds: dict = {}


def _feed_state() -> dict:
    loop = asyncio.get_running_loop()
    if _feeds.get("loop") is not loop:
        _feeds.clear()
        _feeds.update(loop=loop, sem=asyncio.Semaphore(_FEED_PARALLEL), inflight={})
    return _feeds


async def _read_feed(channel_id: str) -> None:
    async with _feed_state()["sem"]:
        uploads = None
        try:
            raw = await google.feed(channel_id)
            uploads = [] if raw is None else parse_feed(raw)
        except google.GoogleError as e:
            log.info("feed of %s: %s", channel_id, e)
        await asyncio.to_thread(db.youtube_store_feed, channel_id, time.time(), uploads)


def _settled(inflight: dict, key: str, fut: asyncio.Future) -> None:
    if inflight.get(key) is fut:
        inflight.pop(key, None)
    if not fut.cancelled() and fut.exception() is not None:
        log.warning("feed of %s: %r", key, fut.exception())


def _start_feed(channel_id: str) -> asyncio.Future:
    inflight = _feed_state()["inflight"]
    fut = inflight.get(channel_id)
    if fut is None:
        fut = asyncio.ensure_future(_read_feed(channel_id))
        inflight[channel_id] = fut
        fut.add_done_callback(functools.partial(_settled, inflight, channel_id))
    return fut


async def refresh_feeds(channel_ids: list[str], *, wait: float | None = None) -> None:
    """Read these feeds, a few at a time. With `wait`, give up waiting after
    that long; the rest go on and are there for the next request."""
    futs = [_start_feed(c) for c in channel_ids]
    if not futs:
        return
    if wait is None:
        await asyncio.gather(*futs, return_exceptions=True)
    else:
        await asyncio.wait(futs, timeout=wait)


async def subscription_uploads(user_id: str, limit: int) -> list[dict]:
    """GET /api/video/subscriptions: the newest uploads of the channels the
    user follows, after refreshing a few of the stalest feeds."""
    stale = await asyncio.to_thread(
        db.youtube_stale_feeds, time.time() - FEED_FRESH_SEC, _FEEDS_PER_REQUEST, user_id)
    if stale:
        await refresh_feeds(stale, wait=_FEED_WAIT_SEC)
    rows = await asyncio.to_thread(db.youtube_feed_uploads, user_id, limit=limit)
    return [
        {
            "video_id": r["video_id"],
            "title": r["title"],
            "channel": r["channel"],
            "duration_sec": r["duration_sec"],
            "thumbnail": f"https://i.ytimg.com/vi/{r['video_id']}/mqdefault.jpg",
            "published_at": r["published_at"],
        }
        for r in rows
    ]


# ── Playlists ──────────────────────────────────────────────────────────────────
# yt-dlp lists a playlist to import with the server's own YouTube account,
# which can't see a user's private playlists or their likes. For a user who
# linked their account, those are listed with their token instead; every
# track still downloads with the server's account. Public and unlisted
# playlists, mixes and albums keep going through yt-dlp.

LIKED = "LL"
_YTDLP_ONLY = ("LM", "WL")  # YouTube Music likes and Watch later: the API has neither
_ALWAYS_PUBLIC = ("RD", "OLAK5uy_")  # mixes and albums
_LIKED_TITLE = "Liked videos"

NOT_YOURS = ("That playlist is private and isn't on the YouTube account you linked, "
             "so MUSA can't read it.")
RELINK = ("Your YouTube account needs connecting again (Settings, YouTube account) "
          "before MUSA can read that list.")
LINK_TO_IMPORT = ("That playlist is private. Link your YouTube account in Settings "
                  "to import your own private playlists.")
GOOGLE_DOWN = "YouTube didn't answer while reading that list. Try again in a while."


class PlaylistUnreadable(Exception):
    """The list can't be read, for a reason the user should be told. `reason`
    is a code the apps put in the user's language; the English text is for
    the ones from before it."""

    def __init__(self, message: str, reason: str) -> None:
        super().__init__(message)
        self.reason = reason


@dataclass
class Listing:
    info: dict | None = None  # the playlist, read with the user's account
    linked: bool = False  # the user has an account that can read lists
    hidden: bool = False  # that account can't see it: private and not theirs, or gone


def list_id_of(url: str | None) -> str | None:
    try:
        values = parse_qs(urlparse(url or "").query).get("list")
    except ValueError:
        return None
    return values[0].strip() if values and values[0].strip() else None


def can_read(user_id: str) -> bool:
    """Whether lists can be read with the user's own account now."""
    if not available():
        return False
    link = db.youtube_link(user_id)
    return link is not None and link["state"] != db.YOUTUBE_REVOKED


def _track(video_id: str, title: str | None, owner: str | None, duration: int | None) -> dict:
    """A track in the shape of ytDownloaderFunctions.get_playlist_tracks."""
    owner = (owner or "").removesuffix(" - Topic").strip() or None
    return {
        "id": video_id,
        "title": title or video_id,
        "uploader": owner,
        "artists": [],
        "album": None,
        "album_artist": None,
        "release_year": None,
        "url": f"https://www.youtube.com/watch?v={video_id}",
        "duration_sec": duration,
        "thumbnail": f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
    }


def _playlist_item(item: dict) -> dict | None:
    snippet = item.get("snippet") or {}
    vid = (item.get("contentDetails") or {}).get("videoId") or (snippet.get("resourceId") or {}).get("videoId")
    if not isinstance(vid, str) or not vs.VIDEO_ID_RE.match(vid):
        return None
    owner = snippet.get("videoOwnerChannelTitle")
    if not owner:
        return None  # a deleted or private video: nobody can download it
    return _track(vid, snippet.get("title"), owner, None)


async def _with_durations(call: Call, tracks: list[dict]) -> list[dict]:
    """Playlist items carry no length: one videos.list per 50."""
    for i in range(0, len(tracks), _PAGE):
        chunk = tracks[i:i + _PAGE]
        answer = await call("videos", {"part": "contentDetails", "id": ",".join(t["id"] for t in chunk),
                                       "maxResults": _PAGE})
        lengths = {v.get("id"): _duration((v.get("contentDetails") or {}).get("duration"))
                   for v in answer.get("items") or () if isinstance(v, dict)}
        for t in chunk:
            t["duration_sec"] = lengths.get(t["id"])
    return tracks


async def _items(call: Call, playlist_id: str) -> list[dict]:
    tracks = await _pages(call, "playlistItems", {"part": "snippet,contentDetails", "playlistId": playlist_id},
                          config.MAX_IMPORT_TRACKS, _playlist_item, "id")
    return await _with_durations(call, tracks)


def _playlist(title: str | None, description: str | None, owner: str | None,
              thumbnail: str | None, tracks: list[dict]) -> dict:
    return {
        "title": title or "Unknown Playlist",
        "description": description or None,
        "owner": owner,
        "count": len(tracks),
        "thumbnail_url": thumbnail or (tracks[0]["thumbnail"] if tracks else None),
        "tracks": tracks,
    }


async def _liked(call: Call, link: dict) -> dict:
    try:
        tracks = await _items(call, LIKED)
    except google.GoogleError as e:
        if isinstance(e, Revoked) or e.status != 404:
            raise
        # An account whose likes don't answer as a playlist: the same videos
        # through the rating they were given.
        liked = await _pages(call, "videos", {"part": "snippet,contentDetails", "myRating": "like"},
                             config.MAX_IMPORT_TRACKS, _liked_video, "video_id")
        tracks = [_track(v["video_id"], v["title"], v["channel"], v["duration_sec"]) for v in liked]
    return _playlist(_LIKED_TITLE, None, link["channel_title"], None, tracks)


async def _listing(user_id: str, link: dict, list_id: str) -> Listing:
    try:
        call = await _caller(user_id)
        if list_id == LIKED:
            return Listing(await _liked(call, link), linked=True)
        try:
            found = await call("playlists", {"part": "snippet,status", "id": list_id, "maxResults": 1})
        except google.GoogleError as e:
            if isinstance(e, Revoked) or e.status not in (403, 404):
                raise
            return Listing(linked=True, hidden=True)
        item = next(iter(found.get("items") or ()), None)
        if not isinstance(item, dict):
            return Listing(linked=True, hidden=True)
        if (item.get("status") or {}).get("privacyStatus") != "private":
            return Listing(linked=True)  # public or unlisted: yt-dlp, as always
        snippet = item.get("snippet") or {}
        try:
            tracks = await _items(call, list_id)
        except google.GoogleError as e:
            if isinstance(e, Revoked) or e.status not in (403, 404):
                raise
            raise PlaylistUnreadable(NOT_YOURS, "private_not_yours") from e
        return Listing(_playlist(snippet.get("title"), snippet.get("description"), snippet.get("channelTitle"),
                                 _thumb(snippet), tracks), linked=True)
    except Revoked as e:
        await _mark_revoked(user_id, link, e)
        if list_id == LIKED:
            raise PlaylistUnreadable(RELINK, "relink") from e
        return Listing()
    except google.GoogleError as e:
        log.warning("listing %s for %s: %s", list_id, user_id, _describe(e))
        if list_id == LIKED:
            raise PlaylistUnreadable(GOOGLE_DOWN, "google_down") from e
        return Listing(linked=True)  # yt-dlp may still read it


def playlist_listing(user_id: str, url: str) -> Listing:
    """For a worker thread: the playlist at `url` read with the user's own
    account when it is one of their private playlists or their likes
    (`info`), or what yt-dlp should know when it isn't. Raises
    PlaylistUnreadable for what only the user can fix."""
    list_id = list_id_of(url)
    if not list_id or list_id in _YTDLP_ONLY or list_id.startswith(_ALWAYS_PUBLIC) or not available():
        return Listing()
    link = db.youtube_link(user_id)
    if link is None or link["state"] == db.YOUTUBE_REVOKED:
        return Listing()
    return google.run(lambda: _listing(user_id, link, list_id))


# ── Background ─────────────────────────────────────────────────────────────────


async def tick() -> None:
    """Who is due for their daily sync (a few at a time), then the stalest
    feeds of every followed channel."""
    if not await asyncio.to_thread(available):
        return
    for user_id in await asyncio.to_thread(db.youtube_due, time.time(), _SYNCS_PER_TICK):
        await sync(user_id)
    stale = await asyncio.to_thread(db.youtube_stale_feeds, time.time() - FEED_BACKGROUND_SEC, _FEEDS_PER_TICK)
    await refresh_feeds(stale)


async def loop() -> None:
    await asyncio.sleep(_FIRST_TICK_SEC)
    while True:
        try:
            await tick()
        except Exception:
            log.exception("youtube background tick")
        await asyncio.sleep(_TICK_SEC)
