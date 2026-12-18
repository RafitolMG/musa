"""
Who still comes in through an old domain.

MUSA moved to musa.rafitolmg.dev, and ytdl.rafitolmg.dev keeps serving what
was installed before: desktop installs keep their server in their settings,
older mobile builds have it compiled in, and so does the SideStore source
added on iPhones. Every request through one of config.LEGACY_HOSTS is noted
per device, at most once every few minutes, so the domain can go once nobody
uses it. To see who did lately, in the backend's container:

    python -m src.legacy_host [--days 14] [--json]
"""
import argparse
import hashlib
import json
import logging
import sys
import threading
import time
from datetime import datetime, timedelta, timezone
from urllib.parse import parse_qs

from starlette.concurrency import run_in_threadpool
from starlette.requests import cookie_parser

from src import config, db, media_token

log = logging.getLogger(__name__)

NOTE_EVERY_SEC = 300.0
# Past this many devices in memory the throttle starts over: made-up cookies
# or user agents can't grow it without end.
_MAX_TRACKED = 5000

_lock = threading.Lock()
_last_note: dict[str, float] = {}
_pending: dict[str, int] = {}


def _header(scope, name: bytes) -> str:
    for key, value in scope.get("headers") or ():
        if key == name:
            return value.decode("latin-1")
    return ""


def _host(scope) -> str:
    return _header(scope, b"host").rsplit(":", 1)[0].strip().lower()


def _session_id(scope) -> str | None:
    sid = cookie_parser(_header(scope, b"cookie")).get(config.SESSION_COOKIE_NAME)
    if sid:
        return sid
    # <audio> and the websocket come with a media token instead.
    mt = parse_qs(scope.get("query_string", b"").decode("latin-1")).get("mt")
    return media_token.session_of(mt[0]) if mt else None


def _key(kind: str, value: str) -> str:
    return f"{kind}:{hashlib.sha256(value.encode()).hexdigest()[:16]}"


def _due(key: str) -> int:
    """How many requests the device made since it was last noted, or 0 when
    it was noted less than NOTE_EVERY_SEC ago."""
    now = time.monotonic()
    with _lock:
        if len(_last_note) > _MAX_TRACKED:
            _last_note.clear()
            _pending.clear()
        _pending[key] = _pending.get(key, 0) + 1
        last = _last_note.get(key)
        if last is not None and now - last < NOTE_EVERY_SEC:
            return 0
        _last_note[key] = now
        return _pending.pop(key)


def _client(session: dict) -> str | None:
    parts = (session.get("client_platform"), session.get("client_variant"), session.get("client_version"))
    return " ".join(p for p in parts if p) or None


def _note(host: str, sid: str | None, user_agent: str, path: str, hits: int) -> None:
    session = db.get_session(sid) if sid else None
    # A cookie no session has is noted by its user agent, like no cookie.
    key = _key("s", sid) if session else _key("ua", user_agent)
    db.note_legacy_host(
        key,
        host=host,
        username=session["username"] if session else None,
        client=_client(session) if session else None,
        user_agent=user_agent[:300] or None,
        path=path[:200],
        hits=hits,
    )


class LegacyHostSeen:
    """Pure ASGI, so streamed responses and websockets pass untouched."""

    def __init__(self, app) -> None:
        self.app = app

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] in ("http", "websocket") and config.LEGACY_HOSTS:
            host = _host(scope)
            if host in config.LEGACY_HOSTS:
                try:
                    sid = _session_id(scope)
                    user_agent = _header(scope, b"user-agent")
                    hits = _due(_key("s", sid) if sid else _key("ua", user_agent))
                    if hits:
                        await run_in_threadpool(_note, host, sid, user_agent, scope.get("path", ""), hits)
                except Exception:
                    log.exception("couldn't note a request through %s", host)
        await self.app(scope, receive, send)


def report(days: float) -> dict:
    since = (datetime.now(timezone.utc) - timedelta(days=days)).isoformat(timespec="seconds")
    devices = [{k: v for k, v in row.items() if k != "key"} for row in db.legacy_host_hits(since)]
    return {"hosts": sorted(config.LEGACY_HOSTS), "days": days, "devices": devices}


def main(argv: list[str] | None = None) -> int:
    parser = argparse.ArgumentParser(prog="python -m src.legacy_host", description=__doc__.split("\n\n")[0].strip())
    parser.add_argument("--days", type=float, default=14, help="how far back to look (default 14)")
    parser.add_argument("--json", action="store_true", help="print JSON")
    args = parser.parse_args(argv)
    data = report(args.days)
    if args.json:
        print(json.dumps(data, ensure_ascii=False))
        return 0
    devices = data["devices"]
    print(f"{', '.join(data['hosts'])}: {len(devices)} device(s) in the last {args.days:g} days")
    for d in devices:
        who = d["username"] or "-"
        what = d["client"] or d["user_agent"] or "-"
        print(f"  {d['last_seen_at'][:16].replace('T', ' ')}  {d['host']}  {who:<14} {what}  {d['last_path']}  ({d['hits']})")
    return 0


if __name__ == "__main__":
    sys.exit(main())
