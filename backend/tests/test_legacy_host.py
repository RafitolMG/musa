"""Requests through an old domain, noted per device so it can be dropped once nobody uses it."""
import json

import pytest
from fastapi.testclient import TestClient

from src import config, db, legacy_host, media_token
from src.api.routes import app

OLD = "ytdl.rafitolmg.dev"


@pytest.fixture(autouse=True)
def _fresh():
    legacy_host._last_note.clear()
    legacy_host._pending.clear()
    with db._write() as c:
        c.execute("DELETE FROM legacy_host_hits")
    yield


def _get(host: str, path: str = "/api/health", *, sid: str | None = None, ua: str = "test-agent"):
    client = TestClient(app, base_url=f"https://{host}", cookies={config.SESSION_COOKIE_NAME: sid} if sid else None)
    return client.get(path, headers={"user-agent": ua})


def _rows() -> list[dict]:
    return db.legacy_host_hits("1970-01-01")


def _set_client(sid: str) -> None:
    with db._write() as c:
        c.execute(
            "UPDATE sessions SET client_platform = 'desktop', client_variant = 'windows', client_version = '1.0.15' WHERE id = ?",
            (sid,),
        )


def test_the_new_domain_is_not_noted(new_session):
    sid, _ = new_session()
    assert _get("musa.rafitolmg.dev", sid=sid).status_code == 200
    assert _rows() == []


def test_a_signed_in_device_is_noted_with_its_app(new_session):
    sid, uid = new_session()
    _set_client(sid)
    assert _get(f"{OLD}:443", "/api/health", sid=sid).status_code == 200
    [row] = _rows()
    assert row["host"] == OLD
    assert row["username"] == uid
    assert row["client"] == "desktop windows 1.0.15"
    assert row["last_path"] == "/api/health"
    assert row["hits"] == 1
    assert sid not in json.dumps(row)


def test_requests_in_between_are_counted_on_the_next_note(new_session):
    sid, _ = new_session()
    for _ in range(3):
        _get(OLD, sid=sid)
    assert _rows()[0]["hits"] == 1
    legacy_host._last_note.clear()
    _get(OLD, "/api/auth/config", sid=sid)
    [row] = _rows()
    assert row["hits"] == 4
    assert row["last_path"] == "/api/auth/config"


def test_without_a_session_the_user_agent_tells_devices_apart():
    _get(OLD, "/api/app/sidestore.json", ua="SideStore/0.7.0")
    _get(OLD, "/app", ua="Mozilla/5.0 Firefox")
    rows = {r["user_agent"]: r for r in _rows()}
    assert set(rows) == {"SideStore/0.7.0", "Mozilla/5.0 Firefox"}
    assert rows["SideStore/0.7.0"]["username"] is None
    assert rows["SideStore/0.7.0"]["last_path"] == "/api/app/sidestore.json"


def test_a_made_up_cookie_counts_as_no_session():
    _get(OLD, sid="nobody-has-this", ua="curl/8")
    _get(OLD, sid="nor-this", ua="curl/8")
    [row] = _rows()
    assert row["username"] is None
    assert row["user_agent"] == "curl/8"


def test_a_media_token_tells_whose_it_is(new_session):
    sid, uid = new_session()
    token, _ = media_token.mint(uid, sid)
    _get(OLD, f"/api/health?mt={token}", ua="Android WebView")
    [row] = _rows()
    assert row["username"] == uid
    assert row["last_path"] == "/api/health"


def test_a_forged_media_token_is_no_one():
    _get(OLD, "/api/health?mt=eyJzaWQiOiJ4In0.forged", ua="Android WebView")
    [row] = _rows()
    assert row["username"] is None


def test_report_lists_what_came_lately(new_session, capsys):
    sid, uid = new_session()
    _get(OLD, sid=sid)
    with db._write() as c:
        c.execute("INSERT INTO legacy_host_hits VALUES ('old', ?, 'gone', NULL, 'x', '/', ?, ?, 1)",
                  (OLD, "2020-01-01T00:00:00+00:00", "2020-01-01T00:00:00+00:00"))
    assert legacy_host.main(["--days", "14", "--json"]) == 0
    data = json.loads(capsys.readouterr().out)
    assert data["hosts"] == [OLD]
    assert [d["username"] for d in data["devices"]] == [uid]
    assert "key" not in data["devices"][0]
    assert legacy_host.main(["--days", "14"]) == 0
    assert f"{OLD}: 1 device(s)" in capsys.readouterr().out
