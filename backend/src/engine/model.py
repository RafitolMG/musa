"""In-memory snapshot of everything the engine reasons over.

The catalog is small (thousands of rows) and every recommendation surface reads
all of it, so it is loaded once into plain Python structures and rebuilt only
when a cheap DB fingerprint changes. Requests then score in memory instead of
issuing a burst of LEFT JOIN + GROUP BY queries each.

The snapshot is immutable once published; readers grab the reference and never
lock.

Plays and listens are the writes that come all the time (dozens an hour per
listener), so they don't rebuild anything: the write itself publishes a new
snapshot that shares the catalog and changes only that listener's history
(see `_on_write`). Their derived structures follow suit: the listener's own
taste is dropped; the catalog-wide graph keeps serving and is rebuilt in the
background once it lags (`_GRAPH_MAX_AGE`). A download (new tracks, new
metadata) reloads the catalog but keeps the graph too, refreshed in the
background within `_CATALOG_LAG`. Playlist edits, removals and writes the
engine can't follow rebuild everything, as before.
"""
from __future__ import annotations

import bisect
import dataclasses
import itertools
import logging
import threading
import time
from collections import deque
from dataclasses import dataclass, field
from datetime import datetime

from src import db
from src.engine import text

SESSION_GAP_SEC = 30 * 60
_MIN_REBUILD_INTERVAL = 2.0
# A graph built before the latest plays keeps serving this long before the
# background refresher rebuilds it.
_GRAPH_MAX_AGE = 300.0
# New tracks or metadata (a download) reach it sooner: once it is this old.
_CATALOG_LAG = 20.0
_REFRESH_TICK = 15.0
# Per-user memos are kept across snapshots, so they need a bound of their own.
_USER_MEMO_MAX = 512
_GLOBAL_MEMO_MAX = 16
_PER_USER = ("taste", "owned")

log = logging.getLogger(__name__)


@dataclass(slots=True)
class Track:
    video_id: str
    codec: str
    bitrate: str
    title: str | None
    artist: str | None
    album: str | None
    album_artist: str | None
    release_year: int | None
    duration_sec: int | None
    thumbnail_url: str | None
    source_url: str | None
    file_size: int | None
    downloaded_at: str
    owners: frozenset[str]
    members: tuple[str, ...]          # folded artist keys, primary first
    title_key: str
    fp: frozenset[str]
    search_blob: str                  # folded "title artist album"

    @property
    def primary(self) -> str:
        return self.members[0] if self.members else ""

    def row(self, viewer_id: str) -> dict:
        """The catalog-item shape every API surface returns."""
        return {
            "video_id": self.video_id,
            "codec": self.codec,
            "bitrate": self.bitrate,
            "title": self.title,
            "artist": self.artist,
            "album": self.album,
            "album_artist": self.album_artist,
            "release_year": self.release_year,
            "duration_sec": self.duration_sec,
            "thumbnail_url": self.thumbnail_url,
            "source_url": self.source_url,
            "file_size": self.file_size,
            "downloaded_at": self.downloaded_at,
            "owner_count": len(self.owners),
            "is_owned": 1 if viewer_id in self.owners else 0,
        }


@dataclass(slots=True)
class Event:
    video_id: str
    ts: float
    listened: float | None = None     # fraction of the track heard, when known
    skipped: bool = False


