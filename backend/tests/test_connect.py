"""MUSA Connect hub (/ws/connect, docs/CONNECT.md): several devices of one
account on real sockets through TestClient, with the timeouts shrunk."""
import asyncio
import json
import threading
import time
from contextlib import ExitStack

import anyio
import pytest
from fastapi import HTTPException
from fastapi.testclient import TestClient
from starlette.websockets import WebSocketDisconnect

from src import config, connect, db, media_token
from src.api import routes
from src.api.routes import app

QUIET = 0.15


@pytest.fixture(autouse=True)
def clean_hub():
    connect._reset_for_tests()
    yield
    connect._reset_for_tests()


@pytest.fixture
def account(new_session):
    sid, _uid = new_session()
    return sid


class Sock:
    """One socket. recv() gives up after a timeout instead of hanging the run."""

    def __init__(self, ws):
        self.ws = ws
        self.welcome = None
        self.device = None
        self.conn = None

    def send(self, **msg):
        self.ws.send_json(msg)

    def recv(self, timeout=2.0):
        rx = self.ws._send_rx

        async def get():
            with anyio.fail_after(timeout):
                return await rx.receive()

        message = self.ws.portal.call(get)
        if message["type"] == "websocket.close":
            raise WebSocketDisconnect(message.get("code", 1000))
        return json.loads(message["text"])

    def expect(self, kind, timeout=2.0):
        msg = self.recv(timeout)
        assert msg["type"] == kind, msg
        return msg

    def quiet(self, wait=QUIET):
        try:
            msg = self.recv(wait)
        except TimeoutError:
            return
        pytest.fail(f"unexpected {msg}")

    def close_code(self, timeout=2.0):
        with pytest.raises(WebSocketDisconnect) as exc:
            while True:
                self.recv(timeout)
        return exc.value.code

    def hello(self, device, conn, kind="web", name=None, caps=None):
        self.device, self.conn = device, conn
        msg = {"type": "hello", "proto": 1, "conn": conn,
               "device": {"id": device, "name": name or device, "kind": kind}}
        if caps is not None:
            msg["caps"] = caps
        self.ws.send_json(msg)
        self.welcome = self.expect("welcome")
        return self


class Hub:
    def __init__(self, client, stack, sid):
        self.client = client
        self.stack = stack
        self.sid = sid

    def socket(self, sid=None, query="", headers=None):
        """A socket for a `with` block, to close it in the middle of a test."""
        sid = self.sid if sid is None else sid
        h = dict(headers or {})
        if sid:
            h["cookie"] = f"{config.SESSION_COOKIE_NAME}={sid}"
        return self.client.websocket_connect("/ws/connect" + query, headers=h)

    def open(self, sid=None, query="", headers=None):
        return Sock(self.stack.enter_context(self.socket(sid, query, headers)))

    def join(self, device, conn=None, sid=None, **kw):
        return self.open(sid).hello(device, conn or f"{device}-conn", **kw)

    def devices(self, *names):
        """Join one device per name, in order, and take the `devices` each
        newcomer sends to those already there."""
        socks = []
        for name in names:
            sock = self.join(name)
            for earlier in socks:
                earlier.expect("devices")
            socks.append(sock)
        return socks


@pytest.fixture
def hub(account, monkeypatch):
    # The client runs the lifespan (all sockets must share its loop), whose
    # sweep of ytdl_* temp dirs would take the test database with it.
    monkeypatch.setattr(routes, "_reap_startup_tmpdirs", lambda: None)
    with TestClient(app) as client, ExitStack() as stack:
        yield Hub(client, stack, account)


def ids(msg):
    return [d["id"] for d in msg["devices"]]


def claim(sock, *others):
    sock.send(type="claim")
    msg = sock.expect("active")
    for other in others:
        assert other.expect("active") == msg
    assert (msg["device"], msg["conn"]) == (sock.device, sock.conn)
    return msg["epoch"]


def test_without_credentials_closes_4401(hub):
    assert hub.open(sid="").close_code() == 4401


def test_unknown_session_closes_4401(hub):
    assert hub.open(sid="nope").close_code() == 4401


