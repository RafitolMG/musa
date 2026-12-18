"""MUSA Connect: the hub behind /ws/connect, where each device of an account
says what it plays and takes commands from the others. The protocol is
docs/CONNECT.md.

Everything here lives on the event loop (sockets, timers and the state of each
account), so nothing needs a lock. Nothing is written to the database.
"""
from __future__ import annotations

import asyncio
import json
import logging
import time
from collections.abc import Awaitable, Callable
from urllib.parse import urlsplit

from starlette.websockets import WebSocket

log = logging.getLogger(__name__)

PROTO = 1

# Seconds, read when each timer is set, so tests can shrink them.
HELLO_TIMEOUT = 10.0
IDLE_TIMEOUT = 50.0
GRACE = 10.0
ACK_TIMEOUT = 5.0
HANDOFF_TIMEOUT = 3.0
READY_TIMEOUT = 8.0
REVALIDATE_EVERY = 300.0
SWITCH_LEAD_MS = 250

FRAME_MAX = 32 * 1024
SNAPSHOT_MAX = 2 * 1024 * 1024
# Messages queued for a socket that isn't reading them. Nothing legitimate
# comes near: state is sent on change only.
OUTBOX_MAX = 1000

CLOSE_TRY_LATER = 1013
CLOSE_BAD = 4400
CLOSE_UNAUTHORIZED = 4401
CLOSE_ORIGIN = 4403
CLOSE_IDLE = 4408
CLOSE_REPLACED = 4409
CLOSE_RESET = 1012

KINDS = frozenset({"web", "android", "ios", "desktop"})
_ID_MAX = 64
_NAME_MAX = 64
_ERROR_MAX = 32

_users: dict[str, _User] = {}
_live: set[_Conn] = set()
_loop: asyncio.AbstractEventLoop | None = None


class _Bad(Exception):
    """A frame that breaks the protocol: the socket is closed with 4400."""


def _now_ms() -> int:
    return time.time_ns() // 1_000_000


def _dumps(msg: dict) -> str:
    return json.dumps(msg, separators=(",", ":"), ensure_ascii=False)


def _is_id(value: object) -> bool:
    return isinstance(value, str) and 0 < len(value) <= _ID_MAX


def _error(value: object, default: str) -> str:
    return value if isinstance(value, str) and 0 < len(value) <= _ERROR_MAX else default


def _nack(msg_id: str, error: str) -> dict:
    return {"type": "ack", "id": msg_id, "ok": False, "error": error}


def origin_allowed(origin: str | None, host: str | None, frontend_origin: str) -> bool:
    """Whether a cookie-authenticated socket may come from `origin`: the page
    must be served by this host, or be the configured frontend."""
    if origin is None:
        return True
    origin = origin.rstrip("/").lower()
    if frontend_origin and origin == frontend_origin.lower():
        return True
    netloc = urlsplit(origin).netloc
    return bool(netloc) and netloc == (host or "").lower()


class _Conn:
    __slots__ = (
        "ws", "user_id", "user", "id", "device_id", "outbox", "writer",
        "watchdog", "revalidator", "last_rx", "seq", "closed",
    )

    def __init__(self, ws: WebSocket, user_id: str) -> None:
        self.ws = ws
        self.user_id = user_id
        self.user: _User | None = None
        self.id: str | None = None
        self.device_id: str | None = None
        self.outbox: asyncio.Queue[str | int] = asyncio.Queue()
        self.writer: asyncio.Task | None = None
        self.watchdog: asyncio.TimerHandle | None = None
        self.revalidator: asyncio.Task | None = None
        self.last_rx = 0.0
        self.seq: int | None = None
        self.closed = False

    def send(self, text: str) -> None:
        if self.closed:
            return
        if self.outbox.qsize() >= OUTBOX_MAX:
            # A client that stopped reading: its writer is stuck on the socket,
            # so not even the close frame goes out, and its reader may wait
            # until TCP gives up. It leaves the hub now, though not from here:
            # a broadcast may be walking the dict it is in.
            self.close(CLOSE_IDLE)
            if self.writer is not None:
                self.writer.cancel()
            if _loop is not None:
                _loop.call_soon(_kick, self, CLOSE_IDLE)
            return
        self.outbox.put_nowait(text)

    def stop(self) -> None:
        self.closed = True
        if self.watchdog is not None:
            self.watchdog.cancel()
        if self.revalidator is not None:
            self.revalidator.cancel()

    def close(self, code: int) -> None:
        if self.closed:
            return
        self.stop()
        while not self.outbox.empty():
            self.outbox.get_nowait()
        self.outbox.put_nowait(code)