@dataclass
class Snapshot:
    built_at: float
    fingerprint: tuple
    generation: int
    tracks: dict[str, Track]                          # canonical copy per video_id
    by_artist: dict[str, list[str]]                   # folded artist → video_ids
    by_title_key: dict[str, list[str]]
    by_album: dict[tuple[str, str], list[str]]
    plays: dict[str, list[Event]]                     # user → qualified plays, oldest first
    skips: dict[str, list[Event]]                     # user → early skips (< play threshold)
    sessions: dict[str, list[list[Event]]]
    playlists: dict[str, tuple[str, list[str]]]       # id → (owner, video_ids)
    source_groups: dict[str, dict[str, list[str]]]    # owner → import label → video_ids
    max_owner_count: int = 1
    catalog_fp: tuple = ()
    listen_fp: tuple = (0, 0, 0)                      # max plays rowid, plays rows, max listen_events rowid
    listen_rev: int = 0                               # moves with every play or listen taken in
    catalog_rev: int = 0                              # moves with every catalog reload
    # Catalog-wide memos (graphs, search index): shared by every snapshot a play
    # or listen derives from this one. Per-user memos (taste, owned count) live
    # apart so a play drops only its listener's. `_refresh` holds how to rebuild
    # the catalog-wide ones that may lag the plays.
    _derived: dict = field(default_factory=dict)
    _users: dict = field(default_factory=dict)
    _refresh: dict = field(default_factory=dict)

    def owned_count(self, user_id: str) -> int:
        return self.memo(("owned", user_id), lambda: sum(1 for t in self.tracks.values() if user_id in t.owners))

    def memo(self, key, build, refresh=None):
        """Memo for derived structures (graphs, profiles). `refresh(snap)`, when
        given, lets the background refresher rebuild it once it lags the plays."""
        per_user = isinstance(key, tuple) and bool(key) and key[0] in _PER_USER
        store = self._users if per_user else self._derived
        hit = store.get(key)
        if hit is None:
            hit = build()
            if len(store) >= (_USER_MEMO_MAX if per_user else _GLOBAL_MEMO_MAX):
                store.pop(next(iter(store)))  # oldest first: dicts keep insertion order
            store[key] = hit
            if refresh is not None:
                self._refresh[key] = (refresh, self.listen_rev, self.catalog_rev, time.monotonic())
        return hit


def _ts(iso: str) -> float:
    try:
        return datetime.fromisoformat(iso).timestamp()
    except (TypeError, ValueError):
        return 0.0


def _fingerprint(conn) -> tuple:
    return tuple(conn.execute(
        """
        SELECT (SELECT COUNT(*) FROM tracks),
               (SELECT MAX(downloaded_at) FROM tracks),
               (SELECT COUNT(*) FROM track_owners),
               (SELECT MAX(rowid) FROM plays),
               (SELECT COUNT(*) FROM plays),
               (SELECT MAX(rowid) FROM listen_events),
               (SELECT MAX(updated_at) FROM playlists),
               (SELECT COUNT(*) FROM playlist_tracks)
        """
    ).fetchone())


def _sessions(events: list[Event]) -> list[list[Event]]:
    out: list[list[Event]] = []
    cur: list[Event] = []
    last = None
    for e in events:
        if last is not None and e.ts - last > SESSION_GAP_SEC:
            out.append(cur)
            cur = []
        cur.append(e)
        last = e.ts
    if cur:
        out.append(cur)
    return out


def _infer_listened(sessions: list[list[Event]], tracks: dict[str, Track]) -> None:
    """Without an explicit end event, the gap to the next play bounds how much
    of a track was heard (plays are logged ~20s in)."""
    for s in sessions:
        for a, b in itertools.pairwise(s):
            if a.listened is not None:
                continue
            t = tracks.get(a.video_id)
            if t and t.duration_sec:
                a.listened = min(1.0, (b.ts - a.ts + 20) / t.duration_sec)


# Derived text keys per (title, artist, album): a catalog reload only computes
# them for rows it hasn't seen.
_text_cache: dict[tuple, tuple] = {}


def _split(fp: tuple) -> tuple[tuple, tuple]:
    """`_fingerprint` → (catalog part, listening part)."""
    return (fp[0], fp[1], fp[2], fp[6], fp[7]), (fp[3] or 0, fp[4], fp[5] or 0)


