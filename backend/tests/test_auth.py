"""Session auth: refresh role-sync, sliding expiry, and last_seen throttling."""
from datetime import datetime, timedelta, timezone

import pytest
from fastapi import HTTPException

from src import auth, config, db, homeauth


def _old_iso(days: int) -> str:
    return (datetime.now(timezone.utc) - timedelta(days=days)).isoformat(timespec="seconds")


def test_refresh_syncs_demoted_role(new_session, monkeypatch):
    sid, uid = new_session(role="ADMIN")
    monkeypatch.setattr(homeauth, "refresh", lambda rc: homeauth.AuthResult(
        access_token="a1", expires_in=900, user_id=uid, username=uid, role="USER", refresh_cookie="rc1"))
    out = auth._refresh_session(db.get_session(sid))
    assert out["role"] == "USER"
    assert db.get_session(sid)["role"] == "USER"


def test_refresh_guard_keeps_role_on_empty_user_block(new_session, monkeypatch):
    sid, uid = new_session(role="ADMIN")
    # An unexpected empty/mismatched user block must not wipe the identity...
    monkeypatch.setattr(homeauth, "refresh", lambda rc: homeauth.AuthResult(
        access_token="a2", expires_in=900, user_id="", username="", role="USER", refresh_cookie="rc2"))
    auth._refresh_session(db.get_session(sid))
    assert db.get_session(sid)["role"] == "ADMIN"        # unchanged
    assert db.get_session(sid)["access_token"] == "a2"   # ...but tokens still refresh


def test_fresh_session_accepted(new_session):
    sid, uid = new_session(role="USER")
    assert auth.current_user(ytdl_session=sid).user_id == uid


def test_expired_session_rejected_and_deleted(new_session):
    sid, _ = new_session(last_seen_at=_old_iso(config.SESSION_TTL_DAYS + 1))
    with pytest.raises(HTTPException) as exc:
        auth.current_user(ytdl_session=sid)
    assert exc.value.status_code == 401
    assert db.get_session(sid) is None


def test_session_in_use_outlives_its_first_week(new_session):
    # The lifetime slides with use: signed in long ago, used yesterday.
    sid, uid = new_session(created_at=_old_iso(config.SESSION_TTL_DAYS * 3),
                           last_seen_at=_old_iso(1))
    assert auth.current_user(ytdl_session=sid).user_id == uid


def test_bulk_sweep_drops_expired_keeps_fresh(new_session):
    old1, _ = new_session(last_seen_at=_old_iso(config.SESSION_TTL_DAYS + 2))
    old2, _ = new_session(last_seen_at=_old_iso(config.SESSION_TTL_DAYS + 2))
    fresh, _ = new_session()
    in_use, _ = new_session(created_at=_old_iso(config.SESSION_TTL_DAYS + 2))
    removed = db.delete_expired_sessions(config.SESSION_TTL_DAYS)
    assert removed >= 2
    assert db.get_session(old1) is None and db.get_session(old2) is None
    assert db.get_session(fresh) is not None
    assert db.get_session(in_use) is not None


def _due_for_refresh(sid: str) -> None:
    with db._write() as c:
        c.execute("UPDATE sessions SET access_expires_at=? WHERE id=?", (_old_iso(0), sid))


@pytest.mark.parametrize("status", [500, 502, 429])
def test_failing_homeauth_keeps_the_session(new_session, monkeypatch, status):
    sid, _ = new_session()
    _due_for_refresh(sid)

    def boom(rc):
        raise homeauth.HomeAuthError(f"auth service error: {status}", status_code=status)

    monkeypatch.setattr(homeauth, "refresh", boom)
    with pytest.raises(HTTPException) as exc:
        auth.current_user(ytdl_session=sid)
    assert exc.value.status_code == 503
    assert db.get_session(sid) is not None


def test_rejected_refresh_drops_the_session(new_session, monkeypatch):
    sid, _ = new_session()
    _due_for_refresh(sid)

    def rejected(rc):
        raise homeauth.HomeAuthError("refresh rejected", status_code=401)

    monkeypatch.setattr(homeauth, "refresh", rejected)
    with pytest.raises(HTTPException) as exc:
        auth.current_user(ytdl_session=sid)
    assert exc.value.status_code == 401
    assert db.get_session(sid) is None


def test_touch_is_throttled(monkeypatch):
    calls = {"n": 0}
    monkeypatch.setattr(db, "touch_session", lambda sid: calls.__setitem__("n", calls["n"] + 1))
    auth._last_touch.clear()
    for _ in range(25):
        auth._touch_session_throttled("s-touch")
    assert calls["n"] == 1


# ── cookie: renewed with use, cleared on logout ──────────────────────────────

from fastapi.testclient import TestClient  # noqa: E402

from src.api.routes import app  # noqa: E402


def _client(sid: str | None = None) -> TestClient:
    return TestClient(app, cookies={config.SESSION_COOKIE_NAME: sid} if sid else None)


def _session_cookie(r) -> str | None:
    for raw in r.headers.get_list("set-cookie"):
        if raw.startswith(f"{config.SESSION_COOKIE_NAME}="):
            return raw
    return None


def test_cookie_is_renewed_about_once_a_day(new_session):
    sid, _ = new_session()
    cli = _client(sid)
    first = _session_cookie(cli.get("/api/auth/whoami"))
    assert first and f"Max-Age={config.SESSION_TTL_DAYS * 86400}" in first
    assert _session_cookie(cli.get("/api/auth/whoami")) is None
    auth._cookie_sent[sid] -= auth._COOKIE_RENEW_SEC + 1
    assert _session_cookie(cli.get("/api/auth/whoami")) is not None


def test_a_renewal_lost_with_an_error_goes_out_with_the_next_response(new_session):
    sid, _ = new_session()
    cli = _client(sid)
    assert _session_cookie(cli.get("/api/auth/whoami"))
    auth._cookie_sent[sid] -= auth._COOKIE_RENEW_SEC + 1
    # Due, but this one raises after the session check: its cookie is dropped.
    r = cli.get("/api/track/not-an-id/cover")
    assert r.status_code == 422 and _session_cookie(r) is None
    assert _session_cookie(cli.get("/api/auth/whoami")) is not None


def test_logout_drops_session_and_cookie(new_session, monkeypatch):
    revoked = []
    monkeypatch.setattr(homeauth, "logout", lambda rc: revoked.append(rc))
    sid, _ = new_session()
    r = _client(sid).post("/api/auth/logout")
    assert r.status_code == 204
    cookie = _session_cookie(r)
    assert cookie and "Max-Age=0" in cookie
    assert db.get_session(sid) is None
    assert revoked == ["rc"]


def test_logout_clears_a_dead_cookie_too(new_session):
    sid, _ = new_session(last_seen_at=_old_iso(config.SESSION_TTL_DAYS + 1))
    for cli in (_client(sid), _client("never-existed")):
        r = cli.post("/api/auth/logout")
        assert r.status_code == 204
        assert "Max-Age=0" in (_session_cookie(r) or "")


def test_a_logout_without_the_cookie_clears_nothing():
    # What a form posted from another site looks like: SameSite kept the cookie
    # off, and the answer must not sign the browser out either.
    r = _client().post("/api/auth/logout")
    assert r.status_code == 204
    assert _session_cookie(r) is None
