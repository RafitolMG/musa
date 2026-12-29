"""
SQLite persistence layer for the download queue.

Single table `jobs` holding both active and historical downloads.
WAL mode enabled so the WS background writers don't block API readers.
The actual video file is *not* persisted — only the metadata needed to
display history and re-trigger a download.
"""
from __future__ import annotations

import json
import os
import sqlite3
import threading
import time
import unicodedata
from contextlib import contextmanager
from datetime import datetime, timedelta, timezone
from typing import Any, Iterable, Iterator

# ── Paths ─────────────────────────────────────────────────────────────────────

_BACKEND_ROOT = os.path.dirname(os.path.dirname(os.path.abspath(__file__)))
# YTDL_DATA_DIR lets the deployment point the database at a mounted volume so it
# survives container redeploys (sessions + play history). Defaults to the
# in-repo ./data for local dev. In the Docker image this resolves to /app/data,
# which Coolify should back with persistent storage.
_DATA_DIR = os.environ.get("YTDL_DATA_DIR") or os.path.join(_BACKEND_ROOT, "data")
_DB_PATH = os.path.join(_DATA_DIR, "queue.db")

# Thread-local connection so each worker thread gets its own handle.
_local = threading.local()
_write_lock = threading.Lock()
# Bumped on every committed write so in-memory readers (the engine snapshot)
# notice this process's changes immediately instead of waiting for a poll.
generation = 0

# Tables the engine snapshot is built from. Temp triggers on every connection
# note which of them a write touched (cached statements and FK cascades
# included), so a listener knows exactly what changed without re-reading.
WATCHED_TABLES = ("tracks", "track_owners", "playlists", "playlist_tracks", "plays", "listen_events")
_touched = threading.local()
# Called after each commit, under the write lock and before `generation` moves:
# fn(touched: frozenset[str], event: dict | None, new_generation: int).
_write_listeners: list = []


def add_write_listener(fn) -> None:
    if fn not in _write_listeners:
        _write_listeners.append(fn)


def _note_touch(table: str) -> None:
    seen = getattr(_touched, "tables", None)
    if seen is None:
        seen = _touched.tables = set()
    seen.add(table)


def _take_touched() -> frozenset[str]:
    seen = getattr(_touched, "tables", None)
    if not seen:
        return frozenset()
    _touched.tables = set()
    return frozenset(seen)


# ── Connection / schema ───────────────────────────────────────────────────────

def _fold(value: "str | None") -> "str | None":
    """Lowercase and strip diacritics. SQLite's LIKE only case-folds ASCII, so
    without this a catalog full of Spanish titles answers `cancion` with nothing
    and `ЗАВОД` only to an exact-case query."""
    if value is None:
        return None
    decomposed = unicodedata.normalize("NFKD", value)
    return "".join(c for c in decomposed if not unicodedata.combining(c)).casefold()


# `%` and `_` are LIKE metacharacters: a user typing `%` in the search box
# matched every row. Escape them (and the escape character itself) so the term
# is matched literally.
_LIKE_SPECIALS = str.maketrans({"\\": "\\\\", "%": "\\%", "_": "\\_"})


def _like_contains(query: str) -> str:
    """A `LIKE ? ESCAPE '\\'` term matching `query` as a literal substring of a
    `fold()`-ed column."""
    return f"%{(_fold(query) or '').translate(_LIKE_SPECIALS)}%"


def _connect() -> sqlite3.Connection:
    os.makedirs(_DATA_DIR, exist_ok=True)
    conn = sqlite3.connect(_DB_PATH, check_same_thread=False, timeout=10)
    conn.row_factory = sqlite3.Row
    conn.execute("PRAGMA journal_mode=WAL")
    conn.execute("PRAGMA synchronous=NORMAL")
    conn.execute("PRAGMA foreign_keys=ON")
    conn.create_function("fold", 1, _fold, deterministic=True)
    conn.create_function("musa_touch", 1, _note_touch)
    return conn


def _ensure_triggers(conn: sqlite3.Connection) -> None:
    """Once per connection, after the schema exists (a missing table leaves it
    for the next write)."""
    if getattr(_local, "triggers", None) is conn:
        return
    try:
        for table in WATCHED_TABLES:
            for op in ("INSERT", "UPDATE", "DELETE"):
                conn.execute(
                    f"CREATE TEMP TRIGGER IF NOT EXISTS musa_{table}_{op.lower()} AFTER {op} ON main.{table}"
                    f" BEGIN SELECT musa_touch('{table}'); END"
                )
    except sqlite3.OperationalError:
        return
    _local.triggers = conn


def _get_conn() -> sqlite3.Connection:
    conn = getattr(_local, "conn", None)
    if conn is None:
        conn = _connect()
        _local.conn = conn
    return conn


@contextmanager
def _write(event: dict | None = None, *, quiet: bool = False) -> Iterator[sqlite3.Connection]:
    """Serialize writes across threads. SQLite handles concurrent readers.

    `event`, filled in by the caller inside the block, describes the write for
    the listeners (the engine applies a play or a listen in place instead of
    re-reading everything).

    `quiet`: a write to tables nothing in memory follows, done often (the video
    history, every few seconds while a video plays). It leaves `generation`
    alone, so what is cached against the snapshot's (Explore's genre tags)
    stays valid. Should it touch a watched table after all, it is announced
    like any other."""
    global generation
    conn = _get_conn()
    with _write_lock:
        _ensure_triggers(conn)
        _take_touched()  # whatever a failed or outside write left behind
        try:
            yield conn
            conn.commit()
        except Exception:
            conn.rollback()
            _take_touched()
            raise
        touched = _take_touched()
        if quiet and not touched:
            return
        for fn in _write_listeners:
            try:
                fn(touched, event or None, generation + 1)
            except Exception:
                import logging
                logging.getLogger(__name__).exception("write listener failed")
        generation += 1


_SCHEMA = """
CREATE TABLE IF NOT EXISTS jobs (
    id              TEXT PRIMARY KEY,
    url             TEXT NOT NULL,
    title           TEXT,
    uploader        TEXT,
    thumbnail_url   TEXT,
    duration_sec    INTEGER,
    format_code     TEXT NOT NULL,
    resolution      TEXT,
    ext             TEXT,
    size_bytes      INTEGER,
    status          TEXT NOT NULL,
    progress_pct    REAL NOT NULL DEFAULT 0,
    error_message   TEXT,
    is_playlist     INTEGER NOT NULL DEFAULT 0,
    as_file         INTEGER NOT NULL DEFAULT 0,
    playlist_title  TEXT,
    playlist_count  INTEGER,
    created_at      TEXT NOT NULL,
    started_at      TEXT,
    completed_at    TEXT
);

CREATE INDEX IF NOT EXISTS idx_jobs_created_at ON jobs(created_at DESC);
CREATE INDEX IF NOT EXISTS idx_jobs_status     ON jobs(status);

CREATE TABLE IF NOT EXISTS sessions (
    id                  TEXT PRIMARY KEY,
    user_id             TEXT NOT NULL,
    username            TEXT NOT NULL,
    role                TEXT NOT NULL,
    access_token        TEXT NOT NULL,
    refresh_cookie      TEXT,
    access_expires_at   TEXT NOT NULL,
    created_at          TEXT NOT NULL,
    last_seen_at        TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_sessions_user_id ON sessions(user_id);

-- ── Music library ────────────────────────────────────────────────────────────
-- `tracks`: the master registry of physical audio files. One row per
-- (video_id, codec, bitrate) — shared across all users so the same source is
-- never downloaded twice.
CREATE TABLE IF NOT EXISTS tracks (
    video_id        TEXT NOT NULL,
    codec           TEXT NOT NULL,       -- 'mp3' | 'm4a' | 'flac' | ...
    bitrate         TEXT NOT NULL,       -- '192' | '320' | 'lossless' | '0'
    title           TEXT,
    artist          TEXT,                -- all credited artists, joined ", "
    album           TEXT,                -- album title (YouTube Music metadata)
    album_artist    TEXT,                -- primary album artist, if distinct
    release_year    INTEGER,             -- release year, if known
    duration_sec    INTEGER,
    thumbnail_url   TEXT,
    source_url      TEXT NOT NULL,
    file_path       TEXT NOT NULL,
    file_size       INTEGER,
    sha256          TEXT,
    downloaded_at   TEXT NOT NULL,
    PRIMARY KEY (video_id, codec, bitrate)
);

-- `track_owners`: per-user library membership. Multiple owners can reference
-- the same physical file in `tracks`.
CREATE TABLE IF NOT EXISTS track_owners (
    owner_id              TEXT NOT NULL,
    video_id              TEXT NOT NULL,
    codec                 TEXT NOT NULL,
    bitrate               TEXT NOT NULL,
    added_at              TEXT NOT NULL,
    source_playlist_title TEXT,
    PRIMARY KEY (owner_id, video_id, codec, bitrate),
    FOREIGN KEY (video_id, codec, bitrate)
        REFERENCES tracks(video_id, codec, bitrate) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_track_owners_owner ON track_owners(owner_id, added_at DESC);
-- The catalog's owner_count (COUNT) and is_owned (EXISTS) correlated subqueries
-- filter on (video_id, codec, bitrate) with no leading owner_id, so the PK and
-- the owner index above can't serve them. Without this, every catalog row scans
-- all of track_owners twice — and discover/suggestions/radio/daily-mixes each
-- read 400-500 rows. This index turns those scans into lookups.
CREATE INDEX IF NOT EXISTS idx_track_owners_track ON track_owners(video_id, codec, bitrate);
-- NOTE: the album column + its index (idx_tracks_album) are added in init()
-- AFTER the idempotent ALTERs — a legacy `tracks` table predates the column, so
-- indexing it here (before the ALTER) would fail with "no such column: album".

-- NOTE: the legacy `track_likes` table is gone — "liked" and "in library" were
-- merged (the heart toggle is the library toggle, `owner_count` is the social
-- signal). Existing DBs drop it via migration 3 in init().

-- `plays`: one row per recorded playback. Append-only listening log that powers
-- "recently played" and personalized daily mixes. A play is recorded only after
-- the track has been listened to for a while (the client gates on ~20s) so
-- skips don't pollute the signal.
CREATE TABLE IF NOT EXISTS plays (
    user_id   TEXT NOT NULL,
    video_id  TEXT NOT NULL,
    codec     TEXT NOT NULL,
    bitrate   TEXT NOT NULL,
    played_at TEXT NOT NULL,
    FOREIGN KEY (video_id, codec, bitrate)
        REFERENCES tracks(video_id, codec, bitrate) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_plays_user_time  ON plays(user_id, played_at DESC);
CREATE INDEX IF NOT EXISTS idx_plays_user_track ON plays(user_id, video_id, codec, bitrate);

-- ── Playlists ────────────────────────────────────────────────────────────────
-- User-curated lists of tracks pulled from the shared catalog. Visibility is
-- per playlist: 'public' means any authenticated user can see and play it but
-- only the owner can mutate. 'private' is owner-only end-to-end.
CREATE TABLE IF NOT EXISTS playlists (
    id           TEXT PRIMARY KEY,
    owner_id     TEXT NOT NULL,
    name         TEXT NOT NULL,
    description  TEXT,
    visibility   TEXT NOT NULL DEFAULT 'private',  -- 'public' | 'private'
    cover_url    TEXT,
    source_url   TEXT,                             -- where an import came from
    created_at   TEXT NOT NULL,
    updated_at   TEXT NOT NULL
);

CREATE INDEX IF NOT EXISTS idx_playlists_owner      ON playlists(owner_id, updated_at DESC);
CREATE INDEX IF NOT EXISTS idx_playlists_visibility ON playlists(visibility, updated_at DESC);

-- `playlist_tracks`: ordered M2M between playlists and tracks. `position` is
-- a sparse integer (gaps allowed) so reorders can be O(1) per move without a
-- full renumber. The (playlist_id, position) unique index is enforced at the
-- application level on insert.
CREATE TABLE IF NOT EXISTS playlist_tracks (
    playlist_id TEXT NOT NULL,
    video_id    TEXT NOT NULL,
    codec       TEXT NOT NULL,
    bitrate     TEXT NOT NULL,
    position    INTEGER NOT NULL,
    added_at    TEXT NOT NULL,
    PRIMARY KEY (playlist_id, video_id, codec, bitrate),
    FOREIGN KEY (playlist_id) REFERENCES playlists(id) ON DELETE CASCADE,
    FOREIGN KEY (video_id, codec, bitrate)
        REFERENCES tracks(video_id, codec, bitrate) ON DELETE CASCADE
);

CREATE INDEX IF NOT EXISTS idx_playlist_tracks_pos ON playlist_tracks(playlist_id, position);
"""

ROLE_ADMIN = "ADMIN"
ROLE_USER = "USER"

# Statuses (kept as constants here so callers don't drift)
QUEUED = "queued"
DOWNLOADING = "downloading"
MERGING = "merging"
TRANSCODING = "transcoding"
DONE = "done"
ERROR = "error"
INTERRUPTED = "interrupted"
CANCELLED = "cancelled"

ACTIVE_STATUSES = (QUEUED, DOWNLOADING, MERGING, TRANSCODING)


# ── Migrations ─────────────────────────────────────────────────────────────────
# Versioned, ordered, applied once each via `schema_meta.version`. Every step is
# still written idempotently (PRAGMA checks / IF [NOT] EXISTS) so a DB in any
# prior state — including one that pre-dates schema_meta — migrates cleanly. To
# evolve the schema: append a new (version, fn) entry; never edit a shipped one.

def _migrate_jobs_owner_id(conn: sqlite3.Connection) -> None:
    cols = {row["name"] for row in conn.execute("PRAGMA table_info(jobs)")}
    if "owner_id" not in cols:
        conn.execute("ALTER TABLE jobs ADD COLUMN owner_id TEXT")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_jobs_owner ON jobs(owner_id)")