def test_auth_service_down_asks_to_retry(hub, monkeypatch):
    def down(**_kw):
        raise HTTPException(status_code=503, detail="auth service unreachable")

    monkeypatch.setattr(routes, "media_user", down)
    assert hub.open().close_code() == connect.CLOSE_TRY_LATER


def test_origin_must_be_this_host_or_the_frontend(hub, monkeypatch):
    monkeypatch.setattr(config, "FRONTEND_ORIGIN", "http://localhost:5273")
    assert hub.open(headers={"origin": "https://evil.example"}).close_code() == 4403
    assert hub.open(headers={"origin": "null"}).close_code() == 4403
    hub.open(headers={"origin": "http://testserver"}).hello("same-host", "c1")
    hub.open(headers={"origin": "http://localhost:5273"}).hello("frontend", "c2")
    hub.open().hello("no-origin", "c3")  # desktop sends none


def test_media_token_is_not_origin_checked(hub, new_session):
    sid, uid = new_session()
    mt, _ = media_token.mint(uid, sid)
    sock = hub.open(sid="", query=f"?mt={mt}", headers={"origin": "capacitor://localhost"})
    assert sock.hello("phone", "c1", kind="ios").welcome["devices"][0]["id"] == "phone"
    bad = hub.open(sid="", query="?mt=forged.token")
    assert bad.close_code() == 4401


def test_session_gone_closes_4401_at_the_next_check(hub, new_session, monkeypatch):
    monkeypatch.setattr(connect, "REVALIDATE_EVERY", 0.1)
    gone_sid, _ = new_session()
    kept = hub.join("kept")
    doomed = hub.open(sid=gone_sid).hello("doomed", "c1")
    db.delete_session(gone_sid)
    assert doomed.close_code() == 4401
    time.sleep(0.3)  # several checks of the live session
    kept.send(type="ping", t=1)
    assert kept.expect("pong")["t"] == 1


def test_bypass_needs_no_credentials_and_has_no_session_to_check(hub, monkeypatch):
    monkeypatch.setattr(config, "DEV_AUTH_BYPASS", True)
    monkeypatch.setattr(connect, "REVALIDATE_EVERY", 0.05)
    sock = hub.open(sid="", headers={"origin": "http://127.0.0.1:18801"}).hello("dev", "c1")
    time.sleep(0.2)
    sock.send(type="ping", t=2)
    assert sock.expect("pong")["t"] == 2
    assert connect._users.keys() == {"dev-user"}


def test_accounts_do_not_see_each_other(hub, new_session):
    other, _ = new_session()
    a = hub.join("a")
    b = hub.join("b", sid=other)
    assert ids(b.welcome) == ["b"]
    a.quiet()
    b.send(type="cmd", id="k1", to="a", action="pause")
    assert b.expect("ack") == {"type": "ack", "id": "k1", "ok": False, "error": "offline"}


def test_welcome_and_pong_carry_server_time(hub):
    before = time.time() * 1000
    sock = hub.join("d1", caps={"volume": False})
    after = time.time() * 1000
    w = sock.welcome
    assert w["proto"] == 1 and before - 1 <= w["now"] <= after + 1
    assert w["devices"] == [{"id": "d1", "name": "d1", "kind": "web",
                             "caps": {"volume": False, "transfer": True}}]
    assert w["active"] == {"device": None, "conn": None, "epoch": 0}
    assert w["state"] is None
    sock.send(type="ping", t=12345.5)
    pong = sock.expect("pong")
    assert pong["t"] == 12345.5 and before <= pong["now"] <= time.time() * 1000 + 1


def test_first_message_must_be_hello(hub):
    sock = hub.open()
    sock.send(type="ping", t=1)
    assert sock.close_code() == 4400


def test_no_hello_in_time_closes_4400(hub, monkeypatch):
    monkeypatch.setattr(connect, "HELLO_TIMEOUT", 0.1)
    assert hub.open().close_code() == 4400