def _load_catalog(conn) -> dict:
    global _text_cache
    owners: dict[tuple, set[str]] = {}
    sources: dict[str, dict[str, list[str]]] = {}
    for r in conn.execute(
        "SELECT owner_id, video_id, codec, bitrate, source_playlist_title FROM track_owners"
    ):
        owners.setdefault((r[1], r[2], r[3]), set()).add(r[0])
        if r[4] and r[4].strip():
            sources.setdefault(r[0], {}).setdefault(r[4].strip(), []).append(r[1])

    seen = _text_cache
    keys: dict[tuple, tuple] = {}
    tracks: dict[str, Track] = {}
    for r in conn.execute(
        """SELECT video_id, codec, bitrate, title, artist, album, album_artist,
                  release_year, duration_sec, thumbnail_url, source_url, file_size,
                  downloaded_at FROM tracks"""
    ):
        own = frozenset(owners.get((r[0], r[1], r[2]), ()))
        prev = tracks.get(r[0])
        # One canonical copy per video: the one in most libraries, then newest.
        if prev is not None and (len(prev.owners), prev.downloaded_at) >= (len(own), r[12] or ""):
            if own - prev.owners:
                prev.owners = prev.owners | own
            continue
        tk = (r[3], r[4], r[5])
        derived = keys.get(tk) or seen.get(tk)
        if derived is None:
            derived = (
                tuple(text.artist_keys(r[4])),
                text.title_key(text.strip_artist_prefix(r[3], r[4])),
                text.fingerprint(r[3], r[4]),
                text.fold(f"{r[3] or ''} {r[4] or ''} {r[5] or ''}"),
            )
        keys[tk] = derived
        tracks[r[0]] = Track(
            video_id=r[0], codec=r[1], bitrate=r[2], title=r[3], artist=r[4],
            album=r[5], album_artist=r[6], release_year=r[7], duration_sec=r[8],
            thumbnail_url=r[9], source_url=r[10], file_size=r[11],
            downloaded_at=r[12] or "", owners=own if prev is None else own | prev.owners,
            members=derived[0], title_key=derived[1], fp=derived[2], search_blob=derived[3],
        )
    _text_cache = keys

    by_artist: dict[str, list[str]] = {}
    by_title: dict[str, list[str]] = {}
    by_album: dict[tuple[str, str], list[str]] = {}
    for t in tracks.values():
        for m in t.members:
            by_artist.setdefault(m, []).append(t.video_id)
        if t.title_key:
            by_title.setdefault(t.title_key, []).append(t.video_id)
        if t.album:
            key = (text.fold(t.album), text.fold(t.album_artist) or t.primary)
            by_album.setdefault(key, []).append(t.video_id)

    playlists: dict[str, tuple[str, list[str]]] = {}
    for r in conn.execute(
        """SELECT p.id, p.owner_id, pt.video_id FROM playlists p
           JOIN playlist_tracks pt ON pt.playlist_id = p.id ORDER BY p.id, pt.position"""
    ):
        playlists.setdefault(r[0], (r[1], []))[1].append(r[2])

    return dict(
        tracks=tracks, by_artist=by_artist, by_title_key=by_title, by_album=by_album,
        playlists=playlists, source_groups=sources,
        max_owner_count=max((len(t.owners) for t in tracks.values()), default=1) or 1,
    )


def _load_listening(conn, tracks: dict[str, Track]) -> dict:
    """Plays, skips and sessions, plus the listening fingerprint of exactly the
    rows read (a write that lands meanwhile is replayed from `_recent`)."""
    plays: dict[str, list[Event]] = {}
    rows = top = 0
    for r in conn.execute("SELECT rowid, user_id, video_id, played_at FROM plays ORDER BY played_at, rowid"):
        rows += 1
        if r[0] > top:
            top = r[0]
        if r[2] in tracks:
            plays.setdefault(r[1], []).append(Event(r[2], _ts(r[3])))

    skips: dict[str, list[Event]] = {}
    ltop = 0
    for r in conn.execute(
        "SELECT rowid, user_id, video_id, at, listened_frac, outcome FROM listen_events ORDER BY at, rowid"
    ):
        if r[0] > ltop:
            ltop = r[0]
        if r[5] == "skip":
            skips.setdefault(r[1], []).append(Event(r[2], _ts(r[3]), r[4], True))

    sessions = {u: _sessions(evs) for u, evs in plays.items()}
    for s in sessions.values():
        _infer_listened(s, tracks)
    return dict(plays=plays, skips=skips, sessions=sessions, listen_fp=(top, rows, ltop))


