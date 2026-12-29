"""
Routes for watching a YouTube video through the server. Contract: docs/VIDEO.md;
the work is in src/video_stream.py.

`GET /api/video/{id}` takes the usual credentials (cookie or `mt`) and hands
back URLs carrying a playback token (`vt`) in their path. Everything under
`/p/{vt}/` takes that token alone, so a player that can't send a cookie or
renew anything (mpv, AVPlayer, AirPlay) can follow the playlists on its own.
"""
from __future__ import annotations

import asyncio
import itertools
import re
import time
from datetime import datetime, timedelta, timezone

import httpx
from fastapi import APIRouter, Depends, HTTPException, Request
from fastapi.responses import JSONResponse, Response, StreamingResponse
from pydantic import BaseModel, Field

from src import auth, config, db, media_token, rate_limit
from src import video_recommend as rec
from src import video_related as vr
from src import video_stream as vs
from src import youtube_account as ya
from src.auth import CurrentUser, media_user

router = APIRouter()

# The credential under /p/ is the path, never a cookie, so any origin may read
# the answers: hls.js in the native app can load them with the WebView's own
# XHR. Errors carry it too, or a script would see a 401 as a network error.
_CORS = {"Access-Control-Allow-Origin": "*"}
_M3U8 = "application/vnd.apple.mpegurl"
_SEGMENT_TYPES = {"ts": "video/mp2t", "mp4": "video/mp4", "m4s": "video/mp4", "aac": "audio/aac"}
_ITAG_RE = re.compile(r"^\d{1,4}$")
_RENDITION_RE = re.compile(r"^(\d{1,4})\.m3u8$")
_SEGMENT_RE = re.compile(r"^(\d{1,6})\.([A-Za-z0-9]{1,5})$")


def _http(status: int, detail: str, *, retry_after: int | None = None, cors: bool = True) -> HTTPException:
    headers = dict(_CORS) if cors else {}
    if retry_after:
        headers["Retry-After"] = str(retry_after)
    return HTTPException(status_code=status, detail=detail, headers=headers or None)


async def _call(aw, *, cors: bool = True):
    try:
        return await aw
    except vs.VideoError as e:
        raise _http(e.status, e.detail, retry_after=e.retry_after, cors=cors)


def _check_id(video_id: str, *, cors: bool = True) -> None:
    if not vs.VIDEO_ID_RE.match(video_id):
        raise _http(400, "invalid video id", cors=cors)


def _charge_extraction(user: CurrentUser) -> None:
    # Imported here: routes.py includes this router while it is being imported.
    from src.api.routes import _enforce_extraction_budget

    _enforce_extraction_budget(user)


# ── History, related, recommended and subscriptions ───────────────────────────
# Declared before /api/video/{video_id}: "recommended" has eleven characters,
# like an id, and "history" or "subscriptions" would be answered as a
# malformed one.

_related_limiter = rate_limit.SlidingWindowLimiter(config.VIDEO_RELATED_PER_MIN, 60)
_HISTORY_PAGE_MAX = 200
_RECOMMENDED_MAX = 48
_RECOMMENDED_SEEDS = 5
# A recommended list with nothing cached calls YouTube for at most this many
# of its seeds, and waits this long for them; what is late fills the cache for
# the next time.
_RECOMMENDED_CALLS = 3
_RECOMMENDED_WAIT_SEC = 3.0
_SUBSCRIPTIONS_MAX = 60
_OFFSET_RE = re.compile(r" (\d{2}:?\d{2})$")


def _may_call_youtube(user: CurrentUser) -> bool:
    return user.is_admin or _related_limiter.check(user.user_id)[0]


def _clamp(n: int, lo: int, hi: int) -> int:
    return max(lo, min(n, hi))


class HistoryEntry(BaseModel):
    title: str | None = Field(default=None, max_length=1000)
    channel: str | None = Field(default=None, max_length=1000)
    thumbnail: str | None = Field(default=None, max_length=2048)
    duration_sec: float | None = Field(default=None, le=1e7, allow_inf_nan=False)
    position_sec: float = Field(le=1e7, allow_inf_nan=False)


def _history_item(row: dict) -> dict:
    return {
        "video_id": row["video_id"],
        "title": row["title"],
        "channel": row["channel"],
        "duration_sec": row["duration_sec"],
        "thumbnail": row["thumbnail"] or vr.thumbnail(row["video_id"]),
        "position_sec": row["position_sec"],
        "finished": row["finished"],
        "watched_at": row["watched_at"],
    }


def _before(raw: str) -> str:
    # The `+` of an offset sent unescaped arrives as a space.
    try:
        dt = datetime.fromisoformat(_OFFSET_RE.sub(r"+\1", raw.strip()))
    except ValueError:
        raise HTTPException(status_code=400, detail="before must be an ISO 8601 date")
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return db.watched_iso(dt)