@pytest.mark.parametrize("frame", [
    "not json",
    "[1, 2]",
    '{"type": 3}',
    '{"type": "hello", "conn": "c1", "device": {"id": "d", "name": "d", "kind": "toaster"}}',
    '{"type": "hello", "conn": "", "device": {"id": "d", "name": "d", "kind": "web"}}',
    '{"type": "hello", "conn": "c1", "device": {"id": "d", "kind": "web"}}',
    "[" * 50000,
])
def test_bad_frames_close_4400(hub, frame):
    sock = hub.open()
    sock.ws.send_text(frame)
    assert sock.close_code() == 4400


def test_binary_frame_closes_4400(hub):
    sock = hub.join("d1")
    sock.ws.send_bytes(b'{"type": "ping"}')
    assert sock.close_code() == 4400


def test_malformed_known_message_closes_4400(hub):
    sock = hub.join("d1")
    sock.send(type="cmd", to="d1", action="play")  # no id: nothing to ack
    assert sock.close_code() == 4400


def test_unknown_types_and_fields_are_ignored(hub):
    sock = hub.join("d1")
    sock.send(type="from-the-future", x=1)
    sock.send(type="ping", t=1, extra={"a": 1})
    assert sock.expect("pong")["t"] == 1
    sock.send(type="hello", conn="other", device={"id": "x", "name": "x", "kind": "web"})
    sock.quiet()


def test_idle_socket_closes_4408_and_pings_keep_it(hub, monkeypatch):
    monkeypatch.setattr(connect, "IDLE_TIMEOUT", 0.3)
    alive = hub.join("alive")
    idle = hub.join("idle")
    alive.expect("devices")
    seen = []
    for _ in range(6):
        time.sleep(0.1)
        alive.send(type="ping", t=0)
        while (msg := alive.recv())["type"] != "pong":
            seen.append(msg)
    assert idle.close_code() == 4408
    assert [ids(m) for m in seen] == [["alive"]]


def test_frame_size_limits(hub):
    a, b = hub.devices("a", "b")
    claim(a, b)
    queue = [{"video_id": f"v{i:05d}", "title": "x" * 80} for i in range(800)]  # ~80 KiB
    b.send(type="cmd", id="k1", to="a", action="load", arg={"queue": queue, "start": 0})
    assert len(a.expect("cmd")["arg"]["queue"]) == 800

    b.send(type="cmd", id="k2", to="a", action="enqueue", arg={"track": {"title": "x" * 40000}})
    assert b.close_code() == 4400
    a.expect("devices")

    a.send(type="state", seq=1, track={"title": "y" * 40000})
    assert a.close_code() == 4400

    c = hub.join("c")
    c.ws.send_text(json.dumps({"type": "handoff", "xfer": "x", "snapshot": {"queue": "z" * (2 * 1024 * 1024)}}))
    assert c.close_code() == 4400


def test_size_counts_bytes_not_characters(hub):
    a, b = hub.devices("a", "b")
    claim(a, b)
    a.send(type="state", seq=1, track={"title": "ñ" * 12000})  # 12k characters, 24 KiB
    assert b.expect("state")["track"]["title"] == "ñ" * 12000
    a.send(type="state", seq=2, track={"title": "€" * 12000})  # 36 KiB
    assert a.close_code() == 4400


def test_devices_join_change_and_leave_in_order(hub):
    a, b = hub.devices("a", "b")
    with hub.socket() as raw:
        c = Sock(raw).hello("c", "c1", kind="desktop")
        assert ids(c.welcome) == ["a", "b", "c"]
        assert ids(a.expect("devices")) == ["a", "b", "c"]
        assert ids(b.expect("devices")) == ["a", "b", "c"]
    assert ids(a.expect("devices")) == ["a", "b"]
    assert ids(b.expect("devices")) == ["a", "b"]

    # A second tab of a known device changes nothing for the others...
    a2 = hub.join("a", conn="a-tab2")
    assert ids(a2.welcome) == ["a", "b"]
    b.quiet()
    a.quiet()
    # ...unless it brings a new name: the newest one wins.
    a3 = hub.join("a", conn="a-tab3", name="Firefox · Linux")
    for sock in (a, a2, b):
        msg = sock.expect("devices")
        assert msg["devices"][0] == {"id": "a", "name": "Firefox · Linux", "kind": "web",
                                     "caps": {"volume": True, "transfer": True}}
    a3.quiet()


