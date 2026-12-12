"""The HomeAuth account (name, email, photo...) as YTDL keeps and shows it."""
import httpx
from fastapi import Response

from src import auth, config, db, homeauth
from src.api import admin_routes, auth_routes


def _response(user: dict) -> httpx.Response:
    return httpx.Response(
        200,
        json={"accessToken": "at", "expiresIn": 900, "user": user},
        request=httpx.Request("POST", "http://homeauth/auth/login"),
    )


def test_profile_read_from_the_user_block():
    r = homeauth._result_from_auth_response(_response({
        "id": "u1", "username": "lola", "role": "USER",
        "name": " Lola ", "surname": "Flores", "email": "lola@example.com",
        "enabled": True, "mfaEnabled": True, "createdAt": "2026-11-02T10:31:00",
        "avatarUrl": "/avatars/Ab3_x-9Zq0kLmN12.jpg",
    }))
    assert r.profile == homeauth.Profile(
        name="Lola", surname="Flores", email="lola@example.com", mfa_enabled=True,
        member_since="2026-11-02T10:31:00", avatar_path="/avatars/Ab3_x-9Zq0kLmN12.jpg",
    )


def test_today_contract_without_avatar_still_reads():
    r = homeauth._result_from_auth_response(_response({
        "id": "u1", "username": "lola", "role": "USER", "name": "Lola", "surname": None,
        "email": "lola@example.com", "enabled": True, "mfaEnabled": False, "createdAt": None,
    }))
    assert r.profile.avatar_path is None
    assert r.profile.surname is None
    assert r.profile.mfa_enabled is False


def test_only_homeauth_avatar_paths_are_kept():
    for bad in ["https://evil.example/a.jpg", "//evil.example/avatars/abcdefgh.jpg",
                "/avatars/../../etc/passwd.jpg", "/avatars/short.jpg", "/avatars/abcdefgh.png",
                "javascript:alert(1)", 42]:
        r = homeauth._result_from_auth_response(_response({"id": "u1", "username": "x", "avatarUrl": bad}))
        assert r.profile.avatar_path is None, bad


def test_login_stores_the_profile_and_whoami_shows_it(monkeypatch, new_session):
    auth_routes._login_limiter._events.clear()
    auth_routes._login_global_limiter._events.clear()
    monkeypatch.setattr(homeauth, "login", lambda *_a: homeauth.AuthResult(
        access_token="a", expires_in=900, user_id="u-prof", username="lola", role="USER",
        refresh_cookie="rc", profile=homeauth.Profile(
            name="Lola", surname="Flores", email="lola@example.com", mfa_enabled=True,
            member_since="2026-11-02T10:31:00", avatar_path="/avatars/Ab3_x-9Zq0kLmN12.jpg")))
    out = auth_routes.login(auth_routes.LoginRequest(usernameOrEmail="lola", password="x"), Response())
    assert out.name == "Lola" and out.email == "lola@example.com" and out.mfa_enabled
    assert out.avatar_url == f"{config.HOMEAUTH_PUBLIC_URL}/avatars/Ab3_x-9Zq0kLmN12.jpg"
    user = auth.CurrentUser(session_id="s", user_id="u-prof", username="lola", role="USER")
    assert auth_routes.whoami(user).surname == "Flores"


def test_refresh_brings_the_latest_profile(new_session, monkeypatch):
    sid, uid = new_session()
    db.save_user_profile(uid, name="Old", surname=None, email="old@example.com",
                         mfa_enabled=False, member_since=None, avatar_path="/avatars/oldoldold.jpg")
    monkeypatch.setattr(homeauth, "refresh", lambda rc: homeauth.AuthResult(
        access_token="a1", expires_in=900, user_id=uid, username=uid, role="USER", refresh_cookie="rc1",
        profile=homeauth.Profile(name="New", email="new@example.com")))
    auth._refresh_session(db.get_session(sid))
    details = auth.account_details(uid)
    assert details["name"] == "New" and details["email"] == "new@example.com"
    assert details["avatar_url"] is None   # photo removed in HomeAuth


def test_refresh_for_another_user_does_not_touch_the_profile(new_session, monkeypatch):
    sid, uid = new_session()
    db.save_user_profile(uid, name="Mine", surname=None, email=None,
                         mfa_enabled=False, member_since=None, avatar_path=None)
    monkeypatch.setattr(homeauth, "refresh", lambda rc: homeauth.AuthResult(
        access_token="a1", expires_in=900, user_id="", username="", role="USER", refresh_cookie="rc1",
        profile=homeauth.Profile(name="Someone else")))
    auth._refresh_session(db.get_session(sid))
    assert auth.account_details(uid)["name"] == "Mine"


def test_no_profile_yet_means_empty_details(new_session):
    _, uid = new_session()
    assert auth.account_details(uid) == {
        "name": None, "surname": None, "email": None, "mfa_enabled": False,
        "member_since": None, "avatar_url": None,
    }


def test_admin_roster_carries_avatar_urls(new_session):
    _, uid = new_session()
    db.save_user_profile(uid, name=None, surname=None, email=None, mfa_enabled=False,
                         member_since=None, avatar_path="/avatars/rosterpic1.jpg")
    admin = auth.CurrentUser(session_id="s", user_id="admin", username="admin", role="ADMIN")
    rows = {r["user_id"]: r for r in admin_routes.users(admin)["users"]}
    assert rows[uid]["avatar_url"] == f"{config.HOMEAUTH_PUBLIC_URL}/avatars/rosterpic1.jpg"
    assert "avatar_path" not in rows[uid]


def test_config_links_the_account_page():
    assert auth_routes.auth_config()["account_url"] == f"{config.HOMEAUTH_PUBLIC_URL}/account"