async def _write(conn: _Conn) -> None:
    # The only task that sends on the socket, so frames go out in order and a
    # slow client never holds up the hub.
    ws = conn.ws
    try:
        while True:
            item = await conn.outbox.get()
            if type(item) is int:
                await ws.close(item)
                return
            await ws.send_text(item)
    except Exception:
        pass  # the socket is gone; its reader sees the disconnect


def _kick(conn: _Conn, code: int) -> None:
    conn.close(code)
    if conn.user is not None:
        conn.user.drop(conn)


def _watch(conn: _Conn) -> None:
    idle = _loop.time() - conn.last_rx
    if idle >= IDLE_TIMEOUT:
        _kick(conn, CLOSE_IDLE)
    else:
        conn.watchdog = _loop.call_later(IDLE_TIMEOUT - idle, _watch, conn)


async def _revalidate(conn: _Conn, still_valid: Callable[[], Awaitable[bool]]) -> None:
    while True:
        await asyncio.sleep(REVALIDATE_EVERY)
        try:
            ok = await still_valid()
        except Exception:
            log.warning("connect: session check failed for user=%s", conn.user_id, exc_info=True)
            continue
        if not ok:
            _kick(conn, CLOSE_UNAUTHORIZED)
            return


class _Device:
    __slots__ = ("id", "name", "kind", "caps", "conns")

    def __init__(self, device_id: str, name: str, kind: str, caps: dict) -> None:
        self.id = device_id
        self.name = name
        self.kind = kind
        self.caps = caps
        # In order of hello: the last one is the most recent connection.
        self.conns: dict[str, _Conn] = {}

    def public(self) -> dict:
        return {"id": self.id, "name": self.name, "kind": self.kind, "caps": self.caps}

    def latest(self) -> _Conn | None:
        return next(reversed(self.conns.values()), None)


class _Pending:
    __slots__ = ("sender", "target", "timer")

    def __init__(self, sender: str, target: str, timer: asyncio.TimerHandle) -> None:
        self.sender = sender
        self.target = target
        self.timer = timer


class _Transfer:
    __slots__ = (
        "id", "requester", "source_device", "source_conn", "target_device",
        "target_conn", "play", "timer", "here",
    )

    def __init__(self, xfer_id: str, requester: str, source_device: str, source_conn: str,
                 target_device: str, play: bool | None) -> None:
        self.id = xfer_id
        self.requester = requester
        self.source_device = source_device
        self.source_conn = source_conn
        self.target_device = target_device
        # Set when `prepare` goes out: None means the source's handoff is
        # still awaited.
        self.target_conn: str | None = None
        self.play = play
        self.timer: asyncio.TimerHandle | None = None
        # Asked from the target device itself ("play here"): the tab that asked
        # is where it should play, not whichever tab of it connected last.
        self.here: str | None = None