def _load(conn, fp: tuple) -> Snapshot:
    """Everything, from scratch (startup, scripts, tests)."""
    cat = _load_catalog(conn)
    lis = _load_listening(conn, cat["tracks"])
    cfp, _ = _split(fp)
    return Snapshot(
        built_at=time.monotonic(), fingerprint=fp, generation=db.generation,
        catalog_fp=cfp, listen_rev=1, **cat, **lis,
    )


# ── Publishing ────────────────────────────────────────────────────────────────

_current: Snapshot | None = None
_lock = threading.Lock()       # one rebuild at a time
_pub = threading.Lock()        # swapping `_current` (short)
_dirty: set[str] = set()       # "catalog" / "listen": what this process changed that a rebuild must read
_recent: deque = deque(maxlen=4096)  # plays and listens taken in, for a rebuild that read before them
_deferred: list[dict] = []     # plays of tracks the published catalog doesn't have yet
_refresher: threading.Thread | None = None
_CATALOG = frozenset({"tracks", "track_owners", "playlists", "playlist_tracks"})
_LISTENING = frozenset({"plays", "listen_events"})
_PLAYLISTS = frozenset({"playlists", "playlist_tracks"})


def _full_fp(catalog_fp: tuple, listen_fp: tuple) -> tuple:
    c, li = catalog_fp or (None,) * 5, listen_fp
    return (c[0], c[1], c[2], li[0], li[1], li[2], c[3], c[4])


def snapshot() -> Snapshot:
    """The live snapshot, rebuilt when the DB changed in a way plays and listens
    don't cover (checked at most every couple of seconds). Concurrent callers
    during a rebuild get the old one, unless this process has written since it
    was built: then they wait, so a page asked for right after a download
    already has it."""
    cur = _current
    now = time.monotonic()
    if cur is not None and cur.generation >= db.generation and now - cur.built_at < _MIN_REBUILD_INTERVAL:
        return cur
    if not _lock.acquire(blocking=cur is None or cur.generation < db.generation):
        return cur  # type: ignore[return-value]
    try:
        snap = _sync()
    finally:
        _lock.release()
    _start_refresher()
    return snap


