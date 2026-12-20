"""Stand-ins for the video endpoints of the second round (related videos, the
watch history and the recommended list), so the client can be tested before
the backend has them. They follow docs/VIDEO.md:

  GET    /api/video/{id}/related?limit=20
  GET    /api/video/recommended?limit=24
  GET    /api/video/history?limit=50&before=<watched_at>
  GET    /api/video/history/{id}
  PUT    /api/video/history/{id}
  DELETE /api/video/history/{id}
  DELETE /api/video/history

`install` adds only what the app doesn't define itself: once the real routes
land, they win (and their related lists come from the fake InnerTube in
fakes.py, in the same order). The history lives in memory, per user, and
`reset` empties it.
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


def _thumb(video_id: str) -> str:
    return f"https://i.ytimg.com/vi/{video_id}/mqdefault.jpg"


def _card(item: dict) -> dict:
    return {"video_id": item["id"], "title": item["title"], "channel": item.get("channel"),
            "duration_sec": item["duration"], "thumbnail": _thumb(item["id"])}


def related(video_id: str) -> list[dict]:
    return [_card(v) for v in W.related_videos(video_id)]


def _finished(position: int, duration: int | None) -> bool:
    if not duration:
        return False
    return duration - position <= max(duration * 0.05, 20)


def _num(v) -> float | None:
    return float(v) if isinstance(v, (int, float)) and not isinstance(v, bool) else None


def _str(v) -> str | None:
    return v if isinstance(v, str) and v else None


def _now() -> str:
    return datetime.now(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _parse_before(raw: str) -> datetime:
    try:
        t = datetime.fromisoformat(raw.replace("Z", "+00:00"))
    except ValueError:
        raise HTTPException(400, "before must be an ISO 8601 time")
    return t if t.tzinfo else t.replace(tzinfo=timezone.utc)


def _at(entry: dict) -> datetime:
    return datetime.fromisoformat(entry["watched_at"].replace("Z", "+00:00"))


def _clamp(n: int, lo: int, hi: int) -> int:
    return max(lo, min(n, hi))


def install(app, media_user) -> None:
    have = {getattr(r, "path", None) for r in app.router.routes}
    if "/api/video/history" in have:
        return
    r = APIRouter()

    @r.get("/api/video/history")
    def history(limit: int = Query(50), before: str | None = Query(None), user=Depends(media_user)):
        limit = _clamp(limit, 1, 200)
        items = sorted(_history.get(user.user_id, {}).values(), key=_at, reverse=True)
        if before:
            cut = _parse_before(before)
            items = [e for e in items if _at(e) < cut]
        page = items[:limit]
        nxt = page[-1]["watched_at"] if len(items) > limit else None
        return {"items": [dict(e) for e in page], "next": nxt}

    @r.get("/api/video/history/{video_id}")
    def one(video_id: str, user=Depends(media_user)):
        _check(video_id)
        e = _history.get(user.user_id, {}).get(video_id)
        if e is None:
            raise HTTPException(404, "not in the history")
        return dict(e)

    @r.put("/api/video/history/{video_id}", status_code=204)
    def put_history(video_id: str, body: dict = Body(...), user=Depends(media_user)):
        _check(video_id)
        position = _num(body.get("position_sec"))
        if position is None:
            raise HTTPException(422, "position_sec must be a number")
        mine = _history.setdefault(user.user_id, {})
        before = mine.get(video_id, {})
        # What the server's own resolution would know.
        known = W.VIDEO_BY_ID.get(video_id) or {}

        def field(name: str, value, fallback):
            return value if value is not None else before.get(name, fallback)

        duration = _num(body.get("duration_sec"))
        duration = int(round(duration)) if duration else field("duration_sec", None, known.get("duration"))
        thumb = _str(body.get("thumbnail"))
        pos = int(max(0.0, position))
        if duration:
            pos = min(pos, duration)
        mine[video_id] = {
            "video_id": video_id,
            "title": field("title", _str(body.get("title")), known.get("title")),
            "channel": field("channel", _str(body.get("channel")), known.get("channel")),
            "duration_sec": duration,
            "thumbnail": field("thumbnail", thumb if thumb and thumb.startswith("https://") else None, _thumb(video_id)),
            "position_sec": pos,
            "finished": _finished(pos, duration),
            "watched_at": _now(),
        }
        while len(mine) > _MAX:
            del mine[min(mine.values(), key=_at)["video_id"]]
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
        limit = _clamp(limit, 1, 48)
        watched = sorted(_history.get(user.user_id, {}).values(), key=_at, reverse=True)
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
        return {"items": related(video_id)[:_clamp(limit, 1, 40)]}

    # Ahead of GET /api/video/{video_id}, which would take "recommended" (11
    # characters) for an id.
    for route in reversed(r.routes):
        app.router.routes.insert(0, route)