def test_claim_bumps_the_epoch_and_release_clears(hub):
    a, b = hub.devices("a", "b")
    assert claim(a, b) == 1
    assert claim(b, a) == 2  # the last device touched wins
    a.send(type="release")   # not the active one: ignored
    a.quiet()
    b.quiet()
    b.send(type="release")
    for sock in (a, b):
        assert sock.expect("active") == {"type": "active", "device": None, "conn": None, "epoch": 3}


def test_state_comes_from_the_primary_only_and_is_kept(hub):
    a, b = hub.devices("a", "b")
    a2 = hub.join("a", conn="a-tab2")
    claim(a, b, a2)

    a.send(type="state", seq=1, playing=True, position=10.5, at=1, extra="kept")
    for sock in (b, a2):
        st = sock.expect("state")
        assert st["device"] == "a" and st["conn"] == "a-conn" and st["extra"] == "kept"
    first_seq = st["seq"]
    a.quiet()  # not echoed back

    b.send(type="state", seq=99, playing=False)   # not the active device
    a2.send(type="state", seq=99, playing=False)  # the active device, but not the tab that plays
    a.send(type="state", seq=1, playing=False)    # not above its last seq
    a.send(type="state", playing=False)           # no seq
    b.quiet()

    a.send(type="state", seq=2, playing=False, position=11.0, at=2)
    st = b.expect("state")
    assert st["seq"] > first_seq and st["playing"] is False
    assert a2.expect("state") == st

    late = hub.join("late")
    for sock in (a, b, a2):
        sock.expect("devices")
    assert late.welcome["state"] == st
    assert late.welcome["active"] == {"device": "a", "conn": "a-conn", "epoch": 1}

    claim(b, a, a2, late)
    assert hub.join("later").welcome["state"] is None  # it was a's


def test_cmd_goes_to_the_primary_and_the_ack_comes_back(hub):
    a, b = hub.devices("a", "b")
    a2 = hub.join("a", conn="a-tab2")  # most recent, but not the tab that plays
    claim(a, b, a2)

    b.send(type="cmd", id="k1", to="a", action="seek", arg={"position": 120})
    assert a.expect("cmd") == {"type": "cmd", "id": "k1", "from": "b", "action": "seek",
                               "arg": {"position": 120}}
    a2.quiet()
    a.send(type="ack", id="k1", ok=True)
    assert b.expect("ack") == {"type": "ack", "id": "k1", "ok": True}

    b.send(type="cmd", id="k2", to="a", action="next")
    assert a.expect("cmd")["arg"] is None
    a.send(type="ack", id="k2", ok=False, error="nothing_loaded")
    assert b.expect("ack") == {"type": "ack", "id": "k2", "ok": False, "error": "nothing_loaded"}


def test_cmd_to_an_inactive_device_goes_to_its_latest_connection(hub):
    a, b = hub.devices("a", "b")
    b2 = hub.join("b", conn="b-tab2")
    a.send(type="cmd", id="k1", to="b", action="load", arg={"queue": [], "start": 0})
    assert b2.expect("cmd")["action"] == "load"
    b.quiet()
    b.send(type="ack", id="k1", ok=True)  # not the one asked
    a.quiet()
    b2.send(type="ack", id="k1", ok=True)
    assert a.expect("ack")["ok"] is True


def test_cmd_offline_timeout_and_target_leaving(hub, monkeypatch):
    monkeypatch.setattr(connect, "ACK_TIMEOUT", 0.2)
    a, b, c = hub.devices("a", "b", "c")

    a.send(type="cmd", id="k1", to="nobody", action="play")
    assert a.expect("ack") == {"type": "ack", "id": "k1", "ok": False, "error": "offline"}

    a.send(type="cmd", id="k2", to="b", action="play")
    b.expect("cmd")
    assert a.expect("ack", timeout=1) == {"type": "ack", "id": "k2", "ok": False, "error": "timeout"}
    b.send(type="ack", id="k2", ok=True)  # too late
    a.quiet()

    a.send(type="cmd", id="k3", to="c", action="play")
    c.expect("cmd")
    c.ws.close()
    assert a.expect("ack") == {"type": "ack", "id": "k3", "ok": False, "error": "offline"}
    assert ids(a.expect("devices")) == ["a", "b"]

    a.send(type="cmd", id="k4", action="play")
    assert a.expect("ack")["error"] == "bad_arg"


