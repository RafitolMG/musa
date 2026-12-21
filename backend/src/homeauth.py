"""
HTTP client for HomeAuth — the centralized auth service.

Server-to-server only. The API key in `X-Api-Key` must never leave this
process. The refresh-cookie path uses Cookie header (server-to-server),
not browser cookies — HomeAuth's SameSite=Strict cookie wouldn't reach
a cross-site browser anyway.
"""
from __future__ import annotations

import logging
import re
import time
from dataclasses import dataclass
from http.cookies import SimpleCookie
from typing import Any
from urllib.parse import quote

import httpx

from src import config

log = logging.getLogger(__name__)

# HomeAuth's refresh cookie name (per integration spec — NOT the same as our session cookie)
_REFRESH_COOKIE_NAME = "homeauth_refresh"


class HomeAuthError(Exception):
    """Raised when HomeAuth refuses or is unreachable. Translates to 401/503.

    `reason` tells apart the 401s of a login: "mfa_required" (right password,
    the account wants its second factor) and "mfa_invalid" (that code was
    refused). `retry_after` carries HomeAuth's own on a 429."""

    def __init__(
        self,
        message: str,
        *,
        status_code: int | None = None,
        unreachable: bool = False,
        reason: str | None = None,
        retry_after: str | None = None,
    ):
        super().__init__(message)
        self.status_code = status_code
        self.unreachable = unreachable
        self.reason = reason
        self.retry_after = retry_after


MFA_REQUIRED = "mfa_required"
MFA_INVALID = "mfa_invalid"


# HomeAuth serves profile photos at /avatars/<random token>.jpg on its public
# origin. Anything else in that field is ignored rather than handed to clients.
_AVATAR_PATH = re.compile(r"^/avatars/[A-Za-z0-9_-]{8,128}\.jpg$")


@dataclass(frozen=True)
class Profile:
    """What HomeAuth says about the account besides who it is. Name, surname and
    email can be edited there, so this is only ever the latest copy."""

    name: str | None = None
    surname: str | None = None
    email: str | None = None
    mfa_enabled: bool = False
    member_since: str | None = None
    avatar_path: str | None = None


@dataclass(frozen=True)
class AuthResult:
    access_token: str
    expires_in: int
    user_id: str
    username: str
    role: str
    refresh_cookie: str | None
    profile: Profile = Profile()


# Tests put an httpx.MockTransport here.
_transport: httpx.BaseTransport | None = None


def _client(timeout: float = 8.0) -> httpx.Client:
    return httpx.Client(base_url=config.HOMEAUTH_BASE_URL, timeout=httpx.Timeout(timeout), transport=_transport)


def _extract_refresh_cookie(headers: httpx.Headers) -> str | None:
    """Parse Set-Cookie headers and return the homeauth_refresh value, or None."""
    for raw in headers.get_list("set-cookie"):
        jar = SimpleCookie()
        try:
            jar.load(raw)
        except Exception:
            continue
        morsel = jar.get(_REFRESH_COOKIE_NAME)
        if morsel is not None and morsel.value:
            return morsel.value
    return None


def _text(v: Any, limit: int = 200) -> str | None:
    if not isinstance(v, str):
        return None
    v = v.strip()
    return v[:limit] or None


def _profile(user: dict[str, Any]) -> Profile:
    avatar = user.get("avatarUrl")
    return Profile(
        name=_text(user.get("name")),
        surname=_text(user.get("surname")),
        email=_text(user.get("email"), 320),
        mfa_enabled=user.get("mfaEnabled") is True,
        member_since=_text(user.get("createdAt"), 40),
        avatar_path=avatar if isinstance(avatar, str) and _AVATAR_PATH.match(avatar) else None,
    )


def _result_from_auth_response(resp: httpx.Response) -> AuthResult:
    body = resp.json()
    user = body.get("user") or {}
    return AuthResult(
        access_token=body["accessToken"],
        expires_in=int(body.get("expiresIn") or 900),
        user_id=str(user.get("id", "")),
        username=str(user.get("username", "")),
        role=str(user.get("role", "USER")),
        refresh_cookie=_extract_refresh_cookie(resp.headers),
        profile=_profile(user),
    )


def _error_body(resp: httpx.Response) -> dict[str, Any]:
    try:
        body = resp.json()
    except ValueError:
        return {}
    return body if isinstance(body, dict) else {}