class _User:
    """One account: its devices, the active one and what is in flight.

    Connections are referred to by their conn id, not the socket, so a conn
    that comes back on a new socket (a 4409 takeover) keeps its commands and
    its part in a transfer."""

    def __init__(self, user_id: str) -> None:
        self.id = user_id
        # Listed devices in order of arrival. The active device stays listed
        # through its primary's grace even with no socket open.
        self.devices: dict[str, _Device] = {}
        self.conns: dict[str, _Conn] = {}
        self.active_device: str | None = None
        self.active_conn: str | None = None
        self.epoch = 0
        self.state: dict | None = None
        # Stamped on every relayed state: a reloaded tab keeps its conn id but
        # starts counting again, and receivers would drop it until it caught up.
        self.seq = 0
        self.grace: asyncio.TimerHandle | None = None
        self.pending: dict[str, _Pending] = {}
        self.xfer: _Transfer | None = None

    def _active(self) -> dict:
        return {"device": self.active_device, "conn": self.active_conn, "epoch": self.epoch}

    def _devices_msg(self) -> dict:
        return {
            "type": "devices",
            "devices": [d.public() for d in self.devices.values()],
            "active": self._active(),
        }

    def broadcast(self, msg: dict, skip: _Conn | None = None) -> None:
        text = _dumps(msg)
        for conn in self.conns.values():
            if conn is not skip:
                conn.send(text)

    def send_to(self, conn_id: str | None, msg: dict) -> None:
        conn = self.conns.get(conn_id) if conn_id is not None else None
        if conn is not None:
            conn.send(_dumps(msg))

    def _is_primary(self, conn: _Conn) -> bool:
        return self.active_conn == conn.id and self.active_device == conn.device_id

    def _primary(self) -> _Conn | None:
        """The active device's primary socket; None while it is in its grace."""
        conn = self.conns.get(self.active_conn) if self.active_conn is not None else None
        return conn if conn is not None and conn.device_id == self.active_device else None

    def _take(self, device_id: str | None, conn_id: str | None) -> bool:
        """Make (device, conn) the active one, or nobody, and bump the epoch.
        True when the device held through a grace left the list with it."""
        unlisted = False
        if self.grace is not None:
            self.grace.cancel()
            self.grace = None
            held = self.devices.get(self.active_device)
            if held is not None and not held.conns and held.id != device_id:
                del self.devices[held.id]
                unlisted = True
        if (device_id, conn_id) != (self.active_device, self.active_conn):
            self.state = None
        self.active_device, self.active_conn = device_id, conn_id
        self.epoch += 1
        return unlisted

    def _announce(self, unlisted: bool) -> None:
        self.broadcast({"type": "active", **self._active()})
        if unlisted:
            self.broadcast(self._devices_msg())

    def join(self, conn: _Conn, name: str, kind: str, caps: dict) -> None:
        old = self.conns.get(conn.id)
        if old is not None:
            old.close(CLOSE_REPLACED)
            if old.device_id == conn.device_id:
                # The same tab or app on a new socket, before the old one was
                # seen to die: the new one takes its place and its role.
                del self.devices[old.device_id].conns[old.id]
                del self.conns[old.id]
                old.user = None
            else:
                self.drop(old)

        dev = self.devices.get(conn.device_id)
        changed = dev is None
        if dev is None:
            dev = self.devices[conn.device_id] = _Device(conn.device_id, name, kind, caps)
        elif (dev.name, dev.kind, dev.caps) != (name, kind, caps):
            dev.name, dev.kind, dev.caps = name, kind, caps
            changed = True
        dev.conns[conn.id] = conn
        self.conns[conn.id] = conn
        conn.user = self

        if self.grace is not None and self._is_primary(conn):
            self.grace.cancel()
            self.grace = None

        conn.send(_dumps({
            "type": "welcome",
            "proto": PROTO,
            "now": _now_ms(),
            "devices": [d.public() for d in self.devices.values()],
            "active": self._active(),
            "state": self.state,
        }))
        if changed:
            self.broadcast(self._devices_msg(), skip=conn)

    def drop(self, conn: _Conn) -> None:
        if self.conns.get(conn.id) is not conn:
            return
        del self.conns[conn.id]
        dev = self.devices[conn.device_id]
        del dev.conns[conn.id]

        for cmd_id, p in list(self.pending.items()):
            if p.sender == conn.id:
                p.timer.cancel()
                del self.pending[cmd_id]
            elif p.target == conn.id:
                p.timer.cancel()
                del self.pending[cmd_id]
                self.send_to(p.sender, _nack(cmd_id, "offline"))

        x = self.xfer
        if x is not None:
            if x.target_conn is None:
                if conn.id == x.source_conn or (dev.id == x.target_device and not dev.conns):
                    self.end_xfer("offline")
            elif conn.id == x.target_conn:
                self.end_xfer("offline")

        if self._is_primary(conn):
            self.grace = _loop.call_later(GRACE, self.grace_over)
        elif not dev.conns and not (self.grace is not None and dev.id == self.active_device):
            # The active device in its grace stays listed until the grace ends.
            del self.devices[dev.id]
            self.broadcast(self._devices_msg())

    def grace_over(self) -> None:
        self._announce(self._take(None, None))

    def on_claim(self, conn: _Conn, data: dict) -> None:
        x = self.xfer
        if x is not None and conn.device_id not in (x.source_device, x.target_device):
            if x.target_conn is not None:
                self.send_to(x.target_conn, {"type": "abort", "xfer": x.id})
            self.end_xfer("cancelled")
        self._announce(self._take(conn.device_id, conn.id))

    def on_release(self, conn: _Conn, data: dict) -> None:
        if self._is_primary(conn):
            self._announce(self._take(None, None))

    def on_state(self, conn: _Conn, data: dict) -> None:
        if not self._is_primary(conn):
            return
        seq = data.get("seq")
        if type(seq) is not int or (conn.seq is not None and seq <= conn.seq):
            return
        conn.seq = seq
        self.seq += 1
        data["seq"] = self.seq
        data["device"] = conn.device_id
        data["conn"] = conn.id
        self.state = data
        self.broadcast(data, skip=conn)

    def on_cmd(self, conn: _Conn, data: dict) -> None:
        cmd_id, to, action = data.get("id"), data.get("to"), data.get("action")
        if not _is_id(cmd_id):
            raise _Bad
        if cmd_id in self.pending:
            return  # a resend: the first one's ack answers both
        if not isinstance(to, str) or not isinstance(action, str):
            conn.send(_dumps(_nack(cmd_id, "bad_arg")))
            return
        if to == self.active_device:
            target = self._primary()
        else:
            dev = self.devices.get(to)
            target = dev.latest() if dev is not None else None
        if target is None:
            conn.send(_dumps(_nack(cmd_id, "offline")))
            return
        x = self.xfer
        if x is not None and to in (x.source_device, x.target_device):
            conn.send(_dumps(_nack(cmd_id, "busy")))
            return
        target.send(_dumps({
            "type": "cmd", "id": cmd_id, "from": conn.device_id,
            "action": action, "arg": data.get("arg"),
        }))
        timer = _loop.call_later(ACK_TIMEOUT, self.cmd_timeout, cmd_id)
        self.pending[cmd_id] = _Pending(conn.id, target.id, timer)

    def cmd_timeout(self, cmd_id: str) -> None:
        p = self.pending.pop(cmd_id, None)
        if p is not None:
            self.send_to(p.sender, _nack(cmd_id, "timeout"))

    def on_ack(self, conn: _Conn, data: dict) -> None:
        cmd_id = data.get("id")
        p = self.pending.get(cmd_id) if isinstance(cmd_id, str) else None
        if p is None or p.target != conn.id:
            return  # late (already timed out) or not the one asked
        p.timer.cancel()
        del self.pending[cmd_id]
        if data.get("ok") is True:
            self.send_to(p.sender, {"type": "ack", "id": cmd_id, "ok": True})
        else:
            self.send_to(p.sender, _nack(cmd_id, _error(data.get("error"), "unsupported")))

    def on_transfer(self, conn: _Conn, data: dict) -> None:
        xfer_id, to, play = data.get("id"), data.get("to"), data.get("play")
        if not _is_id(xfer_id):
            raise _Bad
        if not isinstance(to, str) or not (play is None or isinstance(play, bool)):
            conn.send(_dumps(_nack(xfer_id, "bad_arg")))
            return
        if self.active_device is None:
            conn.send(_dumps(_nack(xfer_id, "nothing_playing")))
            return
        if to == self.active_device:
            conn.send(_dumps({"type": "ack", "id": xfer_id, "ok": True}))
            return
        dev = self.devices.get(to)
        if dev is None or not dev.conns:
            conn.send(_dumps(_nack(xfer_id, "offline")))
            return
        if dev.caps.get("transfer") is False:
            conn.send(_dumps(_nack(xfer_id, "unsupported")))
            return
        if self.xfer is not None:
            conn.send(_dumps(_nack(xfer_id, "busy")))
            return
        source = self._primary()
        if source is None:  # in its grace
            conn.send(_dumps(_nack(xfer_id, "offline")))
            return
        x = self.xfer = _Transfer(xfer_id, conn.id, self.active_device, source.id, to, play)
        if conn.device_id == to:
            x.here = conn.id
        x.timer = _loop.call_later(HANDOFF_TIMEOUT, self.xfer_timeout, x)
        source.send(_dumps({"type": "handoff_req", "xfer": xfer_id}))

    def on_handoff(self, conn: _Conn, data: dict) -> None:
        x = self.xfer
        if x is None or x.target_conn is not None or conn.id != x.source_conn or data.get("xfer") != x.id:
            return
        snapshot = data.get("snapshot")
        if not isinstance(snapshot, dict):
            self.end_xfer(_error(data.get("error"), "bad_arg"))
            return
        dev = self.devices.get(x.target_device)
        target = dev.conns.get(x.here) if dev is not None and x.here is not None else None
        if target is None and dev is not None:
            target = dev.latest()
        if target is None:
            self.end_xfer("offline")
            return
        x.timer.cancel()
        x.target_conn = target.id
        play = x.play if x.play is not None else snapshot.get("playing") is True
        target.send(_dumps({
            "type": "prepare", "xfer": x.id, "from": x.source_device,
            "snapshot": snapshot, "play": play,
        }))
        x.timer = _loop.call_later(READY_TIMEOUT, self.xfer_timeout, x)

    def on_ready(self, conn: _Conn, data: dict) -> None:
        x = self.xfer
        if x is None or x.target_conn is None or conn.id != x.target_conn or data.get("xfer") != x.id:
            return
        if data.get("ok") is False:
            self.end_xfer(_error(data.get("error"), "unsupported"))
            return
        x.timer.cancel()
        self.xfer = None
        unlisted = self._take(x.target_device, x.target_conn)
        switch = _dumps({
            "type": "switch", "xfer": x.id, "at": _now_ms() + SWITCH_LEAD_MS, "epoch": self.epoch,
        })
        for conn_id in (x.source_conn, x.target_conn):
            peer = self.conns.get(conn_id)
            if peer is not None:
                peer.send(switch)
        self._announce(unlisted)
        self.send_to(x.requester, {"type": "ack", "id": x.id, "ok": True})

    def xfer_timeout(self, x: _Transfer) -> None:
        if self.xfer is not x:
            return
        if x.target_conn is not None:
            self.send_to(x.target_conn, {"type": "abort", "xfer": x.id})
        self.end_xfer("timeout")

    def end_xfer(self, error: str) -> None:
        x = self.xfer
        self.xfer = None
        x.timer.cancel()
        self.send_to(x.requester, _nack(x.id, error))