def test_same_conn_on_a_new_socket_replaces_the_old_one(hub):
    a, b = hub.devices("a", "b")
    epoch = claim(a, b)
    a.send(type="state", seq=5, playing=True)
    before = b.expect("state")

    again = hub.join("a", conn="a-conn")
    assert a.close_code() == 4409
    assert again.welcome["active"] == {"device": "a", "conn": "a-conn", "epoch": epoch}
    b.quiet()  # same device, same role: nothing changed for the others

    # A reloaded tab counts from 1 again; receivers still see seq go up.
    again.send(type="state", seq=1, playing=False)
    st = b.expect("state")
    assert st["playing"] is False and st["conn"] == "a-conn"
    assert st["seq"] > before["seq"]
    b.send(type="cmd", id="k1", to="a", action="play")
    again.expect("cmd")


def test_primary_back_within_the_grace_keeps_its_role(hub, monkeypatch):
    monkeypatch.setattr(connect, "GRACE", 0.5)
    b = hub.join("b")
    with hub.socket() as raw:
        a = Sock(raw).hello("a", "a-conn")
        b.expect("devices")
        epoch = claim(a, b)
        a.send(type="state", seq=3, playing=True)
        st = b.expect("state")
    b.quiet()  # still listed, still active
    b.send(type="cmd", id="k1", to="a", action="pause")
    assert b.expect("ack")["error"] == "offline"

    a = hub.join("a", conn="a-conn")
    assert a.welcome["active"] == {"device": "a", "conn": "a-conn", "epoch": epoch}
    assert a.welcome["state"] == st
    assert ids(a.welcome) == ["b", "a"]
    time.sleep(0.6)  # past where the grace would have ended
    b.quiet()
    a.send(type="state", seq=1, playing=True)
    assert b.expect("state")["conn"] == "a-conn"


def test_primary_gone_past_the_grace_frees_the_active_role(hub, monkeypatch):
    monkeypatch.setattr(connect, "GRACE", 0.2)
    b = hub.join("b")
    with hub.socket() as raw:
        a = Sock(raw).hello("a", "a-conn")
        b.expect("devices")
        epoch = claim(a, b)
        a.send(type="state", seq=1, playing=True)
        b.expect("state")
        a2 = hub.join("a", conn="a-tab2")
    assert b.expect("active", timeout=1) == {"type": "active", "device": None, "conn": None,
                                              "epoch": epoch + 1}
    assert a2.expect("active")["device"] is None
    # a2 is another tab of a, not its primary coming back: a stays listed
    # but nothing is active.
    b.quiet()
    late = hub.join("late", conn="late-conn")
    assert late.welcome["state"] is None
    assert ids(late.welcome) == ["b", "a", "late"]


def test_device_held_by_the_grace_leaves_when_another_claims(hub, monkeypatch):
    monkeypatch.setattr(connect, "GRACE", 5)
    b = hub.join("b")
    with hub.socket() as raw:
        a = Sock(raw).hello("a", "a-conn")
        b.expect("devices")
        claim(a, b)
    b.quiet()
    b.send(type="claim")
    assert b.expect("active")["device"] == "b"
    assert ids(b.expect("devices")) == ["b"]


def test_grace_expires_with_the_device_unlisted(hub, monkeypatch):
    monkeypatch.setattr(connect, "GRACE", 0.2)
    b = hub.join("b")
    with hub.socket() as raw:
        a = Sock(raw).hello("a", "a-conn")
        b.expect("devices")
        claim(a, b)
    assert b.expect("active", timeout=1)["device"] is None
    assert ids(b.expect("devices")) == ["b"]


SNAPSHOT = {
    "queue": [{"video_id": "v1"}, {"video_id": "v2"}], "order": [0, 1], "pos": 1,
    "position": 83.25, "at": 1797600001234, "playing": True,
    "shuffle": False, "repeat": "off", "label": "Mix", "listen": None,
}