def _migrate_tracks_album(conn: sqlite3.Connection) -> None:
    # CREATE TABLE IF NOT EXISTS won't alter a legacy `tracks` table, so add the
    # album columns by hand. The index is created after, once `album` is sure to
    # exist (indexing it inside the base schema would fail on an un-migrated DB).
    track_cols = {row["name"] for row in conn.execute("PRAGMA table_info(tracks)")}
    for col, decl in (
        ("album", "TEXT"),
        ("album_artist", "TEXT"),
        ("release_year", "INTEGER"),
    ):
        if col not in track_cols:
            conn.execute(f"ALTER TABLE tracks ADD COLUMN {col} {decl}")
    conn.execute("CREATE INDEX IF NOT EXISTS idx_tracks_album ON tracks(album)")


def _migrate_drop_track_likes(conn: sqlite3.Connection) -> None:
    # "Liked" and "in library" were merged; the table has been dead since.
    conn.execute("DROP INDEX IF EXISTS idx_track_likes_track")
    conn.execute("DROP INDEX IF EXISTS idx_track_likes_user")
    conn.execute("DROP TABLE IF EXISTS track_likes")


def _migrate_jobs_as_file(conn: sqlite3.Connection) -> None:
    # `as_file` records whether a job downloaded to device (file / zip) vs.
    # imported into the library. Persisted so retry can reproduce the original
    # flow instead of defaulting every audio/playlist retry to a library import.
    cols = {row["name"] for row in conn.execute("PRAGMA table_info(jobs)")}
    if "as_file" not in cols:
        conn.execute("ALTER TABLE jobs ADD COLUMN as_file INTEGER NOT NULL DEFAULT 0")


def _migrate_jobs_retry_inputs(conn: sqlite3.Connection) -> None:
    # The rest of what retry needs to replay a job faithfully. `own` was lost, so
    # retrying a catalog-only fetch silently favourited the track; `import_source`
    # was never stored at all, so a track-list import had nothing to replay and
    # was routed to the playlist handler, which rejected its sentinel url.
    cols = {row["name"] for row in conn.execute("PRAGMA table_info(jobs)")}
    if "own" not in cols:
        conn.execute("ALTER TABLE jobs ADD COLUMN own INTEGER NOT NULL DEFAULT 1")
    if "import_source" not in cols:
        conn.execute("ALTER TABLE jobs ADD COLUMN import_source TEXT")


def _migrate_jobs_retry_links(conn: sqlite3.Connection) -> None:
    # `playlist_id`: the playlist a download goes into, or the one a track-list
    # import made, so a retry fills the same one instead of a copy. `retried_as`:
    # the job a retry started, so the failed one can't be retried twice.
    cols = {row["name"] for row in conn.execute("PRAGMA table_info(jobs)")}
    if "playlist_id" not in cols:
        conn.execute("ALTER TABLE jobs ADD COLUMN playlist_id TEXT")
    if "retried_as" not in cols:
        conn.execute("ALTER TABLE jobs ADD COLUMN retried_as TEXT")


def _migrate_engine_tables(conn: sqlite3.Connection) -> None:
    # `plays` only holds listens that passed the ~20s gate, so the engine never
    # saw a skip. listen_events records how each track ended (complete / skip /
    # partial) and in which context it was started. related_cache persists
    # upstream radio lists across restarts so a YouTube outage degrades to stale
    # recommendations instead of none.
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS listen_events (
            user_id       TEXT NOT NULL,
            video_id      TEXT NOT NULL,
            at            TEXT NOT NULL,
            listened_sec  REAL,
            listened_frac REAL,
            outcome       TEXT NOT NULL,
            context       TEXT,
            session_id    TEXT
        );
        CREATE INDEX IF NOT EXISTS idx_listen_events_user_time ON listen_events(user_id, at);
        CREATE TABLE IF NOT EXISTS related_cache (
            seed       TEXT PRIMARY KEY,
            fetched_at REAL NOT NULL,
            payload    TEXT NOT NULL
        );
        """
    )


def _migrate_ytm_cache(conn: sqlite3.Connection) -> None:
    # YouTube Music's genre/mood pages, persisted so a restart doesn't refetch
    # all of them before Explore can rank anything.
    conn.execute(
        "CREATE TABLE IF NOT EXISTS ytm_cache ("
        " key TEXT PRIMARY KEY, fetched_at REAL NOT NULL, payload TEXT NOT NULL)"
    )


def _migrate_ytm_sync(conn: sqlite3.Connection) -> None:
    # The cookies belong to one Google account, so a single row says whose
    # library its history feeds. ytm_sync_seen remembers every song the sync has
    # looked at — including ones already owned — so a track the user removes
    # later is not brought back on the next pass.
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS ytm_sync (
            id          INTEGER PRIMARY KEY CHECK (id = 1),
            user_id     TEXT NOT NULL,
            username    TEXT NOT NULL,
            enabled     INTEGER NOT NULL DEFAULT 0,
            last_run_at TEXT,
            last_ok_at  TEXT,
            last_error  TEXT,
            last_added  INTEGER NOT NULL DEFAULT 0,
            total_added INTEGER NOT NULL DEFAULT 0
        );
        CREATE TABLE IF NOT EXISTS ytm_sync_seen (
            user_id       TEXT NOT NULL,
            video_id      TEXT NOT NULL,
            job_id        TEXT,
            attempts      INTEGER NOT NULL DEFAULT 0,
            first_seen_at TEXT NOT NULL,
            PRIMARY KEY (user_id, video_id)
        );
        """
    )