_HANDLERS: dict[str, Callable[[_User, _Conn, dict], None]] = {
    "claim": _User.on_claim,
    "release": _User.on_release,
    "state": _User.on_state,
    "cmd": _User.on_cmd,
    "ack": _User.on_ack,
    "transfer": _User.on_transfer,
    "handoff": _User.on_handoff,
    "ready": _User.on_ready,
}


def _hello(conn: _Conn, data: dict) -> None:
    conn_id, device, caps = data.get("conn"), data.get("device"), data.get("caps")
    if not _is_id(conn_id) or type(device) is not dict:
        raise _Bad
    device_id, name, kind = device.get("id"), device.get("name"), device.get("kind")
    if not _is_id(device_id) or not isinstance(name, str) or kind not in KINDS:
        raise _Bad
    if caps is None:
        caps = {}
    elif type(caps) is not dict:
        raise _Bad
    caps = {
        "volume": caps.get("volume") is not False,
        "transfer": caps.get("transfer") is not False,
    }
    conn.id, conn.device_id = conn_id, device_id
    conn.watchdog.cancel()
    conn.watchdog = _loop.call_later(IDLE_TIMEOUT, _watch, conn)
    user = _users.get(conn.user_id)
    if user is None:
        # Kept after its last socket goes: the epoch must only go up while
        # the server runs, and an account is a few hundred bytes.
        user = _users[conn.user_id] = _User(conn.user_id)
    user.join(conn, name[:_NAME_MAX], kind, caps)