def playing(hub, *names):
    socks = hub.devices(*names)
    claim(socks[0], *socks[1:])
    return socks


def test_transfer_runs_handoff_prepare_ready_switch(hub):
    src, dst, ctl = playing(hub, "src", "dst", "ctl")

    ctl.send(type="transfer", id="x1", to="dst", play=None)
    assert src.expect("handoff_req") == {"type": "handoff_req", "xfer": "x1"}
    src.send(type="handoff", xfer="x1", snapshot=SNAPSHOT)
    prep = dst.expect("prepare")
    assert prep == {"type": "prepare", "xfer": "x1", "from": "src", "snapshot": SNAPSHOT, "play": True}

    before = time.time() * 1000
    dst.send(type="ready", xfer="x1")
    sw = src.expect("switch")
    assert dst.expect("switch") == sw
    assert sw["xfer"] == "x1" and sw["epoch"] == 2
    assert before + 200 <= sw["at"] <= time.time() * 1000 + 300
    active = {"type": "active", "device": "dst", "conn": "dst-conn", "epoch": 2}
    for sock in (src, dst, ctl):
        assert sock.expect("active") == active
    assert ctl.expect("ack") == {"type": "ack", "id": "x1", "ok": True}

    dst.send(type="state", seq=1, playing=True)
    assert ctl.expect("state")["device"] == "dst"
    src.send(type="state", seq=9, playing=False)  # no longer the primary
    ctl.quiet()


def test_transfer_play_here_and_the_play_flag(hub):
    src, dst = playing(hub, "src", "dst")
    dst.send(type="transfer", id="x1", to="dst", play=False)
    src.expect("handoff_req")
    src.send(type="handoff", xfer="x1", snapshot=SNAPSHOT)
    assert dst.expect("prepare")["play"] is False
    dst.send(type="ready", xfer="x1")
    dst.expect("switch")
    dst.expect("active")
    assert dst.expect("ack")["ok"] is True


def test_transfer_checks(hub):
    a, b = hub.devices("a", "b")
    no_xfer = hub.join("no-xfer", caps={"transfer": False})
    a.expect("devices")
    b.expect("devices")

    def answer(**msg):
        b.send(type="transfer", **msg)
        return b.expect("ack")

    assert answer(id="x1", to="a")["error"] == "nothing_playing"
    claim(a, b, no_xfer)
    assert answer(id="x2", to="a") == {"type": "ack", "id": "x2", "ok": True}
    a.quiet()  # already there: nothing to do
    assert answer(id="x3", to="nobody")["error"] == "offline"
    assert answer(id="x4", to="no-xfer")["error"] == "unsupported"
    assert answer(id="x5", to="b", play="yes")["error"] == "bad_arg"

    b.send(type="transfer", id="x6", to="b")
    a.expect("handoff_req")
    assert answer(id="x7", to="b")["error"] == "busy"


def test_transfer_without_a_handoff_times_out(hub, monkeypatch):
    monkeypatch.setattr(connect, "HANDOFF_TIMEOUT", 0.2)
    src, dst = playing(hub, "src", "dst")
    dst.send(type="transfer", id="x1", to="dst")
    src.expect("handoff_req")
    assert dst.expect("ack", timeout=1) == {"type": "ack", "id": "x1", "ok": False, "error": "timeout"}
    src.send(type="handoff", xfer="x1", snapshot=SNAPSHOT)  # too late
    dst.quiet()


def test_transfer_without_ready_aborts_the_target(hub, monkeypatch):
    monkeypatch.setattr(connect, "READY_TIMEOUT", 0.2)
    src, dst, ctl = playing(hub, "src", "dst", "ctl")
    ctl.send(type="transfer", id="x1", to="dst")
    src.expect("handoff_req")
    src.send(type="handoff", xfer="x1", snapshot=SNAPSHOT)
    dst.expect("prepare")
    assert dst.expect("abort", timeout=1) == {"type": "abort", "xfer": "x1"}
    assert ctl.expect("ack")["error"] == "timeout"
    dst.send(type="ready", xfer="x1")  # too late
    src.quiet()
    ctl.quiet()
    ctl.send(type="transfer", id="x2", to="dst")  # no longer busy
    src.expect("handoff_req")