def _sync() -> Snapshot:
    global _current
    with _pub:
        cur = _current
        gen = db.generation
        dirty = set(_dirty)
        _dirty.clear()
    conn = db._get_conn()
    own_txn = not conn.in_transaction
    if own_txn:
        conn.execute("BEGIN")  # fingerprint and rows from the same read
    try:
        fp = _fingerprint(conn)
        cfp, lfp = _split(fp)
        need_cat = cur is None or "catalog" in dirty or cfp != cur.catalog_fp
        need_lis = cur is None or "listen" in dirty or lfp != cur.listen_fp
        cat = lis = None
        if need_cat:
            cat = _load_catalog(conn)
            if cur is not None and not need_lis:
                # Plays only reference live tracks and their inferred listen
                # length reads the durations: a removal or a new duration needs
                # them read again.
                new = cat["tracks"]
                need_lis = any(
                    (n := new.get(v)) is None or n.duration_sec != t.duration_sec
                    for v, t in cur.tracks.items()
                )
        if need_lis:
            lis = _load_listening(conn, cat["tracks"] if cat else cur.tracks)
    finally:
        if own_txn:
            conn.commit()

    with _pub:
        base = _current
        # Only writes after `gen` can be missing from what was just read. The
        # rowid alone can't tell: deleting the newest plays hands their rowids
        # to the next ones.
        replay = [e for e in _recent if e["gen"] > gen]
        while _recent and _recent[0]["gen"] <= gen:
            _recent.popleft()
        if cat is None and lis is None:
            base.built_at = time.monotonic()
            if base.generation < gen and not _dirty:
                base.generation = gen
            return base
        parts = dict(cat) if cat is not None else {
            k: getattr(base, k) for k in
            ("tracks", "by_artist", "by_title_key", "by_album", "playlists", "source_groups", "max_owner_count")
        }
        if lis is not None:
            parts.update(lis)
            replay = [e for e in replay if e["rowid"] > (lis["listen_fp"][0] if e["kind"] == "play" else lis["listen_fp"][2])]
            _deferred.clear()  # read from the DB with the catalog that has them
        else:
            parts.update(plays=base.plays, skips=base.skips, sessions=base.sessions, listen_fp=base.listen_fp)
            replay = []
        new_cfp = cfp if cat is not None else base.catalog_fp
        snap = Snapshot(
            built_at=time.monotonic(), fingerprint=_full_fp(new_cfp, parts["listen_fp"]),
            generation=gen, catalog_fp=new_cfp, listen_rev=(base.listen_rev + (lis is not None)) if base else 1,
            catalog_rev=(base.catalog_rev + (cat is not None)) if base else 1, **parts,
        )
        if base is not None and lis is None and "playlists" not in dirty and cfp[3:] == base.catalog_fp[3:]:
            _carry(base, snap)
        for e in replay:
            snap = _apply(snap, e)
        if cat is not None and _deferred:
            waiting = list(_deferred)
            _deferred.clear()
            for e in waiting:
                snap = _apply(snap, e, counted=True)
        _current = snap
        return snap


def _carry(old: Snapshot, new: Snapshot) -> None:
    """A catalog that only gained tracks or metadata (playlists untouched, nothing
    removed: the history was kept, so no track left): the graphs keep serving
    until the refresher catches up, and so does every taste but those of the
    listeners whose library changed."""
    derived = dict(old._derived)
    for key, entry in dict(old._refresh).items():
        if key in derived:
            new._derived[key] = derived[key]
            new._refresh[key] = entry
    moved = set()
    for vid, t in new.tracks.items():
        was = old.tracks.get(vid)
        if was is None:
            moved |= t.owners
        elif was.owners != t.owners:
            moved |= was.owners ^ t.owners
    new._users.update((k, v) for k, v in dict(old._users).items() if k[1] not in moved)


def _insert(events: list[Event], ev: Event) -> list[Event]:
    """Copy, with `ev` after every event at or before its time (the load's
    ORDER BY time, rowid)."""
    out = list(events)
    out.insert(bisect.bisect_right(out, ev.ts, key=lambda e: e.ts), ev)
    return out


def _apply(cur: Snapshot, ev: dict, *, counted: bool = False) -> Snapshot:
    """A new snapshot with one play or listen taken in. `counted`: already in the
    fingerprint (a play deferred until its track reached the catalog)."""
    user = ev["user_id"]
    lf = cur.listen_fp
    if ev["kind"] == "play":
        if not counted:
            if ev["rowid"] <= lf[0]:
                return cur  # the rebuild read it already
            lf = (ev["rowid"], lf[1] + 1, lf[2])
        if ev["video_id"] not in cur.tracks:
            _deferred.append(ev)
            return _derive(cur, None, listen_fp=lf)
        # Inferred listen lengths depend on the next play, which may be this
        # one even when it came in late: infer that listener's again, on fresh
        # events (plays carry nothing else).
        evs = [Event(e.video_id, e.ts) for e in cur.plays.get(user, ())]
        evs.insert(bisect.bisect_right(evs, (t := _ts(ev["at"])), key=lambda e: e.ts), Event(ev["video_id"], t))
        sess = _sessions(evs)
        _infer_listened(sess, cur.tracks)
        plays = dict(cur.plays)
        plays[user] = evs
        sessions = dict(cur.sessions)
        sessions[user] = sess
        return _derive(cur, user, plays=plays, sessions=sessions, listen_fp=lf)
    if ev["rowid"] <= lf[2]:
        return cur
    lf = (lf[0], lf[1], ev["rowid"])
    if ev.get("outcome") != "skip":
        return _derive(cur, None, listen_fp=lf)  # only skips feed the engine
    skips = dict(cur.skips)
    skips[user] = _insert(skips.get(user, []), Event(ev["video_id"], _ts(ev["at"]), ev.get("listened_frac"), True))
    return _derive(cur, user, skips=skips, listen_fp=lf)