def _on_frame(conn: _Conn, message: dict) -> None:
    text = message.get("text")
    if text is None:
        raise _Bad  # binary
    size = len(text)
    if size > FRAME_MAX // 4:  # below that even 4-byte characters fit
        size = len(text.encode("utf-8", "surrogatepass"))
        if size > SNAPSHOT_MAX:
            raise _Bad
    try:
        data = json.loads(text)
    except (ValueError, RecursionError):
        raise _Bad from None
    if type(data) is not dict:
        raise _Bad
    kind = data.get("type")
    if not isinstance(kind, str):
        raise _Bad
    if size > FRAME_MAX and kind != "handoff" and not (kind == "cmd" and data.get("action") == "load"):
        raise _Bad

    user = conn.user
    if user is None:
        if kind != "hello":
            raise _Bad
        _hello(conn, data)
    elif kind == "ping":
        conn.send(_dumps({"type": "pong", "t": data.get("t"), "now": _now_ms()}))
    else:
        handler = _HANDLERS.get(kind)
        if handler is not None:
            handler(user, conn, data)


async def serve(
    ws: WebSocket,
    user_id: str,
    still_valid: Callable[[], Awaitable[bool]] | None = None,
) -> None:
    """Run an accepted socket of `user_id` until it closes. `still_valid` is
    awaited every REVALIDATE_EVERY seconds; False closes it with 4401."""
    global _loop
    loop = asyncio.get_running_loop()
    if _loop is not loop:
        # Only tests run a second loop (one per TestClient); whatever the old
        # one held died with it.
        _clear(alive=False)
        _loop = loop

    conn = _Conn(ws, user_id)
    _live.add(conn)
    conn.writer = loop.create_task(_write(conn))
    conn.watchdog = loop.call_later(HELLO_TIMEOUT, _kick, conn, CLOSE_BAD)
    if still_valid is not None:
        conn.revalidator = loop.create_task(_revalidate(conn, still_valid))
    try:
        while True:
            message = await ws.receive()
            if message["type"] != "websocket.receive":
                return
            if conn.closed:
                continue  # closed by us; waiting for the client to go
            conn.last_rx = loop.time()
            try:
                _on_frame(conn, message)
            except _Bad:
                _kick(conn, CLOSE_BAD)
            except Exception:
                log.exception("connect: message from user=%s", user_id)
                _kick(conn, CLOSE_BAD)
    finally:
        # Synchronous on purpose: a cancelled handler (server shutdown) must
        # still leave the hub consistent.
        _live.discard(conn)
        conn.stop()
        if conn.user is not None:
            conn.user.drop(conn)
        conn.writer.cancel()


def _clear(alive: bool) -> None:
    for conn in _live:
        conn.user = None
        if alive:
            conn.close(CLOSE_RESET)
    _live.clear()
    if alive:
        for user in _users.values():
            timers = [p.timer for p in user.pending.values()]
            timers += [user.grace, user.xfer.timer if user.xfer else None]
            for timer in timers:
                if timer is not None:
                    timer.cancel()
    _users.clear()


def _reset_for_tests() -> None:
    """Close every socket and forget every account. The e2e reset calls this
    from a worker thread between tests, while the previous test's pages may
    still hold sockets: they are closed with 1012 and, if their page is still
    there, come back as new devices."""
    loop = _loop
    if loop is None or not loop.is_running():
        _clear(alive=False)
        return
    try:
        on_loop = asyncio.get_running_loop() is loop
    except RuntimeError:
        on_loop = False
    if on_loop:
        _clear(alive=True)
        return

    async def clear() -> None:
        _clear(alive=True)

    asyncio.run_coroutine_threadsafe(clear(), loop).result(timeout=5)