def _migrate_artists(conn: sqlite3.Connection) -> None:
    # Artists by YouTube Music channel id, so a stage name, its legal name and
    # its spelling variants collapse into one. artist_names maps any spelling
    # seen (folded) to an id, or to NULL once a search found nothing.
    # artist_credits remembers which tracks were already resolved.
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS artists (
            id         TEXT PRIMARY KEY,
            name       TEXT NOT NULL,
            image_url  TEXT,
            fetched_at REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS artist_names (
            name_key   TEXT PRIMARY KEY,
            artist_id  TEXT,
            checked_at REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS artist_credits (
            video_id   TEXT PRIMARY KEY,
            names      TEXT NOT NULL,
            checked_at REAL NOT NULL
        );
        """
    )


def _migrate_playlist_source_url(conn: sqlite3.Connection) -> None:
    # Imports wrote "Imported from <url>" as the description. The description
    # now holds the original playlist's own, and the link gets its column.
    cols = {row["name"] for row in conn.execute("PRAGMA table_info(playlists)")}
    if "source_url" not in cols:
        conn.execute("ALTER TABLE playlists ADD COLUMN source_url TEXT")
    conn.execute(
        """
        UPDATE playlists
           SET source_url = substr(description, 15), description = NULL
         WHERE source_url IS NULL
           AND description GLOB 'Imported from http*'
           AND instr(substr(description, 15), ' ') = 0
           AND instr(description, char(10)) = 0
        """
    )
    conn.execute(
        "UPDATE playlists SET description = NULL WHERE description = 'Imported via track-list import'"
    )


def _migrate_user_profiles(conn: sqlite3.Connection) -> None:
    # The account as HomeAuth last described it, rewritten on every login and
    # token refresh. One row per user, so the admin list can show everyone's.
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS user_profiles (
            user_id      TEXT PRIMARY KEY,
            name         TEXT,
            surname      TEXT,
            email        TEXT,
            mfa_enabled  INTEGER NOT NULL DEFAULT 0,
            member_since TEXT,
            avatar_path  TEXT,
            updated_at   TEXT NOT NULL
        )
        """
    )


def _migrate_session_client(conn: sqlite3.Connection) -> None:
    # Which app and version each signed-in device runs, as the app itself says
    # after starting or signing in. NULL until it does: builds from before this
    # never will.
    cols = {row["name"] for row in conn.execute("PRAGMA table_info(sessions)")}
    for name in ("client_platform", "client_variant", "client_version", "client_reported_at"):
        if name not in cols:
            conn.execute(f"ALTER TABLE sessions ADD COLUMN {name} TEXT")


def _migrate_legacy_host_hits(conn: sqlite3.Connection) -> None:
    # Who still comes in through an old domain (config.LEGACY_HOSTS), so it can
    # be dropped once nobody does. One row per device: `key` is a hash of the
    # session, or of the user agent for what comes without one (SideStore, a
    # signed-out browser).
    conn.execute(
        """
        CREATE TABLE IF NOT EXISTS legacy_host_hits (
            key           TEXT PRIMARY KEY,
            host          TEXT NOT NULL,
            username      TEXT,
            client        TEXT,
            user_agent    TEXT,
            last_path     TEXT,
            first_seen_at TEXT NOT NULL,
            last_seen_at  TEXT NOT NULL,
            hits          INTEGER NOT NULL
        )
        """
    )


def _migrate_video_history(conn: sqlite3.Connection) -> None:
    # The videos each user has watched and where they left them, one row per
    # video, so every device can resume and list them. Not music: the engine
    # never reads it, and it isn't one of WATCHED_TABLES.
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS video_history (
            user_id      TEXT NOT NULL,
            video_id     TEXT NOT NULL,
            title        TEXT,
            channel      TEXT,
            thumbnail    TEXT,
            duration_sec INTEGER,
            position_sec INTEGER NOT NULL DEFAULT 0,
            finished     INTEGER NOT NULL DEFAULT 0,
            watched_at   TEXT NOT NULL,
            PRIMARY KEY (user_id, video_id)
        );
        CREATE INDEX IF NOT EXISTS idx_video_history_user_time ON video_history(user_id, watched_at DESC);
        """
    )


def _migrate_youtube_account(conn: sqlite3.Connection) -> None:
    # «Conectar con Google» (docs/YOUTUBE-ACCOUNT.md): each user's link to their
    # Google account, what was read from it, the uploads of the channels they
    # follow (shared, one feed per channel) and the videos they dismissed from
    # "Para ti". None of it is music, and none is one of WATCHED_TABLES.
    conn.executescript(
        """
        CREATE TABLE IF NOT EXISTS youtube_links (
            user_id           TEXT PRIMARY KEY,
            link_id           TEXT NOT NULL,
            refresh_token     TEXT,
            channel_title     TEXT,
            channel_thumbnail TEXT,
            state             TEXT NOT NULL,
            error             TEXT,
            subscriptions     INTEGER NOT NULL DEFAULT 0,
            likes             INTEGER NOT NULL DEFAULT 0,
            linked_at         TEXT NOT NULL,
            synced_at         TEXT,
            next_sync_at      REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS youtube_oauth_states (
            state       TEXT PRIMARY KEY,
            user_id     TEXT NOT NULL,
            return_mode TEXT NOT NULL,
            verifier    TEXT NOT NULL,
            expires_at  REAL NOT NULL
        );
        CREATE TABLE IF NOT EXISTS youtube_subscriptions (
            user_id    TEXT NOT NULL,
            channel_id TEXT NOT NULL,
            title      TEXT,
            thumbnail  TEXT,
            PRIMARY KEY (user_id, channel_id)
        );
        CREATE INDEX IF NOT EXISTS idx_youtube_subscriptions_channel ON youtube_subscriptions(channel_id);
        CREATE TABLE IF NOT EXISTS youtube_likes (
            user_id      TEXT NOT NULL,
            video_id     TEXT NOT NULL,
            rank         INTEGER NOT NULL,
            title        TEXT,
            channel_id   TEXT,
            channel      TEXT,
            duration_sec INTEGER,
            PRIMARY KEY (user_id, video_id)
        );
        CREATE TABLE IF NOT EXISTS youtube_feeds (
            channel_id TEXT PRIMARY KEY,
            fetched_at REAL NOT NULL,
            ok         INTEGER NOT NULL
        );
        CREATE TABLE IF NOT EXISTS youtube_uploads (
            channel_id   TEXT NOT NULL,
            video_id     TEXT NOT NULL,
            title        TEXT,
            channel      TEXT,
            published_at TEXT NOT NULL,
            short        INTEGER NOT NULL DEFAULT 0,
            PRIMARY KEY (channel_id, video_id)
        );
        CREATE INDEX IF NOT EXISTS idx_youtube_uploads_time ON youtube_uploads(channel_id, published_at DESC);
        CREATE TABLE IF NOT EXISTS video_dismissed (
            user_id      TEXT NOT NULL,
            video_id     TEXT NOT NULL,
            channel      TEXT,
            dismissed_at TEXT NOT NULL,
            PRIMARY KEY (user_id, video_id)
        );
        """
    )


def _migrate_youtube_via_homeauth(conn: sqlite3.Connection) -> None:
    # The Google sign-in moved to HomeAuth (docs/YOUTUBE-ACCOUNT.md): MUSA no
    # longer keeps sign-ins in progress or anyone's refresh token.
    conn.execute("DROP TABLE IF EXISTS youtube_oauth_states")
    columns = {r[1] for r in conn.execute("PRAGMA table_info(youtube_links)")}
    if "refresh_token" in columns:
        conn.execute("ALTER TABLE youtube_links DROP COLUMN refresh_token")


# (version, migration_fn) in apply order. Bump past `current` runs only the new ones.
_MIGRATIONS: list[tuple[int, Any]] = [
    (1, _migrate_jobs_owner_id),
    (2, _migrate_tracks_album),
    (3, _migrate_drop_track_likes),
    (4, _migrate_jobs_as_file),
    (5, _migrate_jobs_retry_inputs),
    (6, _migrate_engine_tables),
    (7, _migrate_ytm_cache),
    (8, _migrate_ytm_sync),
    (9, _migrate_artists),
    (10, _migrate_playlist_source_url),
    (11, _migrate_user_profiles),
    (12, _migrate_session_client),
    (13, _migrate_jobs_retry_links),
    (14, _migrate_legacy_host_hits),
    (15, _migrate_video_history),
    (16, _migrate_youtube_account),
    (17, _migrate_youtube_via_homeauth),
]


def _run_migrations(conn: sqlite3.Connection) -> None:
    conn.execute("CREATE TABLE IF NOT EXISTS schema_meta (version INTEGER NOT NULL)")
    row = conn.execute("SELECT version FROM schema_meta LIMIT 1").fetchone()
    if row is None:
        conn.execute("INSERT INTO schema_meta (version) VALUES (0)")
        current = 0
    else:
        current = int(row["version"])
    for version, fn in _MIGRATIONS:
        if version > current:
            fn(conn)
            conn.execute("UPDATE schema_meta SET version = ?", (version,))
            current = version


def init() -> None:
    """Create the base schema, run pending migrations, then mark any jobs left
    mid-flight (from a crash/restart) as interrupted."""
    with _write() as conn:
        conn.executescript(_SCHEMA)
        _run_migrations(conn)
        conn.execute(
            f"UPDATE jobs SET status = '{INTERRUPTED}', error_message = ? "
            f"WHERE status IN ({','.join('?' * len(ACTIVE_STATUSES))})",
            ("interrupted by backend restart", *ACTIVE_STATUSES),
        )
    _local.triggers = None  # a migration may have rebuilt a watched table


# ── Helpers ───────────────────────────────────────────────────────────────────

def _now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _row_to_dict(row: sqlite3.Row | None) -> dict[str, Any] | None:
    return dict(row) if row is not None else None


# ── CRUD ──────────────────────────────────────────────────────────────────────

def create_job(
    *,
    job_id: str,
    url: str,
    format_code: str,
    is_playlist: bool = False,
    as_file: bool = False,
    resolution: str | None = None,
    ext: str | None = None,
    owner_id: str | None = None,
    own: bool = True,
    import_source: str | None = None,
    playlist_id: str | None = None,
) -> None:
    """`own`, `import_source` and `playlist_id` exist so retry can replay the
    job exactly — see `_migrate_jobs_retry_inputs`. `import_source` is the
    caller's pasted track list and must not be served back out; the job routes
    strip it."""
    with _write() as conn:
        conn.execute(
            """
            INSERT INTO jobs (
                id, url, format_code, status, progress_pct,
                is_playlist, as_file, resolution, ext, owner_id, own,
                import_source, playlist_id, created_at
            ) VALUES (?, ?, ?, ?, 0, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                job_id,
                url,
                format_code,
                QUEUED,
                1 if is_playlist else 0,
                1 if as_file else 0,
                resolution,
                ext,
                owner_id,
                1 if own else 0,
                import_source,
                playlist_id,
                _now(),
            ),
        )


def set_job_playlist(job_id: str, playlist_id: str) -> None:
    with _write() as conn:
        conn.execute("UPDATE jobs SET playlist_id = ? WHERE id = ?", (playlist_id, job_id))


# `retried_as` while the retry is being started, before its job has an id.
RETRY_STARTING = "starting"


def claim_retry(job_id: str) -> bool:
    """Take the job's one retry. False if another request already has: two taps
    at once, from two tabs or devices, mustn't both run it."""
    with _write() as conn:
        cur = conn.execute(
            "UPDATE jobs SET retried_as = ? WHERE id = ? AND retried_as IS NULL",
            (RETRY_STARTING, job_id),
        )
        return cur.rowcount == 1


def release_retry(job_id: str) -> None:
    """The retry couldn't start: the job can be retried again."""
    with _write() as conn:
        conn.execute(
            "UPDATE jobs SET retried_as = NULL WHERE id = ? AND retried_as = ?",
            (job_id, RETRY_STARTING),
        )


def mark_retried(job_id: str, new_job_id: str) -> None:
    with _write() as conn:
        conn.execute("UPDATE jobs SET retried_as = ? WHERE id = ?", (new_job_id, job_id))


def set_metadata(
    job_id: str,
    *,
    title: str | None = None,
    uploader: str | None = None,
    thumbnail_url: str | None = None,
    duration_sec: int | None = None,
    playlist_title: str | None = None,
    playlist_count: int | None = None,
) -> None:
    """Populate fields we only learn once yt-dlp has parsed the URL."""
    updates: list[str] = []
    params: list[Any] = []
    for key, val in (
        ("title", title),
        ("uploader", uploader),
        ("thumbnail_url", thumbnail_url),
        ("duration_sec", duration_sec),
        ("playlist_title", playlist_title),
        ("playlist_count", playlist_count),
    ):
        if val is not None:
            updates.append(f"{key} = ?")
            params.append(val)
    if not updates:
        return
    params.append(job_id)
    with _write() as conn:
        conn.execute(f"UPDATE jobs SET {', '.join(updates)} WHERE id = ?", params)


def mark_started(job_id: str) -> None:
    with _write() as conn:
        conn.execute(
            "UPDATE jobs SET status = ?, started_at = ? WHERE id = ?",
            (DOWNLOADING, _now(), job_id),
        )


def update_progress(job_id: str, progress_pct: float, status: str | None = None) -> None:
    with _write() as conn:
        if status:
            conn.execute(
                "UPDATE jobs SET progress_pct = ?, status = ? WHERE id = ?",
                (progress_pct, status, job_id),
            )
        else:
            conn.execute(
                "UPDATE jobs SET progress_pct = ? WHERE id = ?",
                (progress_pct, job_id),
            )


def finish(job_id: str, *, size_bytes: int | None = None) -> None:
    with _write() as conn:
        conn.execute(
            """
            UPDATE jobs
               SET status = ?, progress_pct = 100, size_bytes = ?, completed_at = ?
             WHERE id = ?
            """,
            (DONE, size_bytes, _now(), job_id),
        )


def fail(job_id: str, message: str) -> None:
    with _write() as conn:
        conn.execute(
            """
            UPDATE jobs
               SET status = ?, error_message = ?, completed_at = ?
             WHERE id = ?
            """,
            (ERROR, message, _now(), job_id),
        )


def cancel(job_id: str) -> None:
    with _write() as conn:
        conn.execute(
            "UPDATE jobs SET status = ?, completed_at = ? WHERE id = ?",
            (CANCELLED, _now(), job_id),
        )


def delete(job_id: str) -> None:
    with _write() as conn:
        conn.execute("DELETE FROM jobs WHERE id = ?", (job_id,))
        # A deleted retry gives the job it retried its retry back.
        conn.execute("UPDATE jobs SET retried_as = NULL WHERE retried_as = ?", (job_id,))


def get(job_id: str) -> dict[str, Any] | None:
    conn = _get_conn()
    row = conn.execute("SELECT * FROM jobs WHERE id = ?", (job_id,)).fetchone()
    return _row_to_dict(row)


def active_single_jobs(video_id: str) -> list[dict[str, Any]]:
    """Jobs under way for one video (not a playlist or a file) whose url names
    this video id, oldest first."""
    rows = _get_conn().execute(
        f"SELECT * FROM jobs WHERE status IN ({','.join('?' * len(ACTIVE_STATUSES))})"
        " AND is_playlist = 0 AND as_file = 0 AND instr(url, ?) > 0 ORDER BY created_at",
        (*ACTIVE_STATUSES, video_id),
    ).fetchall()
    return [dict(r) for r in rows]


def list_jobs(*, owner_id: str | None = None, limit: int = 200) -> list[dict[str, Any]]:
    """
    Return jobs sorted newest-first. If `owner_id` is given, restrict to that
    owner (USER scope). When None, return every job (ADMIN scope).
    """
    conn = _get_conn()
    if owner_id is None:
        rows = conn.execute(
            "SELECT * FROM jobs ORDER BY created_at DESC LIMIT ?", (limit,)
        ).fetchall()
    else:
        rows = conn.execute(
            "SELECT * FROM jobs WHERE owner_id = ? ORDER BY created_at DESC LIMIT ?",
            (owner_id, limit),
        ).fetchall()
    return [dict(r) for r in rows]


# ── Sessions ──────────────────────────────────────────────────────────────────

def create_session(
    *,
    session_id: str,
    user_id: str,
    username: str,
    role: str,
    access_token: str,
    refresh_cookie: str | None,
    access_expires_at: str,
) -> None:
    now = _now()
    with _write() as conn:
        conn.execute(
            """
            INSERT INTO sessions (
                id, user_id, username, role,
                access_token, refresh_cookie,
                access_expires_at, created_at, last_seen_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            """,
            (
                session_id, user_id, username, role,
                access_token, refresh_cookie,
                access_expires_at, now, now,
            ),
        )


def save_user_profile(
    user_id: str,
    *,
    name: str | None,
    surname: str | None,
    email: str | None,
    mfa_enabled: bool,
    member_since: str | None,
    avatar_path: str | None,
) -> None:
    with _write() as conn:
        conn.execute(
            """
            INSERT INTO user_profiles (
                user_id, name, surname, email, mfa_enabled, member_since, avatar_path, updated_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(user_id) DO UPDATE SET
                name = excluded.name,
                surname = excluded.surname,
                email = excluded.email,
                mfa_enabled = excluded.mfa_enabled,
                member_since = excluded.member_since,
                avatar_path = excluded.avatar_path,
                updated_at = excluded.updated_at
            """,
            (user_id, name, surname, email, int(mfa_enabled), member_since, avatar_path, _now()),
        )


def get_user_profile(user_id: str) -> dict[str, Any] | None:
    row = _get_conn().execute(
        "SELECT * FROM user_profiles WHERE user_id = ?", (user_id,)
    ).fetchone()
    return _row_to_dict(row)


def get_session(session_id: str) -> dict[str, Any] | None:
    conn = _get_conn()
    row = conn.execute(
        "SELECT * FROM sessions WHERE id = ?", (session_id,)
    ).fetchone()
    return _row_to_dict(row)


def user_identity(user_id: str) -> tuple[str, str] | None:
    """(username, role) as of the user's latest session, if they ever had one."""
    row = _get_conn().execute(
        "SELECT username, role FROM sessions WHERE user_id = ? ORDER BY last_seen_at DESC LIMIT 1",
        (user_id,),
    ).fetchone()
    return (row["username"], row["role"]) if row else None


def touch_session(session_id: str) -> None:
    with _write() as conn:
        conn.execute(
            "UPDATE sessions SET last_seen_at = ? WHERE id = ?",
            (_now(), session_id),
        )


def note_legacy_host(
    key: str, *, host: str, username: str | None, client: str | None,
    user_agent: str | None, path: str, hits: int,
) -> None:
    now = _now()
    with _write() as conn:
        conn.execute(
            """
            INSERT INTO legacy_host_hits
                (key, host, username, client, user_agent, last_path, first_seen_at, last_seen_at, hits)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(key) DO UPDATE SET
                host = excluded.host,
                username = COALESCE(excluded.username, username),
                client = COALESCE(excluded.client, client),
                user_agent = excluded.user_agent,
                last_path = excluded.last_path,
                last_seen_at = excluded.last_seen_at,
                hits = hits + excluded.hits
            """,
            (key, host, username, client, user_agent, path, now, now, hits),
        )


def legacy_host_hits(since: str) -> list[dict[str, Any]]:
    """Devices that came in through an old domain at or after `since`, latest first."""
    rows = _get_conn().execute(
        "SELECT * FROM legacy_host_hits WHERE last_seen_at >= ? ORDER BY last_seen_at DESC",
        (since,),
    ).fetchall()
    return [dict(r) for r in rows]


def update_session_tokens(
    session_id: str,
    *,
    access_token: str,
    access_expires_at: str,
    refresh_cookie: str | None = None,
    role: str | None = None,
    username: str | None = None,
) -> None:
    # Column names are fixed literals (never user input), so interpolating the
    # SET clause is safe; every value is still bound. role/username are updated
    # only when supplied, so a refresh re-syncs the identity HomeAuth returns.
    fields: list[str] = ["access_token = ?", "access_expires_at = ?", "last_seen_at = ?"]
    params: list[Any] = [access_token, access_expires_at, _now()]
    if refresh_cookie is not None:
        fields.append("refresh_cookie = ?")
        params.append(refresh_cookie)
    if role is not None:
        fields.append("role = ?")
        params.append(role)
    if username is not None:
        fields.append("username = ?")
        params.append(username)
    params.append(session_id)
    with _write() as conn:
        conn.execute(
            f"UPDATE sessions SET {', '.join(fields)} WHERE id = ?",
            params,
        )


def delete_session(session_id: str) -> None:
    with _write() as conn:
        conn.execute("DELETE FROM sessions WHERE id = ?", (session_id,))


def delete_expired_sessions(max_age_days: int) -> int:
    """Delete session rows unused for `max_age_days` (by last_seen_at, as the
    lifetime slides with use) and return how many were removed. Timestamps are
    UTC ISO-8601 at seconds precision, so a lexicographic `<` against the cutoff
    is monotonic in time. Keeps the sessions table (which holds live refresh
    credentials) from growing without bound and stops an expired cookie leaving
    a usable session behind."""
    cutoff = (datetime.now(timezone.utc) - timedelta(days=max_age_days)).isoformat(timespec="seconds")
    with _write() as conn:
        cur = conn.execute("DELETE FROM sessions WHERE last_seen_at < ?", (cutoff,))
        return cur.rowcount


def set_session_client(
    session_id: str, *, platform: str, version: str, variant: str | None
) -> None:
    """What the app behind this session runs. Reporting again overwrites."""
    with _write() as conn:
        conn.execute(
            """
            UPDATE sessions
               SET client_platform = ?, client_variant = ?, client_version = ?,
                   client_reported_at = ?
             WHERE id = ?
            """,
            (platform, variant, version, _now(), session_id),
        )


def admin_list_devices(*, seen_within_days: int, max_age_days: int) -> list[dict[str, Any]]:
    """One row per live session seen in the last `seen_within_days`, most
    recently seen first. Logout and a rejected refresh delete the row, so what's
    left to rule out is a session past its lifetime (`max_age_days` unused, the
    cookie's) and one whose access token ran out with no refresh cookie to
    renew it. Never exposes the session id: it's the cookie."""
    now = datetime.now(timezone.utc)
    seen_cutoff = (now - timedelta(days=min(seen_within_days, max_age_days))).isoformat(timespec="seconds")
    rows = _get_conn().execute(
        """
        SELECT username,
               client_platform    AS platform,
               client_variant     AS variant,
               client_version     AS version,
               last_seen_at,
               client_reported_at AS reported_at,
               created_at
          FROM sessions
         WHERE last_seen_at >= ?
           AND (refresh_cookie IS NOT NULL OR access_expires_at > ?)
         ORDER BY last_seen_at DESC
        """,
        (seen_cutoff, now.isoformat(timespec="seconds")),
    ).fetchall()
    return [dict(r) for r in rows]


# ── Music library ────────────────────────────────────────────────────────────

def get_track(video_id: str, codec: str, bitrate: str) -> dict[str, Any] | None:
    conn = _get_conn()
    row = conn.execute(
        "SELECT * FROM tracks WHERE video_id = ? AND codec = ? AND bitrate = ?",
        (video_id, codec, bitrate),
    ).fetchone()
    return _row_to_dict(row)


def register_track(
    *,
    video_id: str,
    codec: str,
    bitrate: str,
    title: str | None,
    artist: str | None,
    duration_sec: int | None,
    thumbnail_url: str | None,
    source_url: str,
    file_path: str,
    file_size: int | None,
    sha256: str | None,
    album: str | None = None,
    album_artist: str | None = None,
    release_year: int | None = None,
) -> None:
    """Idempotent: re-registering an existing track overwrites the row.

    `album`/`album_artist`/`release_year` use COALESCE on conflict so a later
    re-download that happens to carry less metadata (e.g. a flat playlist entry)
    never blanks out album info captured by an earlier richer extraction."""
    with _write() as conn:
        conn.execute(
            """
            INSERT INTO tracks (
                video_id, codec, bitrate, title, artist, album, album_artist,
                release_year, duration_sec, thumbnail_url, source_url, file_path,
                file_size, sha256, downloaded_at
            ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT(video_id, codec, bitrate) DO UPDATE SET
                title = excluded.title,
                artist = excluded.artist,
                album = COALESCE(excluded.album, tracks.album),
                album_artist = COALESCE(excluded.album_artist, tracks.album_artist),
                release_year = COALESCE(excluded.release_year, tracks.release_year),
                duration_sec = excluded.duration_sec,
                thumbnail_url = excluded.thumbnail_url,
                source_url = excluded.source_url,
                file_path = excluded.file_path,
                file_size = excluded.file_size,
                sha256 = excluded.sha256,
                downloaded_at = excluded.downloaded_at
            """,
            (
                video_id, codec, bitrate, title, artist, album, album_artist,
                release_year, duration_sec, thumbnail_url, source_url, file_path,
                file_size, sha256, _now(),
            ),
        )


def update_track_metadata(
    video_id: str,
    codec: str,
    bitrate: str,
    *,
    title: str | None = None,
    artist: str | None = None,
    album: str | None = None,
    album_artist: str | None = None,
    release_year: int | None = None,
) -> bool:
    """Partial metadata update for one master track — only the provided (non-
    None) fields are written; the file/sha/owners are untouched. Used by the
    admin metadata-backfill (and any future metadata-correction). Returns True
    iff a row was updated."""
    updates: list[str] = []
    params: list[Any] = []
    for col, val in (
        ("title", title),
        ("artist", artist),
        ("album", album),
        ("album_artist", album_artist),
        ("release_year", release_year),
    ):
        if val is not None:
            updates.append(f"{col} = ?")
            params.append(val)
    if not updates:
        return False
    params.extend([video_id, codec, bitrate])
    with _write() as conn:
        cur = conn.execute(
            f"UPDATE tracks SET {', '.join(updates)} "
            "WHERE video_id = ? AND codec = ? AND bitrate = ?",
            params,
        )
        return cur.rowcount > 0


def set_track_sha256(video_id: str, codec: str, bitrate: str, sha256: str) -> bool:
    """Backfill the content hash for a track after the fact. The hash is a full-
    file read that nothing reads on the hot path, so callers compute it off the
    download critical path and store it here once the file is already in place.
    Returns True iff the row still exists."""
    with _write() as conn:
        cur = conn.execute(
            "UPDATE tracks SET sha256 = ? "
            "WHERE video_id = ? AND codec = ? AND bitrate = ?",
            (sha256, video_id, codec, bitrate),
        )
        return cur.rowcount > 0


def list_track_covers() -> list[dict[str, Any]]:
    """Key and thumbnail of every track whose thumbnail is a YouTube frame."""
    rows = _get_conn().execute(
        "SELECT video_id, codec, bitrate, thumbnail_url FROM tracks WHERE thumbnail_url LIKE '%ytimg.com/%'"
    ).fetchall()
    return [dict(r) for r in rows]


def set_track_cover(video_id: str, old_url: str, new_url: str) -> int:
    """Swap a video's thumbnail where it still is `old_url`, so a download that
    landed meanwhile keeps its own. Returns the rows changed."""
    with _write() as conn:
        return conn.execute(
            "UPDATE tracks SET thumbnail_url = ? WHERE video_id = ? AND thumbnail_url = ?",
            (new_url, video_id, old_url),
        ).rowcount


def list_tracks_for_backfill(only_missing_album: bool = False) -> list[dict[str, Any]]:
    """Tracks (key + file_path + current artist/album) for the metadata backfill.
    `only_missing_album` restricts to rows that never captured an album — i.e.
    the tracks downloaded before the album columns existed."""
    conn = _get_conn()
    where = "WHERE album IS NULL OR album = ''" if only_missing_album else ""
    rows = conn.execute(
        f"SELECT video_id, codec, bitrate, file_path, title, artist, album FROM tracks {where}"
    ).fetchall()
    return [dict(r) for r in rows]


def link_owner(
    *,
    owner_id: str,
    video_id: str,
    codec: str,
    bitrate: str,
    source_playlist_title: str | None = None,
) -> None:
    """Idempotent: links a user to a track. Existing rows are left untouched
    so we don't overwrite an earlier `source_playlist_title`."""
    with _write() as conn:
        conn.execute(
            """
            INSERT OR IGNORE INTO track_owners (
                owner_id, video_id, codec, bitrate, added_at, source_playlist_title
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            (owner_id, video_id, codec, bitrate, _now(), source_playlist_title),
        )


def link_owner_many(owner_id: str, keys: list[tuple[str, str, str]]) -> int:
    """`link_owner` for many tracks in one transaction; the ones absent from
    the catalog are skipped. They share an `added_at`, so the library lists
    them in the order given (see list_library). Returns how many are new."""
    linked = 0
    now = _now()
    with _write() as conn:
        for video_id, codec, bitrate in keys:
            linked += conn.execute(
                """
                INSERT OR IGNORE INTO track_owners (
                    owner_id, video_id, codec, bitrate, added_at
                )
                SELECT ?, video_id, codec, bitrate, ? FROM tracks
                 WHERE video_id = ? AND codec = ? AND bitrate = ?
                """,
                (owner_id, now, video_id, codec, bitrate),
            ).rowcount
    return linked


def unlink_owner_many(owner_id: str, keys: list[tuple[str, str, str]]) -> int:
    """`unlink_owner` for many tracks. Returns how many were theirs."""
    unlinked = 0
    with _write() as conn:
        for video_id, codec, bitrate in keys:
            unlinked += conn.execute(
                """
                DELETE FROM track_owners
                 WHERE owner_id = ? AND video_id = ? AND codec = ? AND bitrate = ?
                """,
                (owner_id, video_id, codec, bitrate),
            ).rowcount
    return unlinked


def is_owned(owner_id: str, video_id: str, codec: str, bitrate: str) -> bool:
    conn = _get_conn()
    row = conn.execute(
        """
        SELECT 1 FROM track_owners
         WHERE owner_id = ? AND video_id = ? AND codec = ? AND bitrate = ?
         LIMIT 1
        """,
        (owner_id, video_id, codec, bitrate),
    ).fetchone()
    return row is not None


def count_owners(video_id: str, codec: str, bitrate: str) -> int:
    conn = _get_conn()
    row = conn.execute(
        """
        SELECT COUNT(*) AS n FROM track_owners
         WHERE video_id = ? AND codec = ? AND bitrate = ?
        """,
        (video_id, codec, bitrate),
    ).fetchone()
    return int(row["n"]) if row else 0


def unlink_owner(
    owner_id: str, video_id: str, codec: str, bitrate: str
) -> bool:
    """Remove a user from a track's owner list. The master `tracks` row and
    the underlying file are **always** preserved — catalog/library actions
    must not silently delete shared assets. Reclaiming orphans is a separate
    admin concern (see `delete_track_master`).

    Returns True iff a row was actually removed.
    """
    with _write() as conn:
        cur = conn.execute(
            """
            DELETE FROM track_owners
             WHERE owner_id = ? AND video_id = ? AND codec = ? AND bitrate = ?
            """,
            (owner_id, video_id, codec, bitrate),
        )
        return cur.rowcount > 0


def delete_track_master(video_id: str, codec: str, bitrate: str) -> str | None:
    """Hard-delete the master row + return its file_path so the caller can
    rm the physical file. Intended for admin cleanup of orphans, NOT for
    normal user-facing library removals."""
    with _write() as conn:
        row = conn.execute(
            "SELECT file_path FROM tracks WHERE video_id = ? AND codec = ? AND bitrate = ?",
            (video_id, codec, bitrate),
        ).fetchone()
        if row is None:
            return None
        conn.execute(
            "DELETE FROM tracks WHERE video_id = ? AND codec = ? AND bitrate = ?",
            (video_id, codec, bitrate),
        )
        return row["file_path"]


def list_library(owner_id: str, limit: int = 500) -> list[dict[str, Any]]:
    """Return the caller's library — joins track_owners with tracks."""
    conn = _get_conn()
    rows = conn.execute(
        """
        SELECT t.video_id, t.codec, t.bitrate, t.title, t.artist,
               t.album, t.album_artist, t.release_year, t.duration_sec,
               t.thumbnail_url, t.source_url, t.file_size,
               o.added_at, o.source_playlist_title
          FROM track_owners o
          JOIN tracks t
            ON t.video_id = o.video_id
           AND t.codec = o.codec
           AND t.bitrate = o.bitrate
         WHERE o.owner_id = ?
         ORDER BY o.added_at DESC, o.rowid
         LIMIT ?
        """,
        (owner_id, limit),
    ).fetchall()
    return [dict(r) for r in rows]


# ── Catalog (shared global view of `tracks`) ──────────────────────────────────

_CATALOG_SORTS = {
    'newest': 't.downloaded_at DESC',
    # "popular" used to be likes; after merging like↔library, popularity is the
    # number of users who have the track in their library (owner_count).
    'popular': 'owner_count DESC, t.downloaded_at DESC',
    'title':  "COALESCE(t.title, '') COLLATE NOCASE ASC",
    'artist': "COALESCE(t.artist, '') COLLATE NOCASE ASC, COALESCE(t.title, '') COLLATE NOCASE ASC",
}


def list_catalog(
    viewer_id: str,
    *,
    query: str | None = None,
    sort: str = 'newest',
    owned_only: bool = False,
    limit: int = 200,
    offset: int = 0,
) -> list[dict[str, Any]]:
    """Return every track in the shared registry, annotated with social state
    relative to `viewer_id`: `is_owned`, `owner_count`.

    `query` is an accent- and case-insensitive literal substring match against
    title/artist.
    `sort` is one of `_CATALOG_SORTS` keys; unknown values fall back to 'newest'.
    `owned_only` restricts results to tracks `viewer_id` has in their library —
    this is what powers the catalog's "mine" view (the former Library page).
    """
    order_by = _CATALOG_SORTS.get(sort, _CATALOG_SORTS['newest'])

    # owner_count (COUNT) and is_owned (per-viewer) used to be two correlated
    # subqueries evaluated per row — 600-1000 executions at the limits the
    # catalog/discover/radio/daily-mixes endpoints use. A single LEFT JOIN +
    # GROUP BY computes both in one pass (served by idx_track_owners_track).
    #
    # Param order must match the `?` order in the final SQL text: is_owned's
    # viewer in the SELECT, then the WHERE LIKE pair, then the owned_only HAVING
    # viewer, then LIMIT/OFFSET.
    conditions: list[str] = []
    where_params: list[Any] = []
    if query:
        conditions.append(
            r"(fold(t.title) LIKE ? ESCAPE '\' OR fold(t.artist) LIKE ? ESCAPE '\')"
        )
        term = _like_contains(query)
        where_params.extend([term, term])
    where = (" WHERE " + " AND ".join(conditions)) if conditions else ""

    having = ""
    having_params: list[Any] = []
    if owned_only:
        # Keep only tracks the viewer owns — a post-aggregate filter reusing the
        # same is_owned expression instead of a second correlated subquery.
        having = " HAVING MAX(CASE WHEN o.owner_id = ? THEN 1 ELSE 0 END) = 1"
        having_params.append(viewer_id)

    params: list[Any] = [viewer_id, *where_params, *having_params, limit, offset]

    conn = _get_conn()
    rows = conn.execute(
        f"""
        SELECT
            t.video_id, t.codec, t.bitrate, t.title, t.artist,
            t.album, t.album_artist, t.release_year, t.duration_sec,
            t.thumbnail_url, t.source_url, t.file_size, t.downloaded_at,
            COUNT(o.owner_id) AS owner_count,
            MAX(CASE WHEN o.owner_id = ? THEN 1 ELSE 0 END) AS is_owned
          FROM tracks t
          LEFT JOIN track_owners o
            ON o.video_id = t.video_id
           AND o.codec    = t.codec
           AND o.bitrate  = t.bitrate
          {where}
         GROUP BY t.video_id, t.codec, t.bitrate
         {having}
         ORDER BY {order_by}
         LIMIT ? OFFSET ?
        """,
        tuple(params),
    ).fetchall()
    return [dict(r) for r in rows]


def list_catalog_by_video_ids(
    viewer_id: str, video_ids: list[str]
) -> list[dict[str, Any]]:
    """Return catalog rows (same shape as `list_catalog`) for the given
    video_ids, annotated with `is_owned`/`owner_count` for `viewer_id`.

    Used by discover to detect search hits that are already in the catalog —
    even when their stored title/artist text doesn't match the query — so they
    surface as "add to library" (adopt, no re-download) rather than a fresh
    external download.
    """
    if not video_ids:
        return []
    placeholders = ",".join("?" for _ in video_ids)
    conn = _get_conn()
    rows = conn.execute(
        f"""
        SELECT {_TRACK_COLS}
          FROM tracks t
         WHERE t.video_id IN ({placeholders})
        """,
        (viewer_id, *video_ids),
    ).fetchall()
    return [dict(r) for r in rows]


def all_track_signatures() -> list[dict[str, Any]]:
    """Lightweight dedup index: one row per distinct video_id in the shared
    registry, with its title/artist.

    Discovery feeds (suggestions/discover) must exclude *every* track already on
    the server, not just a popular top-N — otherwise anything stored beyond that
    window resurfaces as a suggestion. This is the cheap full-coverage source for
    that filter: no owner join, no codec/bitrate fan-out (title/artist are stable
    across a video's encodings, so MAX collapses them to one row per video_id).
    """
    conn = _get_conn()
    rows = conn.execute(
        """
        SELECT video_id,
               MAX(title)  AS title,
               MAX(artist) AS artist
          FROM tracks
         GROUP BY video_id
        """
    ).fetchall()
    return [dict(r) for r in rows]


# ── Discovery read cache ────────────────────────────────────────────────────────
# Loading the home fires several discovery feeds at once (suggestions, daily-
# mixes, radio, albums), and each re-reads the same two heavy sources: the
# popular catalog top-N (a LEFT JOIN + GROUP BY over all of track_owners) and the
# full-table signature index. A short TTL collapses that burst — and back-to-back
# reloads within the window — to one query each. Staleness only delays a freshly
# added track showing up in *discovery* surfaces by up to the TTL; the catalog
# browse / "mine" view stay uncached and immediately fresh.
#
# Returned lists/rows are shared — callers MUST treat them as read-only.
_DISCOVERY_CACHE_TTL = 30.0

_popular_cache: dict[tuple[str, int], tuple[float, list[dict[str, Any]]]] = {}
_popular_lock = threading.Lock()


def popular_catalog(viewer_id: str, limit: int) -> list[dict[str, Any]]:
    """`list_catalog(sort='popular')` with a short per-viewer TTL cache. Per
    viewer because `is_owned` differs; the heavy owner aggregation is the shared
    cost the cache eliminates."""
    key = (viewer_id, limit)
    now = time.monotonic()
    with _popular_lock:
        hit = _popular_cache.get(key)
        if hit and hit[0] > now:
            return hit[1]
    rows = list_catalog(viewer_id, sort="popular", limit=limit, offset=0)
    with _popular_lock:
        _popular_cache[key] = (now + _DISCOVERY_CACHE_TTL, rows)
        if len(_popular_cache) > 256:
            for k in [k for k, v in _popular_cache.items() if v[0] <= now]:
                _popular_cache.pop(k, None)
    return rows


_signatures_cache: tuple[float, list[dict[str, Any]]] | None = None
_signatures_lock = threading.Lock()


def all_track_signatures_cached() -> list[dict[str, Any]]:
    """`all_track_signatures()` (global, viewer-independent) with a short TTL —
    it's a full-table scan that every home load otherwise repeats."""
    global _signatures_cache
    now = time.monotonic()
    with _signatures_lock:
        if _signatures_cache and _signatures_cache[0] > now:
            return _signatures_cache[1]
    rows = all_track_signatures()
    with _signatures_lock:
        _signatures_cache = (now + _DISCOVERY_CACHE_TTL, rows)
    return rows


# ── Play history ───────────────────────────────────────────────────────────────

# Reused SELECT for catalog-item-shaped rows. The single `?` is the viewer for
# the is_owned flag and must be the first bound param wherever this is spliced in.
_TRACK_COLS = """
    t.video_id, t.codec, t.bitrate, t.title, t.artist,
    t.album, t.album_artist, t.release_year, t.duration_sec,
    t.thumbnail_url, t.source_url, t.file_size, t.downloaded_at,
    (SELECT COUNT(*) FROM track_owners o2
      WHERE o2.video_id = t.video_id
        AND o2.codec    = t.codec
        AND o2.bitrate  = t.bitrate) AS owner_count,
    EXISTS(SELECT 1 FROM track_owners o3
            WHERE o3.owner_id = ?
              AND o3.video_id = t.video_id
              AND o3.codec    = t.codec
              AND o3.bitrate  = t.bitrate) AS is_owned
"""


def record_play(user_id: str, video_id: str, codec: str, bitrate: str, at: str | None = None) -> None:
    """Append a playback to the listening log. No-op safety: the FK to `tracks`
    means a play for a track that no longer exists raises — callers swallow it.
    `at` is when it was heard, for one logged later; now by default."""
    when = at or _now()
    event: dict = {}
    with _write(event) as conn:
        cur = conn.execute(
            "INSERT INTO plays (user_id, video_id, codec, bitrate, played_at)"
            " VALUES (?, ?, ?, ?, ?)",
            (user_id, video_id, codec, bitrate, when),
        )
        event.update(kind="play", rowid=cur.lastrowid, user_id=user_id, video_id=video_id, at=when)


def list_recent_plays(viewer_id: str, *, limit: int = 20) -> list[dict[str, Any]]:
    """Most recently played tracks (distinct), newest first — catalog-item shaped
    plus `last_played_at` and `play_count`."""
    conn = _get_conn()
    rows = conn.execute(
        f"""
        SELECT {_TRACK_COLS},
               MAX(p.played_at) AS last_played_at,
               COUNT(*)         AS play_count
          FROM plays p
          JOIN tracks t
            ON p.video_id = t.video_id
           AND p.codec    = t.codec
           AND p.bitrate  = t.bitrate
         WHERE p.user_id = ?
         GROUP BY t.video_id, t.codec, t.bitrate
         ORDER BY last_played_at DESC
         LIMIT ?
        """,
        (viewer_id, viewer_id, limit),
    ).fetchall()
    return [dict(r) for r in rows]


def play_counts(viewer_id: str, *, since: str | None = None) -> dict[str, int]:
    """Per-video play counts for a user as {video_id: count}. `since` is an ISO
    timestamp lower bound on played_at (None = all time). Collapses codec/bitrate
    (a video is the same song across encodings) so callers can blend a play
    signal keyed by video_id regardless of the stored quality. Read-only signal
    for recommendation scoring (see discovery)."""
    conn = _get_conn()
    where = "WHERE user_id = ?"
    params: list[Any] = [viewer_id]
    if since:
        where += " AND played_at >= ?"
        params.append(since)
    rows = conn.execute(
        f"SELECT video_id, COUNT(*) AS n FROM plays {where} GROUP BY video_id",
        tuple(params),
    ).fetchall()
    return {r["video_id"]: int(r["n"]) for r in rows}


def owned_playlist_artist_rows(viewer_id: str) -> list[dict[str, Any]]:
    """(title, artist) for the viewer's owned tracks that carry a source playlist
    label. Lets discovery build a soft "these artists appear on the same playlist"
    adjacency — a latent mood/genre grouping the co-credit graph misses. Read-only
    recommendation signal; empty when nothing was imported from a playlist."""
    conn = _get_conn()
    rows = conn.execute(
        """
        SELECT o.source_playlist_title AS title, t.artist AS artist
          FROM track_owners o
          JOIN tracks t
            ON t.video_id = o.video_id
           AND t.codec    = o.codec
           AND t.bitrate  = o.bitrate
         WHERE o.owner_id = ?
           AND o.source_playlist_title IS NOT NULL
           AND TRIM(o.source_playlist_title) != ''
           AND t.artist IS NOT NULL
           AND TRIM(t.artist) != ''
        """,
        (viewer_id,),
    ).fetchall()
    return [dict(r) for r in rows]


def list_tracks_by_artist(
    viewer_id: str, artist: str, *, limit: int = 40,
) -> list[dict[str, Any]]:
    """Catalog tracks featuring an artist, newest first — catalog-item shaped.
    Used to anchor daily mixes to an artist. `t.artist` is a ", "-joined credit
    string, so we match the anchor as a *member* of that list (wrapping both
    sides in the ", " delimiter) — that way "Lola Indigo" still matches a track
    stored as "Lola Indigo, La Zowi". A full joined anchor string matches too."""
    conn = _get_conn()
    # Escape LIKE wildcards so an artist name containing % or _ matches literally
    # rather than as a pattern (e.g. "50%" must not match "5000").
    artist_esc = artist.replace('\\', '\\\\').replace('%', '\\%').replace('_', '\\_')
    rows = conn.execute(
        f"""
        SELECT {_TRACK_COLS}
          FROM tracks t
         WHERE (', ' || t.artist || ', ') LIKE ('%, ' || ? || ', %') ESCAPE '\\' COLLATE NOCASE
         ORDER BY t.downloaded_at DESC
         LIMIT ?
        """,
        (viewer_id, artist_esc, limit),
    ).fetchall()
    return [dict(r) for r in rows]


def list_recent_additions(*, limit: int = 30) -> list[dict[str, Any]]:
    """Recent library adds across all users — the activity feed. Each row is a
    catalog track plus who added it (display name resolved from their most
    recent session) and when."""
    conn = _get_conn()
    rows = conn.execute(
        """
        SELECT o.owner_id, o.added_at,
               (SELECT s.username FROM sessions s
                 WHERE s.user_id = o.owner_id
                 ORDER BY s.last_seen_at DESC LIMIT 1) AS username,
               t.video_id, t.codec, t.bitrate, t.title, t.artist,
               t.album, t.album_artist, t.release_year, t.duration_sec,
               t.thumbnail_url, t.source_url, t.file_size, t.downloaded_at
          FROM track_owners o
          JOIN tracks t
            ON o.video_id = t.video_id
           AND o.codec    = t.codec
           AND o.bitrate  = t.bitrate
         ORDER BY o.added_at DESC
         LIMIT ?
        """,
        (limit,),
    ).fetchall()
    return [dict(r) for r in rows]


# ── Playlists ────────────────────────────────────────────────────────────────

PLAYLIST_PUBLIC = "public"
PLAYLIST_PRIVATE = "private"
_VISIBILITIES = {PLAYLIST_PUBLIC, PLAYLIST_PRIVATE}


def create_playlist(
    *,
    playlist_id: str,
    owner_id: str,
    name: str,
    description: str | None = None,
    visibility: str = PLAYLIST_PRIVATE,
    source_url: str | None = None,
) -> None:
    if visibility not in _VISIBILITIES:
        visibility = PLAYLIST_PRIVATE
    now = _now()
    with _write() as conn:
        conn.execute(
            """
            INSERT INTO playlists (
                id, owner_id, name, description, visibility,
                cover_url, source_url, created_at, updated_at
            ) VALUES (?, ?, ?, ?, ?, NULL, ?, ?, ?)
            """,
            (playlist_id, owner_id, name, description, visibility, source_url, now, now),
        )


def get_playlist(playlist_id: str) -> dict[str, Any] | None:
    conn = _get_conn()
    row = conn.execute(
        "SELECT * FROM playlists WHERE id = ?",
        (playlist_id,),
    ).fetchone()
    return _row_to_dict(row)


def update_playlist(
    playlist_id: str,
    *,
    name: str | None = None,
    description: str | None = None,
    visibility: str | None = None,
    cover_url: str | None = None,
) -> bool:
    """Partial update. Returns True iff a row was modified — False means the
    patch was empty. An empty `description` clears it. Raises ValueError on an
    invalid `visibility`; returning False for that used to discard the valid
    fields alongside it."""
    updates: list[str] = []
    params: list[Any] = []
    if name is not None:
        updates.append("name = ?")
        params.append(name)
    if description is not None:
        updates.append("description = ?")
        params.append(description or None)
    if visibility is not None:
        if visibility not in _VISIBILITIES:
            raise ValueError(f"invalid visibility: {visibility!r}")
        updates.append("visibility = ?")
        params.append(visibility)
    if cover_url is not None:
        updates.append("cover_url = ?")
        params.append(cover_url)
    if not updates:
        return False
    updates.append("updated_at = ?")
    params.append(_now())
    params.append(playlist_id)
    with _write() as conn:
        cur = conn.execute(
            f"UPDATE playlists SET {', '.join(updates)} WHERE id = ?",
            tuple(params),
        )
        return cur.rowcount > 0


def set_playlist_cover(playlist_id: str, cover_url: str | None) -> None:
    """Set or clear (None) a playlist's own cover."""
    with _write() as conn:
        conn.execute(
            "UPDATE playlists SET cover_url = ?, updated_at = ? WHERE id = ?",
            (cover_url, _now(), playlist_id),
        )


def delete_playlist(playlist_id: str) -> bool:
    with _write() as conn:
        cur = conn.execute("DELETE FROM playlists WHERE id = ?", (playlist_id,))
        return cur.rowcount > 0


def count_playlists(owner_id: str) -> int:
    """How many playlists this user owns — the create route caps it so one
    account can't fill the data volume with rows."""
    conn = _get_conn()
    row = conn.execute(
        "SELECT COUNT(*) AS n FROM playlists WHERE owner_id = ?", (owner_id,)
    ).fetchone()
    return int(row["n"]) if row else 0


def list_playlists(
    viewer_id: str,
    *,
    owner_id: str | None = None,
    limit: int = 200,
) -> list[dict[str, Any]]:
    """List playlists the viewer can see. By default returns all of theirs +
    every public playlist; when `owner_id` is set, scopes to that owner (still
    respecting visibility for non-owners).

    Each row is annotated with `track_count` and `is_owner`.
    """
    params: list[Any] = [viewer_id]
    where = ""
    if owner_id is not None:
        where = "WHERE p.owner_id = ? AND (p.owner_id = ? OR p.visibility = 'public')"
        params.extend([owner_id, viewer_id])
    else:
        where = "WHERE p.owner_id = ? OR p.visibility = 'public'"
        params.append(viewer_id)
    params.append(limit)

    conn = _get_conn()
    rows = conn.execute(
        f"""
        SELECT p.id, p.owner_id, p.name, p.description, p.visibility,
               p.cover_url, p.source_url, p.created_at, p.updated_at,
               (SELECT COUNT(*) FROM playlist_tracks pt WHERE pt.playlist_id = p.id) AS track_count,
               (p.owner_id = ?) AS is_owner
          FROM playlists p
          {where}
         ORDER BY p.updated_at DESC
         LIMIT ?
        """,
        tuple(params),
    ).fetchall()
    items = [dict(r) for r in rows]
    collages = _playlist_collages(conn, [it["id"] for it in items])
    for it in items:
        it["cover_urls"] = collages.get(it["id"], [])
    return items


COLLAGE_SIZE = 4
# Only the head of a playlist is scanned: one that opens with 50 tracks of the
# same album shows that album alone, like the detail page does.
_COLLAGE_SCAN = 50


def collage_covers(tracks: Iterable[dict[str, Any]], limit: int = COLLAGE_SIZE) -> list[str]:
    """First `limit` covers of distinct albums, in playlist order. Tracks of one
    album carry different thumbnail urls (one per video), so the album title is
    the key; a track without one counts as its own album. The frontend's
    `collageCovers` applies the same rule to the detail page."""
    seen: set[str] = set()
    out: list[str] = []
    for t in tracks:
        url = t.get("thumbnail_url")
        if not url:
            continue
        album = (t.get("album") or "").strip().lower()
        key = f"album:{album}" if album else f"url:{url}"
        if key in seen or f"url:{url}" in seen:
            continue
        seen.update((key, f"url:{url}"))
        out.append(url)
        if len(out) == limit:
            break
    return out


def _playlist_collages(conn: sqlite3.Connection, playlist_ids: list[str]) -> dict[str, list[str]]:
    if not playlist_ids:
        return {}
    marks = ",".join("?" * len(playlist_ids))
    rows = conn.execute(
        f"""
        SELECT playlist_id, album, thumbnail_url FROM (
            SELECT pt.playlist_id, t.album, t.thumbnail_url,
                   ROW_NUMBER() OVER (PARTITION BY pt.playlist_id ORDER BY pt.position) AS rn
              FROM playlist_tracks pt
              JOIN tracks t
                ON t.video_id = pt.video_id
               AND t.codec    = pt.codec
               AND t.bitrate  = pt.bitrate
             WHERE pt.playlist_id IN ({marks})
        )
         WHERE rn <= ?
         ORDER BY playlist_id, rn
        """,
        (*playlist_ids, _COLLAGE_SCAN),
    ).fetchall()
    by_playlist: dict[str, list[dict[str, Any]]] = {}
    for r in rows:
        by_playlist.setdefault(r["playlist_id"], []).append(dict(r))
    return {pid: collage_covers(tracks) for pid, tracks in by_playlist.items()}


def list_playlist_tracks(playlist_id: str) -> list[dict[str, Any]]:
    """Ordered tracks for a playlist, joined with `tracks` for display fields."""
    conn = _get_conn()
    rows = conn.execute(
        """
        SELECT t.video_id, t.codec, t.bitrate, t.title, t.artist,
               t.album, t.album_artist, t.release_year, t.duration_sec,
               t.thumbnail_url, t.source_url, t.file_size,
               pt.position, pt.added_at
          FROM playlist_tracks pt
          JOIN tracks t
            ON t.video_id = pt.video_id
           AND t.codec    = pt.codec
           AND t.bitrate  = pt.bitrate
         WHERE pt.playlist_id = ?
         ORDER BY pt.position ASC
        """,
        (playlist_id,),
    ).fetchall()
    return [dict(r) for r in rows]


def add_track_to_playlist(
    playlist_id: str, video_id: str, codec: str, bitrate: str,
) -> bool:
    """Append a track to the end of the playlist. Returns False if the track
    is already in the playlist, or the playlist is gone: deleted while a
    download was on its way to it, the download still ends well."""
    with _write() as conn:
        if conn.execute("SELECT 1 FROM playlists WHERE id = ?", (playlist_id,)).fetchone() is None:
            return False
        existing = conn.execute(
            """
            SELECT 1 FROM playlist_tracks
             WHERE playlist_id = ? AND video_id = ? AND codec = ? AND bitrate = ?
            """,
            (playlist_id, video_id, codec, bitrate),
        ).fetchone()
        if existing:
            return False
        row = conn.execute(
            "SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM playlist_tracks WHERE playlist_id = ?",
            (playlist_id,),
        ).fetchone()
        next_pos = int(row["next_pos"]) if row else 0
        conn.execute(
            """
            INSERT INTO playlist_tracks (
                playlist_id, video_id, codec, bitrate, position, added_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            (playlist_id, video_id, codec, bitrate, next_pos, _now()),
        )
        conn.execute(
            "UPDATE playlists SET updated_at = ? WHERE id = ?",
            (_now(), playlist_id),
        )
        return True


def _append_to_playlist(
    conn: sqlite3.Connection, playlist_id: str, keys: list[tuple[str, str, str]],
) -> int:
    row = conn.execute(
        "SELECT COALESCE(MAX(position), -1) + 1 AS next_pos FROM playlist_tracks WHERE playlist_id = ?",
        (playlist_id,),
    ).fetchone()
    pos = int(row["next_pos"]) if row else 0
    added = 0
    for video_id, codec, bitrate in keys:
        in_catalog = conn.execute(
            "SELECT 1 FROM tracks WHERE video_id = ? AND codec = ? AND bitrate = ?",
            (video_id, codec, bitrate),
        ).fetchone()
        if in_catalog is None:
            continue
        existing = conn.execute(
            """
            SELECT 1 FROM playlist_tracks
             WHERE playlist_id = ? AND video_id = ? AND codec = ? AND bitrate = ?
            """,
            (playlist_id, video_id, codec, bitrate),
        ).fetchone()
        if existing:
            continue
        conn.execute(
            """
            INSERT INTO playlist_tracks (
                playlist_id, video_id, codec, bitrate, position, added_at
            ) VALUES (?, ?, ?, ?, ?, ?)
            """,
            (playlist_id, video_id, codec, bitrate, pos, _now()),
        )
        pos += 1
        added += 1
    if added:
        conn.execute(
            "UPDATE playlists SET updated_at = ? WHERE id = ?",
            (_now(), playlist_id),
        )
    return added


def _drop_from_playlist(
    conn: sqlite3.Connection, playlist_id: str, keys: list[tuple[str, str, str]],
) -> int:
    removed = 0
    for video_id, codec, bitrate in keys:
        removed += conn.execute(
            """
            DELETE FROM playlist_tracks
             WHERE playlist_id = ? AND video_id = ? AND codec = ? AND bitrate = ?
            """,
            (playlist_id, video_id, codec, bitrate),
        ).rowcount
    if removed:
        conn.execute(
            "UPDATE playlists SET updated_at = ? WHERE id = ?",
            (_now(), playlist_id),
        )
    return removed


def add_tracks_to_playlist(
    playlist_id: str, keys: list[tuple[str, str, str]],
) -> int:
    """Append many tracks in one transaction (vs. N round-trips). Skips tracks
    already in the playlist or absent from the catalog. Returns how many were
    actually added."""
    if not keys:
        return 0
    with _write() as conn:
        return _append_to_playlist(conn, playlist_id, keys)


def remove_tracks_from_playlist(
    playlist_id: str, keys: list[tuple[str, str, str]],
) -> int:
    """Returns how many were in it."""
    if not keys:
        return 0
    with _write() as conn:
        return _drop_from_playlist(conn, playlist_id, keys)


def move_playlist_tracks(
    source_id: str, target_id: str, keys: list[tuple[str, str, str]],
) -> tuple[int, int]:
    """Take tracks out of one playlist and append them to another, both or
    neither. Only the ones really in the source move; one the target already
    has just leaves the source. Returns (added, removed)."""
    if not keys:
        return 0, 0
    with _write() as conn:
        there = {
            (r["video_id"], r["codec"], r["bitrate"])
            for r in conn.execute(
                "SELECT video_id, codec, bitrate FROM playlist_tracks WHERE playlist_id = ?",
                (source_id,),
            )
        }
        moving = [k for k in dict.fromkeys(keys) if k in there]
        added = _append_to_playlist(conn, target_id, moving)
        return added, _drop_from_playlist(conn, source_id, moving)


def remove_track_from_playlist(
    playlist_id: str, video_id: str, codec: str, bitrate: str,
) -> bool:
    with _write() as conn:
        cur = conn.execute(
            """
            DELETE FROM playlist_tracks
             WHERE playlist_id = ? AND video_id = ? AND codec = ? AND bitrate = ?
            """,
            (playlist_id, video_id, codec, bitrate),
        )
        if cur.rowcount > 0:
            conn.execute(
                "UPDATE playlists SET updated_at = ? WHERE id = ?",
                (_now(), playlist_id),
            )
            return True
        return False


def reorder_playlist(
    playlist_id: str,
    ordered_keys: list[tuple[str, str, str]],
) -> int:
    """Rewrite positions to match the given order. Keys not in the playlist are
    skipped silently; tracks not in `ordered_keys` keep their current relative
    order pushed to the tail. Returns the number of rows actually repositioned.

    Two-phase update so we don't trip the (playlist_id, position) uniqueness if
    we ever add it: first park everything in negative space, then assign final
    positions.
    """
    with _write() as conn:
        # Current tracks for this playlist.
        existing_rows = conn.execute(
            """
            SELECT video_id, codec, bitrate, position
              FROM playlist_tracks
             WHERE playlist_id = ?
             ORDER BY position ASC
            """,
            (playlist_id,),
        ).fetchall()
        existing = {(r["video_id"], r["codec"], r["bitrate"]): r["position"] for r in existing_rows}
        if not existing:
            return 0

        # Filter requested order to ones that exist.
        requested = [k for k in ordered_keys if k in existing]
        # Append leftovers in their original order so we don't lose them.
        seen = set(requested)
        tail = [
            (r["video_id"], r["codec"], r["bitrate"])
            for r in existing_rows
            if (r["video_id"], r["codec"], r["bitrate"]) not in seen
        ]
        final = requested + tail

        # Phase 1: shove everything into negative positions to avoid PK collisions.
        conn.execute(
            "UPDATE playlist_tracks SET position = -position - 1 WHERE playlist_id = ?",
            (playlist_id,),
        )
        # Phase 2: assign final positions.
        for new_pos, (vid, codec, bitrate) in enumerate(final):
            conn.execute(
                """
                UPDATE playlist_tracks SET position = ?
                 WHERE playlist_id = ? AND video_id = ? AND codec = ? AND bitrate = ?
                """,
                (new_pos, playlist_id, vid, codec, bitrate),
            )
        conn.execute(
            "UPDATE playlists SET updated_at = ? WHERE id = ?",
            (_now(), playlist_id),
        )
        return len(final)


# ── Admin ──────────────────────────────────────────────────────────────────────
# Platform-wide aggregates and management worklists. Reads only — destructive
# actions reuse the existing `count_owners` / `delete_track_master`. The HTTP
# route layer adds filesystem-derived fields (file_exists, on-disk byte sums)
# and the yt-dlp version; nothing here touches the disk.

_ADMIN_TRACK_SORTS = {
    'largest':  't.file_size DESC',
    'smallest': 't.file_size ASC',
    'newest':   't.downloaded_at DESC',
    'oldest':   't.downloaded_at ASC',
    'popular':  'owner_count DESC, t.downloaded_at DESC',
}


def admin_overview() -> dict[str, Any]:
    """Single-pass aggregate of platform totals for the admin Overview cards.

    Distinct users come from `sessions` (one identity may hold several sessions).
    `active_jobs` counts jobs in any in-flight status. The yt-dlp version is
    appended by the route, not here."""
    conn = _get_conn()
    active_q = ",".join("?" * len(ACTIVE_STATUSES))
    users = conn.execute(
        "SELECT COUNT(DISTINCT user_id) AS n FROM sessions"
    ).fetchone()
    tracks = conn.execute(
        "SELECT COUNT(*) AS n, COALESCE(SUM(file_size), 0) AS storage FROM tracks"
    ).fetchone()
    plays = conn.execute("SELECT COUNT(*) AS n FROM plays").fetchone()
    active_jobs = conn.execute(
        f"SELECT COUNT(*) AS n FROM jobs WHERE status IN ({active_q})",
        ACTIVE_STATUSES,
    ).fetchone()
    playlists = conn.execute("SELECT COUNT(*) AS n FROM playlists").fetchone()
    schema = conn.execute(
        "SELECT version FROM schema_meta LIMIT 1"
    ).fetchone()
    return {
        "users": int(users["n"]),
        "tracks": int(tracks["n"]),
        "storage_bytes": int(tracks["storage"]),
        "plays": int(plays["n"]),
        "active_jobs": int(active_jobs["n"]),
        "playlists": int(playlists["n"]),
        "schema_version": int(schema["version"]) if schema else 0,
    }


def admin_list_users() -> list[dict[str, Any]]:
    """Per-user roster: one row per distinct `sessions.user_id`. Username/role
    reflect the most recent session (by last_seen_at); `last_seen_at` is the max
    across sessions. Library/play counts are LEFT-JOINed from `track_owners`
    (owner_id) and `plays` (user_id), so a user with neither still appears."""
    conn = _get_conn()
    rows = conn.execute(
        """
        SELECT
            s.user_id AS user_id,
            (SELECT s2.username FROM sessions s2
              WHERE s2.user_id = s.user_id
              ORDER BY s2.last_seen_at DESC LIMIT 1) AS username,
            (SELECT s3.role FROM sessions s3
              WHERE s3.user_id = s.user_id
              ORDER BY s3.last_seen_at DESC LIMIT 1) AS role,
            MAX(s.last_seen_at) AS last_seen_at,
            (SELECT COUNT(*) FROM track_owners o
              WHERE o.owner_id = s.user_id) AS library_count,
            (SELECT COUNT(*) FROM plays p
              WHERE p.user_id = s.user_id) AS play_count,
            (SELECT u.avatar_path FROM user_profiles u
              WHERE u.user_id = s.user_id) AS avatar_path
          FROM sessions s
         GROUP BY s.user_id
         ORDER BY last_seen_at DESC
        """
    ).fetchall()
    return [dict(r) for r in rows]


def admin_list_tracks(
    *,
    sort: str = 'largest',
    limit: int = 200,
    offset: int = 0,
) -> list[dict[str, Any]]:
    """Catalog tracks for the storage-management table. Each row carries
    `owner_count` (users who have it in their library) and `playlist_count`
    (playlists that reference it) so the admin sees what a delete would affect.
    `sort` is one of `_ADMIN_TRACK_SORTS` (unknown → 'largest'). The route adds
    `file_exists` per row — no fs access here."""
    order_by = _ADMIN_TRACK_SORTS.get(sort, _ADMIN_TRACK_SORTS['largest'])
    conn = _get_conn()
    rows = conn.execute(
        f"""
        SELECT
            t.video_id, t.codec, t.bitrate, t.title, t.artist, t.album,
            t.duration_sec, t.file_path, t.file_size, t.downloaded_at,
            (SELECT COUNT(*) FROM track_owners o
              WHERE o.video_id = t.video_id
                AND o.codec    = t.codec
                AND o.bitrate  = t.bitrate) AS owner_count,
            (SELECT COUNT(*) FROM playlist_tracks pt
              WHERE pt.video_id = t.video_id
                AND pt.codec    = t.codec
                AND pt.bitrate  = t.bitrate) AS playlist_count
          FROM tracks t
         ORDER BY {order_by}
         LIMIT ? OFFSET ?
        """,
        (limit, offset),
    ).fetchall()
    return [dict(r) for r in rows]


def count_playlist_refs(video_id: str, codec: str, bitrate: str) -> int:
    """How many playlists reference this track. Deleting the master cascades
    playlist_tracks, so a delete must account for these (not just owners)."""
    conn = _get_conn()
    row = conn.execute(
        """
        SELECT COUNT(*) AS n FROM playlist_tracks
         WHERE video_id = ? AND codec = ? AND bitrate = ?
        """,
        (video_id, codec, bitrate),
    ).fetchone()
    return int(row["n"]) if row else 0


# ── Listening feedback / upstream cache (engine) ───────────────────────────────

LISTEN_OUTCOMES = ("complete", "skip", "partial")


def record_listen(
    user_id: str, video_id: str, *, listened_sec: float | None,
    listened_frac: float | None, outcome: str, context: str | None,
    session_id: str | None, at: str | None = None,
) -> None:
    """`at` is when the listen ended, for one reported late; now by default."""
    when = at or _now()
    event: dict = {}
    with _write(event) as conn:
        cur = conn.execute(
            "INSERT INTO listen_events (user_id, video_id, at, listened_sec,"
            " listened_frac, outcome, context, session_id) VALUES (?,?,?,?,?,?,?,?)",
            (user_id, video_id, when, listened_sec, listened_frac, outcome,
             context, session_id),
        )
        event.update(kind="listen", rowid=cur.lastrowid, user_id=user_id, video_id=video_id,
                     at=when, listened_frac=listened_frac, outcome=outcome)


def related_cache_get(seed: str) -> tuple[float, str] | None:
    row = _get_conn().execute(
        "SELECT fetched_at, payload FROM related_cache WHERE seed = ?", (seed,)
    ).fetchone()
    return (row[0], row[1]) if row else None


def ytm_cache_get(key: str) -> tuple[float, str] | None:
    row = _get_conn().execute(
        "SELECT fetched_at, payload FROM ytm_cache WHERE key = ?", (key,)
    ).fetchone()
    return (row[0], row[1]) if row else None


def ytm_cache_put(key: str, fetched_at: float, payload: str) -> None:
    with _write() as conn:
        conn.execute(
            "INSERT INTO ytm_cache (key, fetched_at, payload) VALUES (?,?,?)"
            " ON CONFLICT(key) DO UPDATE SET fetched_at=excluded.fetched_at,"
            " payload=excluded.payload",
            (key, fetched_at, payload),
        )


def related_cache_put(seed: str, fetched_at: float, payload: str) -> None:
    with _write() as conn:
        conn.execute(
            "INSERT INTO related_cache (seed, fetched_at, payload) VALUES (?,?,?)"
            " ON CONFLICT(seed) DO UPDATE SET fetched_at=excluded.fetched_at,"
            " payload=excluded.payload",
            (seed, fetched_at, payload),
        )


# ── YouTube Music history sync ─────────────────────────────────────────────────

def get_ytm_sync() -> dict[str, Any] | None:
    return _row_to_dict(_get_conn().execute("SELECT * FROM ytm_sync WHERE id = 1").fetchone())


def set_ytm_sync(*, user_id: str, username: str, enabled: bool) -> None:
    """Turn the sync on or off for `user_id`. Turning it on from another account
    hands the sync over and starts its counters afresh."""
    with _write() as conn:
        row = conn.execute("SELECT user_id FROM ytm_sync WHERE id = 1").fetchone()
        if row is None or row["user_id"] != user_id:
            conn.execute("DELETE FROM ytm_sync")
            conn.execute(
                "INSERT INTO ytm_sync (id, user_id, username, enabled) VALUES (1, ?, ?, ?)",
                (user_id, username, int(enabled)),
            )
        else:
            conn.execute(
                "UPDATE ytm_sync SET enabled = ?, username = ? WHERE id = 1",
                (int(enabled), username),
            )


def record_ytm_sync_run(*, error: str | None, added: int) -> None:
    now = _now()
    with _write() as conn:
        conn.execute(
            "UPDATE ytm_sync SET last_run_at = ?, last_error = ?, last_added = ?,"
            " total_added = total_added + ?,"
            " last_ok_at = CASE WHEN ? IS NULL THEN ? ELSE last_ok_at END"
            " WHERE id = 1",
            (now, error, added, added, error, now),
        )


def owned_video_ids(owner_id: str) -> set[str]:
    rows = _get_conn().execute(
        "SELECT DISTINCT video_id FROM track_owners WHERE owner_id = ?", (owner_id,)
    ).fetchall()
    return {r[0] for r in rows}


def ytm_sync_seen(user_id: str) -> dict[str, dict[str, Any]]:
    """Every song the sync has looked at for `user_id`, with the status of the
    last job it queued for it (None when it queued none, or the job is gone)."""
    rows = _get_conn().execute(
        "SELECT s.video_id, s.job_id, s.attempts, j.status AS job_status"
        " FROM ytm_sync_seen s LEFT JOIN jobs j ON j.id = s.job_id"
        " WHERE s.user_id = ?",
        (user_id,),
    ).fetchall()
    return {r["video_id"]: dict(r) for r in rows}


def mark_ytm_seen(*, user_id: str, video_id: str, job_id: str | None) -> None:
    """Remember a song; with a job id, also count it as a download attempt."""
    attempt = 1 if job_id else 0
    with _write() as conn:
        conn.execute(
            "INSERT INTO ytm_sync_seen (user_id, video_id, job_id, attempts, first_seen_at)"
            " VALUES (?, ?, ?, ?, ?)"
            " ON CONFLICT(user_id, video_id) DO UPDATE SET"
            " job_id = COALESCE(excluded.job_id, job_id),"
            " attempts = attempts + excluded.attempts",
            (user_id, video_id, job_id, attempt, _now()),
        )


# ── Artists (YouTube Music identity) ──────────────────────────────────────────

def fold(value: str) -> str:
    return _fold(value) or ""


def get_artist(artist_id: str) -> dict[str, Any] | None:
    return _row_to_dict(_get_conn().execute("SELECT * FROM artists WHERE id = ?", (artist_id,)).fetchone())


def upsert_artist(*, artist_id: str, name: str, image_url: str | None, fetched_at: float) -> None:
    with _write() as conn:
        conn.execute(
            "INSERT INTO artists (id, name, image_url, fetched_at) VALUES (?, ?, ?, ?)"
            " ON CONFLICT(id) DO UPDATE SET name = excluded.name,"
            " image_url = COALESCE(excluded.image_url, image_url), fetched_at = excluded.fetched_at",
            (artist_id, name, image_url, fetched_at),
        )


def artist_name(name_key: str) -> dict[str, Any] | None:
    return _row_to_dict(
        _get_conn().execute("SELECT * FROM artist_names WHERE name_key = ?", (name_key,)).fetchone()
    )


def map_artist_name(name_key: str, artist_id: str | None, checked_at: float) -> None:
    """Point a spelling at an artist. A known id is never overwritten by a miss."""
    if not name_key:
        return
    with _write() as conn:
        conn.execute(
            "INSERT INTO artist_names (name_key, artist_id, checked_at) VALUES (?, ?, ?)"
            " ON CONFLICT(name_key) DO UPDATE SET"
            " artist_id = COALESCE(excluded.artist_id, artist_id), checked_at = excluded.checked_at",
            (name_key, artist_id, checked_at),
        )


def get_artist_credits(video_id: str) -> list[str] | None:
    row = _get_conn().execute("SELECT names FROM artist_credits WHERE video_id = ?", (video_id,)).fetchone()
    return json.loads(row[0]) if row else None


def put_artist_credits(video_id: str, names: list[str], checked_at: float) -> None:
    with _write() as conn:
        conn.execute(
            "INSERT INTO artist_credits (video_id, names, checked_at) VALUES (?, ?, ?)"
            " ON CONFLICT(video_id) DO UPDATE SET names = excluded.names, checked_at = excluded.checked_at",
            (video_id, json.dumps(names, ensure_ascii=False), checked_at),
        )


def tracks_without_credits(limit: int) -> list[str]:
    rows = _get_conn().execute(
        "SELECT DISTINCT t.video_id FROM tracks t"
        " LEFT JOIN artist_credits c ON c.video_id = t.video_id"
        " WHERE c.video_id IS NULL ORDER BY t.downloaded_at DESC LIMIT ?",
        (limit,),
    ).fetchall()
    return [r[0] for r in rows]


def set_track_artist(video_id: str, artist: str) -> int:
    """Rewrite the credit string on every stored variant of a track."""
    with _write() as conn:
        cur = conn.execute(
            "UPDATE tracks SET artist = ? WHERE video_id = ? AND COALESCE(artist, '') != ?",
            (artist, video_id, artist),
        )
        return cur.rowcount


# ── Listening stats ────────────────────────────────────────────────────────────

def listen_log(user_id: str) -> list[tuple[str, str, float, bool]]:
    """Every listen as (video_id, at, seconds, estimated), oldest first.

    listen_events carry the time actually listened but only exist since the
    engine started recording them; before the user's first one, the play log
    is all there is, and a play is counted as the whole song."""
    conn = _get_conn()
    events = conn.execute(
        "SELECT video_id, at, COALESCE(listened_sec, 0) FROM listen_events"
        " WHERE user_id = ? ORDER BY at",
        (user_id,),
    ).fetchall()
    cutoff = events[0][1] if events else None
    sql = (
        "SELECT p.video_id, p.played_at, t.duration_sec FROM plays p"
        " JOIN tracks t ON t.video_id = p.video_id AND t.codec = p.codec AND t.bitrate = p.bitrate"
        " WHERE p.user_id = ? AND t.duration_sec IS NOT NULL"
    )
    params: list[Any] = [user_id]
    if cutoff:
        sql += " AND p.played_at < ?"
        params.append(cutoff)
    plays = conn.execute(sql + " ORDER BY p.played_at", params).fetchall()
    return [(r[0], r[1], float(r[2]), True) for r in plays] + [
        (r[0], r[1], float(r[2]), False) for r in events
    ]


def catalog_items(video_ids: list[str], viewer_id: str) -> dict[str, dict[str, Any]]:
    """Catalog rows by video id (the owned variant when there are several)."""
    out: dict[str, dict[str, Any]] = {}
    ids = list(dict.fromkeys(video_ids))
    conn = _get_conn()
    for i in range(0, len(ids), 500):
        chunk = ids[i:i + 500]
        rows = conn.execute(
            f"SELECT {_TRACK_COLS} FROM tracks t WHERE t.video_id IN ({','.join('?' * len(chunk))})"
            " ORDER BY is_owned",
            (viewer_id, *chunk),
        ).fetchall()
        for r in rows:
            out[r["video_id"]] = dict(r)
    return out


# ── Video history ──────────────────────────────────────────────────────────────
# Where each user left each video (docs/VIDEO.md). Upserted every few seconds
# while a video plays, so it stays out of the engine: no watched table, no event,
# and quiet writes.

VIDEO_HISTORY_MAX = 500
_VIDEO_HISTORY_COLS = "video_id, title, channel, thumbnail, duration_sec, position_sec, finished, watched_at"
_last_watched = {"at": datetime.min.replace(tzinfo=timezone.utc)}


def watched_iso(dt: datetime) -> str:
    """The one spelling of a `watched_at`, so the strings sort like the times.
    `Z` rather than `+00:00`: a `+` left unescaped in a query string arrives as
    a space."""
    return dt.astimezone(timezone.utc).strftime("%Y-%m-%dT%H:%M:%S.%fZ")


def _watched_now() -> str:
    # Never the same value twice, since the history is paged by it. Called
    # under the write lock.
    now = max(datetime.now(timezone.utc), _last_watched["at"] + timedelta(microseconds=1))
    _last_watched["at"] = now
    return watched_iso(now)


def video_finished(position: float, duration: int | None) -> bool:
    """Within the last 5 % of the video or its last 20 seconds."""
    return bool(duration) and position >= duration - max(20.0, 0.05 * duration)


def _video_history_row(row: sqlite3.Row) -> dict[str, Any]:
    out = dict(row)
    out["finished"] = bool(out["finished"])
    return out


def put_video_history(
    user_id: str, video_id: str, *, title: str | None, channel: str | None,
    thumbnail: str | None, duration_sec: int | None, position_sec: float,
) -> None:
    """Upsert the user's entry for a video, as watched now. What isn't sent is
    kept from the entry before; the position is clamped to the duration."""
    with _write(quiet=True) as conn:
        old = conn.execute(
            "SELECT title, channel, thumbnail, duration_sec FROM video_history"
            " WHERE user_id = ? AND video_id = ?",
            (user_id, video_id),
        ).fetchone()
        if old is not None:
            title = title or old["title"]
            channel = channel or old["channel"]
            thumbnail = thumbnail or old["thumbnail"]
            duration_sec = duration_sec or old["duration_sec"]
        position = max(0.0, position_sec)
        if duration_sec:
            position = min(position, float(duration_sec))
        conn.execute(
            f"""
            INSERT INTO video_history ({_VIDEO_HISTORY_COLS}, user_id)
            VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)
            ON CONFLICT (user_id, video_id) DO UPDATE SET
                title = excluded.title, channel = excluded.channel,
                thumbnail = excluded.thumbnail, duration_sec = excluded.duration_sec,
                position_sec = excluded.position_sec, finished = excluded.finished,
                watched_at = excluded.watched_at
            """,
            (video_id, title, channel, thumbnail, duration_sec, int(position),
             int(video_finished(position, duration_sec)), _watched_now(), user_id),
        )
        if old is None:
            # A new entry: past the cap, the oldest go.
            conn.execute(
                "DELETE FROM video_history WHERE user_id = ? AND watched_at < ("
                " SELECT watched_at FROM video_history WHERE user_id = ?"
                " ORDER BY watched_at DESC LIMIT 1 OFFSET ?)",
                (user_id, user_id, VIDEO_HISTORY_MAX - 1),
            )


def list_video_history(
    user_id: str, *, limit: int, before: str | None = None,
) -> tuple[list[dict[str, Any]], str | None]:
    """Newest first, and the `before` that gets the next page (None at the end)."""
    sql = f"SELECT {_VIDEO_HISTORY_COLS} FROM video_history WHERE user_id = ?"
    params: list[Any] = [user_id]
    if before:
        sql += " AND watched_at < ?"
        params.append(before)
    rows = _get_conn().execute(sql + " ORDER BY watched_at DESC LIMIT ?", (*params, limit + 1)).fetchall()
    items = [_video_history_row(r) for r in rows[:limit]]
    return items, items[-1]["watched_at"] if len(rows) > limit else None


def get_video_history(user_id: str, video_id: str) -> dict[str, Any] | None:
    row = _get_conn().execute(
        f"SELECT {_VIDEO_HISTORY_COLS} FROM video_history WHERE user_id = ? AND video_id = ?",
        (user_id, video_id),
    ).fetchone()
    return _video_history_row(row) if row else None


def video_history_seen(user_id: str) -> list[tuple[str, str | None]]:
    """Every (video_id, title) in the user's history, newest first."""
    return [
        (r[0], r[1]) for r in _get_conn().execute(
            "SELECT video_id, title FROM video_history WHERE user_id = ? ORDER BY watched_at DESC",
            (user_id,),
        )
    ]


def video_title(video_id: str) -> str | None:
    """A title anyone's history has for the video."""
    row = _get_conn().execute(
        "SELECT title FROM video_history WHERE video_id = ? AND title IS NOT NULL LIMIT 1",
        (video_id,),
    ).fetchone()
    return row[0] if row else None


def delete_video_history(user_id: str, video_id: str | None = None) -> None:
    """One entry, or all of the user's."""
    with _write(quiet=True) as conn:
        if video_id is None:
            conn.execute("DELETE FROM video_history WHERE user_id = ?", (user_id,))
        else:
            conn.execute("DELETE FROM video_history WHERE user_id = ? AND video_id = ?", (user_id, video_id))


# ── YouTube account ────────────────────────────────────────────────────────────
# «Conectar con Google» (docs/YOUTUBE-ACCOUNT.md). The link itself lives in
# HomeAuth; a row here says MUSA reads the user's account, and keeps what it
# read. Synced once a day per user and read by the Vídeos zone; nothing in
# memory follows these tables, so every write is quiet. No token is ever
# written here.

YOUTUBE_OK, YOUTUBE_REVOKED, YOUTUBE_ERROR = "ok", "revoked", "error"
_YOUTUBE_LINK_COLS = (
    "user_id, link_id, channel_title, channel_thumbnail, state, error,"
    " subscriptions, likes, linked_at, synced_at, next_sync_at"
)
VIDEO_DISMISSED_MAX = 1000


def youtube_link(user_id: str) -> dict[str, Any] | None:
    row = _get_conn().execute(
        f"SELECT {_YOUTUBE_LINK_COLS} FROM youtube_links WHERE user_id = ?", (user_id,),
    ).fetchone()
    return dict(row) if row else None


def youtube_link_create(user_id: str, *, link_id: str, next_sync_at: float) -> bool:
    """Start reading the user's account. False when it already was."""
    with _write(quiet=True) as conn:
        cur = conn.execute(
            "INSERT INTO youtube_links (user_id, link_id, state, linked_at, next_sync_at) VALUES (?, ?, ?, ?, ?)"
            " ON CONFLICT (user_id) DO NOTHING",
            (user_id, link_id, YOUTUBE_OK, _now(), next_sync_at),
        )
        return cur.rowcount > 0


def youtube_link_update(user_id: str, link_id: str, **fields: Any) -> bool:
    """Set some columns of the link, unless it was undone or replaced since
    `link_id` was read. False then."""
    allowed = {"state", "error", "next_sync_at"}
    if not fields or not set(fields) <= allowed:
        raise ValueError(f"unknown youtube_links fields: {sorted(set(fields) - allowed)}")
    sets = ", ".join(f"{k} = ?" for k in fields)
    with _write(quiet=True) as conn:
        cur = conn.execute(
            f"UPDATE youtube_links SET {sets} WHERE user_id = ? AND link_id = ?",
            (*fields.values(), user_id, link_id),
        )
        return cur.rowcount > 0


def youtube_store_sync(
    user_id: str, link_id: str, *, channel_title: str | None, channel_thumbnail: str | None,
    subscriptions: list[dict[str, Any]], likes: list[dict[str, Any]], next_sync_at: float,
) -> bool:
    """Replace what was read from the user's account, in one go. Nothing is
    written when the link was undone or replaced while the sync ran."""
    with _write(quiet=True) as conn:
        cur = conn.execute(
            """
            UPDATE youtube_links SET channel_title = ?, channel_thumbnail = ?, state = ?, error = NULL,
                   subscriptions = ?, likes = ?, synced_at = ?, next_sync_at = ?
             WHERE user_id = ? AND link_id = ?
            """,
            (channel_title, channel_thumbnail, YOUTUBE_OK, len(subscriptions), len(likes),
             _now(), next_sync_at, user_id, link_id),
        )
        if cur.rowcount == 0:
            return False
        conn.execute("DELETE FROM youtube_subscriptions WHERE user_id = ?", (user_id,))
        conn.executemany(
            "INSERT OR IGNORE INTO youtube_subscriptions (user_id, channel_id, title, thumbnail) VALUES (?, ?, ?, ?)",
            [(user_id, s["channel_id"], s.get("title"), s.get("thumbnail")) for s in subscriptions],
        )
        conn.execute("DELETE FROM youtube_likes WHERE user_id = ?", (user_id,))
        conn.executemany(
            "INSERT OR IGNORE INTO youtube_likes (user_id, video_id, rank, title, channel_id, channel, duration_sec)"
            " VALUES (?, ?, ?, ?, ?, ?, ?)",
            [(user_id, v["video_id"], i, v.get("title"), v.get("channel_id"), v.get("channel"), v.get("duration_sec"))
             for i, v in enumerate(likes)],
        )
        return True


def youtube_unlink(user_id: str) -> dict[str, Any] | None:
    """Forget the user's account: the link, what was read from it and their
    "No me interesa". Returns the link that was."""
    with _write(quiet=True) as conn:
        old = conn.execute(
            f"SELECT {_YOUTUBE_LINK_COLS} FROM youtube_links WHERE user_id = ?", (user_id,),
        ).fetchone()
        for table in ("youtube_links", "youtube_subscriptions", "youtube_likes", "video_dismissed"):
            conn.execute(f"DELETE FROM {table} WHERE user_id = ?", (user_id,))
        return dict(old) if old else None


def youtube_due(now: float, limit: int) -> list[str]:
    """Users whose daily sync is due, the longest overdue first. A revoked
    link waits for its owner to connect again."""
    return [
        r[0] for r in _get_conn().execute(
            "SELECT user_id FROM youtube_links WHERE state != ? AND next_sync_at <= ?"
            " ORDER BY next_sync_at LIMIT ?",
            (YOUTUBE_REVOKED, now, limit),
        )
    ]


def youtube_subscriptions(user_id: str) -> list[dict[str, Any]]:
    return [dict(r) for r in _get_conn().execute(
        "SELECT channel_id, title, thumbnail FROM youtube_subscriptions WHERE user_id = ?", (user_id,),
    )]


def youtube_likes(user_id: str) -> list[dict[str, Any]]:
    """The user's liked videos, the latest like first."""
    return [dict(r) for r in _get_conn().execute(
        "SELECT video_id, title, channel_id, channel, duration_sec FROM youtube_likes"
        " WHERE user_id = ? ORDER BY rank",
        (user_id,),
    )]


def youtube_stale_feeds(older_than: float, limit: int, user_id: str | None = None) -> list[str]:
    """Channels someone follows (or this user, when given) whose feed is older
    than `older_than` or was never read. Never read first; then those that
    uploaded most recently, which are the likeliest to have uploaded again."""
    who = "s.user_id = ?" if user_id else "1"
    params: list[Any] = [user_id] if user_id else []
    return [
        r[0] for r in _get_conn().execute(
            f"""
            SELECT s.channel_id FROM (SELECT DISTINCT channel_id FROM youtube_subscriptions s WHERE {who}) s
              LEFT JOIN youtube_feeds f ON f.channel_id = s.channel_id
             WHERE f.fetched_at IS NULL OR f.fetched_at < ?
             ORDER BY f.fetched_at IS NOT NULL,
                      (SELECT MAX(published_at) FROM youtube_uploads u WHERE u.channel_id = s.channel_id) DESC,
                      f.fetched_at
             LIMIT ?
            """,
            (*params, older_than, limit),
        )
    ]


def youtube_store_feed(channel_id: str, fetched_at: float, uploads: list[dict[str, Any]] | None) -> None:
    """A channel's latest uploads as its feed lists them. `None` is a feed that
    couldn't be read: what was there stays, and it isn't asked again for a while."""
    with _write(quiet=True) as conn:
        conn.execute(
            "INSERT INTO youtube_feeds (channel_id, fetched_at, ok) VALUES (?, ?, ?)"
            " ON CONFLICT (channel_id) DO UPDATE SET fetched_at = excluded.fetched_at, ok = excluded.ok",
            (channel_id, fetched_at, int(uploads is not None)),
        )
        if uploads is None:
            return
        conn.execute("DELETE FROM youtube_uploads WHERE channel_id = ?", (channel_id,))
        conn.executemany(
            "INSERT OR IGNORE INTO youtube_uploads (channel_id, video_id, title, channel, published_at, short)"
            " VALUES (?, ?, ?, ?, ?, ?)",
            [(channel_id, u["video_id"], u.get("title"), u.get("channel"), u["published_at"], int(bool(u.get("short"))))
             for u in uploads],
        )


def youtube_prune_feeds() -> None:
    """Drop the feeds of channels nobody follows any more."""
    with _write(quiet=True) as conn:
        for table in ("youtube_uploads", "youtube_feeds"):
            conn.execute(
                f"DELETE FROM {table} WHERE channel_id NOT IN (SELECT channel_id FROM youtube_subscriptions)"
            )


def youtube_feed_uploads(user_id: str, *, limit: int, since: str | None = None) -> list[dict[str, Any]]:
    """The newest uploads of the channels the user follows, newest first:
    no Shorts, nothing they finished watching."""
    sql = """
        SELECT u.video_id, u.title, COALESCE(u.channel, s.title) AS channel, u.channel_id, u.published_at,
               COALESCE(h.duration_sec, l.duration_sec) AS duration_sec
          FROM youtube_subscriptions s
          JOIN youtube_uploads u ON u.channel_id = s.channel_id
          LEFT JOIN video_history h ON h.user_id = s.user_id AND h.video_id = u.video_id
          LEFT JOIN youtube_likes l ON l.user_id = s.user_id AND l.video_id = u.video_id
         WHERE s.user_id = ? AND u.short = 0 AND COALESCE(h.finished, 0) = 0
    """
    params: list[Any] = [user_id]
    if since:
        sql += " AND u.published_at >= ?"
        params.append(since)
    rows = _get_conn().execute(sql + " ORDER BY u.published_at DESC, u.video_id LIMIT ?", (*params, limit))
    return [dict(r) for r in rows]


def video_history_signals(user_id: str) -> list[dict[str, Any]]:
    """Every history entry's channel, position and whether it was finished."""
    return [dict(r) for r in _get_conn().execute(
        "SELECT video_id, channel, position_sec, finished FROM video_history WHERE user_id = ?", (user_id,),
    )]


def video_channel_of(user_id: str, video_id: str) -> str | None:
    """A video's channel, from what the server keeps for this user: the uploads
    of the channels they follow, their likes, their history."""
    row = _get_conn().execute(
        """
        SELECT channel FROM (
            SELECT u.channel, 1 AS o FROM youtube_uploads u
              JOIN youtube_subscriptions s ON s.channel_id = u.channel_id AND s.user_id = ?
             WHERE u.video_id = ?
            UNION ALL SELECT channel, 2 FROM youtube_likes WHERE user_id = ? AND video_id = ?
            UNION ALL SELECT channel, 3 FROM video_history WHERE user_id = ? AND video_id = ?
        ) WHERE channel IS NOT NULL ORDER BY o LIMIT 1
        """,
        (user_id, video_id, user_id, video_id, user_id, video_id),
    ).fetchone()
    return row[0] if row else None


def video_dismiss(user_id: str, video_id: str, channel: str | None) -> None:
    """"No me interesa": the video, and the channel it came from. Past the cap
    the oldest go."""
    with _write(quiet=True) as conn:
        conn.execute(
            "INSERT INTO video_dismissed (user_id, video_id, channel, dismissed_at) VALUES (?, ?, ?, ?)"
            " ON CONFLICT (user_id, video_id) DO UPDATE SET"
            " channel = COALESCE(excluded.channel, video_dismissed.channel), dismissed_at = excluded.dismissed_at",
            (user_id, video_id, channel, _watched_now()),
        )
        conn.execute(
            "DELETE FROM video_dismissed WHERE user_id = ? AND dismissed_at < ("
            " SELECT dismissed_at FROM video_dismissed WHERE user_id = ?"
            " ORDER BY dismissed_at DESC LIMIT 1 OFFSET ?)",
            (user_id, user_id, VIDEO_DISMISSED_MAX - 1),
        )


def video_dismissed(user_id: str) -> dict[str, str | None]:
    """{video_id: channel} of everything the user dismissed."""
    return {r[0]: r[1] for r in _get_conn().execute(
        "SELECT video_id, channel FROM video_dismissed WHERE user_id = ?", (user_id,),
    )}


def video_dismissed_clear(user_id: str) -> None:
    with _write(quiet=True) as conn:
        conn.execute("DELETE FROM video_dismissed WHERE user_id = ?", (user_id,))