@router.put("/api/video/history/{video_id}", status_code=204)
async def history_put(video_id: str, body: HistoryEntry, user: CurrentUser = Depends(media_user)):
    """Where the user is in a video. Sent while it plays; the last one wins."""
    _check_id(video_id, cors=False)
    # A saved video may send a local file; the other devices need a URL.
    thumbnail = body.thumbnail if body.thumbnail and body.thumbnail.startswith("https://") else None
    duration = round(body.duration_sec) if body.duration_sec and body.duration_sec >= 1 else None
    # Whatever the client left out, from the player's resolution if there is one.
    v = vs.cached(video_id)
    await asyncio.to_thread(
        db.put_video_history, user.user_id, video_id,
        title=body.title or (v.title if v else None),
        channel=body.channel or (v.channel if v else None),
        thumbnail=thumbnail,
        duration_sec=duration or (v.duration if v else None),
        position_sec=body.position_sec,
    )
    return Response(status_code=204)


@router.get("/api/video/history")
def history_list(limit: int = 50, before: str | None = None, user: CurrentUser = Depends(media_user)):
    """The user's watched videos, newest first, `limit` at a time."""
    cursor = _before(before) if before else None
    items, nxt = db.list_video_history(user.user_id, limit=_clamp(limit, 1, _HISTORY_PAGE_MAX), before=cursor)
    return {"items": [_history_item(r) for r in items], "next": nxt}


@router.delete("/api/video/history", status_code=204)
def history_clear(user: CurrentUser = Depends(media_user)):
    db.delete_video_history(user.user_id)
    return Response(status_code=204)


@router.get("/api/video/history/{video_id}")
def history_get(video_id: str, user: CurrentUser = Depends(media_user)):
    """One entry, to resume a video opened from anywhere."""
    _check_id(video_id, cors=False)
    row = db.get_video_history(user.user_id, video_id)
    if row is None:
        raise HTTPException(status_code=404, detail="not in the history")
    return _history_item(row)


@router.delete("/api/video/history/{video_id}", status_code=204)
def history_delete(video_id: str, user: CurrentUser = Depends(media_user)):
    _check_id(video_id, cors=False)
    db.delete_video_history(user.user_id, video_id)
    return Response(status_code=204)


async def _related_lists(user: CurrentUser, seeds: list[tuple[str, str | None]]) -> list[list[dict]]:
    """The related list of each seed, aligned with them ([] for one not back
    in time). Lists already cached cost nothing; of the rest, only a few are
    asked for, and only for a short while."""
    calls = 0
    pending: list[asyncio.Future | None] = []
    for vid, title in seeds:
        if vr.costs_a_call(vid):
            if calls >= _RECOMMENDED_CALLS or not _may_call_youtube(user):
                pending.append(None)
                continue
            calls += 1
        pending.append(vr.start(vid, title))
    started = [f for f in pending if f is not None]
    if started:
        await asyncio.wait(started, timeout=_RECOMMENDED_WAIT_SEC)
    return [
        f.result().items if f is not None and f.done() and not f.cancelled() and f.exception() is None else []
        for f in pending
    ]


async def _personal(user: CurrentUser, limit: int, seen: list[tuple[str, str | None]],
                    dismissed: dict[str, str | None]) -> list[dict]:
    """For a linked account: subscriptions, likes and the history, ranked."""
    uid = user.user_id
    now = datetime.now(timezone.utc)
    since = db.watched_iso(now - timedelta(days=rec.UPLOADS_DAYS))[:19] + "Z"
    subscriptions, likes, history, uploads = await asyncio.gather(
        asyncio.to_thread(db.youtube_subscriptions, uid),
        asyncio.to_thread(db.youtube_likes, uid),
        asyncio.to_thread(db.video_history_signals, uid),
        asyncio.to_thread(db.youtube_feed_uploads, uid, limit=rec.UPLOADS_MAX, since=since),
    )
    for u in uploads:
        u["thumbnail"] = vr.thumbnail(u["video_id"])
    signals = rec.Signals.of(subscriptions=subscriptions, likes=likes, history=history, dismissed=dismissed)
    seeds = rec.seeds(seen[:_RECOMMENDED_SEEDS], rec.like_seeds(uid, likes, now.date()))
    lists = await _related_lists(user, [(vid, title) for vid, title, _ in seeds])
    return rec.rank(uploads, [(w, items) for (_, _, w), items in zip(seeds, lists)], signals, limit, now)