def test_target_that_cannot_prepare_fails_the_transfer(hub):
    src, dst, ctl = playing(hub, "src", "dst", "ctl")
    ctl.send(type="transfer", id="x1", to="dst")
    src.expect("handoff_req")
    src.send(type="handoff", xfer="x1", snapshot={"queue": []})
    dst.expect("prepare")
    dst.send(type="ready", xfer="x1", ok=False, error="bad_arg")
    assert ctl.expect("ack") == {"type": "ack", "id": "x1", "ok": False, "error": "bad_arg"}
    src.quiet()


def test_commands_to_either_end_are_busy_during_a_transfer(hub):
    src, _dst, ctl, other = playing(hub, "src", "dst", "ctl", "other")
    ctl.send(type="transfer", id="x1", to="dst")
    src.expect("handoff_req")
    for to in ("src", "dst"):
        ctl.send(type="cmd", id=f"k-{to}", to=to, action="pause")
        assert ctl.expect("ack") == {"type": "ack", "id": f"k-{to}", "ok": False, "error": "busy"}
    ctl.send(type="cmd", id="k-other", to="other", action="pause")
    assert other.expect("cmd")["id"] == "k-other"


def test_claim_from_another_device_cancels_the_transfer(hub):
    src, dst, ctl, other = playing(hub, "src", "dst", "ctl", "other")
    ctl.send(type="transfer", id="x1", to="dst")
    src.expect("handoff_req")
    src.send(type="handoff", xfer="x1", snapshot=SNAPSHOT)
    dst.expect("prepare")

    other.send(type="claim")
    assert dst.expect("abort") == {"type": "abort", "xfer": "x1"}
    assert ctl.expect("ack") == {"type": "ack", "id": "x1", "ok": False, "error": "cancelled"}
    for sock in (src, dst, ctl, other):
        assert sock.expect("active")["device"] == "other"
    dst.send(type="ready", xfer="x1")
    src.quiet()


def test_claim_from_the_source_does_not_cancel(hub):
    src, dst = playing(hub, "src", "dst")
    src2 = hub.join("src", conn="src-tab2")
    dst.send(type="transfer", id="x1", to="dst")
    src.expect("handoff_req")
    src.send(type="handoff", xfer="x1", snapshot=SNAPSHOT)
    dst.expect("prepare")
    src2.send(type="claim")
    for sock in (src, dst, src2):
        assert sock.expect("active")["conn"] == "src-tab2"
    dst.send(type="ready", xfer="x1")
    dst.expect("switch")
    assert dst.expect("active")["device"] == "dst"
    assert dst.expect("ack")["ok"] is True


def test_source_gone_after_its_handoff_still_completes(hub):
    dst, ctl = hub.devices("dst", "ctl")
    with hub.socket() as raw:
        src = Sock(raw).hello("src", "src-conn")
        dst.expect("devices")
        ctl.expect("devices")
        claim(src, dst, ctl)
        ctl.send(type="transfer", id="x1", to="dst")
        src.expect("handoff_req")
        src.send(type="handoff", xfer="x1", snapshot=SNAPSHOT)
        dst.expect("prepare")
    ctl.quiet()  # in its grace: still listed
    dst.send(type="ready", xfer="x1")
    dst.expect("switch")
    assert ctl.expect("active") == {"type": "active", "device": "dst", "conn": "dst-conn", "epoch": 2}
    assert ids(ctl.expect("devices")) == ["dst", "ctl"]
    assert ctl.expect("ack")["ok"] is True


def test_source_gone_before_its_handoff_fails_offline(hub):
    dst, ctl = hub.devices("dst", "ctl")
    with hub.socket() as raw:
        src = Sock(raw).hello("src", "src-conn")
        dst.expect("devices")
        ctl.expect("devices")
        claim(src, dst, ctl)
        ctl.send(type="transfer", id="x1", to="dst")
        src.expect("handoff_req")
    assert ctl.expect("ack") == {"type": "ack", "id": "x1", "ok": False, "error": "offline"}
    # And from the grace it can't be asked either.
    ctl.send(type="transfer", id="x2", to="dst")
    assert ctl.expect("ack")["error"] == "offline"
    dst.quiet()


