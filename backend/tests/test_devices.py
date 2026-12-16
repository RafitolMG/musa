"""Apps saying which version they run, and the admin list of devices built on it."""
from datetime import datetime, timedelta, timezone

import pytest
from fastapi.testclient import TestClient

from src import app_releases, config, db
from src.api.admin_routes import DEVICES_SEEN_DAYS
from src.api.routes import app


def _client(sid: str | None = None) -> TestClient:
    return TestClient(app, cookies={config.SESSION_COOKIE_NAME: sid} if sid else None)


def _ago(days: float) -> str:
    return (datetime.now(timezone.utc) - timedelta(days=days)).isoformat(timespec="seconds")


def _set(sid: str, **cols) -> None:
    sets = ", ".join(f"{k} = ?" for k in cols)
    with db._write() as c:
        c.execute(f"UPDATE sessions SET {sets} WHERE id = ?", (*cols.values(), sid))


def _client_cols(sid: str) -> tuple:
    s = db.get_session(sid)
    return s["client_platform"], s["client_variant"], s["client_version"], s["client_reported_at"]


# ── POST /api/app/client ─────────────────────────────────────────────────────

def test_report_lands_on_the_callers_session_only(new_session):
    mine, _ = new_session()
    other, _ = new_session()
    r = _client(mine).post("/api/app/client", json={"platform": "desktop", "version": "1.0.4", "variant": "linux-appimage"})
    assert r.status_code == 204 and r.content == b""
    platform, variant, version, reported_at = _client_cols(mine)
    assert (platform, variant, version) == ("desktop", "linux-appimage", "1.0.4")
    assert datetime.now(timezone.utc) - datetime.fromisoformat(reported_at) < timedelta(minutes=1)
    assert _client_cols(other) == (None, None, None, None)


def test_web_and_phones_send_no_variant(new_session):
    sid, _ = new_session()
    for platform in ("web", "android", "ios"):
        assert _client(sid).post("/api/app/client", json={"platform": platform, "version": "dev"}).status_code == 204
        assert _client_cols(sid)[:3] == (platform, None, "dev")


def test_report_needs_a_session(new_session):
    sid, _ = new_session()
    body = {"platform": "web", "version": "1.0.3"}
    assert _client().post("/api/app/client", json=body).status_code == 401
    assert _client("no-such-session").post("/api/app/client", json=body).status_code == 401
    # Without a session even a bad body is a 401, not a 422.
    assert _client().post("/api/app/client", json={"platform": "toaster"}).status_code == 401
    assert _client_cols(sid) == (None, None, None, None)


@pytest.mark.parametrize("body", [
    {"platform": "windows", "version": "1.0.4"},
    {"platform": "", "version": "1.0.4"},
    {"platform": None, "version": "1.0.4"},
    {"version": "1.0.4"},
    {"platform": "web"},
    {"platform": "web", "version": "1.0"},
    {"platform": "web", "version": "v1.0.4"},
    {"platform": "web", "version": "1.0.4-beta"},
    {"platform": "web", "version": "1.0.4\n"},
    {"platform": "web", "version": "90d6270"},
    {"platform": "web", "version": "١.٠.٤"},
    {"platform": "web", "version": "1." * 20 + "0"},
    {"platform": "web", "version": 104},
    {"platform": "desktop", "version": "1.0.4", "variant": "Linux"},
    {"platform": "desktop", "version": "1.0.4", "variant": ""},
    {"platform": "desktop", "version": "1.0.4", "variant": "linux appimage"},
    {"platform": "desktop", "version": "1.0.4", "variant": "a" * 33},
])
def test_bad_bodies_are_422_and_change_nothing(new_session, body):
    sid, _ = new_session()
    assert _client(sid).post("/api/app/client", json=body).status_code == 422
    assert _client_cols(sid) == (None, None, None, None)


def test_reporting_again_overwrites(new_session):
    sid, _ = new_session()
    c = _client(sid)
    assert c.post("/api/app/client", json={"platform": "desktop", "version": "1.0.4", "variant": "windows"}).status_code == 204
    _set(sid, client_reported_at=_ago(2))
    assert c.post("/api/app/client", json={"platform": "desktop", "version": "1.0.5"}).status_code == 204
    platform, variant, version, reported_at = _client_cols(sid)
    assert (platform, variant, version) == ("desktop", None, "1.0.5")
    assert reported_at > _ago(1)


# ── GET /api/admin/devices ───────────────────────────────────────────────────

@pytest.fixture
def releases(monkeypatch):
    latest = {"desktop": {"version": "1.0.9"}, "mobile": {"version": "1.0.3", "build": 10003}, "mobile_history": []}
    monkeypatch.setattr(app_releases, "current", lambda: latest)


def test_devices_is_admin_only(new_session, releases):
    user, _ = new_session(role="USER")
    admin, _ = new_session(role=db.ROLE_ADMIN)
    assert _client().get("/api/admin/devices").status_code == 401
    assert _client(user).get("/api/admin/devices").status_code == 403
    assert _client(admin).get("/api/admin/devices").status_code == 200


def test_devices_lists_live_sessions_seen_lately(new_session, releases):
    admin, admin_name = new_session(role=db.ROLE_ADMIN)
    phone, phone_name = new_session()
    old_app, old_app_name = new_session()
    idle, idle_name = new_session()
    lapsed, lapsed_name = new_session()
    dead, dead_name = new_session()

    assert _client(phone).post("/api/app/client", json={"platform": "android", "version": "1.0.2"}).status_code == 204
    _set(phone, last_seen_at=_ago(0.5))
    # An app from before this change: signed in, never says what it is.
    _set(old_app, last_seen_at=_ago(3))
    _set(idle, last_seen_at=_ago(DEVICES_SEEN_DAYS + 1))
    # Unused for longer than a session lives, though not past the list's window.
    _set(lapsed, last_seen_at=_ago(config.SESSION_TTL_DAYS + 1))
    # Its access token ran out and there's no refresh cookie to renew it.
    _set(dead, refresh_cookie=None, access_expires_at=_ago(1), last_seen_at=_ago(1))

    r = _client(admin).get("/api/admin/devices")
    assert r.status_code == 200
    body = r.json()
    assert body["latest"] == {"desktop": "1.0.9", "mobile": "1.0.3"}

    rows = [d for d in body["devices"] if d["username"] in {admin_name, phone_name, old_app_name, idle_name, lapsed_name, dead_name}]
    assert [d["username"] for d in rows] == [admin_name, phone_name, old_app_name]
    by_name = {d["username"]: d for d in rows}
    assert set(by_name[phone_name]) == {"username", "platform", "variant", "version", "last_seen_at", "reported_at", "created_at"}
    assert by_name[phone_name]["platform"] == "android" and by_name[phone_name]["version"] == "1.0.2"
    assert by_name[phone_name]["variant"] is None and by_name[phone_name]["reported_at"]
    never = by_name[old_app_name]
    assert never["platform"] is None and never["version"] is None and never["reported_at"] is None
    assert never["created_at"] and never["last_seen_at"]

    seen = [d["last_seen_at"] for d in body["devices"]]
    assert seen == sorted(seen, reverse=True)
    # The session id is the cookie: it never leaves the server.
    for sid in (admin, phone, old_app):
        assert sid not in r.text


def test_devices_without_releases(new_session, monkeypatch):
    monkeypatch.setattr(app_releases, "current", lambda: None)
    admin, _ = new_session(role=db.ROLE_ADMIN)
    assert _client(admin).get("/api/admin/devices").json()["latest"] == {"desktop": None, "mobile": None}

