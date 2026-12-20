"""
«Conectar con Google» (docs/YOUTUBE-ACCOUNT.md): each user links their own
Google account, read-only, and MUSA reads their subscriptions and liked videos
once a day to shape their Vídeos zone.

- The sign-in is OAuth's web flow with PKCE. `state` is random, used once, valid
  for 10 minutes and names the user and where to send them back.
- The refresh token is sealed at rest (src/token_box.py); access tokens live in
  memory only.
- A user's token is only ever used to read that user's channel, subscriptions
  and likes, through src/google_youtube.py. Never for yt-dlp, search or anyone
  else.
- New uploads come from each followed channel's RSS feed, shared by everyone
  who follows it, so they cost no quota.
"""
from __future__ import annotations

import asyncio
import base64
import functools
import hashlib
import logging
import random
import re
import secrets
import time
import uuid
import xml.etree.ElementTree as ET
from collections.abc import Awaitable, Callable
from datetime import datetime, timezone
from typing import Any

from src import config, db, token_box
from src import google_youtube as google
from src import video_stream as vs

log = logging.getLogger("uvicorn.error")

STATE_TTL_SEC = 600
_STATES_PER_USER = 5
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


def available() -> bool:
    return bool(config.GOOGLE_OAUTH_CLIENT_ID and config.GOOGLE_OAUTH_CLIENT_SECRET)


def redirect_uri() -> str:
    return f"{config.PUBLIC_ORIGIN}/api/youtube/oauth/callback"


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


# ── Sign-in ────────────────────────────────────────────────────────────────────


def _state_key(state: str) -> str:
    # Only a hash is kept: the database alone can't finish someone's sign-in.
    return hashlib.sha256(state.encode()).hexdigest()


def _b64(raw: bytes) -> str:
    return base64.urlsafe_b64encode(raw).rstrip(b"=").decode()


def start_link(user_id: str, return_mode: str) -> str:
    """Google's consent page for this user, coming back to `return_mode`."""
    state = secrets.token_urlsafe(32)
    verifier = secrets.token_urlsafe(64)
    now = time.time()
    db.youtube_state_put(
        _state_key(state), user_id=user_id, return_mode=return_mode, verifier=verifier,
        expires_at=now + STATE_TTL_SEC, now=now, keep=_STATES_PER_USER,
    )
    challenge = _b64(hashlib.sha256(verifier.encode()).digest())
    return google.auth_url(state=state, challenge=challenge, redirect_uri=redirect_uri())


class LinkFailed(Exception):
    pass


async def finish_link(state: str | None, code: str | None, error: str | None,
                      session_user: str | None = None) -> tuple[str | None, str | None, bool]:
    """Google sent the user back. Returns (return_mode, user_id, linked); the
    first two are None when `state` names no sign-in in progress."""
    row = await asyncio.to_thread(db.youtube_state_take, _state_key(state), time.time()) if state else None
    if row is None:
        return None, None, False
    mode, user_id = row["return_mode"], row["user_id"]
    try:
        # The web flow happens in the browser that asked, so its session, if
        # it has one, must be the one that asked.
        if mode == "web" and session_user is not None and session_user != user_id:
            raise LinkFailed("signed in as someone else")
        if error or not code:
            raise LinkFailed(f"google: {error or 'no code'}")
        tokens = await google.exchange(code, row["verifier"], redirect_uri())
        if google.SCOPE not in tokens.scope.split():
            await _revoke_quietly(tokens.access_token)
            raise LinkFailed("the YouTube scope wasn't granted")
        if not tokens.refresh_token:
            raise LinkFailed("no refresh token came back")
        link_id = uuid.uuid4().hex
        old = await asyncio.to_thread(
            db.youtube_link_save, user_id, link_id=link_id,
            refresh_token=token_box.seal(tokens.refresh_token, user_id), next_sync_at=time.time(),
        )
        _access[user_id] = (tokens.access_token, time.monotonic() + tokens.expires_in, link_id)
        previous = token_box.open_(old["refresh_token"], user_id) if old else None
        if previous and previous != tokens.refresh_token:
            await _revoke_quietly(previous)
        return mode, user_id, True
    except (LinkFailed, google.GoogleError) as e:
        log.warning("youtube link for %s failed: %s", user_id, _describe(e))
        return mode, user_id, False


