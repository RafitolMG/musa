"""In-memory snapshot of everything the engine reasons over.

The catalog is small (thousands of rows) and every recommendation surface reads
all of it, so it is loaded once into plain Python structures and rebuilt only
when a cheap DB fingerprint changes. Requests then score in memory instead of
issuing a burst of LEFT JOIN + GROUP BY queries each.

The snapshot is immutable once published; readers grab the reference and never
lock.
"""
from __future__ import annotations

import itertools
import threading
import time
from dataclasses import dataclass, field
from datetime import datetime

from src import db
from src.engine import text

SESSION_GAP_SEC = 30 * 60
_MIN_REBUILD_INTERVAL = 2.0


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
    _derived: dict = field(default_factory=dict)

    def owned_count(self, user_id: str) -> int:
        return self.memo(("owned", user_id), lambda: sum(1 for t in self.tracks.values() if user_id in t.owners))

    def memo(self, key, build):
        """Per-snapshot memo for derived structures (graphs, profiles)."""
        hit = self._derived.get(key)
        if hit is None:
            hit = build()
            if len(self._derived) > 64:
                self._derived.clear()
            self._derived[key] = hit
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


def _load(conn, fp: tuple) -> Snapshot:
    owners: dict[tuple, set[str]] = {}
    sources: dict[str, dict[str, list[str]]] = {}
    for r in conn.execute(
        "SELECT owner_id, video_id, codec, bitrate, source_playlist_title FROM track_owners"
    ):
        owners.setdefault((r[1], r[2], r[3]), set()).add(r[0])
        if r[4] and r[4].strip():
            sources.setdefault(r[0], {}).setdefault(r[4].strip(), []).append(r[1])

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
        members = tuple(text.artist_keys(r[4]))
        tracks[r[0]] = Track(
            video_id=r[0], codec=r[1], bitrate=r[2], title=r[3], artist=r[4],
            album=r[5], album_artist=r[6], release_year=r[7], duration_sec=r[8],
            thumbnail_url=r[9], source_url=r[10], file_size=r[11],
            downloaded_at=r[12] or "", owners=own if prev is None else own | prev.owners,
            members=members,
            title_key=text.title_key(text.strip_artist_prefix(r[3], r[4])),
            fp=text.fingerprint(r[3], r[4]),
            search_blob=text.fold(f"{r[3] or ''} {r[4] or ''} {r[5] or ''}"),
        )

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

    plays: dict[str, list[Event]] = {}
    for r in conn.execute("SELECT user_id, video_id, played_at FROM plays ORDER BY played_at, rowid"):
        if r[1] in tracks:
            plays.setdefault(r[0], []).append(Event(r[1], _ts(r[2])))

    skips: dict[str, list[Event]] = {}
    for r in conn.execute(
        "SELECT user_id, video_id, at, listened_frac, outcome FROM listen_events ORDER BY at, rowid"
    ):
        if r[4] == "skip":
            skips.setdefault(r[0], []).append(Event(r[1], _ts(r[2]), r[3], True))

    sessions = {u: _sessions(evs) for u, evs in plays.items()}
    for s in sessions.values():
        _infer_listened(s, tracks)

    playlists: dict[str, tuple[str, list[str]]] = {}
    for r in conn.execute(
        """SELECT p.id, p.owner_id, pt.video_id FROM playlists p
           JOIN playlist_tracks pt ON pt.playlist_id = p.id ORDER BY p.id, pt.position"""
    ):
        playlists.setdefault(r[0], (r[1], []))[1].append(r[2])

    return Snapshot(
        built_at=time.monotonic(), fingerprint=fp, generation=db.generation, tracks=tracks,
        by_artist=by_artist, by_title_key=by_title, by_album=by_album,
        plays=plays, skips=skips, sessions=sessions, playlists=playlists,
        source_groups=sources,
        max_owner_count=max((len(t.owners) for t in tracks.values()), default=1) or 1,
    )


_current: Snapshot | None = None
_lock = threading.Lock()


def snapshot() -> Snapshot:
    """The live snapshot, rebuilt when the DB changed (checked at most every
    couple of seconds). Concurrent callers during a rebuild get the old one,
    unless this process has written since it was built: then they wait, so a
    page asked for right after a download already has it."""
    global _current
    cur = _current
    now = time.monotonic()
    if cur is not None and cur.generation == db.generation and now - cur.built_at < _MIN_REBUILD_INTERVAL:
        return cur
    if not _lock.acquire(blocking=cur is None or cur.generation != db.generation):
        return cur  # type: ignore[return-value]
    try:
        cur = _current
        conn = db._get_conn()
        gen = db.generation
        fp = _fingerprint(conn)
        if cur is not None and cur.fingerprint == fp:
            cur.built_at = time.monotonic()
            cur.generation = gen
            return cur
        _current = _load(conn, fp)
        _current.generation = gen
        return _current
    finally:
        _lock.release()


def invalidate() -> None:
    with _lock:
        if _current is not None:
            _current.built_at = 0.0