def _derive(cur: Snapshot, user: str | None, **changes) -> Snapshot:
    """Same catalog and catalog-wide memos; that listener's memos dropped."""
    # dict() copies in one step; requests may be adding memos meanwhile.
    users = cur._users if user is None else {k: v for k, v in dict(cur._users).items() if k[1] != user}
    lfp = changes.get("listen_fp", cur.listen_fp)
    return dataclasses.replace(
        cur, fingerprint=_full_fp(cur.catalog_fp, lfp),
        listen_rev=cur.listen_rev + (user is not None), _users=users, **changes,
    )


def _on_write(touched: frozenset[str], event: dict | None, new_gen: int) -> None:
    """Every committed write of this process, under the DB write lock."""
    global _current
    with _pub:
        cur = _current
        hit = touched & (_CATALOG | _LISTENING)
        fresh = cur is not None and cur.generation == new_gen - 1 and not _dirty
        kind = (event or {}).get("kind")
        if hit and kind in ("play", "listen") and hit == {"plays" if kind == "play" else "listen_events"}:
            event = {**event, "gen": new_gen}
            _recent.append(event)
            if cur is None or "listen" in _dirty:
                return  # the coming rebuild reads it
            nxt = _apply(cur, event)
            if fresh:
                nxt.generation = new_gen
            _current = nxt
            return
        if hit & _CATALOG:
            _dirty.add("catalog")
        if hit & _PLAYLISTS:
            _dirty.add("playlists")
        if hit & _LISTENING:
            _dirty.add("listen")
        if not hit and fresh:
            cur.generation = new_gen  # nothing the engine reads


db.add_write_listener(_on_write)


def _start_refresher() -> None:
    global _refresher
    if _refresher is None:
        _refresher = threading.Thread(target=_refresh_loop, name="engine-refresh", daemon=True)
        _refresher.start()


def _refresh_loop() -> None:
    while True:
        time.sleep(_REFRESH_TICK)
        try:
            refresh_lagging()
        except Exception:
            log.exception("engine refresh failed")


def refresh_lagging(max_age: float | None = None) -> int:
    """Rebuild the catalog-wide memos (the graphs) that are older than
    `max_age` and have missed plays since. Returns how many it rebuilt."""
    age = _GRAPH_MAX_AGE if max_age is None else max_age
    cur = _current
    if cur is None:
        return 0
    done = 0
    for key, (fn, rev, crev, at) in list(cur._refresh.items()):
        waited = time.monotonic() - at
        if crev != cur.catalog_rev:
            if waited < min(age, _CATALOG_LAG):
                continue
        elif rev == cur.listen_rev or waited < age:
            continue
        obj = fn(cur)
        with _pub:
            tgt = _current
            if tgt is not None and tgt._derived is cur._derived:  # no reload meanwhile
                tgt._derived[key] = obj
                tgt._refresh[key] = (fn, cur.listen_rev, cur.catalog_rev, time.monotonic())
                done += 1
    return done


def invalidate() -> None:
    with _pub:
        if _current is not None:
            _current.built_at = 0.0