@router.get("/api/video/recommended")
async def video_recommended(limit: int = 24, user: CurrentUser = Depends(media_user)):
    """For a linked YouTube account, see _personal. Otherwise the related
    lists of the last videos watched, taken in turns, without anything already
    watched or dismissed. Never slow: what isn't cached in time is left out
    this once."""
    limit = _clamp(limit, 1, _RECOMMENDED_MAX)
    seen, dismissed, linked = await asyncio.gather(
        asyncio.to_thread(db.video_history_seen, user.user_id),
        asyncio.to_thread(db.video_dismissed, user.user_id),
        asyncio.to_thread(ya.linked, user.user_id),
    )
    if linked:
        items = await _personal(user, limit, seen, dismissed)
    else:
        lists = await _related_lists(user, seen[:_RECOMMENDED_SEEDS])
        taken = {vid for vid, _ in seen} | set(dismissed)
        items = []
        for row in itertools.zip_longest(*[lst for lst in lists if lst]):
            for c in row:
                if c is not None and c["video_id"] not in taken:
                    taken.add(c["video_id"])
                    items.append(c)
        items = rec.demote_dismissed_channels(items, dismissed)[:limit]
    rec.remember(user.user_id, items)
    return {"items": items, "dismissed": len(dismissed)}


@router.post("/api/video/recommended/{video_id}/dismiss", status_code=204)
async def recommended_dismiss(video_id: str, user: CurrentUser = Depends(media_user)):
    """"No me interesa": the video never comes back in "Para ti", and its
    channel counts for less."""
    _check_id(video_id, cors=False)
    channel = rec.served_channel(user.user_id, video_id)
    if channel is None:
        channel = await asyncio.to_thread(db.video_channel_of, user.user_id, video_id)
    if channel is None and (v := vs.cached(video_id)) is not None:
        channel = v.channel
    await asyncio.to_thread(db.video_dismiss, user.user_id, video_id, channel)
    return Response(status_code=204)


@router.delete("/api/video/recommended/dismissed", status_code=204)
def recommended_dismissed_clear(user: CurrentUser = Depends(media_user)):
    db.video_dismissed_clear(user.user_id)
    return Response(status_code=204)


@router.get("/api/video/subscriptions")
async def video_subscriptions(limit: int = 30, user: CurrentUser = Depends(media_user)):
    """The newest uploads of the channels the user follows on YouTube; empty
    without a linked account."""
    limit = _clamp(limit, 1, _SUBSCRIPTIONS_MAX)
    if not await asyncio.to_thread(ya.linked, user.user_id):
        return {"items": []}
    return {"items": await ya.subscription_uploads(user.user_id, limit)}


@router.get("/api/video/{video_id}/related")
async def video_related(video_id: str, limit: int = vr.PAGE, user: CurrentUser = Depends(media_user)):
    """What to watch after this video. A problem with YouTube is an empty list,
    never an error."""
    _check_id(video_id, cors=False)
    limit = _clamp(limit, 1, vr.LIMIT_MAX)
    if vr.costs_a_call(video_id, limit) and not _may_call_youtube(user):
        return {"items": vr.peek(video_id, limit)}
    return {"items": await vr.related(video_id, limit)}


@router.get("/api/video/{video_id}")
async def video_info(video_id: str, user: CurrentUser = Depends(media_user)):
    """What the player needs to show and play a YouTube video, with URLs that
    carry their own playback token. Resolves the video unless it is cached."""
    _check_id(video_id, cors=False)
    # Only a resolution costs budget; opening a cached video again is free.
    if not vs.pending(video_id):
        _charge_extraction(user)
    video = await _call(vs.resolve(video_id), cors=False)
    vt, ttl = media_token.mint(
        user.user_id, user.session_id, media_token.SCOPE_VIDEO,
        video_id=video_id, ttl=vs.token_ttl(video),
    )
    base = f"/api/video/{video_id}/p/{vt}"
    return JSONResponse(
        {
            "video_id": video_id,
            "title": video.title,
            "channel": video.channel,
            "duration_sec": video.duration,
            "thumbnail": video.thumbnail,
            "is_music": video.is_music,
            "hls": f"{base}/master.m3u8" if video.master else None,
            "progressive": f"{base}/progressive.mp4" if video.progressive else None,
            "qualities": video.master.qualities() if video.master else [],
            "expires_in": ttl,
        },
        headers={"Cache-Control": "no-store"},
    )


# A session that logged out stops its streams within this long; meanwhile a
# segment every few seconds doesn't cost a database read.
_SESSION_CACHE_SEC = 60.0
_SESSION_CACHE_MAX = 1024
_sessions: dict[str, tuple[float, CurrentUser]] = {}