def test_target_gone_before_ready_fails_offline(hub):
    src, ctl = playing(hub, "src", "ctl")
    with hub.socket() as raw:
        dst = Sock(raw).hello("dst", "dst-conn")
        src.expect("devices")
        ctl.expect("devices")
        ctl.send(type="transfer", id="x1", to="dst")
        src.expect("handoff_req")
        src.send(type="handoff", xfer="x1", snapshot=SNAPSHOT)
        dst.expect("prepare")
    assert ctl.expect("ack") == {"type": "ack", "id": "x1", "ok": False, "error": "offline"}
    assert ids(ctl.expect("devices")) == ["src", "ctl"]
    assert ids(src.expect("devices")) == ["src", "ctl"]
    src.quiet()


def test_target_gone_while_waiting_for_the_handoff_fails_offline(hub):
    src, ctl = playing(hub, "src", "ctl")
    with hub.socket() as raw:
        Sock(raw).hello("dst", "dst-conn")
        src.expect("devices")
        ctl.expect("devices")
        ctl.send(type="transfer", id="x1", to="dst")
        src.expect("handoff_req")
    assert ctl.expect("ack") == {"type": "ack", "id": "x1", "ok": False, "error": "offline"}


def test_reset_closes_every_socket_and_forgets_the_hub(hub):
    a, b = hub.devices("a", "b")
    claim(a, b)
    pre_hello = hub.open()
    # From another thread, as the e2e reset does.
    t = threading.Thread(target=connect._reset_for_tests)
    t.start()
    t.join(5)
    for sock in (a, b, pre_hello):
        assert sock.close_code() == connect.CLOSE_RESET
    fresh = hub.join("fresh")
    assert ids(fresh.welcome) == ["fresh"]
    assert fresh.welcome["active"] == {"device": None, "conn": None, "epoch": 0}


def test_active_device_stays_listed_through_its_grace_when_its_other_tab_goes(hub, monkeypatch):
    monkeypatch.setattr(connect, "GRACE", 0.4)
    b = hub.join("b")
    with hub.socket() as raw2:
        with hub.socket() as raw:
            a = Sock(raw).hello("a", "a-conn")
            b.expect("devices")
            tab2 = Sock(raw2).hello("a", "a-tab2")
            claim(a, b, tab2)
    b.quiet()  # the active device is not unlisted while its grace lasts
    assert b.expect("active", timeout=1)["device"] is None
    assert ids(b.expect("devices")) == ["b"]


def test_a_socket_that_stops_reading_leaves_the_hub(hub, monkeypatch):
    monkeypatch.setattr(connect, "GRACE", 5)
    a, b = hub.devices("a", "b")
    claim(a, b)
    user = next(iter(connect._users.values()))
    stalled = user.conns["a-conn"]

    async def never_drains(text):
        await asyncio.Event().wait()

    def flood():
        stalled.ws.send_text = never_drains
        for _ in range(connect.OUTBOX_MAX + 2):
            stalled.send('{"type":"noise"}')

    b.ws.portal.call(flood)
    # Out of the hub at once, not when TCP gives up: as the primary, it is in
    # its grace, so commands to it answer offline instead of timing out.
    b.send(type="cmd", id="k1", to="a", action="pause")
    assert b.expect("ack", timeout=1)["error"] == "offline"
    assert "a-conn" not in user.conns and user.active_device == "a"


def test_play_here_prepares_in_the_tab_that_asked(hub):
    src, dst = playing(hub, "src", "dst")
    newer = hub.join("dst", conn="dst-tab2")  # connected last
    dst.send(type="transfer", id="x1", to="dst", play=True)
    src.expect("handoff_req")
    src.send(type="handoff", xfer="x1", snapshot=SNAPSHOT)
    assert dst.expect("prepare")["xfer"] == "x1"
    newer.quiet()
    dst.send(type="ready", xfer="x1")
    dst.expect("switch")
    assert dst.expect("active")["conn"] == "dst-conn"
