"""Login brute-force throttle (commit: rate-limit login)."""
import pytest
from fastapi import HTTPException, Response

from src import config, homeauth
from src.api import auth_routes


def _reject(*_a, **_k):
    raise homeauth.HomeAuthError("invalid credentials", status_code=401)


def _fresh_limiters():
    auth_routes._login_limiter._events.clear()
    auth_routes._login_global_limiter._events.clear()


def _attempt(ident: str) -> int:
    try:
        auth_routes.login(auth_routes.LoginRequest(usernameOrEmail=ident, password="x"), Response())
        return 200
    except HTTPException as exc:
        return exc.status_code


def test_login_throttles_after_cap(monkeypatch):
    _fresh_limiters()
    monkeypatch.setattr(homeauth, "login", _reject)
    codes = [_attempt("attacker@example.com") for _ in range(config.LOGIN_RATELIMIT_MAX + 1)]
    assert codes[-1] == 429            # capped
    assert codes[:-1].count(401) == config.LOGIN_RATELIMIT_MAX  # earlier attempts hit HomeAuth (bad creds)


def test_login_throttle_is_per_account(monkeypatch):
    _fresh_limiters()
    monkeypatch.setattr(homeauth, "login", _reject)
    for _ in range(config.LOGIN_RATELIMIT_MAX + 1):
        _attempt("victim@example.com")
    # A different account still reaches HomeAuth — it's not collaterally locked.
    assert _attempt("someone-else@example.com") == 401


# ── second factor ─────────────────────────────────────────────────────────────

import httpx  # noqa: E402
from pydantic import ValidationError  # noqa: E402


def _homeauth_replies(monkeypatch, status: int, body: dict, headers: dict | None = None):
    """Point the HomeAuth client at a stub; return what it was sent."""
    sent: list[dict] = []

    def handler(request: httpx.Request) -> httpx.Response:
        import json
        sent.append(json.loads(request.content))
        return httpx.Response(status, json=body, headers=headers)

    monkeypatch.setattr(homeauth, "_client", lambda: httpx.Client(
        base_url="http://homeauth.test", transport=httpx.MockTransport(handler)))
    return sent


def _login(mfa: str | None = None) -> HTTPException:
    _fresh_limiters()
    with pytest.raises(HTTPException) as exc:
        auth_routes.login(
            auth_routes.LoginRequest(usernameOrEmail="rafa", password="pw", mfaCode=mfa), Response())
    return exc.value


def test_account_with_mfa_asks_for_the_code(monkeypatch):
    sent = _homeauth_replies(monkeypatch, 401, {"status": 401, "error": "MFA_REQUIRED", "message": "MFA code required"})
    err = _login()
    assert (err.status_code, err.detail) == (401, "mfa_required")
    assert "mfaCode" not in sent[0]


def test_wrong_mfa_code(monkeypatch):
    sent = _homeauth_replies(monkeypatch, 401, {"status": 401, "error": "Unauthorized", "message": "Invalid MFA code"})
    err = _login("123456")
    assert (err.status_code, err.detail) == (401, "mfa_invalid")
    assert sent[0]["mfaCode"] == "123456"


def test_wrong_password_with_a_code_is_still_bad_credentials(monkeypatch):
    _homeauth_replies(monkeypatch, 401, {"status": 401, "error": "Unauthorized", "message": "Invalid credentials"})
    err = _login("123456")
    assert (err.status_code, err.detail) == (401, "invalid credentials")


def test_homeauth_lockout_is_a_429(monkeypatch):
    _homeauth_replies(monkeypatch, 429, {"status": 429, "error": "Too Many Requests"}, {"Retry-After": "42"})
    err = _login()
    assert err.status_code == 429
    assert err.headers["Retry-After"] == "42"


def test_mfa_code_length_is_capped():
    with pytest.raises(ValidationError):
        auth_routes.LoginRequest(usernameOrEmail="rafa", password="pw", mfaCode="x" * 33)
    assert auth_routes.LoginRequest(usernameOrEmail="rafa", password="pw", mfaCode="ABCD-EFGH-JKLM").mfaCode