def login(username_or_email: str, password: str, mfa_code: str | None = None) -> AuthResult:
    """Exchange credentials (and the second factor, when the account has one)
    for an access token + refresh cookie."""
    payload = {"usernameOrEmail": username_or_email, "password": password}
    if mfa_code:
        payload["mfaCode"] = mfa_code
    try:
        with _client() as cli:
            resp = cli.post("/auth/login", json=payload)
    except httpx.RequestError as e:
        log.warning("HomeAuth unreachable on login: %s", e)
        raise HomeAuthError("auth service unreachable", unreachable=True) from e

    if resp.status_code == 401:
        body = _error_body(resp)
        # Only a valid password gets MFA_REQUIRED. A refused code comes back as
        # a plain 401 whose message names the MFA code, unlike a bad password.
        if body.get("error") == "MFA_REQUIRED":
            raise HomeAuthError("mfa code required", status_code=401, reason=MFA_REQUIRED)
        if mfa_code and "mfa" in str(body.get("message") or "").lower():
            raise HomeAuthError("invalid mfa code", status_code=401, reason=MFA_INVALID)
        raise HomeAuthError("invalid credentials", status_code=401)
    if resp.status_code == 429:
        raise HomeAuthError(
            "too many login attempts", status_code=429,
            retry_after=resp.headers.get("retry-after"),
        )
    if resp.status_code >= 400:
        raise HomeAuthError(f"auth service error: {resp.status_code}", status_code=resp.status_code)
    return _result_from_auth_response(resp)


def refresh(refresh_cookie_value: str) -> AuthResult:
    """Use the stored refresh cookie to obtain a new access token."""
    try:
        with _client() as cli:
            resp = cli.post(
                "/auth/refresh",
                cookies={_REFRESH_COOKIE_NAME: refresh_cookie_value},
            )
    except httpx.RequestError as e:
        log.warning("HomeAuth unreachable on refresh: %s", e)
        raise HomeAuthError("auth service unreachable", unreachable=True) from e

    if resp.status_code == 401:
        raise HomeAuthError("refresh rejected", status_code=401)
    if resp.status_code >= 400:
        raise HomeAuthError(f"auth service error: {resp.status_code}", status_code=resp.status_code)
    result = _result_from_auth_response(resp)
    # If HomeAuth didn't rotate the refresh cookie, keep the old one
    if result.refresh_cookie is None:
        result = AuthResult(
            access_token=result.access_token,
            expires_in=result.expires_in,
            user_id=result.user_id,
            username=result.username,
            role=result.role,
            refresh_cookie=refresh_cookie_value,
            profile=result.profile,
        )
    return result


def logout(refresh_cookie_value: str | None) -> None:
    """Best-effort revoke. Errors are swallowed — local session is destroyed anyway."""
    if not refresh_cookie_value:
        return
    try:
        with _client() as cli:
            cli.post(
                "/auth/logout",
                cookies={_REFRESH_COOKIE_NAME: refresh_cookie_value},
            )
    except httpx.RequestError as e:
        log.info("HomeAuth unreachable on logout (continuing): %s", e)


@dataclass(frozen=True)
class ValidationResult:
    valid: bool
    user_id: str | None
    username: str | None
    role: str | None
    expires_at: str | None


def validate_token(access_token: str) -> ValidationResult:
    """
    Server-side check via API key. Spec: always 200 unless API key bad.
    Errors / unreachable → fail-closed (treat as invalid).
    """
    if not config.HOMEAUTH_APP_API_KEY:
        raise HomeAuthError(
            "HOMEAUTH_APP_API_KEY is not set — backend cannot validate tokens",
            status_code=500,
        )
    try:
        with _client() as cli:
            resp = cli.post(
                "/auth/validate-token",
                headers={"X-Api-Key": config.HOMEAUTH_APP_API_KEY},
                json={"token": access_token},
            )
    except httpx.RequestError as e:
        log.warning("HomeAuth unreachable on validate-token: %s", e)
        raise HomeAuthError("auth service unreachable", unreachable=True) from e

    if resp.status_code == 401:
        # API key is bad or missing — operator config error, not user error
        raise HomeAuthError("API key rejected by HomeAuth", status_code=401)
    if resp.status_code >= 400:
        raise HomeAuthError(f"auth service error: {resp.status_code}", status_code=resp.status_code)

    body: dict[str, Any] = resp.json()
    return ValidationResult(
        valid=bool(body.get("valid")),
        user_id=body.get("userId"),
        username=body.get("username"),
        role=body.get("role"),
        expires_at=body.get("expiresAt"),
    )


