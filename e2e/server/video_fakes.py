"""Stand-ins for the video endpoints of the second round (related videos, the
watch history and the recommended list), so the client can be tested before
the backend has them. They follow the shared contract:

  GET    /api/video/{id}/related?limit=20
  PUT    /api/video/history/{id}
  GET    /api/video/history?limit=50&before=<ISO>
  DELETE /api/video/history/{id}
  DELETE /api/video/history
  GET    /api/video/recommended?limit=24

`install` adds only what the app doesn't define itself: once the real routes
land, they win. The history lives in memory, per user, and `reset` empties it.
"""
from __future__ import annotations

import re
from datetime import datetime, timezone

from fastapi import APIRouter, Body, Depends, HTTPException, Query, Response

import world as W

_ID = re.compile(r"^[A-Za-z0-9_-]{11}$")
_MAX = 500

# user_id -> video_id -> entry
_history: dict[str, dict[str, dict]] = {}


def reset() -> None:
    _history.clear()


def _check(video_id: str) -> None:
    if not _ID.match(video_id):
        raise HTTPException(400, "invalid video id")


def _card(item: dict) -> dict:
    vid = item["id"]
    return {"video_id": vid, "title": item["title"], "channel": item.get("channel"),
            "duration_sec": item.get("duration"),
            "thumbnail": f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg"}


def related(video_id: str) -> list[dict]:
    """Same channel first, then the rest of the fake YouTube's videos."""
    pool = W.VIDEOS + W.RELATED_VIDEOS
    seed = W.VIDEO_BY_ID.get(video_id)
    channel = seed["channel"] if seed else None
    first = [v for v in pool if channel and v["channel"] == channel]
    rest = [v for v in pool if v not in first]
    return [_card(v) for v in first + rest if v["id"] != video_id and v["id"] not in W.UNAVAILABLE]


def _finished(position: float, duration: float | None) -> bool:
    if not duration:
        return False
    return duration - position <= max(duration * 0.05, 20)


def _num(v) -> float | None:
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def _str(v) -> str | None:
    return v if isinstance(v, str) and v else None


def install(app, media_user) -> None:
    have = {getattr(r, "path", None) for r in app.router.routes}
    if "/api/video/history" in have:
        return
    r = APIRouter()

    @r.get("/api/video/history")
    def history(limit: int = Query(50), before: str | None = Query(None), user=Depends(media_user)):
        limit = max(1, min(limit, 200))
        items = sorted(_history.get(user.user_id, {}).values(), key=lambda e: e["watched_at"], reverse=True)
        if before:
            items = [e for e in items if e["watched_at"] < before]
        page = items[:limit]
        nxt = page[-1]["watched_at"] if len(items) > limit else None
        return {"items": [dict(e) for e in page], "next": nxt}

    @r.put("/api/video/history/{video_id}", status_code=204)
    def put_history(video_id: str, body: dict = Body(...), user=Depends(media_user)):
        _check(video_id)
        duration = _num(body.get("duration_sec"))
        position = max(0.0, _num(body.get("position_sec")) or 0.0)
        if duration:
            position = min(position, duration)
        mine = _history.setdefault(user.user_id, {})
        mine[video_id] = {
            "video_id": video_id,
            "title": _str(body.get("title")) or video_id,
            "channel": _str(body.get("channel")),
            "duration_sec": int(duration) if duration else None,
            "thumbnail": _str(body.get("thumbnail")),
            "position_sec": int(position),
            "finished": _finished(position, duration),
            "watched_at": datetime.now(timezone.utc).isoformat(timespec="microseconds"),
        }
        while len(mine) > _MAX:
            del mine[min(mine.values(), key=lambda e: e["watched_at"])["video_id"]]
        return Response(status_code=204)

    @r.delete("/api/video/history/{video_id}", status_code=204)
    def delete_one(video_id: str, user=Depends(media_user)):
        _check(video_id)
        _history.get(user.user_id, {}).pop(video_id, None)
        return Response(status_code=204)

    @r.delete("/api/video/history", status_code=204)
    def delete_all(user=Depends(media_user)):
        _history.pop(user.user_id, None)
        return Response(status_code=204)

    @r.get("/api/video/recommended")
    def recommended(limit: int = Query(24), user=Depends(media_user)):
        limit = max(1, min(limit, 60))
        watched = sorted(_history.get(user.user_id, {}).values(), key=lambda e: e["watched_at"], reverse=True)
        seen = {e["video_id"] for e in watched}
        lists = [related(e["video_id"]) for e in watched[:5]]
        out: list[dict] = []
        for i in range(max((len(x) for x in lists), default=0)):
            for lst in lists:
                if i < len(lst) and lst[i]["video_id"] not in seen:
                    seen.add(lst[i]["video_id"])
                    out.append(lst[i])
        return {"items": out[:limit]}

    @r.get("/api/video/{video_id}/related")
    def get_related(video_id: str, limit: int = Query(20), user=Depends(media_user)):
        _check(video_id)
        if not 1 <= limit <= 40:
            raise HTTPException(400, "limit must be between 1 and 40")
        return {"items": related(video_id)[:limit]}

    # Ahead of GET /api/video/{video_id}, which would take "recommended" (11
    # characters) for an id.
    for route in reversed(r.routes):
        app.router.routes.insert(0, route)