async def _revoke_quietly(token: str) -> None:
    try:
        await asyncio.wait_for(google.revoke(token), timeout=5.0)
    except Exception as e:
        log.info("youtube revoke failed (ignored): %s", _describe(e))


async def unlink(user_id: str) -> None:
    """Forget everything read from the account, then revoke the grant at
    Google (a failure there is ignored)."""
    old = await asyncio.to_thread(db.youtube_unlink, user_id)
    _access.pop(user_id, None)
    _last_manual.pop(user_id, None)
    await asyncio.to_thread(db.youtube_prune_feeds)
    token = token_box.open_(old["refresh_token"], user_id) if old else None
    if token:
        await _revoke_quietly(token)


def view(user_id: str) -> dict:
    """GET /api/youtube/link."""
    if not available():
        return {"available": False, "linked": False}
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


def linked(user_id: str) -> bool:
    return available() and db.youtube_link(user_id) is not None


# ── Tokens ─────────────────────────────────────────────────────────────────────

# user_id -> (access token, monotonic expiry, link_id). Never written to disk.
_access: dict[str, tuple[str, float, str]] = {}


async def _access_token(user_id: str, link: dict, *, fresh: bool = False) -> str:
    hit = _access.get(user_id)
    if not fresh and hit and hit[2] == link["link_id"] and hit[1] > time.monotonic() + 60:
        return hit[0]
    refresh = token_box.open_(link["refresh_token"], user_id)
    if refresh is None:
        raise google.Revoked("no refresh token that can be read")
    tokens = await google.refresh(refresh)
    if tokens.refresh_token and tokens.refresh_token != refresh:
        sealed = token_box.seal(tokens.refresh_token, user_id)
        await asyncio.to_thread(db.youtube_link_update, user_id, link["link_id"], refresh_token=sealed)
        link["refresh_token"] = sealed
    _access[user_id] = (tokens.access_token, time.monotonic() + tokens.expires_in, link["link_id"])
    return tokens.access_token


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


def _liked(item: dict) -> dict | None:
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


async def _read_account(user_id: str, link: dict) -> dict:
    token = await _access_token(user_id, link)

    async def call(resource: str, params: dict) -> dict:
        nonlocal token
        try:
            return await google.api(token, resource, params)
        except google.Unauthorized:
            token = await _access_token(user_id, link, fresh=True)
            try:
                return await google.api(token, resource, params)
            except google.Unauthorized as e:
                raise google.Revoked(str(e)) from e

    async def or_nothing(resource: str, params: dict, cap: int, parse, key: str) -> list[dict]:
        # An account with no YouTube channel has nothing to list.
        try:
            return await _pages(call, resource, params, cap, parse, key)
        except google.GoogleError as e:
            if isinstance(e, google.Revoked) or e.reason not in ("youtubeSignupRequired", "channelNotFound"):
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
            "videos", {"part": "snippet,contentDetails", "myRating": "like"}, LIKES_MAX, _liked, "video_id"),
    }


def _next_sync() -> float:
    return time.time() + SYNC_EVERY_SEC + random.uniform(-_SYNC_SPREAD_SEC, _SYNC_SPREAD_SEC)


async def sync(user_id: str, *, warm: bool = True) -> None:
    """Read the user's account again. Never raises: a dead grant leaves the
    link `revoked`, anything else `error`, to be tried again in an hour."""
    if user_id in _syncing or not available():
        return
    _syncing.add(user_id)
    stored = False
    try:
        link = await asyncio.to_thread(db.youtube_link, user_id)
        if link is None:
            return
        try:
            account = await _read_account(user_id, link)
        except google.Revoked as e:
            log.info("youtube account of %s revoked: %s", user_id, e)
            _access.pop(user_id, None)
            await asyncio.to_thread(db.youtube_link_update, user_id, link["link_id"],
                                    state=db.YOUTUBE_REVOKED, refresh_token=None, error=None)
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


# ── Background ─────────────────────────────────────────────────────────────────


async def tick() -> None:
    """Who is due for their daily sync (a few at a time), then the stalest
    feeds of every followed channel."""
    if not available():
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