@dataclass(frozen=True)
class PingResult:
    reachable: bool          # could the backend open a TCP connection and get an HTTP response
    api_key_valid: bool      # True if HomeAuth returned 200 on validate-token (key accepted)
    latency_ms: int | None   # round-trip; None when unreachable
    status_code: int | None  # HTTP status from validate-token; None when unreachable
    base_url: str            # echoed back so the operator can confirm the URL the backend resolved
    error: str | None        # short human-readable reason on failure


def ping() -> PingResult:
    """
    Diagnose connectivity to HomeAuth without needing a real user.
    Calls /auth/validate-token with a dummy token — HomeAuth replies 401 if the
    API key is wrong and 200 (with valid=false) if the key is good.
    """
    base = config.HOMEAUTH_BASE_URL
    if not config.HOMEAUTH_APP_API_KEY:
        return PingResult(
            reachable=False, api_key_valid=False, latency_ms=None,
            status_code=None, base_url=base,
            error="HOMEAUTH_APP_API_KEY is not set",
        )
    started = time.monotonic()
    try:
        with _client() as cli:
            resp = cli.post(
                "/auth/validate-token",
                headers={"X-Api-Key": config.HOMEAUTH_APP_API_KEY},
                json={"token": "ping"},
            )
    except httpx.RequestError as e:
        return PingResult(
            reachable=False, api_key_valid=False, latency_ms=None,
            status_code=None, base_url=base, error=f"{type(e).__name__}: {e}",
        )
    latency = int((time.monotonic() - started) * 1000)
    api_key_valid = resp.status_code == 200
    error = None if api_key_valid else f"HomeAuth replied {resp.status_code}"
    return PingResult(
        reachable=True, api_key_valid=api_key_valid, latency_ms=latency,
        status_code=resp.status_code, base_url=base, error=error,
    )


# ── Google accounts ────────────────────────────────────────────────────────────
# The link to each person's Google account lives in HomeAuth, which hands
# this app short-lived access tokens for the scopes it was set up with
# (docs/YOUTUBE-ACCOUNT.md). All of it is server-to-server, with the API key.

# HomeAuth's `code` for each refusal of the token endpoint.
NOT_CONNECTED = "not_connected"
NOT_GRANTED = "not_granted"
MISSING_SCOPES = "missing_scopes"
REVOKED = "revoked"
GOOGLE_UNAVAILABLE = "google_unavailable"
FEATURE_OFF = "feature_off"
UNKNOWN_USER = "unknown_user"
# Without a code, what the status means. 429 is HomeAuth's rate limit, which
# passes like Google being down.
_CODE_BY_STATUS = {
    404: NOT_CONNECTED, 403: NOT_GRANTED, 409: MISSING_SCOPES, 410: REVOKED, 429: GOOGLE_UNAVAILABLE,
    503: GOOGLE_UNAVAILABLE,
}
_CODES = {NOT_CONNECTED, NOT_GRANTED, MISSING_SCOPES, REVOKED, GOOGLE_UNAVAILABLE, FEATURE_OFF, UNKNOWN_USER}
# Shorter than a login: these sit in front of a page the user is looking at.
_GOOGLE_TIMEOUT = 5.0


@dataclass(frozen=True)
class AppInfo:
    """`GET /api/apps/me`: this app as HomeAuth knows it."""

    name: str
    app_url: str | None
    google_scopes: tuple[str, ...]
    google_available: bool


@dataclass(frozen=True)
class GoogleLink:
    """`GET /api/apps/me/google/{userId}`: the person's Google account as far
    as this app is concerned."""

    connected: bool
    granted: bool
    email: str | None
    state: str | None
    missing_scopes: tuple[str, ...]

    @property
    def usable(self) -> bool:
        """Connected, let to this app, with every scope it needs, and not
        refused by Google since."""
        return self.connected and self.granted and self.state != REVOKED and not self.missing_scopes

    @property
    def why_not(self) -> str:
        if not self.connected:
            return NOT_CONNECTED
        if not self.granted:
            return NOT_GRANTED
        if self.missing_scopes:
            return MISSING_SCOPES
        return REVOKED