async def video_user(video_id: str, vt: str) -> CurrentUser:
    """The caller of a /p/ route: a video token for this very video, whose
    session is still alive. Neither `mt` nor the cookie is accepted here."""
    claims = media_token.verify(vt, scope=media_token.SCOPE_VIDEO)
    if claims is None or claims.get("vid") != video_id:
        raise _http(401, "invalid or expired playback token")
    if config.DEV_AUTH_BYPASS:
        return auth._DEV_USER
    sid = claims["sid"]
    now = time.monotonic()
    hit = _sessions.get(sid)
    if hit is not None and hit[0] > now:
        return hit[1]
    session = await asyncio.to_thread(auth._get_live_session, sid)
    if session is None:
        _sessions.pop(sid, None)
        raise _http(401, "invalid or expired playback token")
    user = CurrentUser(
        session_id=session["id"], user_id=session["user_id"],
        username=session["username"], role=session["role"],
    )
    if len(_sessions) >= _SESSION_CACHE_MAX:
        _sessions.clear()
    _sessions[sid] = (now + _SESSION_CACHE_SEC, user)
    return user


def _max_height(raw: str | None) -> int | None:
    if raw is None:
        return None
    top = max(config.VIDEO_MAX_HEIGHT, config.VIDEO_MAX_HEIGHT_VP9)
    if not raw.isdigit() or not 144 <= int(raw) <= top:
        raise _http(400, f"max_height must be between 144 and {top}")
    return int(raw)


@router.get("/api/video/{video_id}/p/{vt}/master.m3u8")
async def video_master(video_id: str, vt: str, request: Request, user: CurrentUser = Depends(video_user)):
    max_height = _max_height(request.query_params.get("max_height"))
    single = request.query_params.get("single")
    if single not in (None, "0", "1"):
        raise _http(400, "single must be 0 or 1")
    video = await _call(vs.resolve(video_id))
    if video.master is None:
        raise _http(404, "the video has no HLS stream")
    return Response(
        video.master.render(max_height, single == "1"), media_type=_M3U8,
        headers={**_CORS, "Cache-Control": "private, max-age=600"},
    )


class _Relay(StreamingResponse):
    """Upstream bytes passed on as they arrive. The upstream response and the
    transfer slot are let go however the response ends, client gone included."""

    def __init__(self, upstream: httpx.Response, release, media_type: str, headers: dict[str, str]):
        for h in ("Content-Length", "Content-Range"):
            if h in upstream.headers:
                headers[h] = upstream.headers[h]
        super().__init__(upstream.aiter_raw(), status_code=upstream.status_code, media_type=media_type, headers=headers)
        self._upstream = upstream
        self._release = release

    async def __call__(self, scope, receive, send) -> None:
        try:
            await super().__call__(scope, receive, send)
        finally:
            await self._upstream.aclose()
            self._release()


async def _relay(user: CurrentUser, open_upstream, media_type: str | None, headers: dict[str, str]) -> _Relay:
    try:
        release = vs.acquire_stream(user.user_id)
    except vs.VideoError as e:
        raise _http(e.status, e.detail, retry_after=e.retry_after)
    try:
        upstream = await _call(open_upstream())
    except BaseException:
        release()
        raise
    media_type = media_type or upstream.headers.get("Content-Type") or "application/octet-stream"
    return _Relay(upstream, release, media_type, {**_CORS, **headers})


@router.get("/api/video/{video_id}/p/{vt}/progressive.mp4")
async def video_progressive(video_id: str, vt: str, request: Request, user: CurrentUser = Depends(video_user)):
    range_header = request.headers.get("range")
    return await _relay(
        user,
        lambda: vs.with_video(video_id, lambda v: vs.open_progressive(v, range_header)),
        "video/mp4",
        {"Accept-Ranges": "bytes", "Cache-Control": "private, max-age=3600"},
    )


@router.get("/api/video/{video_id}/p/{vt}/{name}")
async def video_playlist(video_id: str, vt: str, name: str, user: CurrentUser = Depends(video_user)):
    m = _RENDITION_RE.match(name)
    if not m:
        raise _http(404, "not found")
    itag = m.group(1)
    pl = await _call(vs.with_video(video_id, lambda v: vs.media_playlist(v, itag)))
    return Response(
        pl.text, media_type=_M3U8,
        headers={**_CORS, "Cache-Control": "private, max-age=3600"},
    )


@router.get("/api/video/{video_id}/p/{vt}/{itag}/{segment}")
async def video_segment(
    video_id: str, vt: str, itag: str, segment: str, request: Request,
    user: CurrentUser = Depends(video_user),
):
    m = _SEGMENT_RE.match(segment)
    if not _ITAG_RE.match(itag) or not m:
        raise _http(400, "invalid segment")
    n, ext = int(m.group(1)), m.group(2).lower()
    range_header = request.headers.get("range")
    return await _relay(
        user,
        lambda: vs.with_video(video_id, lambda v: vs.open_segment(v, itag, n, range_header)),
        _SEGMENT_TYPES.get(ext),
        {"Cache-Control": "private, max-age=86400"},
    )