@dataclass(frozen=True)
class GoogleToken:
    access_token: str
    expires_in: int
    scopes: tuple[str, ...]


def _strings(v: Any) -> tuple[str, ...]:
    return tuple(s for s in v if isinstance(s, str)) if isinstance(v, list) else ()


def _code(resp: httpx.Response) -> str | None:
    """What HomeAuth's error says went wrong: its `code`, or what the status
    means for these endpoints when there isn't one."""
    body = _error_body(resp)
    for key in ("code", "error"):
        if body.get(key) in _CODES:
            return body[key]
    return _CODE_BY_STATUS.get(resp.status_code)


def _app_call(method: str, path: str) -> httpx.Response:
    if not config.HOMEAUTH_APP_API_KEY:
        raise HomeAuthError("HOMEAUTH_APP_API_KEY is not set", status_code=500)
    try:
        with _client(_GOOGLE_TIMEOUT) as cli:
            return cli.request(method, path, headers={"X-Api-Key": config.HOMEAUTH_APP_API_KEY})
    except httpx.RequestError as e:
        raise HomeAuthError(f"auth service unreachable: {type(e).__name__}", unreachable=True) from e


def _google_path(user_id: str) -> str:
    return f"/api/apps/me/google/{quote(user_id, safe='')}"


def _json_body(resp: httpx.Response) -> dict[str, Any]:
    body = _error_body(resp)
    if not body:
        raise HomeAuthError("auth service answered without a body", status_code=resp.status_code)
    return body


def app_info() -> AppInfo:
    resp = _app_call("GET", "/api/apps/me")
    if resp.status_code != 200:
        raise HomeAuthError(f"apps/me answered {resp.status_code}", status_code=resp.status_code)
    body = _json_body(resp)
    url = body.get("appUrl")
    return AppInfo(
        name=str(body.get("name") or ""),
        app_url=url.rstrip("/") if isinstance(url, str) and url.startswith(("https://", "http://")) else None,
        google_scopes=_strings(body.get("googleScopes")),
        google_available=body.get("googleAvailable") is True,
    )


def google_link(user_id: str) -> GoogleLink | None:
    """None when HomeAuth doesn't know the user (404 `unknown_user`). A
    disabled user comes back as not connected."""
    resp = _app_call("GET", _google_path(user_id))
    if resp.status_code == 404:
        return None
    if resp.status_code != 200:
        raise HomeAuthError(f"google status answered {resp.status_code}", status_code=resp.status_code)
    body = _json_body(resp)
    state = body.get("state")
    return GoogleLink(
        connected=body.get("connected") is True,
        granted=body.get("granted") is True,
        email=_text(body.get("email"), 320),
        state=state if isinstance(state, str) else None,
        missing_scopes=_strings(body.get("missingScopes")),
    )


def google_token(user_id: str, *, fresh: bool = False) -> GoogleToken:
    """An access token for the user's Google account, narrowed to this app's
    scopes. A refusal is a HomeAuthError whose `reason` is HomeAuth's code.
    `fresh` skips the token HomeAuth has kept, for when Google refused it."""
    resp = _app_call("POST", f"{_google_path(user_id)}/token" + ("?fresh=true" if fresh else ""))
    if resp.status_code != 200:
        raise HomeAuthError(
            f"google token answered {resp.status_code}", status_code=resp.status_code, reason=_code(resp),
            retry_after=resp.headers.get("retry-after"),
        )
    body = _json_body(resp)
    token = body.get("accessToken")
    if not isinstance(token, str) or not token:
        raise HomeAuthError("google token answered without a token", status_code=200)
    try:
        expires = int(body.get("expiresIn") or 0)
    except (TypeError, ValueError):
        expires = 0
    return GoogleToken(token, expires if expires > 0 else 300, _strings(body.get("scopes")))


def google_unlink(user_id: str) -> None:
    """This app stops using the person's Google account. Done already, or
    nothing to undo (an unknown user, the feature off): fine too."""
    resp = _app_call("DELETE", _google_path(user_id))
    if resp.status_code not in (200, 204, 404):
        raise HomeAuthError(f"google unlink answered {resp.status_code}", status_code=resp.status_code)
