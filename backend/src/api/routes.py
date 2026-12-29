import asyncio
import concurrent.futures
import functools
import hashlib
import httpx
import os
import re
import shutil
import tempfile
import threading
import time
import traceback
import uuid
import zipfile
from concurrent.futures import ThreadPoolExecutor
from contextlib import asynccontextmanager
from datetime import datetime, timedelta, timezone
from typing import Annotated, Callable, Literal
from urllib.parse import parse_qs, urlparse

import yt_dlp

from fastapi import BackgroundTasks, Depends, FastAPI, HTTPException, Query, Request, WebSocket, WebSocketDisconnect
from fastapi.middleware.cors import CORSMiddleware
from fastapi.responses import FileResponse, JSONResponse, Response, StreamingResponse
from fastapi.staticfiles import StaticFiles
from pydantic import BaseModel, Field, field_validator
from starlette.concurrency import run_in_threadpool

from src import (
    artists,
    auth,
    config,
    connect,
    covers,
    db,
    explore,
    media_token as media_token_mod,
    rate_limit,
    search as search_mod,
    spotify,
    stats,
    ytDownloaderFunctions,
    youtube_account,
    ytm_sync,
    ytmusic,
)
from src.api.admin_routes import router as admin_router
from src.api.app_routes import router as app_router
from src.api.auth_routes import router as auth_router
from src.api.video_routes import router as video_router
from src.api.youtube_routes import router as youtube_router
from src.auth import CurrentUser, SessionCookieSent, current_user, media_user, media_user_for, require_admin
from src.extraction_pool import run_extraction
from src.legacy_host import LegacyHostSeen
from src.discovery import record_roll, roll_exclusions
from src.engine import artist as engine_artist
from src.engine import model as engine_model
from src.engine import queue as engine_queue
from src.engine import recommend as engine_recommend
from src.engine import related as engine_related
from src.engine import search as engine_search


def _ensure_owner(job: dict, user: CurrentUser) -> None:
    """403 unless the caller owns the job (ADMIN bypasses)."""
    if user.is_admin:
        return
    if job.get("owner_id") != user.user_id:
        raise HTTPException(status_code=403, detail="not your job")


# Columns kept so retry can replay a job, never part of its API representation.
# `import_source` is the caller's own pasted track list, and an admin lists
# every user's jobs.
_JOB_INTERNAL_COLS = ("import_source",)


def _public_job(row: dict) -> dict:
    return {k: v for k, v in row.items() if k not in _JOB_INTERNAL_COLS}


# yt-dlp and httpx error strings routinely carry the resolved cookiefile path
# (`/tmp/yt-cookies-*.txt`), the cache dir, and signed googlevideo URLs. Those
# used to be handed straight to the client and persisted in `jobs.error_message`,
# disclosing the server's filesystem layout to any authenticated user. The full
# text still goes to the server log.
_REDACTIONS = (
    (re.compile(r"""https?://[^\s"']*googlevideo\.com[^\s"']*"""), "<media-url>"),
    (re.compile(r"""(?<![\w.])/(?:tmp|home|root|app|var|usr|etc)/[^\s"':,)]*"""), "<path>"),
    (re.compile(r"""[A-Za-z]:\\[^\s"':,)]*"""), "<path>"),
)
_ERROR_MAX_CHARS = 300


def safe_error(e: object) -> str:
    """User-facing text for an upstream failure: paths and signed URLs stripped,
    length bounded. Log the original separately when you need it."""
    text = str(e).strip() or "unexpected error"
    for pattern, replacement in _REDACTIONS:
        text = pattern.sub(replacement, text)
    text = " ".join(text.split())
    if len(text) > _ERROR_MAX_CHARS:
        text = text[: _ERROR_MAX_CHARS - 1].rstrip() + "…"
    return text


@asynccontextmanager
async def lifespan(app: FastAPI):
    """Startup/shutdown. Replaces the deprecated @app.on_event handlers: init the
    DB + log the runtime posture, sweep stale tmp dirs, then run the tmp reaper
    loop for the app's lifetime (cancelled on shutdown)."""
    _startup_init()
    await asyncio.to_thread(_reap_startup_tmpdirs)
    reaper = asyncio.create_task(_reaper_loop())
    ytm = asyncio.create_task(ytm_sync.loop(_enqueue_ytm_play))
    credits = asyncio.create_task(artists.repair_loop())
    youtube = asyncio.create_task(youtube_account.loop())
    try:
        yield
    finally:
        reaper.cancel()
        ytm.cancel()
        credits.cancel()
        youtube.cancel()


# `/api/file` serves a completed job's own bytes, so it takes the narrow,
# seconds-long token rather than the hour-long streaming one.
file_media_user = media_user_for(media_token_mod.SCOPE_FILE)

app = FastAPI(title="YT Downloader", lifespan=lifespan)


class _BodySizeLimit:
    """Reject oversized request bodies. Neither FastAPI nor uvicorn caps this.

    Pure ASGI rather than an http middleware: the body must stay a stream for
    the handler, and `BaseHTTPMiddleware` gives no way to read it and put it
    back. `content-length` is only a claim, so the bytes are counted as they
    arrive — a chunked request can omit the header entirely."""

    def __init__(self, app, max_bytes: int) -> None:
        self.app = app
        self.max_bytes = max_bytes

    async def __call__(self, scope, receive, send) -> None:
        if scope["type"] != "http":
            await self.app(scope, receive, send)
            return

        for key, value in scope.get("headers") or ():
            if key == b"content-length":
                try:
                    declared = int(value)
                except ValueError:
                    break
                if declared > self.max_bytes:
                    await self._too_large(send)
                    return
                break

        state = {"received": 0, "exceeded": False}

        async def guarded_receive():
            message = await receive()
            if message.get("type") == "http.request":
                state["received"] += len(message.get("body", b""))
                if state["received"] > self.max_bytes:
                    state["exceeded"] = True
                    # Cut the stream short; the handler unwinds and our own
                    # response goes out instead of whatever it was writing.
                    return {"type": "http.disconnect"}
            return message

        async def guarded_send(message) -> None:
            if state["exceeded"]:
                return
            await send(message)

        try:
            await self.app(scope, guarded_receive, guarded_send)
        except Exception:
            if not state["exceeded"]:
                raise
        if state["exceeded"]:
            await self._too_large(send)

    @staticmethod
    async def _too_large(send) -> None:
        body = b'{"detail":"request too large"}'
        await send({
            "type": "http.response.start",
            "status": 413,
            "headers": [
                (b"content-type", b"application/json"),
                (b"content-length", str(len(body)).encode()),
            ],
        })
        await send({"type": "http.response.body", "body": body})


app.add_middleware(_BodySizeLimit, max_bytes=config.MAX_REQUEST_BYTES)
app.add_middleware(SessionCookieSent)
app.add_middleware(LegacyHostSeen)

if config.FRONTEND_ORIGIN:
    app.add_middleware(
        CORSMiddleware,
        allow_origins=[config.FRONTEND_ORIGIN],
        allow_credentials=True,
        allow_methods=["*"],
        allow_headers=["*"],
    )

app.include_router(auth_router)
app.include_router(admin_router)
app.include_router(app_router)
app.include_router(video_router)
app.include_router(youtube_router)

# SPA assets (compiled by Vite). In dev the SPA runs on its own port and this
# mount stays empty; in the Docker image the multi-stage build drops dist/ at
# YTDL_FRONTEND_DIST. The catch-all at the bottom serves index.html.
_FRONTEND_DIST = os.environ.get("YTDL_FRONTEND_DIST", "")


class _ImmutableStatic(StaticFiles):
    # Vite asset filenames embed a content hash (e.g. main-abc123.js), so they
    # can be cached forever — the filename changes whenever the contents do.
    async def get_response(self, path, scope):
        response = await super().get_response(path, scope)
        response.headers["Cache-Control"] = "public, max-age=31536000, immutable"
        return response


if _FRONTEND_DIST and os.path.isdir(os.path.join(_FRONTEND_DIST, "assets")):
    app.mount(
        "/assets",
        _ImmutableStatic(directory=os.path.join(_FRONTEND_DIST, "assets")),
        name="spa-assets",
    )


def _startup_init():
    import logging
    log = logging.getLogger("uvicorn.error")
    db.init()
    log.info("yt-dlp version: %s", yt_dlp.version.__version__)
    if config.DEV_AUTH_BYPASS:
        banner = "█" * 60
        log.warning("\n%s\n  DEV_AUTH_BYPASS=1 — every request is treated as ADMIN.\n  DO NOT run this build in production.\n%s", banner, banner)
    # Cookies: YouTube blocks datacenter IPs without an authenticated session.
    # Surface the resolution outcome at startup so prod misconfig is loud.
    resolved = ytDownloaderFunctions._resolve_cookies_file()
    if resolved:
        if config.YT_COOKIES_DATA and ytDownloaderFunctions._COOKIES_DATA_PATH:
            log.info(
                "yt-dlp cookies: loaded from YT_COOKIES_DATA env var (base64, %d bytes encoded)",
                len(config.YT_COOKIES_DATA),
            )
        else:
            log.info("yt-dlp cookies: loaded from %s", resolved)
    elif config.YT_COOKIES_DATA and ytDownloaderFunctions._COOKIES_DATA_ERROR:
        log.warning(
            "yt-dlp cookies: YT_COOKIES_DATA could not be decoded (%s). "
            "It must be base64-encoded — `base64 -w0 cookies.txt` and paste the output.",
            ytDownloaderFunctions._COOKIES_DATA_ERROR,
        )
    elif config.YT_COOKIES_FILE:
        log.warning(
            "yt-dlp cookies: YT_COOKIES_FILE=%s is set but the file does not exist — "
            "YouTube will likely block extraction.",
            config.YT_COOKIES_FILE,
        )
    else:
        log.warning(
            "yt-dlp cookies: none configured. Fine on a residential IP; on a VPS "
            "YouTube will block extraction with 'Sign in to confirm you're not a bot'."
        )


# ── In-memory job runtime (file paths, progress fan-out, cancel flags) ────────


class _ProgressHub:
    """Fan-out of a job's progress events to any number of live WebSocket
    subscribers.

    The (sync) download worker calls `put()` exactly like it used to with a
    single Queue; each connected client instead subscribes its own asyncio.Queue,
    so two tabs on the same job don't steal each other's events and a terminal
    event reaches them all. Events published with no subscribers are dropped — a
    late subscriber gets the DB snapshot for current state on connect, then live
    events from that point (unchanged from the old single-consumer behaviour).
    Bridging is thread-safe: the worker thread hands each event to the
    subscriber's own event loop via call_soon_threadsafe, so no thread blocks.
    """

    def __init__(self, job_id: str | None = None) -> None:
        self._subs: dict[asyncio.Queue, asyncio.AbstractEventLoop] = {}
        self._lock = threading.Lock()
        self._job_id = job_id
        self._metadata: dict | None = None
        self._terminal: dict | None = None
        self._on_end: list[Callable[[dict], None]] = []

    def put(self, event: dict) -> None:
        ended: list[Callable[[dict], None]] = []
        with self._lock:
            items = list(self._subs.items())
            kind = event.get("type")
            if kind == "metadata":
                self._metadata = event
            elif kind in _TERMINAL_EVENTS:
                self._terminal = event
                ended, self._on_end = self._on_end, []
                if self._job_id:
                    _remember_end(self._job_id, self._metadata, event)
        for fn in ended:
            try:
                fn(event)
            except Exception:
                traceback.print_exc()
        for q, loop in items:
            try:
                loop.call_soon_threadsafe(q.put_nowait, event)
            except RuntimeError:
                pass  # subscriber's loop already closed — it's gone

    def subscribe(self, loop: asyncio.AbstractEventLoop) -> asyncio.Queue:
        q: asyncio.Queue = asyncio.Queue()
        with self._lock:
            self._subs[q] = loop
        return q

    def unsubscribe(self, q: asyncio.Queue) -> None:
        with self._lock:
            self._subs.pop(q, None)

    def replay(self) -> tuple[dict | None, dict | None]:
        with self._lock:
            return self._metadata, self._terminal

    def on_end(self, fn: Callable[[dict], None]) -> None:
        """Call `fn` with the terminal event once the job ends (right away if it
        has), before any subscriber hears of it."""
        with self._lock:
            terminal = self._terminal
            if terminal is None:
                self._on_end.append(fn)
                return
        fn(terminal)


_TERMINAL_EVENTS = ("done", "error", "cancelled")

# A job can finish before its client opens /ws/progress (a cached track, an
# import where nothing matches), and most jobs drop their runtime entry when
# they end. The DB row has the status but not the outcome (filename, import
# tallies), so keep the last metadata + terminal event of recent jobs for late
# subscribers.
_ENDS_TTL_S = 900
_ENDS_MAX = 256
_recent_ends: dict[str, tuple[float, dict | None, dict]] = {}
_recent_ends_lock = threading.Lock()


def _remember_end(job_id: str, metadata: dict | None, terminal: dict) -> None:
    now = time.monotonic()
    with _recent_ends_lock:
        _recent_ends[job_id] = (now, metadata, terminal)
        if len(_recent_ends) > _ENDS_MAX:
            for k in [k for k, (t, _, _) in _recent_ends.items() if now - t > _ENDS_TTL_S]:
                del _recent_ends[k]
            while len(_recent_ends) > _ENDS_MAX:
                del _recent_ends[next(iter(_recent_ends))]


def _recent_end(job_id: str) -> tuple[dict | None, dict | None]:
    with _recent_ends_lock:
        hit = _recent_ends.get(job_id)
    if hit is None or time.monotonic() - hit[0] > _ENDS_TTL_S:
        return None, None
    return hit[1], hit[2]


# job_id -> {"queue": _ProgressHub, "file_path": str | None, "tmp_dir": str}
_jobs: dict[str, dict] = {}
_cancelled: set[str] = set()

# Bounded pool for background download jobs. Each job is a seconds-to-minutes
# yt-dlp + ffmpeg pipeline; spawning one thread per request let a single user
# saturate CPU/disk/network and the shared YouTube cookies. With the pool, work
# beyond MAX_CONCURRENT_DOWNLOADS queues (the job stays in its created/pending
# state) until a slot frees, and the live thread count is capped regardless of
# how many jobs are submitted.
_download_pool = ThreadPoolExecutor(
    max_workers=config.MAX_CONCURRENT_DOWNLOADS,
    thread_name_prefix="ytdl-download",
)


# Small bounded pool for post-download SHA-256 hashing. The hash is content-
# integrity metadata that nothing reads on the hot path, so we compute it (a
# full-file read) off the critical path: `done` fires as soon as the file is in
# place and the hash backfills here. Bounded so a burst of imports can't spawn an
# unbounded number of hashing threads.
_hash_pool = ThreadPoolExecutor(
    max_workers=2,
    thread_name_prefix="ytdl-hash",
)

# Small bounded pool for metadata enrichment (YT Music `clean_artists`) that can
# run *while* a track downloads instead of serially after it. The video id is
# known before the download starts, so the ~0.5-2s get_song round-trip overlaps
# the fetch+transcode and the clean artist list is still ready at `done`.
_enrich_pool = ThreadPoolExecutor(
    max_workers=2,
    thread_name_prefix="ytdl-enrich",
)


def _submit_job(target: Callable[[], None]) -> None:
    """Queue a download job body onto the bounded download pool. The targets
    already catch and report their own failures; the guard is belt-and-suspenders
    so an unexpected raise still surfaces in logs instead of vanishing into the
    discarded Future."""
    def guarded() -> None:
        try:
            target()
        except Exception:
            traceback.print_exc()

    _download_pool.submit(guarded)


class _Cancelled(Exception):
    """Raised from inside the yt-dlp progress hook to abort a job."""


# A library import goes into the shared catalog, where a vlog or a gameplay
# video is clutter for everyone: those can only be downloaded as files.
NOT_MUSIC_ERROR = (
    "This isn't music, so it can't go into the library. "
    "Download it as a video or as a file instead."
)


class _NotMusic(Exception):
    def __init__(self) -> None:
        super().__init__(NOT_MUSIC_ERROR)


# ── Background GC: leaked tmp_dirs + abandoned job runtime ─────────────────────
# Job runtime (`_jobs` entries + their tmp_dir) is normally freed when /api/file
# serves the result. Errored / cancelled / never-fetched jobs would otherwise
# leak a Queue + tmp_dir forever, and a crash leaves `ytdl_*` dirs in the system
# temp. A periodic reaper (and a startup sweep) clean both.
_REAP_INTERVAL_SEC = 600
_REAP_GRACE_SEC = 3600


def _iso_older_than(ts: str | None, secs: float) -> bool:
    if not ts:
        return True
    try:
        dt = datetime.fromisoformat(ts)
    except ValueError:
        return True
    if dt.tzinfo is None:
        dt = dt.replace(tzinfo=timezone.utc)
    return (datetime.now(timezone.utc) - dt).total_seconds() > secs


def _reap_jobs_once() -> None:
    """Drop in-memory runtime for terminal jobs older than the grace window (and
    any whose DB row vanished), removing their tmp_dir."""
    for job_id in list(_jobs.keys()):
        runtime = _jobs.get(job_id)
        if runtime is None:
            continue
        row = db.get(job_id)
        terminal = row is None or row["status"] in (
            db.DONE, db.ERROR, db.CANCELLED, db.INTERRUPTED,
        )
        if not terminal:
            continue
        if row is not None and not _iso_older_than(row.get("completed_at"), _REAP_GRACE_SEC):
            continue
        tmp_dir = runtime.get("tmp_dir")
        if tmp_dir:
            shutil.rmtree(tmp_dir, ignore_errors=True)
        _jobs.pop(job_id, None)
        _cancelled.discard(job_id)


def _reap_startup_tmpdirs() -> None:
    """On boot `_jobs` is empty (in-flight jobs were marked interrupted), so any
    `ytdl_*` dir left in the system temp is orphaned from a previous run."""
    base = tempfile.gettempdir()
    active = {(_jobs.get(j) or {}).get("tmp_dir") for j in _jobs}
    try:
        for name in os.listdir(base):
            if not name.startswith("ytdl_"):
                continue
            path = os.path.join(base, name)
            if path not in active and os.path.isdir(path):
                shutil.rmtree(path, ignore_errors=True)
    except OSError:
        pass


async def _reaper_loop() -> None:
    while True:
        await asyncio.sleep(_REAP_INTERVAL_SEC)
        try:
            await asyncio.to_thread(_reap_jobs_once)
        except Exception:
            traceback.print_exc()
        try:
            reaped = await asyncio.to_thread(
                db.delete_expired_sessions, config.SESSION_TTL_DAYS
            )
            if reaped:
                import logging
                logging.getLogger("uvicorn.error").info(
                    "reaped %d expired session(s)", reaped
                )
        except Exception:
            traceback.print_exc()


# ── Request models ────────────────────────────────────────────────────────────

class ResolutionsRequest(BaseModel):
    url: str = Field(max_length=2048)


class DownloadRequest(BaseModel):
    url: str = Field(max_length=2048)
    format_code: str = Field(max_length=64)
    resolution: str | None = Field(default=None, max_length=32)
    ext: str | None = Field(default=None, max_length=16)
    # When true and `format_code` is an audio preset, write the result to a
    # tmp_dir and serve it via /api/file like a video instead of importing
    # into the user's library.
    as_file: bool = False
    # When false, the track is still registered in the shared catalog (so anyone
    # can stream it) but the requester is NOT added as an owner — i.e. it's made
    # available without becoming one of their favourites. Used when playing a
    # not-yet-downloaded track from a daily mix.
    own: bool = True
    # One of the requester's playlists to add the track to once it's in the
    # library (a recommendation added from a playlist). Library imports only.
    playlist_id: str | None = Field(default=None, max_length=64)


class PlaylistDownloadRequest(BaseModel):
    url: str = Field(max_length=2048)
    # `quality` only applies when `as_file=True` (zip-to-device flow). In-app
    # imports are always mp3-320 regardless of what the client sends — see
    # the route body.
    quality: str = Field(default='mp3-320', max_length=64)
    as_file: bool = False
    # Name for the in-app copy, when the client knows a better one than the
    # playlist's own (YouTube Music's liked songs come back as "Liked Music").
    name: str | None = Field(default=None, max_length=200)


# ── Routes ────────────────────────────────────────────────────────────────────


def _validate_youtube_url(url: str) -> None:
    """Reject anything that isn't an http(s) YouTube URL before it reaches
    yt-dlp — yt-dlp speaks many extractors/protocols (incl. file://, generic
    fetches), so an unvalidated URL is an SSRF/abuse vector."""
    try:
        p = urlparse(url)
    except Exception:
        raise HTTPException(status_code=400, detail="invalid url")
    host = (p.hostname or "").lower()
    ok = p.scheme in ("http", "https") and (
        host == "youtu.be"
        or host.endswith(".youtu.be")
        or host == "youtube.com"
        or host.endswith(".youtube.com")
    )
    if not ok:
        raise HTTPException(status_code=400, detail="only youtube urls are allowed")


# Lists YouTube builds from whoever is signed in. Read with the server's cookies
# they are the server account's, not the caller's.
_ACCOUNT_LISTS = frozenset({"LM", "LL", "WL"})


def _list_id(url: str | None) -> str | None:
    if not url:
        return None
    try:
        values = parse_qs(urlparse(url).query).get("list")
    except ValueError:
        return None
    return values[0] if values else None


def _check_account_list(user: CurrentUser, url: str) -> None:
    """400 for a list YouTube builds from the signed-in account (likes, Watch
    later), unless the caller can read their own: an admin (the server's
    account is theirs), or for liked videos a user whose linked YouTube
    account reads them (docs/YOUTUBE-ACCOUNT.md)."""
    lid = _list_id(url)
    if lid not in _ACCOUNT_LISTS or user.is_admin:
        return
    if lid == youtube_account.LIKED and youtube_account.can_read(user.user_id):
        return
    if lid == youtube_account.LIKED and youtube_account.available():
        raise youtube_account.PlaylistUnreadable(
            "link your YouTube account in Settings to import your liked videos", "link_for_likes")
    raise youtube_account.PlaylistUnreadable(
        "that list belongs to the account signed in on the server; share a playlist link instead", "account_list")


@app.exception_handler(youtube_account.PlaylistUnreadable)
async def _unreadable_list(_request: Request, e: youtube_account.PlaylistUnreadable) -> JSONResponse:
    # `detail` as before, for the apps that don't know `reason` yet.
    return JSONResponse(status_code=400, content={"detail": safe_error(e), "reason": e.reason})


def _error_event(e: Exception) -> dict:
    """A playlist job's `error` event, with the reason when there is one."""
    event = {"type": "error", "message": safe_error(e)}
    if isinstance(e, youtube_account.PlaylistUnreadable):
        event["reason"] = e.reason
    return event


# What yt-dlp says about a playlist it can't see (private, gone).
_UNREADABLE_LIST_RE = re.compile(r"private|does ?n[o']t exist|unavailable|not available|sign in", re.IGNORECASE)


def _playlist_tracks(user: CurrentUser, url: str) -> dict:
    """A playlist's tracks, for a preview or an import. yt-dlp lists it with
    the server's YouTube account, as always; a private playlist of the user's
    own, or their liked videos, is listed with the account they linked
    instead. Only the listing: every track still downloads with the server's
    account. Runs on a worker thread."""
    listing = youtube_account.playlist_listing(user.user_id, url)
    if listing.info is not None:
        return listing.info
    try:
        info = ytDownloaderFunctions.get_playlist_tracks(url)
    except Exception as e:
        if not _UNREADABLE_LIST_RE.search(str(e)):
            raise
        if listing.hidden:
            raise youtube_account.PlaylistUnreadable(youtube_account.NOT_YOURS, "private_not_yours") from e
        if not listing.linked and youtube_account.available():
            raise youtube_account.PlaylistUnreadable(youtube_account.LINK_TO_IMPORT, "link_to_import") from e
        raise
    if listing.hidden and not info.get("tracks"):
        raise youtube_account.PlaylistUnreadable(youtube_account.NOT_YOURS, "private_not_yours")
    return info


def _mirrors_by_list(owner_id: str) -> dict[str, str]:
    """The user's playlists copied from a YouTube playlist, by its list id."""
    out: dict[str, str] = {}
    for p in db.list_playlists(owner_id, owner_id=owner_id, limit=10_000):
        lid = _list_id(p.get("source_url"))
        if lid and lid not in out:
            out[lid] = p["id"]
    return out


def _mirror_of(owner_id: str, source_url: str | None) -> str | None:
    """The user's playlist copied from this source (a Spotify playlist), if any."""
    if not source_url:
        return None
    for p in db.list_playlists(owner_id, owner_id=owner_id, limit=10_000):
        if p.get("source_url") == source_url:
            return p["id"]
    return None


def _cap_import_tracks(tracks: list) -> tuple[list, bool]:
    """Bound a playlist download / tracklist import to MAX_IMPORT_TRACKS so a
    single request can't fill the library volume or run for hours. Returns the
    (possibly truncated) list and whether it was truncated."""
    if len(tracks) > config.MAX_IMPORT_TRACKS:
        import logging
        logging.getLogger("uvicorn.error").warning(
            "import truncated: %d tracks exceeds cap of %d",
            len(tracks), config.MAX_IMPORT_TRACKS,
        )
        return tracks[: config.MAX_IMPORT_TRACKS], True
    return tracks, False


_extraction_limiter = rate_limit.SlidingWindowLimiter(
    config.RATELIMIT_PER_MIN, config.RATELIMIT_WINDOW_SEC,
)


def _enforce_extraction_budget(user: CurrentUser) -> CurrentUser:
    """429 (with Retry-After) once a non-admin exceeds the per-user extraction
    budget, so one user can't saturate the extraction threadpool or hammer
    YouTube against the shared cookies. ADMINs are exempt."""
    if user.is_admin:
        return user
    ok, retry_after = _extraction_limiter.check(user.user_id)
    if not ok:
        raise HTTPException(
            status_code=429,
            detail="too many requests — slow down a moment",
            headers={"Retry-After": str(retry_after)},
        )
    return user


def rate_limit_extraction(user: CurrentUser = Depends(current_user)) -> CurrentUser:
    """Dependency for cookie-authed yt-dlp-bound endpoints."""
    return _enforce_extraction_budget(user)


def rate_limit_media_extraction(user: CurrentUser = Depends(media_user)) -> CurrentUser:
    """Like `rate_limit_extraction` but for media-token-authed endpoints, keyed on
    the resolved user id so it works for both cookie and `mt` callers."""
    return _enforce_extraction_budget(user)


@app.post("/api/resolutions")
async def get_resolutions(
    body: ResolutionsRequest,
    user: CurrentUser = Depends(current_user),
    _rl: CurrentUser = Depends(rate_limit_extraction),
):
    """Fetch available MP4 formats for a single video, or detect a playlist URL."""
    _validate_youtube_url(body.url)
    if ytDownloaderFunctions.is_playlist(body.url):
        await asyncio.to_thread(_check_account_list, user, body.url)

    def work():
        if ytDownloaderFunctions.is_playlist(body.url):
            return {"is_playlist": True, **_playlist_tracks(user, body.url)}
        return ytDownloaderFunctions.get_available_resolutions(body.url)

    try:
        return await run_extraction(work, timeout=config.EXTRACTION_TIMEOUT_SEC)
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="extraction timed out")
    except (HTTPException, youtube_account.PlaylistUnreadable):
        raise
    except Exception as e:
        raise HTTPException(status_code=400, detail=safe_error(e))


def _throttled_progress(job_id: str, progress_queue: _ProgressHub):
    """
    Build an on_progress callback that:
      - cancels via _Cancelled if the job is in _cancelled
      - emits every WS update (lightweight)
      - throttles DB writes to ~every 1s or 1% delta
    """
    state = {"last_db_pct": -1.0, "last_db_t": 0.0}

    def on_progress(percent: float):
        if job_id in _cancelled:
            raise _Cancelled()
        rounded = round(percent, 1)
        progress_queue.put({"type": "progress", "value": rounded})
        now = time.monotonic()
        if abs(percent - state["last_db_pct"]) >= 1.0 or now - state["last_db_t"] >= 1.0:
            db.update_progress(job_id, rounded)
            state["last_db_pct"] = percent
            state["last_db_t"] = now

    return on_progress


@app.post("/api/download")
def start_download(
    body: DownloadRequest,
    user: CurrentUser = Depends(current_user),
    _rl: CurrentUser = Depends(rate_limit_extraction),
):
    """
    Start a download in a background thread.

    Three flows depending on `format_code` + `as_file`:
      - Audio preset (mp3-192, mp3-320, m4a, flac) with `as_file=False`:
        imports the track into the user's music library (shared content-
        addressed storage with dedup). Emits `done {filename: null}` so the
        frontend doesn't try to download a file. Only music: anything else
        fails the job with NOT_MUSIC_ERROR (`error` event with
        `reason: "not_music"`).
      - Audio preset with `as_file=True`: writes the extracted audio to
        tmp_dir and serves it via /api/file like a video — no library row.
      - Anything else: standard single-video download → tmp_dir → file served
        via /api/file/{job_id}. `format_code` is a yt-dlp format id, or
        `video` for one MP4 up to 1080p picked by the server.
    """
    return _queue_download(body, user, job_owner=user.user_id)


def _queue_download(body: DownloadRequest, user: CurrentUser, *, job_owner: str | None) -> dict:
    """The body of /api/download, for `user`. `job_owner` is whose job list the
    job shows in: None for one the server starts on its own (a kept preview),
    which only an admin sees."""
    _validate_youtube_url(body.url)
    is_audio_preset = ytDownloaderFunctions.is_audio_quality(body.format_code)
    is_audio_import = is_audio_preset and not body.as_file
    is_audio_file = is_audio_preset and body.as_file
    if body.playlist_id is not None:
        if not is_audio_import:
            raise HTTPException(status_code=400, detail="only a library import can go into a playlist")
        into = db.get_playlist(body.playlist_id)
        if into is None:
            raise HTTPException(status_code=404, detail="playlist not found")
        _ensure_playlist_owner(into, user)

    job_id = str(uuid.uuid4())
    progress_queue: _ProgressHub = _ProgressHub(job_id)
    # For library imports we don't need a tmp_dir at the job level — the
    # per-track downloader manages its own scratch space under LIBRARY_DIR.
    tmp_dir = None if is_audio_import else tempfile.mkdtemp(prefix="ytdl_")
    _jobs[job_id] = {"queue": progress_queue, "file_path": None, "tmp_dir": tmp_dir}

    db.create_job(
        job_id=job_id,
        url=body.url,
        format_code=body.format_code,
        as_file=body.as_file,
        resolution=body.resolution,
        ext=body.ext,
        owner_id=job_owner,
        own=body.own,
        playlist_id=body.playlist_id,
    )

    def run_audio_import():
        try:
            codec, bitrate, ext = ytDownloaderFunctions.parse_audio_quality(body.format_code)
            info = ytDownloaderFunctions.get_single_video_info(body.url)
            video_id = info['id']

            db.set_metadata(
                job_id,
                title=info.get('title'),
                uploader=info.get('uploader'),
                thumbnail_url=info.get('thumbnail'),
                duration_sec=info.get('duration_sec'),
            )
            progress_queue.put({
                "type": "metadata",
                "title": info.get('title'),
                "uploader": info.get('uploader'),
                "thumbnail_url": info.get('thumbnail'),
                "duration_sec": info.get('duration_sec'),
            })

            if not info.get('is_music'):
                raise _NotMusic()

            db.mark_started(job_id)

            existing = db.get_track(video_id, codec, bitrate)
            if existing and os.path.isfile(existing['file_path']):
                # Already in the shared library — link this user unless this is a
                # catalog-only fetch (own=False).
                if body.own:
                    db.link_owner(
                        owner_id=user.user_id,
                        video_id=video_id,
                        codec=codec,
                        bitrate=bitrate,
                    )
                if body.playlist_id:
                    db.add_track_to_playlist(body.playlist_id, video_id, codec, bitrate)
                progress_queue.put({"type": "progress", "value": 100.0})
                db.finish(job_id, size_bytes=existing.get('file_size'))
                progress_queue.put({
                    "type": "done",
                    "filename": None,
                    "imported": 0,
                    "reused": 1,
                })
                return

            dest_path = _library_path(video_id, codec, bitrate, ext)

            # Kick off the YT Music clean-artist lookup now so its network round-
            # trip overlaps the download+transcode instead of running serially
            # after it. The clean list is still merged before `done` is emitted.
            clean_future = _enrich_pool.submit(ytmusic.clean_artists, video_id)

            def on_progress(pct: float):
                if job_id in _cancelled:
                    raise _Cancelled()
                progress_queue.put({"type": "progress", "value": round(pct, 1)})

            meta = ytDownloaderFunctions.download_track_audio(
                info['webpage_url'], codec, bitrate, dest_path,
                on_progress=on_progress, apply_clean_artists=False,
            ) or {}

            try:
                clean = clean_future.result()
            except Exception:
                clean = None
            if clean:
                meta['artists'] = clean
                meta['artist'] = ", ".join(clean)

            file_size = os.path.getsize(dest_path)
            db.register_track(
                video_id=video_id,
                codec=codec,
                bitrate=bitrate,
                title=meta.get('title') or info.get('title'),
                artist=meta.get('artist') or info.get('uploader'),
                album=meta.get('album') or info.get('album'),
                album_artist=meta.get('album_artist') or info.get('album_artist'),
                release_year=meta.get('release_year') or info.get('release_year'),
                duration_sec=info.get('duration_sec'),
                thumbnail_url=info.get('thumbnail'),
                source_url=info['webpage_url'],
                file_path=dest_path,
                file_size=file_size,
                sha256=None,
            )
            if body.own:
                db.link_owner(
                    owner_id=user.user_id,
                    video_id=video_id,
                    codec=codec,
                    bitrate=bitrate,
                )
            if body.playlist_id:
                db.add_track_to_playlist(body.playlist_id, video_id, codec, bitrate)
            db.finish(job_id, size_bytes=file_size)
            progress_queue.put({
                "type": "done",
                "filename": None,
                "imported": 1,
                "reused": 0,
            })
            _defer_sha256(video_id, codec, bitrate, dest_path)

        except _Cancelled:
            _jobs.pop(job_id, None)
            _cancelled.discard(job_id)
            db.cancel(job_id)
            progress_queue.put({"type": "cancelled"})

        except _NotMusic as e:
            _jobs.pop(job_id, None)
            db.fail(job_id, str(e))
            progress_queue.put({"type": "error", "message": str(e), "reason": "not_music"})

        except Exception as e:
            traceback.print_exc()
            _jobs.pop(job_id, None)
            db.fail(job_id, safe_error(e))
            progress_queue.put({"type": "error", "message": safe_error(e)})

    def run():
        try:
            try:
                info = ytDownloaderFunctions.get_basic_info(body.url)
                db.set_metadata(job_id, **info)
                progress_queue.put({"type": "metadata", **info})
            except Exception:
                traceback.print_exc()

            db.mark_started(job_id)
            on_progress = _throttled_progress(job_id, progress_queue)

            video_filename, _, audio_codec, total_frames = ytDownloaderFunctions.download_video(
                body.url, body.format_code, tmp_dir, on_progress
            )

            final_path = video_filename

            if audio_codec == 'none':
                db.update_progress(job_id, 0, status=db.MERGING)
                progress_queue.put({"type": "status", "value": db.MERGING})

                audio_filename, _ = ytDownloaderFunctions.download_audio(
                    body.url, tmp_dir, on_progress
                )
                base = os.path.splitext(os.path.basename(video_filename))[0]
                merged_tmp = os.path.join(tmp_dir, f"{base}_out.mp4")
                ytDownloaderFunctions.merge_audio_video(
                    video_filename, audio_filename, merged_tmp, total_frames, on_progress
                )
                for f in (video_filename, audio_filename):
                    try:
                        os.remove(f)
                    except OSError:
                        pass
                final_path = os.path.join(tmp_dir, f"{base}.mp4")
                os.rename(merged_tmp, final_path)

            # If the video stream is AV1 (or anything non-H.264), transcode it.
            # YouTube only serves AV1 above 1080p, so this hits 1440p/2160p.
            codec = ytDownloaderFunctions.get_video_codec(final_path)
            if codec and codec.lower() != 'h264':
                db.update_progress(job_id, 0, status=db.TRANSCODING)
                progress_queue.put({"type": "status", "value": db.TRANSCODING})
                base = os.path.splitext(os.path.basename(final_path))[0]
                transcoded = os.path.join(tmp_dir, f"{base}_h264.mp4")
                ytDownloaderFunctions.transcode_video_to_h264(
                    final_path, transcoded, total_frames, on_progress
                )
                os.remove(final_path)
                os.rename(transcoded, final_path)

            _jobs[job_id]["file_path"] = final_path
            size = os.path.getsize(final_path)
            db.finish(job_id, size_bytes=size)
            progress_queue.put({"type": "done", "filename": os.path.basename(final_path)})

        except _Cancelled:
            shutil.rmtree(tmp_dir, ignore_errors=True)
            _jobs.pop(job_id, None)
            _cancelled.discard(job_id)
            db.cancel(job_id)
            progress_queue.put({"type": "cancelled"})

        except Exception as e:
            traceback.print_exc()
            shutil.rmtree(tmp_dir, ignore_errors=True)
            _jobs.pop(job_id, None)
            db.fail(job_id, safe_error(e))
            progress_queue.put({"type": "error", "message": safe_error(e)})

    def run_audio_file():
        try:
            try:
                info = ytDownloaderFunctions.get_basic_info(body.url)
                db.set_metadata(job_id, **info)
                progress_queue.put({"type": "metadata", **info})
            except Exception:
                traceback.print_exc()

            db.mark_started(job_id)
            on_progress = _throttled_progress(job_id, progress_queue)

            codec, bitrate, _ext = ytDownloaderFunctions.parse_audio_quality(body.format_code)
            final_path = ytDownloaderFunctions.download_audio_file(
                body.url, codec, bitrate, tmp_dir, on_progress,
            )

            _jobs[job_id]["file_path"] = final_path
            size = os.path.getsize(final_path)
            db.finish(job_id, size_bytes=size)
            progress_queue.put({"type": "done", "filename": os.path.basename(final_path)})

        except _Cancelled:
            shutil.rmtree(tmp_dir, ignore_errors=True)
            _jobs.pop(job_id, None)
            _cancelled.discard(job_id)
            db.cancel(job_id)
            progress_queue.put({"type": "cancelled"})

        except Exception as e:
            traceback.print_exc()
            shutil.rmtree(tmp_dir, ignore_errors=True)
            _jobs.pop(job_id, None)
            db.fail(job_id, safe_error(e))
            progress_queue.put({"type": "error", "message": safe_error(e)})

    if is_audio_import:
        target = run_audio_import
    elif is_audio_file:
        target = run_audio_file
    else:
        target = run
    _submit_job(target)
    return {"job_id": job_id}


def _sha256_file(path: str) -> str:
    h = hashlib.sha256()
    with open(path, "rb") as f:
        for chunk in iter(lambda: f.read(1024 * 1024), b""):
            h.update(chunk)
    return h.hexdigest()


def _defer_sha256(video_id: str, codec: str, bitrate: str, path: str) -> None:
    """Hash `path` and backfill tracks.sha256 in the background (see _hash_pool),
    so a full-file read never sits between the file landing and the `done` event.
    Best-effort: a failure just leaves sha256 NULL, which nothing depends on."""
    def work() -> None:
        try:
            db.set_track_sha256(video_id, codec, bitrate, _sha256_file(path))
        except Exception:
            traceback.print_exc()

    _hash_pool.submit(work)


def _library_path(video_id: str, codec: str, bitrate: str, ext: str) -> str:
    return os.path.join(config.LIBRARY_DIR, video_id, f"{codec}_{bitrate}.{ext}")


@app.post("/api/download-playlist")
def start_playlist_download(
    body: PlaylistDownloadRequest,
    user: CurrentUser = Depends(current_user),
    _rl: CurrentUser = Depends(rate_limit_extraction),
):
    """
    Two flows depending on `as_file`:

      - `as_file=False` (default — in-app import): every track is stored in
        the shared content-addressed library and linked to the user. Quality
        is forced to mp3-320 here — the client doesn't get to pick. The
        catalog only carries one canonical bitrate.
      - `as_file=True` (download to device): each track is extracted to a
        per-job tmp_dir, zipped into one archive, and served via /api/file
        like a single-video download. The library is NOT touched.

    Dedup rules (in-app flow only):
      - If the (video_id, codec, bitrate) tuple exists in `tracks` AND the
        file is present on disk → skip the download and just link this user
        as an owner.
      - If the row exists but the file is gone → re-download.
      - Otherwise → download, hash, register, link.

    Returns a job_id to track progress via WebSocket.
    """
    _validate_youtube_url(body.url)
    _check_account_list(user, body.url)
    # The in-app catalog standardises on mp3-320; ignore whatever the client
    # sent. Only the zip-to-device flow honours `body.quality`.
    effective_quality = body.quality if body.as_file else 'mp3-320'
    try:
        codec, bitrate, ext = ytDownloaderFunctions.parse_audio_quality(effective_quality)
    except ValueError as e:
        raise HTTPException(status_code=400, detail=safe_error(e))

    job_id = str(uuid.uuid4())
    progress_queue: _ProgressHub = _ProgressHub(job_id)
    # Zip flow stages everything in a tmp_dir; in-app flow writes straight
    # to LIBRARY_DIR via the per-track downloader and needs no scratch space.
    tmp_dir = tempfile.mkdtemp(prefix="ytdl_pl_") if body.as_file else None
    _jobs[job_id] = {"queue": progress_queue, "file_path": None, "tmp_dir": tmp_dir}

    db.create_job(
        job_id=job_id,
        url=body.url,
        format_code=effective_quality,
        is_playlist=True,
        as_file=body.as_file,
        owner_id=user.user_id,
    )

    def run():
        try:
            try:
                info = _playlist_tracks(user, body.url)
                if (body.name or "").strip():
                    info['title'] = body.name.strip()
                db.set_metadata(
                    job_id,
                    playlist_title=info.get('title'),
                    playlist_count=info.get('count'),
                    thumbnail_url=info.get('thumbnail_url'),
                )
                # Strip `tracks` from the WS payload — it can be hundreds of
                # entries and the client already fetched them at analyze time.
                meta_event = {k: v for k, v in info.items() if k != 'tracks'}
                progress_queue.put({"type": "metadata", **meta_event})
            except Exception:
                traceback.print_exc()
                raise

            tracks = info.get('tracks') or []
            tracks, _ = _cap_import_tracks(tracks)
            if not tracks:
                raise RuntimeError(
                    "Playlist returned no tracks. It may be private, empty, or "
                    "blocked in your region."
                )

            db.mark_started(job_id)
            total = len(tracks)
            playlist_title = info.get('title')
            imported = 0
            reused = 0
            skipped = 0

            # Mirror the YouTube playlist as a real `playlists` row so the user
            # gets a curated, reorderable copy out of the box. Private by
            # default — they can flip it public from the UI. Lazily created
            # only after we have something to add (avoids empty playlists if
            # the import fails before the first track). Importing the same
            # playlist again adds what's new to that copy instead of making
            # another one.
            mirrored_playlist_id: str | None = _mirrors_by_list(user.user_id).get(_list_id(body.url) or "")

            def ensure_mirrored_playlist() -> str:
                nonlocal mirrored_playlist_id
                if mirrored_playlist_id is None:
                    pid = str(uuid.uuid4())
                    db.create_playlist(
                        playlist_id=pid,
                        owner_id=user.user_id,
                        name=playlist_title or "YouTube import",
                        description=_imported_description(info.get('description')),
                        visibility="private",
                        source_url=body.url,
                    )
                    mirrored_playlist_id = pid
                return mirrored_playlist_id

            for idx, entry in enumerate(tracks, start=1):
                if job_id in _cancelled:
                    raise _Cancelled()

                video_id = entry['id']
                title = entry.get('title') or video_id
                progress_queue.put({"type": "track", "index": idx, "total": total, "title": title})

                # Overall progress baseline at the start of this track.
                base_pct = (idx - 1) / total * 100

                existing = db.get_track(video_id, codec, bitrate)
                if existing and os.path.isfile(existing['file_path']):
                    # Already in the shared library — just link this user.
                    db.link_owner(
                        owner_id=user.user_id,
                        video_id=video_id,
                        codec=codec,
                        bitrate=bitrate,
                        source_playlist_title=playlist_title,
                    )
                    db.add_track_to_playlist(
                        ensure_mirrored_playlist(), video_id, codec, bitrate,
                    )
                    reused += 1
                    progress_queue.put({"type": "progress", "value": round(idx / total * 100, 1)})
                    db.update_progress(job_id, idx / total * 100)
                    continue

                dest_path = _library_path(video_id, codec, bitrate, ext)

                def on_track_progress(pct: float, _base=base_pct, _total=total):
                    if job_id in _cancelled:
                        raise _Cancelled()
                    overall = _base + (pct / _total)
                    progress_queue.put({"type": "progress", "value": round(overall, 1)})

                # Per-track try/except: one removed/private/region-locked
                # video shouldn't abort the entire playlist. _Cancelled still
                # propagates so the user's abort works.
                try:
                    meta = ytDownloaderFunctions.download_track_audio(
                        entry.get('url') or f"https://www.youtube.com/watch?v={video_id}",
                        codec, bitrate, dest_path,
                        on_progress=on_track_progress,
                    ) or {}

                    file_size = os.path.getsize(dest_path)

                    db.register_track(
                        video_id=video_id,
                        codec=codec,
                        bitrate=bitrate,
                        title=meta.get('title') or title,
                        # Flat playlist entries lack artists/album; the download's
                        # full extraction (meta) supplies them per track.
                        artist=meta.get('artist') or entry.get('uploader'),
                        album=meta.get('album') or entry.get('album'),
                        album_artist=meta.get('album_artist') or entry.get('album_artist'),
                        release_year=meta.get('release_year') or entry.get('release_year'),
                        duration_sec=entry.get('duration_sec'),
                        thumbnail_url=meta.get('thumbnail') or entry.get('thumbnail'),
                        source_url=entry.get('url') or f"https://www.youtube.com/watch?v={video_id}",
                        file_path=dest_path,
                        file_size=file_size,
                        sha256=None,
                    )
                    db.link_owner(
                        owner_id=user.user_id,
                        video_id=video_id,
                        codec=codec,
                        bitrate=bitrate,
                        source_playlist_title=playlist_title,
                    )
                    db.add_track_to_playlist(
                        ensure_mirrored_playlist(), video_id, codec, bitrate,
                    )
                    _defer_sha256(video_id, codec, bitrate, dest_path)
                    imported += 1
                except _Cancelled:
                    raise
                except Exception as track_err:
                    traceback.print_exc()
                    skipped += 1
                    progress_queue.put({
                        "type": "track_skipped",
                        "index": idx,
                        "total": total,
                        "title": title,
                        "message": safe_error(track_err),
                    })

                db.update_progress(job_id, idx / total * 100)

            db.finish(job_id, size_bytes=None)
            progress_queue.put({
                "type": "done",
                "filename": None,
                "imported": imported,
                "reused": reused,
                "skipped": skipped,
            })

        except _Cancelled:
            _jobs.pop(job_id, None)
            _cancelled.discard(job_id)
            db.cancel(job_id)
            progress_queue.put({"type": "cancelled"})

        except Exception as e:
            traceback.print_exc()
            _jobs.pop(job_id, None)
            db.fail(job_id, safe_error(e))
            progress_queue.put(_error_event(e))

    def run_zip():
        # Stage every track audio file in tmp_dir, then zip them as a single
        # archive served via /api/file. Per-track failures don't abort the
        # zip — they're surfaced as `track_skipped` and the rest still ship.
        try:
            try:
                info = _playlist_tracks(user, body.url)
                db.set_metadata(
                    job_id,
                    playlist_title=info.get('title'),
                    playlist_count=info.get('count'),
                    thumbnail_url=info.get('thumbnail_url'),
                )
                meta_event = {k: v for k, v in info.items() if k != 'tracks'}
                progress_queue.put({"type": "metadata", **meta_event})
            except Exception:
                traceback.print_exc()
                raise

            tracks = info.get('tracks') or []
            tracks, _ = _cap_import_tracks(tracks)
            if not tracks:
                raise RuntimeError(
                    "Playlist returned no tracks. It may be private, empty, or "
                    "blocked in your region."
                )

            db.mark_started(job_id)
            total = len(tracks)
            playlist_title = info.get('title') or "playlist"
            staged: list[tuple[str, str]] = []  # (src_path, arcname)
            skipped = 0

            for idx, entry in enumerate(tracks, start=1):
                if job_id in _cancelled:
                    raise _Cancelled()

                video_id = entry['id']
                title = entry.get('title') or video_id
                progress_queue.put({"type": "track", "index": idx, "total": total, "title": title})

                base_pct = (idx - 1) / total * 100

                # Each track is staged to its own subdir so download_track_audio
                # can drop its scratch files without colliding across tracks.
                track_dir = os.path.join(tmp_dir, video_id)
                arcname = f"{idx:02d} - {_safe_filename(title)}.{ext}"
                dest_path = os.path.join(track_dir, arcname)

                def on_track_progress(pct: float, _base=base_pct, _total=total):
                    if job_id in _cancelled:
                        raise _Cancelled()
                    overall = _base + (pct / _total)
                    progress_queue.put({"type": "progress", "value": round(overall, 1)})

                try:
                    ytDownloaderFunctions.download_track_audio(
                        entry.get('url') or f"https://www.youtube.com/watch?v={video_id}",
                        codec, bitrate, dest_path,
                        on_progress=on_track_progress,
                    )
                    staged.append((dest_path, arcname))
                except _Cancelled:
                    raise
                except Exception as track_err:
                    traceback.print_exc()
                    skipped += 1
                    progress_queue.put({
                        "type": "track_skipped",
                        "index": idx,
                        "total": total,
                        "title": title,
                        "message": safe_error(track_err),
                    })

                db.update_progress(job_id, idx / total * 100)

            if not staged:
                raise RuntimeError(
                    "No tracks could be downloaded — every one failed or was skipped."
                )

            zip_name = f"{_safe_filename(playlist_title)}.zip"
            zip_path = os.path.join(tmp_dir, zip_name)
            # Audio is already compressed; ZIP_STORED keeps CPU + time low.
            with zipfile.ZipFile(zip_path, 'w', zipfile.ZIP_STORED) as zf:
                for src, arcname in staged:
                    zf.write(src, arcname)

            _jobs[job_id]["file_path"] = zip_path
            zip_size = os.path.getsize(zip_path)
            db.finish(job_id, size_bytes=zip_size)
            progress_queue.put({
                "type": "done",
                "filename": zip_name,
                "imported": len(staged),
                "reused": 0,
                "skipped": skipped,
            })

        except _Cancelled:
            shutil.rmtree(tmp_dir, ignore_errors=True)
            _jobs.pop(job_id, None)
            _cancelled.discard(job_id)
            db.cancel(job_id)
            progress_queue.put({"type": "cancelled"})

        except Exception as e:
            traceback.print_exc()
            shutil.rmtree(tmp_dir, ignore_errors=True)
            _jobs.pop(job_id, None)
            db.fail(job_id, safe_error(e))
            progress_queue.put(_error_event(e))

    target = run_zip if body.as_file else run
    _submit_job(target)
    return {"job_id": job_id}


# A track-list import has no YouTube url; this sentinel marks the job so retry
# can tell it apart from a playlist download instead of feeding it to the URL
# validator. Only sources up to _RETRYABLE_SOURCE_MAX are kept for replay — a
# pasted list is unbounded, and the jobs table is not the place for it.
_TRACKLIST_IMPORT_URL = "tracklist-import"
_RETRYABLE_SOURCE_MAX = 64_000


class TrackImportRequest(BaseModel):
    # A Spotify playlist link (read via the public embed, ~100-track cap) OR a
    # pasted list — Exportify CSV / "Artist - Title" lines. Bounded because
    # `spotify.from_text` parses the whole string in memory before
    # MAX_IMPORT_TRACKS ever trims the result.
    source: str = Field(max_length=config.MAX_IMPORT_SOURCE_CHARS)
    # The playlist's name. Optional: a Spotify link brings its own, and a CSV
    # gets its file name from the client.
    name: str | None = Field(default=None, max_length=200)
    # One of the caller's playlists to fill instead of making a new one (a
    # retry fills the one the failed attempt made).
    playlist_id: str | None = Field(default=None, max_length=64)


def _imported_description(text: str | None) -> str | None:
    """The original playlist's description, trimmed to what the edit form takes."""
    text = (text or "").strip()
    return text[:2000] or None


@app.post("/api/import/tracklist")
def start_tracklist_import(
    body: TrackImportRequest,
    user: CurrentUser = Depends(current_user),
    _rl: CurrentUser = Depends(rate_limit_extraction),
):
    """Bulk-import a wishlist into the library. Each wanted track is re-found on
    YouTube Music and downloaded; tracks with no confident match are reported
    rather than guessed. Mirrors the in-app playlist import (mp3-320, shared
    library, dedup, a private mirror playlist) and adds a `no_match` tally.
    Returns a job_id to follow over the same /ws/progress channel."""
    codec, bitrate, ext = ytDownloaderFunctions.parse_audio_quality('mp3-320')
    if body.playlist_id is not None:
        into = db.get_playlist(body.playlist_id)
        if into is None:
            raise HTTPException(status_code=404, detail="playlist not found")
        _ensure_playlist_owner(into, user)

    job_id = str(uuid.uuid4())
    progress_queue: _ProgressHub = _ProgressHub(job_id)
    _jobs[job_id] = {"queue": progress_queue, "file_path": None, "tmp_dir": None}
    source = body.source
    db.create_job(
        job_id=job_id,
        url=_TRACKLIST_IMPORT_URL,
        format_code='mp3-320',
        is_playlist=True,
        owner_id=user.user_id,
        import_source=source if len(source) <= _RETRYABLE_SOURCE_MAX else None,
        playlist_id=body.playlist_id,
    )

    def run():
        try:
            try:
                wl = spotify.resolve(body.source)
            except spotify.TrackListError as e:
                raise RuntimeError(str(e)) from e

            tracks, _capped = _cap_import_tracks(wl.tracks)
            total = len(tracks)
            name = (body.name or "").strip() or wl.name or "Imported list"
            db.set_metadata(
                job_id, playlist_title=name, playlist_count=total, thumbnail_url=None,
            )
            progress_queue.put({
                "type": "metadata", "title": name, "count": total, "capped": wl.capped or _capped,
            })
            if not tracks:
                raise RuntimeError("No tracks found to import.")

            db.mark_started(job_id)
            imported = reused = skipped = no_match = 0

            # Importing the same Spotify playlist again, like a YouTube one,
            # adds what's new to its copy.
            mirrored_playlist_id: str | None = body.playlist_id or _mirror_of(user.user_id, wl.source_url)
            if mirrored_playlist_id and not body.playlist_id:
                db.set_job_playlist(job_id, mirrored_playlist_id)

            def ensure_mirrored_playlist() -> str:
                nonlocal mirrored_playlist_id
                if mirrored_playlist_id is None:
                    pid = str(uuid.uuid4())
                    db.create_playlist(
                        playlist_id=pid,
                        owner_id=user.user_id,
                        name=name,
                        description=_imported_description(wl.description),
                        visibility="private",
                        source_url=wl.source_url,
                    )
                    db.set_job_playlist(job_id, pid)
                    mirrored_playlist_id = pid
                return mirrored_playlist_id

            for idx, w in enumerate(tracks, start=1):
                if job_id in _cancelled:
                    raise _Cancelled()

                label = (f"{w.artist} — {w.title}" if w.artist else w.title).strip()
                progress_queue.put({"type": "track", "index": idx, "total": total, "title": label})
                base_pct = (idx - 1) / total * 100

                # Re-find on YT Music. No confident match → report, don't guess.
                match = ytmusic.search_match(w.artist, w.title, w.duration_sec)
                if match is None:
                    no_match += 1
                    progress_queue.put({
                        "type": "track_skipped", "index": idx, "total": total,
                        "title": label, "message": "no match on YouTube Music", "reason": "no_match",
                    })
                    db.update_progress(job_id, idx / total * 100)
                    continue

                video_id = match.video_id
                existing = db.get_track(video_id, codec, bitrate)
                if existing and os.path.isfile(existing['file_path']):
                    db.link_owner(
                        owner_id=user.user_id, video_id=video_id, codec=codec,
                        bitrate=bitrate, source_playlist_title=name,
                    )
                    db.add_track_to_playlist(ensure_mirrored_playlist(), video_id, codec, bitrate)
                    reused += 1
                    progress_queue.put({"type": "progress", "value": round(idx / total * 100, 1)})
                    db.update_progress(job_id, idx / total * 100)
                    continue

                dest_path = _library_path(video_id, codec, bitrate, ext)

                def on_track_progress(pct: float, _base=base_pct, _total=total):
                    if job_id in _cancelled:
                        raise _Cancelled()
                    progress_queue.put({"type": "progress", "value": round(_base + pct / _total, 1)})

                try:
                    meta = ytDownloaderFunctions.download_track_audio(
                        f"https://www.youtube.com/watch?v={video_id}",
                        codec, bitrate, dest_path, on_progress=on_track_progress,
                    ) or {}
                    file_size = os.path.getsize(dest_path)
                    db.register_track(
                        video_id=video_id, codec=codec, bitrate=bitrate,
                        title=meta.get('title') or w.title,
                        artist=meta.get('artist') or (w.artist or None),
                        album=meta.get('album'),
                        album_artist=meta.get('album_artist'),
                        release_year=meta.get('release_year'),
                        duration_sec=match.duration or w.duration_sec,
                        thumbnail_url=meta.get('thumbnail') or f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
                        source_url=f"https://www.youtube.com/watch?v={video_id}",
                        file_path=dest_path, file_size=file_size, sha256=None,
                    )
                    db.link_owner(
                        owner_id=user.user_id, video_id=video_id, codec=codec,
                        bitrate=bitrate, source_playlist_title=name,
                    )
                    db.add_track_to_playlist(ensure_mirrored_playlist(), video_id, codec, bitrate)
                    _defer_sha256(video_id, codec, bitrate, dest_path)
                    imported += 1
                except _Cancelled:
                    raise
                except Exception as track_err:
                    traceback.print_exc()
                    skipped += 1
                    progress_queue.put({
                        "type": "track_skipped", "index": idx, "total": total,
                        "title": label, "message": safe_error(track_err),
                    })

                db.update_progress(job_id, idx / total * 100)

            db.finish(job_id, size_bytes=None)
            progress_queue.put({
                "type": "done", "filename": None,
                "imported": imported, "reused": reused, "skipped": skipped,
                "no_match": no_match,
            })

        except _Cancelled:
            _jobs.pop(job_id, None)
            _cancelled.discard(job_id)
            db.cancel(job_id)
            progress_queue.put({"type": "cancelled"})

        except Exception as e:
            traceback.print_exc()
            _jobs.pop(job_id, None)
            db.fail(job_id, safe_error(e))
            progress_queue.put({"type": "error", "message": safe_error(e)})

    _submit_job(run)
    return {"job_id": job_id}


def _safe_filename(s: str) -> str:
    """Strip filesystem-hostile characters from a string for use as a filename.
    Truncates to 120 chars to keep the resulting paths well under the 255-byte
    limit shared by ext4/NTFS/APFS."""
    bad = '<>:"/\\|?*\0'
    cleaned = ''.join(c if c not in bad else '_' for c in s).strip().strip('.')
    return (cleaned or 'track')[:120]


@app.websocket("/ws/progress/{job_id}")
async def progress_ws(websocket: WebSocket, job_id: str):
    """
    Stream download progress.

    Sends a `snapshot` event with the current DB state first, then either:
      - streams live queue events if the job is still running in memory, or
      - closes immediately if the job has reached a terminal state.

    Authenticated like the media endpoints: the web app rides the httponly
    session cookie (same-origin), the native app appends a media-scoped `mt`
    token (it can't send the cookie cross-origin). The job row is scoped to its
    owner (ADMIN sees all), matching every REST job endpoint.
    """
    # Resolve the caller off the event loop — the cookie path can trigger a
    # blocking HomeAuth refresh, which must not stall the async loop.
    try:
        user = await asyncio.to_thread(
            media_user,
            mt=websocket.query_params.get("mt"),
            ytdl_session=websocket.cookies.get(config.SESSION_COOKIE_NAME),
        )
    except HTTPException:
        await websocket.close(code=4401)  # unauthenticated
        return

    row = db.get(job_id)
    if row is None:
        await websocket.close(code=4004)
        return
    owner = True
    try:
        _ensure_owner(row, user)
    except HTTPException:
        # Waiting on it to keep a preview: how it goes, and nothing else of it.
        owner = False
        if not _keep_followed_by(job_id, user.user_id):
            await websocket.close(code=4403)  # not the caller's job
            return

    await websocket.accept()

    # Subscribe *before* taking the snapshot. The hub drops events with no
    # subscribers, so reading the snapshot first left a window in which the
    # worker's terminal event was published to nobody: the client got a snapshot
    # saying "downloading" and then silence.
    loop = asyncio.get_running_loop()
    runtime = _jobs.get(job_id)
    hub: "_ProgressHub | None" = runtime["queue"] if runtime else None
    sub = hub.subscribe(loop) if hub is not None else None

    # Re-read now that nothing can be lost. Anything published from here on is
    # queued behind the snapshot.
    row = db.get(job_id) or row
    job = _public_job(row) if owner else {k: row[k] for k in ("id", "status", "progress_pct")}
    await websocket.send_json({"type": "snapshot", "job": job})
    metadata, terminal = hub.replay() if hub is not None else _recent_end(job_id)
    if metadata is not None:
        await websocket.send_json(metadata)

    # The DB row is the authority on whether the job is still running — not the
    # presence of a runtime entry. A finished file job keeps its entry until the
    # file is fetched (serve_file needs the path), and subscribing to its dead
    # hub used to hang the client until it gave up.
    if sub is None or row["status"] not in db.ACTIVE_STATUSES:
        # The worker marks the row finished just before it publishes the
        # terminal event, so it may still be on its way.
        if terminal is None and sub is not None:
            try:
                while (event := await asyncio.wait_for(sub.get(), 2))["type"] not in _TERMINAL_EVENTS:
                    pass
                terminal = event
            except TimeoutError:
                pass
        if terminal is None:
            terminal = _recent_end(job_id)[1]
        if hub is not None and sub is not None:
            hub.unsubscribe(sub)
        if terminal is not None:
            await websocket.send_json(terminal)
        await websocket.close()
        return

    # The progress channel is server→client only, so a receive() completes only
    # when the socket closes. Race it against the next event: a disconnect frees
    # us immediately (instead of stranding a thread until some later event that
    # may never come), and the subscriber queue is an asyncio.Queue so no thread
    # is blocked at all.
    async def _wait_disconnect() -> None:
        try:
            while True:
                await websocket.receive()
        except WebSocketDisconnect:
            pass

    watcher = asyncio.create_task(_wait_disconnect())
    try:
        while True:
            getter = asyncio.create_task(sub.get())
            done, _pending = await asyncio.wait(
                {getter, watcher}, return_when=asyncio.FIRST_COMPLETED
            )
            if watcher in done:
                getter.cancel()
                break
            event = getter.result()
            await websocket.send_json(event)
            if event["type"] in _TERMINAL_EVENTS:
                break
    except WebSocketDisconnect:
        pass
    finally:
        watcher.cancel()
        hub.unsubscribe(sub)
        try:
            await websocket.close()
        except Exception:
            pass


async def _session_alive(session_id: str) -> bool:
    return await asyncio.to_thread(auth._get_live_session, session_id) is not None


@app.websocket("/ws/connect")
async def connect_ws(websocket: WebSocket):
    """MUSA Connect: one socket per device, used both ways (docs/CONNECT.md).
    Authenticated as /ws/progress; the hub itself is src/connect.py."""
    mt = websocket.query_params.get("mt")
    # Refusals are sent after accept(): a browser only sees the close code of
    # an accepted socket, and 4401/4403 are what tell the client to stop.
    if not mt and not config.DEV_AUTH_BYPASS and not connect.origin_allowed(
        websocket.headers.get("origin"), websocket.headers.get("host"), config.FRONTEND_ORIGIN,
    ):
        await websocket.accept()
        await websocket.close(code=connect.CLOSE_ORIGIN)
        return
    try:
        user = await asyncio.to_thread(
            media_user,
            mt=mt,
            ytdl_session=websocket.cookies.get(config.SESSION_COOKIE_NAME),
        )
    except HTTPException as e:
        await websocket.accept()
        # A 503 is HomeAuth being down, which says nothing about the session.
        code = connect.CLOSE_UNAUTHORIZED if e.status_code == 401 else connect.CLOSE_TRY_LATER
        await websocket.close(code=code)
        return
    await websocket.accept()
    check = None if config.DEV_AUTH_BYPASS else functools.partial(_session_alive, user.session_id)
    await connect.serve(websocket, user.user_id, check)


@app.get("/api/file/{job_id}")
def serve_file(
    job_id: str,
    background_tasks: BackgroundTasks,
    user: CurrentUser = Depends(file_media_user),
):
    """Serve the downloaded file and clean up the temp directory afterwards."""
    row = db.get(job_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Job not found.")
    _ensure_owner(row, user)

    job = _jobs.get(job_id)
    if not job or not job.get("file_path"):
        raise HTTPException(status_code=404, detail="File not ready or already downloaded.")

    file_path = job["file_path"]
    tmp_dir = job["tmp_dir"]

    def cleanup():
        _jobs.pop(job_id, None)
        shutil.rmtree(tmp_dir, ignore_errors=True)

    background_tasks.add_task(cleanup)
    ext = os.path.splitext(file_path)[1].lower().lstrip(".")
    media_type = {
        "zip": "application/zip",
        "mp3": "audio/mpeg",
        "m4a": "audio/mp4",
        "flac": "audio/flac",
    }.get(ext, "video/mp4")
    return FileResponse(
        path=file_path,
        filename=os.path.basename(file_path),
        media_type=media_type,
    )


# ── Music library streaming ───────────────────────────────────────────────────

_AUDIO_MEDIA_TYPES = {
    "mp3": "audio/mpeg",
    "m4a": "audio/mp4",
    "flac": "audio/flac",
}


@app.get("/api/library")
def list_library(limit: int = 10000, user: CurrentUser = Depends(current_user)):
    """Return the caller's music library — every track they own.

    Loaded whole: the Liked Songs / Playlists / Albums views sort, search and
    "play all" over the full set client-side, so they need the complete library
    rather than a page. The cap is a high safety ceiling, not a feature limit —
    the old 500 silently hid tracks from anyone with a larger library."""
    limit = max(1, min(limit, 10000))
    return {"items": db.list_library(user.user_id, limit=limit)}


@app.delete("/api/library/{video_id}")
def remove_track(
    video_id: str,
    codec: str,
    bitrate: str,
    user: CurrentUser = Depends(current_user),
):
    """
    Unlink the caller from a track. The master row and the underlying file
    are preserved so the track stays in the shared catalog and other users
    can keep playing or adopting it — even when the caller was the last
    owner. Orphan cleanup is an admin concern.
    """
    if not _VIDEO_ID_RE.match(video_id):
        raise HTTPException(status_code=422, detail="invalid video id")
    unlinked = db.unlink_owner(user.user_id, video_id, codec, bitrate)
    if not unlinked:
        raise HTTPException(status_code=404, detail="track not in your library")
    return {"ok": True}


# ── Shared catalog ────────────────────────────────────────────────────────────
# Every download lands in the global `tracks` registry. The catalog surfaces it
# so any user can adopt an existing track into their library without triggering
# a fresh download. "In library" and "liked" used to be separate concepts; they
# were merged — the heart toggle is the library toggle, and `owner_count` is
# the social signal (people who saved this track).

_CATALOG_SORTS = {"newest", "popular", "title", "artist"}


@app.get("/api/catalog/tracks")
def list_catalog(
    q: str | None = None,
    sort: str = "newest",
    owned_only: bool = False,
    limit: int = 200,
    offset: int = 0,
    user: CurrentUser = Depends(current_user),
):
    """Paginated global track listing with per-viewer is_owned/is_liked flags.

    `owned_only=true` returns just the caller's library — the catalog's "mine"
    view that replaced the standalone Library page."""
    if sort not in _CATALOG_SORTS:
        sort = "newest"
    limit = max(1, min(limit, 500))
    offset = max(0, offset)
    items = db.list_catalog(
        user.user_id, query=q, sort=sort, owned_only=owned_only,
        limit=limit, offset=offset,
    )
    return {"items": items}


def _external_item(entry: dict) -> dict:
    return {
        "video_id": entry.get("id"),
        "title": entry.get("title"),
        "artist": entry.get("channel"),
        "thumbnail_url": entry.get("thumbnail"),
        "duration_sec": entry.get("duration_seconds"),
        "source_url": entry.get("url"),
    }


def _external_fetch_limit(limit: int) -> int:
    return min(40, limit * 2 + 10)


def _external_search(user_id: str, q: str, limit: int) -> tuple[list[dict], list[dict]]:
    """YouTube Music songs for `q` (plain YouTube as fallback) split into
    (catalog rows already on the server, ranked downloadable candidates)."""
    raw = ytmusic.search_songs(q, limit=_external_fetch_limit(limit))
    if not raw:
        try:
            raw = search_mod.search(q, limit=min(50, limit * 2 + 10))
        except Exception as e:
            raise search_mod.UpstreamUnavailable(str(e)) from e
    snap = engine_model.snapshot()
    known: list[dict] = []
    seen: set[str] = set()
    candidates: list[dict] = []
    for entry in raw:
        item = _external_item(entry)
        if not item["video_id"]:
            continue
        vid = engine_related.match_catalog(snap, item)
        if vid is not None:
            if vid not in seen:
                seen.add(vid)
                known.append(snap.tracks[vid].row(user_id))
            continue
        candidates.append(item)
    return known, engine_search.rerank_external(user_id, candidates, snap=snap)[:limit]


@app.get("/api/catalog/discover")
async def catalog_discover(
    q: str = "",
    limit: int = 20,
    external_limit: int = 10,
    scope: Literal["all", "local", "external"] = "all",
    user: CurrentUser = Depends(current_user),
):
    """Hybrid search: ranked library matches + YouTube Music candidates not on
    the server yet. `scope=local` answers from memory in milliseconds so the
    client can render library hits while `scope=external` is still upstream."""
    q_norm = (q or "").strip()
    limit = max(1, min(limit, 100))
    external_limit = max(0, min(external_limit, 25))
    if not q_norm:
        return {"db": [], "external": []}

    local: list[dict] = []
    if scope in ("all", "local"):
        local = await run_in_threadpool(engine_search.search, user.user_id, q_norm, limit=limit)
    if scope == "local" or external_limit == 0:
        return {"db": local, "external": []}

    # A cached answer costs YouTube nothing, so it costs the budget nothing.
    if not ytmusic.songs_cached(q_norm, _external_fetch_limit(external_limit)):
        _enforce_extraction_budget(user)
    try:
        known, external = await run_extraction(
            lambda: _external_search(user.user_id, q_norm, external_limit),
            timeout=config.EXTRACTION_TIMEOUT_SEC,
        )
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="search timed out")
    except search_mod.UpstreamUnavailable as e:
        raise HTTPException(status_code=502, detail=f"youtube search unavailable: {safe_error(e)}")
    have = {r["video_id"] for r in local}
    extra = [r for r in known if r["video_id"] not in have]
    return {"db": (local + extra) if scope == "all" else extra, "external": external}


@app.get("/api/catalog/suggestions")
async def catalog_suggestions(
    limit: int = 18,
    refresh: int = 0,
    user: CurrentUser = Depends(current_user),
    _rl: CurrentUser = Depends(rate_limit_extraction),
):
    """Songs not on the server yet that the listener's taste points at; see
    engine.recommend.suggestions. `refresh` re-rolls reproducibly and songs
    shown in the last few rolls are held back while fresh ones remain."""
    n = max(1, min(limit, 40))

    def work():
        exclude = roll_exclusions(user.user_id, "suggestions", refresh)
        items = engine_recommend.suggestions(user.user_id, limit=n, nonce=refresh, exclude=exclude)
        record_roll(user.user_id, "suggestions", refresh, [s.get("video_id") for s in items])
        return {"external": items}

    try:
        return await run_extraction(work, timeout=config.EXTRACTION_TIMEOUT_SEC)
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="suggestions timed out")


# ── Play history ───────────────────────────────────────────────────────────────

class PlayEvent(BaseModel):
    video_id: str
    codec: str
    bitrate: str
    # Sent late: it couldn't be sent when it was heard (no network), as a
    # listen's ago_sec.
    ago_sec: float | None = Field(default=None, ge=0, le=30 * 86400)


@app.post("/api/track/play")
def track_play(body: PlayEvent, user: CurrentUser = Depends(current_user)):
    """Record a playback. Fire-and-forget from the client after ~20s of
    listening. Swallows failures (e.g. a track removed mid-play) — losing a
    play event must never break playback."""
    at = None
    if body.ago_sec:
        at = (datetime.now(timezone.utc) - timedelta(seconds=body.ago_sec)).isoformat(timespec="seconds")
    try:
        db.record_play(user.user_id, body.video_id, body.codec, body.bitrate, at=at)
    except Exception:
        traceback.print_exc()
    return {"ok": True}


class ListenEvent(BaseModel):
    video_id: str = Field(max_length=64)
    listened_sec: float = Field(ge=0, le=86400)
    duration_sec: float | None = Field(default=None, ge=0, le=86400)
    outcome: Literal["complete", "skip", "partial"]
    context: str | None = Field(default=None, max_length=80)
    session_id: str | None = Field(default=None, max_length=64)
    # Sent late: the app was closed mid-song and reports it once it opens again.
    ago_sec: float | None = Field(default=None, ge=0, le=30 * 86400)


@app.post("/api/track/listen")
def track_listen(body: ListenEvent, user: CurrentUser = Depends(current_user)):
    """How a track ended (heard through, skipped, or stopped part-way). Skips
    are the negative signal the play log never had."""
    if not _VIDEO_ID_RE.match(body.video_id):
        raise HTTPException(status_code=422, detail="invalid video id")
    frac = None
    if body.duration_sec:
        frac = max(0.0, min(1.0, body.listened_sec / body.duration_sec))
    at = None
    if body.ago_sec:
        at = (datetime.now(timezone.utc) - timedelta(seconds=body.ago_sec)).isoformat(timespec="seconds")
    listen = dict(
        user_id=user.user_id, video_id=body.video_id, listened_sec=body.listened_sec,
        listened_frac=frac, outcome=body.outcome, context=body.context,
        session_id=body.session_id, at=at,
    )
    # A preview being kept: logged once it's in the catalog.
    if _hold_listen_for_keep(body.video_id, {**listen, "at": at or _utc_now()}):
        return {"ok": True}
    try:
        db.record_listen(**listen)
    except Exception:
        traceback.print_exc()
    return {"ok": True}


class QueueContextItem(BaseModel):
    video_id: str = Field(max_length=64)
    skipped: bool = False


class QueueNextRequest(BaseModel):
    context: list[QueueContextItem] = Field(default_factory=list, max_length=50)
    exclude: list[Annotated[str, Field(max_length=64)]] = Field(default_factory=list, max_length=2000)
    count: int = Field(default=15, ge=1, le=50)
    external: int = Field(default=0, ge=0, le=20)
    # Up to this many YouTube Music songs where the listener's own catalog runs
    # thin (little history of their own); they come in `external`, to play as
    # previews, and take the place of picks that would not suit them.
    previews: int = Field(default=0, ge=0, le=20)
    nonce: int = Field(default=0, ge=0)
    # The queue was started from this artist's page: it keeps to them first.
    artist: str | None = Field(default=None, max_length=200)
    artist_id: str | None = Field(default=None, max_length=64)
    # The queue was started from one of your playlists' recommendations: it
    # goes on with more of them, in `order`.
    playlist_id: str | None = Field(default=None, max_length=80)


@app.post("/api/queue/next")
async def queue_next(
    body: QueueNextRequest,
    user: CurrentUser = Depends(current_user),
    _rl: CurrentUser = Depends(rate_limit_extraction),
):
    """Continue a play queue from the session so far: catalog tracks scored
    against the recent context (skips included), with a reason per pick. A
    queue started from an artist goes on with that artist first, their songs
    not downloaded yet coming back under `external`. One started from a
    playlist's recommendations goes on with more of them, catalog and YouTube
    Music mixed, with the play order in `order`."""
    artist = (body.artist or "").strip() or None
    artist_id = body.artist_id if body.artist_id and _ARTIST_ID_RE.match(body.artist_id) else None

    def work():
        snap = engine_model.snapshot()
        if body.playlist_id:
            playlist = db.get_playlist(body.playlist_id)
            if playlist is not None and playlist["owner_id"] == user.user_id:
                mixed = engine_recommend.for_playlist(
                    user.user_id,
                    [t["video_id"] for t in db.list_playlist_tracks(body.playlist_id)],
                    limit=body.count, nonce=body.nonce, exclude=set(body.exclude),
                    skipped=[c.video_id for c in body.context if c.skipped], snap=snap,
                )
                if mixed:
                    return {
                        "items": [m | {"seed": None} for m in mixed if m["source"] == "catalog"],
                        "external": [m for m in mixed if m["source"] == "external"],
                        "order": [m["video_id"] for m in mixed],
                    }
        res = None
        if artist:
            res = engine_artist.continue_artist(
                user.user_id, artist, artist_id, exclude=set(body.exclude), count=body.count, snap=snap,
            )
        if res is None:
            res = engine_queue.continue_queue(
                user.user_id,
                [(c.video_id, c.skipped) for c in body.context],
                exclude=set(body.exclude), count=body.count,
                external=body.external, previews=body.previews, nonce=body.nonce, snap=snap,
            )
        return {
            "items": [
                snap.tracks[p.video_id].row(user.user_id) | {"reason": p.reason, "seed": p.seed}
                for p in res.picks if p.video_id in snap.tracks
            ],
            "external": res.external,
        }

    try:
        return await run_extraction(work, timeout=config.EXTRACTION_TIMEOUT_SEC)
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="queue timed out")


@app.get("/api/me/recent")
def recent_plays(limit: int = 20, user: CurrentUser = Depends(current_user)):
    """The caller's recently played tracks (distinct, newest first)."""
    limit = max(1, min(limit, 50))
    return {"items": db.list_recent_plays(user.user_id, limit=limit)}


@app.get("/api/me/stats")
def my_stats(
    period: Literal["week", "month", "year", "all", "days"] = "month",
    offset: int = Query(default=0, ge=0, le=520),
    days: int = Query(default=30, ge=1, le=366),
    tz: str = Query(default="UTC", max_length=64),
    window_days: int | None = Query(default=None, ge=0, le=3650),
    user: CurrentUser = Depends(current_user),
):
    """Listening stats in minutes over a calendar period (see stats.py). `offset`
    steps back whole periods; `tz` is the listener's IANA zone, which decides
    where days, weeks and months begin."""
    if window_days is not None:
        # The app on the phone bundles its UI: until it's rebuilt it still asks
        # for the old rolling-window shape.
        r = stats.build(user.user_id, "all" if window_days == 0 else "days", 0, tz, days=max(1, window_days))
        return {
            "window_days": window_days,
            "total_plays": r["totals"]["listens"],
            "top_tracks": [{**x, "play_count": x["listens"]} for x in r["top_tracks"]],
            "top_artists": [{"artist": a["artist"], "play_count": a["listens"]} for a in r["top_artists"][:8]],
        }
    return stats.build(user.user_id, period, offset, tz, days=days)


@app.get("/api/activity")
def activity(limit: int = 30, user: CurrentUser = Depends(current_user)):
    """Recent library additions across all users — the shared activity feed."""
    limit = max(1, min(limit, 100))
    return {"items": db.list_recent_additions(limit=limit)}


# ── Browse: explore + daily mixes ─────────────────────────────────────────────────

_PLAYLIST_ID_RE = re.compile(r"^[A-Za-z0-9_-]{10,80}$")


@app.get("/api/explore")
async def explore_overview(user: CurrentUser = Depends(current_user)):
    """YouTube Music's genres and moods, the user's own genres first. `pending`
    counts pages still being fetched: the client asks again shortly."""
    try:
        return await run_extraction(lambda: explore.overview(user.user_id), timeout=config.EXTRACTION_TIMEOUT_SEC)
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="explore timed out")
    except explore.Unavailable as e:
        raise HTTPException(status_code=502, detail=f"youtube music unavailable: {safe_error(e)}")


@app.get("/api/explore/playlists/{playlist_id}")
async def explore_playlist(
    playlist_id: str,
    user: CurrentUser = Depends(current_user),
    _rl: CurrentUser = Depends(rate_limit_extraction),
):
    """A YouTube Music playlist, each track matched to the catalog when it is
    already there."""
    if not _PLAYLIST_ID_RE.match(playlist_id):
        raise HTTPException(status_code=400, detail="invalid playlist id")
    try:
        result = await run_extraction(lambda: explore.playlist(user.user_id, playlist_id), timeout=config.EXTRACTION_TIMEOUT_SEC)
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="playlist load timed out")
    except explore.Unavailable as e:
        raise HTTPException(status_code=502, detail=f"youtube music unavailable: {safe_error(e)}")
    if result is None:
        raise HTTPException(status_code=404, detail="playlist not found")
    return result


@app.get("/api/explore/{slug}")
async def explore_category(
    slug: str,
    user: CurrentUser = Depends(current_user),
    _rl: CurrentUser = Depends(rate_limit_extraction),
):
    """A genre or mood: the user's tracks in it (genres only), what is playing
    in the region now, YT Music's playlists and recent albums."""
    try:
        result = await run_extraction(lambda: explore.detail(user.user_id, slug), timeout=config.EXTRACTION_TIMEOUT_SEC)
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="explore timed out")
    except explore.Unavailable as e:
        raise HTTPException(status_code=502, detail=f"youtube music unavailable: {safe_error(e)}")
    if result is None:
        raise HTTPException(status_code=404, detail="unknown category")
    return result


@app.get("/api/catalog/radio/{video_id}")
async def catalog_radio(
    video_id: str,
    external_limit: int = 18,
    refresh: int = 0,
    user: CurrentUser = Depends(current_user),
    _rl: CurrentUser = Depends(rate_limit_extraction),
):
    """"More like this": the queue engine seeded on one track — playable
    catalog tracks (with the reason each was picked) plus new candidates to
    download. `refresh` re-rolls the picks reproducibly."""
    if not _VIDEO_ID_RE.match(video_id):
        raise HTTPException(status_code=400, detail="invalid video id")
    external_limit = max(0, min(external_limit, 30))
    try:
        return await run_extraction(
            lambda: engine_recommend.radio(
                user.user_id, video_id, external_limit=external_limit, nonce=refresh,
            ),
            timeout=config.EXTRACTION_TIMEOUT_SEC,
        )
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="radio timed out")


# ── Albums (YouTube Music) ────────────────────────────────────────────────────

# Album browse ids (`MPREb…`) or playlist-style album ids (`OLAK5uy_…`). Validate
# before handing to yt-dlp so the album endpoints can't be pointed at arbitrary
# browse pages.
_ALBUM_ID_RE = re.compile(r"^(MPREb[A-Za-z0-9_-]+|OLAK5uy_[A-Za-z0-9_-]+)$")


@app.get("/api/albums/search")
async def albums_search(
    q: str = "",
    limit: int = 12,
    user: CurrentUser = Depends(current_user),
):
    """Search YouTube Music for albums. Each result carries enough to render a
    cover card (title/artist/cover/track count) and to open the album or fire a
    whole-album download via the playlist flow. Slow + heavily cached upstream,
    so only a cache miss counts against the extraction budget."""
    q_norm = (q or "").strip()
    if not q_norm:
        return {"albums": []}
    limit = max(1, min(limit, 16))
    if not search_mod.albums_cached(q_norm, limit):
        _enforce_extraction_budget(user)
    try:
        albums = await run_extraction(
            lambda: search_mod.search_albums(q_norm, limit=limit),
            timeout=config.EXTRACTION_TIMEOUT_SEC,
        )
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="album search timed out")
    except search_mod.UpstreamUnavailable as e:
        raise HTTPException(status_code=502, detail=f"youtube music unavailable: {safe_error(e)}")
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"album search failed: {safe_error(e)}")
    return {"albums": albums}


def _album_payload(viewer_id: str, album: dict) -> dict:
    """Shape a resolved album (`get_album`/`resolve_album` output) into the API
    response: `{album, tracks, db}`. `tracks` is the full ordered tracklist
    (deduped); `db` is the subset already in the shared catalog (playable now),
    matched by exact video_id against the whole registry — not a popular top-N —
    so an owned track is never misfiled as "missing" just because the user's
    catalog is large."""
    tracks = album.get("tracks") or []
    header = {k: v for k, v in album.items() if k != "tracks"}
    ordered: list[dict] = []
    ids: list[str] = []
    seen: set[str] = set()
    for entry in tracks:
        vid = entry.get("id")
        if not vid or vid in seen:
            continue
        seen.add(vid)
        ordered.append(_external_item(entry))
        ids.append(vid)
    by_id = {c["video_id"]: c for c in db.list_catalog_by_video_ids(viewer_id, ids)}
    db_items = [by_id[v] for v in ids if v in by_id]
    return {"album": header, "tracks": ordered, "db": db_items}


@app.get("/api/albums/resolve")
async def album_resolve(
    title: str = "",
    artist: str = "",
    user: CurrentUser = Depends(current_user),
    _rl: CurrentUser = Depends(rate_limit_extraction),
):
    """Resolve a *library* album — a bag of owned tracks grouped by album title,
    with no album id — back to its YouTube Music album, so the client can show
    the tracks the user is still missing.

    The right edition is picked by overlap with the tracks the caller already
    owns under this album title (see `resolve_album`), which disambiguates the
    re-releases / karaoke / tribute versions a bare title search returns. 404 if
    nothing resolves; the client then falls back to showing just owned tracks."""
    title_norm = (title or "").strip()
    if not title_norm:
        raise HTTPException(status_code=400, detail="title required")

    def work():
        # What the caller owns under this album title — the overlap signal that
        # steers resolution to the exact edition they downloaded from. Titles go
        # along with the ids: a track taken from plain YouTube has a different
        # video id than its YouTube Music twin, so ids alone see nothing.
        want = title_norm.lower()
        owned = [
            r
            for r in db.list_library(user.user_id, limit=10000)
            if (r.get("album") or "").strip().lower() == want
        ]
        owned_ids = {r["video_id"] for r in owned}
        owned_titles = {r.get("title") for r in owned if r.get("title")}
        q = f"{artist} {title_norm}".strip()
        album = search_mod.resolve_album(
            q,
            owned_ids=owned_ids,
            owned_titles=owned_titles,
            # The artist sharpens most searches but buries anything YouTube
            # Music credits to someone else (game soundtracks, compilations).
            fallback_q=title_norm,
        )
        if album is None:
            return None
        return _album_payload(user.user_id, album)

    try:
        result = await run_extraction(work, timeout=config.EXTRACTION_TIMEOUT_SEC)
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="album resolve timed out")
    except search_mod.UpstreamUnavailable as e:
        raise HTTPException(status_code=502, detail=f"youtube music unavailable: {safe_error(e)}")
    if result is None:
        raise HTTPException(status_code=404, detail="album not found")
    return result


@app.get("/api/albums/{album_id}")
async def album_detail(
    album_id: str,
    user: CurrentUser = Depends(current_user),
    _rl: CurrentUser = Depends(rate_limit_extraction),
):
    """An album's header + ordered tracklist. Tracks already in the shared
    catalog come back under `db` (playable now); the ordered id list in the
    header lets the client render the full tracklist in album order, choosing a
    playable or downloadable row per track."""
    if not _ALBUM_ID_RE.match(album_id):
        raise HTTPException(status_code=400, detail="invalid album id")

    def work():
        album = search_mod.get_album(album_id)
        if album is None:
            return None
        return _album_payload(user.user_id, album)

    try:
        result = await run_extraction(work, timeout=config.EXTRACTION_TIMEOUT_SEC)
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="album load timed out")
    except search_mod.UpstreamUnavailable as e:
        raise HTTPException(status_code=502, detail=f"youtube music unavailable: {safe_error(e)}")
    if result is None:
        raise HTTPException(status_code=404, detail="album not found")
    return result


@app.get("/api/catalog/daily-mixes")
async def daily_mixes(
    count: int = 4,
    size: int = 40,
    refresh: int = 0,
    user: CurrentUser = Depends(current_user),
    _rl: CurrentUser = Depends(rate_limit_extraction),
):
    """The home lineup: On Repeat, taste-group mixes, Fresh Finds, Deep Cuts
    and Rediscover (see engine.recommend). Stable within a day; `refresh`
    re-rolls it."""
    try:
        return await run_extraction(
            lambda: engine_recommend.daily_mixes(user.user_id, count=count, size=size, nonce=refresh),
            timeout=config.EXTRACTION_TIMEOUT_SEC,
        )
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="daily mixes timed out")


@app.post("/api/catalog/tracks/{video_id}/{codec}/{bitrate}/own")
def catalog_adopt(
    video_id: str,
    codec: str,
    bitrate: str,
    user: CurrentUser = Depends(current_user),
):
    """Adopt an existing catalog track into the caller's library — no download
    happens, just a new `track_owners` row."""
    if not _VIDEO_ID_RE.match(video_id):
        raise HTTPException(status_code=422, detail="invalid video id")
    if db.get_track(video_id, codec, bitrate) is None:
        raise HTTPException(status_code=404, detail="track not in catalog")
    db.link_owner(
        owner_id=user.user_id,
        video_id=video_id, codec=codec, bitrate=bitrate,
    )
    return {"ok": True, "owned": True}


@app.delete("/api/catalog/tracks/{video_id}/{codec}/{bitrate}/own")
def catalog_unown(
    video_id: str,
    codec: str,
    bitrate: str,
    user: CurrentUser = Depends(current_user),
):
    """Un-adopt: remove the caller from the track's owner list. The track
    stays in the shared catalog so anyone else can keep playing or adopting
    it — that's the whole point of the catalog being eternal."""
    if not _VIDEO_ID_RE.match(video_id):
        raise HTTPException(status_code=422, detail="invalid video id")
    db.unlink_owner(user.user_id, video_id, codec, bitrate)
    return {"ok": True, "owned": False}


class PlaylistTrackKey(BaseModel):
    video_id: str = Field(max_length=64)
    codec: str = Field(max_length=32)
    bitrate: str = Field(max_length=32)


class CatalogKeys(BaseModel):
    tracks: list[PlaylistTrackKey] = Field(max_length=config.MAX_IMPORT_TRACKS * 4)


@app.post("/api/catalog/own")
def catalog_adopt_many(body: CatalogKeys, user: CurrentUser = Depends(current_user)):
    """`catalog_adopt` for many tracks; the ones not in the catalog are skipped."""
    keys = [(t.video_id, t.codec, t.bitrate) for t in body.tracks]
    return {"ok": True, "changed": db.link_owner_many(user.user_id, keys)}


@app.post("/api/catalog/unown")
def catalog_unown_many(body: CatalogKeys, user: CurrentUser = Depends(current_user)):
    keys = [(t.video_id, t.codec, t.bitrate) for t in body.tracks]
    return {"ok": True, "changed": db.unlink_owner_many(user.user_id, keys)}


# ── Playlists ────────────────────────────────────────────────────────────────

class PlaylistCreate(BaseModel):
    name: str = Field(min_length=1, max_length=200)
    description: str | None = Field(default=None, max_length=2000)
    visibility: Literal["public", "private"] = "private"


# A playlist cover is always a thumbnail from the track it came from, and the UI
# has no field to type one — but `cover_url` was writable over the API, stored
# verbatim, and rendered by every viewer of a public playlist. That made it a
# cross-user beacon: point it at your own host and collect the IP, User-Agent and
# Referer of everyone who opens the Playlists page.
_COVER_HOSTS = (
    "i.ytimg.com",
    "i9.ytimg.com",
    "yt3.googleusercontent.com",
    "lh3.googleusercontent.com",
    "music.youtube.com",
)


def _validate_cover_url(value: str | None) -> str | None:
    if value is None:
        return None
    parsed = urlparse(value)
    host = (parsed.hostname or "").lower()
    if parsed.scheme != "https" or not (
        host in _COVER_HOSTS or host.endswith(".ggpht.com")
    ):
        raise ValueError("cover_url must be an https image from youtube")
    return value


class PlaylistUpdate(BaseModel):
    name: str | None = Field(default=None, min_length=1, max_length=200)
    description: str | None = Field(default=None, max_length=2000)
    # Constrained here so a bad value is a 422 naming the field. Untyped, it
    # reached the DB layer, which answered "nothing applied" by dropping every
    # other field in the patch too, and the route reported success anyway.
    visibility: Literal["public", "private"] | None = None
    cover_url: str | None = Field(default=None, max_length=2048)

    _check_cover = field_validator("cover_url")(_validate_cover_url)


class PlaylistReorder(BaseModel):
    order: list[PlaylistTrackKey] = Field(max_length=config.MAX_IMPORT_TRACKS * 4)


def _ensure_playlist_visible(playlist: dict, user: CurrentUser) -> None:
    """403 unless the playlist is public or the caller owns it (ADMIN bypasses)."""
    if user.is_admin:
        return
    if playlist["visibility"] == "public":
        return
    if playlist["owner_id"] == user.user_id:
        return
    raise HTTPException(status_code=403, detail="playlist is private")


def _ensure_playlist_owner(playlist: dict, user: CurrentUser) -> None:
    """403 unless the caller owns the playlist (ADMIN bypasses)."""
    if user.is_admin:
        return
    if playlist["owner_id"] != user.user_id:
        raise HTTPException(status_code=403, detail="not your playlist")


@app.get("/api/playlists")
def list_playlists(
    owner_id: str | None = None,
    limit: int = 200,
    user: CurrentUser = Depends(current_user),
):
    """List playlists viewable by the caller — every public playlist + their
    own private ones. Pass `owner_id=me` (or a user id) to scope by creator."""
    if owner_id == "me":
        owner_id = user.user_id
    limit = max(1, min(limit, 500))
    items = db.list_playlists(user.user_id, owner_id=owner_id, limit=limit)
    # SQLite returns is_owner as 0/1; coerce to a real bool so the JSON matches
    # the playlist *detail* endpoint (and the client's PlaylistSummary type).
    for it in items:
        it["is_owner"] = bool(it["is_owner"])
    liked = engine_model.snapshot().owned_count(user.user_id)
    return {"items": items, "liked_count": liked}


@app.post("/api/playlists")
def create_playlist(
    body: PlaylistCreate,
    user: CurrentUser = Depends(current_user),
):
    name = body.name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="name is required")
    if db.count_playlists(user.user_id) >= config.MAX_PLAYLISTS_PER_USER:
        raise HTTPException(
            status_code=409,
            detail=f"playlist limit reached ({config.MAX_PLAYLISTS_PER_USER})",
        )
    playlist_id = str(uuid.uuid4())
    db.create_playlist(
        playlist_id=playlist_id,
        owner_id=user.user_id,
        name=name,
        description=body.description,
        visibility=body.visibility,
    )
    return {"id": playlist_id}


@app.get("/api/playlists/{playlist_id}")
def get_playlist(
    playlist_id: str,
    user: CurrentUser = Depends(current_user),
):
    playlist = db.get_playlist(playlist_id)
    if playlist is None:
        raise HTTPException(status_code=404, detail="playlist not found")
    _ensure_playlist_visible(playlist, user)
    tracks = db.list_playlist_tracks(playlist_id)
    return {
        **playlist,
        "is_owner": playlist["owner_id"] == user.user_id,
        "tracks": tracks,
    }


@app.patch("/api/playlists/{playlist_id}")
def patch_playlist(
    playlist_id: str,
    body: PlaylistUpdate,
    user: CurrentUser = Depends(current_user),
):
    playlist = db.get_playlist(playlist_id)
    if playlist is None:
        raise HTTPException(status_code=404, detail="playlist not found")
    _ensure_playlist_owner(playlist, user)
    # `null` is "no change" for every field except an explicit description,
    # which is how the edit form clears one.
    description = body.description
    if description is None and "description" in body.model_fields_set:
        description = ""
    applied = db.update_playlist(
        playlist_id,
        name=body.name.strip() if body.name is not None else None,
        description=description,
        visibility=body.visibility,
        cover_url=body.cover_url,
    )
    # False here means the patch carried no fields at all — say so rather than
    # letting the client believe a change landed.
    if not applied:
        raise HTTPException(status_code=400, detail="no changes in this update")
    return {"ok": True}


@app.delete("/api/playlists/{playlist_id}")
def delete_playlist(
    playlist_id: str,
    user: CurrentUser = Depends(current_user),
):
    playlist = db.get_playlist(playlist_id)
    if playlist is None:
        raise HTTPException(status_code=404, detail="playlist not found")
    _ensure_playlist_owner(playlist, user)
    db.delete_playlist(playlist_id)
    covers.remove(playlist["cover_url"])
    return {"ok": True}


class PlaylistCoverUpload(BaseModel):
    # A `data:` URL rather than multipart: the native app's requests go through
    # CapacitorHttp, which carries a JSON string reliably and a Blob less so.
    image: str = Field(max_length=config.MAX_REQUEST_BYTES)


_cover_limiter = rate_limit.SlidingWindowLimiter(20, 600)


@app.put("/api/playlists/{playlist_id}/cover")
def upload_playlist_cover(
    playlist_id: str,
    body: PlaylistCoverUpload,
    user: CurrentUser = Depends(current_user),
):
    playlist = db.get_playlist(playlist_id)
    if playlist is None:
        raise HTTPException(status_code=404, detail="playlist not found")
    _ensure_playlist_owner(playlist, user)
    ok, retry_after = _cover_limiter.check(user.user_id)
    if not ok:
        raise HTTPException(
            status_code=429,
            detail="too many uploads — try again in a moment",
            headers={"Retry-After": str(retry_after)},
        )
    try:
        jpeg = covers.normalize(covers.decode_data_url(body.image))
    except covers.CoverError as e:
        raise HTTPException(status_code=422, detail=str(e))
    url = covers.save(jpeg)
    db.set_playlist_cover(playlist_id, url)
    covers.remove(playlist["cover_url"])
    return {"cover_url": url}


@app.delete("/api/playlists/{playlist_id}/cover")
def delete_playlist_cover(
    playlist_id: str,
    user: CurrentUser = Depends(current_user),
):
    playlist = db.get_playlist(playlist_id)
    if playlist is None:
        raise HTTPException(status_code=404, detail="playlist not found")
    _ensure_playlist_owner(playlist, user)
    db.set_playlist_cover(playlist_id, None)
    covers.remove(playlist["cover_url"])
    return {"ok": True}


@app.get("/api/playlist-covers/{name}")
def playlist_cover_file(name: str):
    """Unauthenticated on purpose: the native app's <img> can't send the
    session cookie cross-origin, and the name is 128 random bits that only
    reach someone who can see the playlist. A new upload gets a new name, so the
    file can be cached forever."""
    path = covers.path_for(name)
    if path is None or not os.path.isfile(path):
        raise HTTPException(status_code=404, detail="cover not found")
    return FileResponse(
        path,
        media_type="image/jpeg",
        headers={
            "Cache-Control": "public, max-age=31536000, immutable",
            "X-Content-Type-Options": "nosniff",
        },
    )


@app.get("/api/playlists/{playlist_id}/recommendations")
async def playlist_recommendations(
    playlist_id: str,
    limit: int = 10,
    refresh: int = 0,
    user: CurrentUser = Depends(current_user),
    _rl: CurrentUser = Depends(rate_limit_extraction),
):
    """Songs to add to one of your playlists, like the ones already in it (see
    engine.recommend.for_playlist). Catalog items (`source: catalog`) go in with
    POST .../tracks; YouTube Music ones (`source: external`) with /api/download
    and this playlist_id. `refresh` re-rolls."""
    playlist = db.get_playlist(playlist_id)
    if playlist is None:
        raise HTTPException(status_code=404, detail="playlist not found")
    _ensure_playlist_owner(playlist, user)
    video_ids = [t["video_id"] for t in db.list_playlist_tracks(playlist_id)]
    n = max(1, min(limit, 20))
    try:
        items = await run_extraction(
            lambda: engine_recommend.for_playlist(user.user_id, video_ids, limit=n, nonce=refresh),
            timeout=config.EXTRACTION_TIMEOUT_SEC,
        )
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="recommendations timed out")
    return {"items": items}


@app.post("/api/playlists/{playlist_id}/tracks")
def add_track(
    playlist_id: str,
    body: PlaylistTrackKey,
    user: CurrentUser = Depends(current_user),
):
    playlist = db.get_playlist(playlist_id)
    if playlist is None:
        raise HTTPException(status_code=404, detail="playlist not found")
    _ensure_playlist_owner(playlist, user)
    if db.get_track(body.video_id, body.codec, body.bitrate) is None:
        raise HTTPException(status_code=404, detail="track not in catalog")
    added = db.add_track_to_playlist(playlist_id, body.video_id, body.codec, body.bitrate)
    return {"ok": True, "added": added}


class PlaylistTracksBulk(BaseModel):
    tracks: list[PlaylistTrackKey] = Field(max_length=config.MAX_IMPORT_TRACKS * 4)


@app.post("/api/playlists/{playlist_id}/tracks/bulk")
def add_tracks(
    playlist_id: str,
    body: PlaylistTracksBulk,
    user: CurrentUser = Depends(current_user),
):
    """Append many tracks at once (one transaction) — used when saving the play
    queue as a playlist, instead of N single-track round-trips."""
    playlist = db.get_playlist(playlist_id)
    if playlist is None:
        raise HTTPException(status_code=404, detail="playlist not found")
    _ensure_playlist_owner(playlist, user)
    keys = [(t.video_id, t.codec, t.bitrate) for t in body.tracks]
    added = db.add_tracks_to_playlist(playlist_id, keys)
    return {"ok": True, "added": added}


@app.post("/api/playlists/{playlist_id}/tracks/remove")
def remove_tracks(
    playlist_id: str,
    body: PlaylistTracksBulk,
    user: CurrentUser = Depends(current_user),
):
    """Remove many tracks at once. One already gone isn't an error."""
    playlist = db.get_playlist(playlist_id)
    if playlist is None:
        raise HTTPException(status_code=404, detail="playlist not found")
    _ensure_playlist_owner(playlist, user)
    keys = [(t.video_id, t.codec, t.bitrate) for t in body.tracks]
    return {"ok": True, "removed": db.remove_tracks_from_playlist(playlist_id, keys)}


class PlaylistTracksMove(PlaylistTracksBulk):
    to: str = Field(max_length=64)


@app.post("/api/playlists/{playlist_id}/tracks/move")
def move_tracks(
    playlist_id: str,
    body: PlaylistTracksMove,
    user: CurrentUser = Depends(current_user),
):
    """Move tracks to the end of another of the caller's playlists. `added` can
    be less than `removed`: the target already had some."""
    if body.to == playlist_id:
        raise HTTPException(status_code=400, detail="already in that playlist")
    for pid in (playlist_id, body.to):
        playlist = db.get_playlist(pid)
        if playlist is None:
            raise HTTPException(status_code=404, detail="playlist not found")
        _ensure_playlist_owner(playlist, user)
    keys = [(t.video_id, t.codec, t.bitrate) for t in body.tracks]
    added, removed = db.move_playlist_tracks(playlist_id, body.to, keys)
    return {"ok": True, "added": added, "removed": removed}


@app.delete("/api/playlists/{playlist_id}/tracks/{video_id}/{codec}/{bitrate}")
def remove_track_from_playlist(
    playlist_id: str,
    video_id: str,
    codec: str,
    bitrate: str,
    user: CurrentUser = Depends(current_user),
):
    playlist = db.get_playlist(playlist_id)
    if playlist is None:
        raise HTTPException(status_code=404, detail="playlist not found")
    _ensure_playlist_owner(playlist, user)
    removed = db.remove_track_from_playlist(playlist_id, video_id, codec, bitrate)
    if not removed:
        raise HTTPException(status_code=404, detail="track not in this playlist")
    return {"ok": True}


@app.patch("/api/playlists/{playlist_id}/order")
def reorder_playlist(
    playlist_id: str,
    body: PlaylistReorder,
    user: CurrentUser = Depends(current_user),
):
    playlist = db.get_playlist(playlist_id)
    if playlist is None:
        raise HTTPException(status_code=404, detail="playlist not found")
    _ensure_playlist_owner(playlist, user)
    keys = [(k.video_id, k.codec, k.bitrate) for k in body.order]
    reordered = db.reorder_playlist(playlist_id, keys)
    return {"ok": True, "reordered": reordered}


_cover_cache: dict[str, str | None] = {}
_COVER_CACHE_MAX = 2048


def _cover_cache_put(video_id: str, url: str | None) -> None:
    """Cache a cover URL with a size cap so this long-lived process can't grow
    the dict without bound (one entry per distinct video ever played). FIFO
    eviction on insertion order — the art URL is stable, so which we drop is
    immaterial; an evicted entry just re-fetches next time."""
    if len(_cover_cache) >= _COVER_CACHE_MAX:
        for k in list(_cover_cache.keys())[: _COVER_CACHE_MAX // 8]:
            _cover_cache.pop(k, None)
    _cover_cache[video_id] = url


@app.get("/api/track/{video_id}/cover")
async def track_cover(video_id: str, user: CurrentUser = Depends(current_user)):
    """Square album-cover URL for a track (YT Music), for the now-playing screen
    and the media notification — the stored thumbnail is a 16:9 video frame that
    crops badly into a square slot. Cached per process (the art URL is stable);
    returns {cover_url: null} when YT Music has nothing or is disabled."""
    if not _VIDEO_ID_RE.match(video_id):
        raise HTTPException(status_code=422, detail="invalid video id")
    if video_id not in _cover_cache:
        # Only a lookup costs from the extraction budget: the player asks for
        # the covers around every song, and previews share that budget.
        _enforce_extraction_budget(user)
        # square_cover hits YT Music over the network — keep it off the event loop.
        try:
            cover = await run_extraction(
                lambda: ytmusic.square_cover(video_id),
                timeout=config.EXTRACTION_TIMEOUT_SEC,
            )
        except asyncio.TimeoutError:
            return {"cover_url": None}
        _cover_cache_put(video_id, cover)
    return {"cover_url": _cover_cache.get(video_id)}


@app.get("/api/track/{video_id}/stream")
def stream_track(
    video_id: str,
    request: Request,
    codec: str = "mp3",
    bitrate: str = "192",
    user: CurrentUser = Depends(media_user),
):
    """
    Stream a track from the library to an HTML <audio> element. Honors the
    `Range` header so the browser can seek without re-downloading.

    Any authenticated user can stream any track in the shared catalog — this is
    what lets users play tracks from public playlists or the catalog without
    first adopting them into their own library.
    """
    if not _VIDEO_ID_RE.match(video_id):
        raise HTTPException(status_code=422, detail="invalid video id")
    track = db.get_track(video_id, codec, bitrate)
    if track is None:
        raise HTTPException(status_code=404, detail="track not found")
    file_path = track["file_path"]
    if not os.path.isfile(file_path):
        raise HTTPException(status_code=410, detail="track file missing on disk")

    file_size = os.path.getsize(file_path)
    media_type = _AUDIO_MEDIA_TYPES.get(track["codec"], "application/octet-stream")
    range_header = request.headers.get("range") or request.headers.get("Range")

    if not range_header:
        return FileResponse(
            file_path,
            media_type=media_type,
            headers={
                "Accept-Ranges": "bytes",
                "Content-Length": str(file_size),
                "Cache-Control": "private, max-age=3600",
            },
        )

    # Parse `Range: bytes=START-END`. We only handle a single byte range — the
    # browser's <audio> tag never issues multipart range requests.
    try:
        units, _, ranges = range_header.partition("=")
        if units.strip().lower() != "bytes":
            raise ValueError("only `bytes` units are supported")
        start_str, _, end_str = ranges.strip().split(",", 1)[0].partition("-")
        if not start_str and end_str:
            # Suffix range `bytes=-N` → the LAST N bytes (RFC 7233). Treating an
            # empty start as 0 would wrongly serve the first N.
            suffix = int(end_str)
            start = max(0, file_size - suffix)
            end = file_size - 1
        else:
            start = int(start_str) if start_str else 0
            end = int(end_str) if end_str else file_size - 1
    except ValueError:
        raise HTTPException(status_code=416, detail="invalid Range header")

    if start < 0 or end >= file_size or start > end:
        return Response(
            status_code=416,
            headers={"Content-Range": f"bytes */{file_size}"},
        )

    chunk_size = 1024 * 64
    length = end - start + 1

    def iter_chunk():
        remaining = length
        with open(file_path, "rb") as f:
            f.seek(start)
            while remaining > 0:
                buf = f.read(min(chunk_size, remaining))
                if not buf:
                    break
                remaining -= len(buf)
                yield buf

    return StreamingResponse(
        iter_chunk(),
        status_code=206,
        media_type=media_type,
        headers={
            "Accept-Ranges": "bytes",
            "Content-Range": f"bytes {start}-{end}/{file_size}",
            "Content-Length": str(length),
            "Cache-Control": "private, max-age=3600",
        },
    )


# ── Preview (stream an undownloaded track straight from YouTube) ───────────────

# Resolving a video with yt-dlp takes ~5 s from the server, while YouTube then
# starts sending bytes within a few hundred ms, so a preview's wait is nearly
# all resolution. Hence one cache entry per video holding every audio format
# (each client's pick comes from it, and a format YouTube refuses falls through
# to the next one), requests for a video already being resolved wait for that
# resolution, and clients warm the cache before a tap (POST /api/preview/warm).
_PREVIEW_TTL = 3600.0          # when the URLs don't say when they expire
_PREVIEW_TTL_MAX = 5 * 3600.0
_PREVIEW_CACHE_MAX = 512
# Formats tried per resolution before resolving again after a 403.
_PREVIEW_FORMAT_TRIES = 3
# Canonical YouTube video id. Validating `video_id` before it reaches yt-dlp
# keeps the preview proxy from being pointed at arbitrary URLs/extractors (SSRF)
# — the resolved direct URL then always comes from a real YouTube video.
_VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")


class _Resolved:
    """A video's audio formats (lowest bitrate first) and yt-dlp's own top-level
    pick as a fallback, plus the URLs YouTube has refused since."""

    def __init__(self, formats: list[dict], fallback: dict | None, expires: float,
                 is_music: bool | None = None):
        self.formats = formats
        self.fallback = fallback
        self.expires = expires
        self.refused: set[str] = set()
        self.is_music = is_music


# video_id -> _Resolved
_preview_cache: dict[str, _Resolved] = {}
_preview_lock = threading.Lock()
# video_id -> the resolution under way, for others asking meanwhile to wait on
_preview_inflight: dict[str, "concurrent.futures.Future[_Resolved | None]"] = {}

_PREVIEW_CONTENT_TYPES = {
    "m4a": "audio/mp4",
    "mp4": "audio/mp4",
    "webm": "audio/webm",
    "opus": "audio/webm",
    "mp3": "audio/mpeg",
    "ogg": "audio/ogg",
}


def _preview_fresh(video_id: str) -> _Resolved | None:
    hit = _preview_cache.get(video_id)
    return hit if hit is not None and hit.expires > time.time() else None


def _preview_pending(video_id: str) -> bool:
    """Cached or being resolved: asking for it costs no new resolution."""
    return _preview_fresh(video_id) is not None or video_id in _preview_inflight


def _preview_ttl(formats: list[dict]) -> float:
    """Keep the URLs until shortly before YouTube's own `expire` (about 6 h)."""
    now = time.time()
    for f in formats:
        exp = parse_qs(urlparse(f["url"]).query).get("expire", [""])[0]
        if exp.isdigit():
            return max(60.0, min(_PREVIEW_TTL_MAX, int(exp) - now - 600))
    return _PREVIEW_TTL


def _preview_cache_put(video_id: str, entry: _Resolved) -> None:
    """Insert with a bound: drop expired entries first, then the soonest-to-
    expire, so the cache can't grow without limit over a long-running process."""
    now = time.time()
    with _preview_lock:
        if len(_preview_cache) >= _PREVIEW_CACHE_MAX:
            for k in [k for k, v in _preview_cache.items() if v.expires <= now]:
                _preview_cache.pop(k, None)
            while len(_preview_cache) >= _PREVIEW_CACHE_MAX:
                oldest = min(_preview_cache, key=lambda k: _preview_cache[k].expires)
                _preview_cache.pop(oldest, None)
        _preview_cache[video_id] = entry


def _resolve_formats(video_id: str) -> _Resolved | None:
    """Every audio format of a video, from the cache or yt-dlp. Blocking: runs
    on the extraction pool or the warm-up pool. A video already being resolved
    (a warm-up, another client) is waited for instead of resolved twice."""
    hit = _preview_fresh(video_id)
    if hit is not None:
        return hit
    with _preview_lock:
        fut = _preview_inflight.get(video_id)
        owner = fut is None
        if owner:
            fut = _preview_inflight[video_id] = concurrent.futures.Future()
    if not owner:
        try:
            return fut.result(timeout=config.EXTRACTION_TIMEOUT_SEC)
        except concurrent.futures.TimeoutError:
            return None
    res = None
    try:
        info = ytDownloaderFunctions.get_audio_formats(f"https://www.youtube.com/watch?v={video_id}")
        formats = info.get("formats") or []
        fallback = {"url": info["url"], "ext": info.get("ext")} if info.get("url") else None
        if formats or fallback:
            res = _Resolved(formats, fallback, time.time() + _preview_ttl(formats), info.get("is_music"))
            _preview_cache_put(video_id, res)
    except Exception:
        traceback.print_exc()
    finally:
        with _preview_lock:
            _preview_inflight.pop(video_id, None)
        fut.set_result(res)
    return res


def _pick_preview(res: _Resolved, fmt: str | None) -> tuple[str, str] | None:
    """(direct url, content type) of the format to stream, skipping refused ones."""
    f = ytDownloaderFunctions.pick_audio_format(res.formats, fmt, res.refused)
    if f is None and res.fallback and res.fallback["url"] not in res.refused:
        f = res.fallback
    if f is None:
        return None
    return f["url"], _PREVIEW_CONTENT_TYPES.get((f.get("ext") or "").lower(), "audio/webm")


# The format each listener's preview started on. A request that picks up
# mid-file (a seek, a resume) must get the same file: bytes from another format
# break the decoder, and the player skipped the song.
_preview_served: dict[tuple[str, str], str] = {}
_PREVIEW_SERVED_MAX = 1024


def _format_id(url: str) -> str:
    """Which format a direct URL is: its itag, which a fresh resolution keeps."""
    return parse_qs(urlparse(url).query).get("itag", [url])[0]


def _pick_format(res: _Resolved, format_id: str) -> tuple[str, str] | None:
    """That same format from this resolution, unless refused."""
    for f in [*res.formats, *([res.fallback] if res.fallback else [])]:
        if f["url"] not in res.refused and _format_id(f["url"]) == format_id:
            return f["url"], _PREVIEW_CONTENT_TYPES.get((f.get("ext") or "").lower(), "audio/webm")
    return None


def _range_start(range_header: str | None) -> int:
    m = re.match(r"\s*bytes\s*=\s*(\d+)-", range_header or "")
    return int(m.group(1)) if m else 0


def _preview_served_put(key: tuple[str, str], format_id: str) -> None:
    with _preview_lock:
        _preview_served.pop(key, None)
        if len(_preview_served) >= _PREVIEW_SERVED_MAX:
            for k in list(_preview_served)[: _PREVIEW_SERVED_MAX // 8]:
                _preview_served.pop(k, None)
        _preview_served[key] = format_id


def _open_preview_upstream(direct: str, range_header: str | None):
    """Open a streaming GET to the direct YouTube URL, forwarding Range."""
    headers = {"User-Agent": "Mozilla/5.0"}
    if range_header:
        headers["Range"] = range_header
    client = httpx.Client(timeout=httpx.Timeout(20.0, read=None), follow_redirects=True)
    upstream = client.send(client.build_request("GET", direct, headers=headers), stream=True)
    return client, upstream


@app.get("/api/preview/{video_id}")
async def preview_track(
    video_id: str,
    request: Request,
    fmt: str | None = Query(None, alias="format", pattern="^m4a$"),
    user: CurrentUser = Depends(media_user),
):
    """
    Proxy-stream a not-yet-downloaded track's audio from YouTube so it can be
    previewed before downloading. YouTube media URLs are IP-locked and expire,
    so we relay the bytes here rather than redirecting the browser. Honors Range
    for seeking. A URL YouTube refuses (403) gives way to the next format of the
    same resolution, and only then to a fresh one.
    `?format=m4a` asks for AAC (the desktop app has no Opus decoder).

    The yt-dlp resolution + upstream open are blocking and network-bound, so they
    run on the extraction pool; only the lazy byte relay rides the response.
    """
    if not _VIDEO_ID_RE.match(video_id):
        raise HTTPException(status_code=400, detail="invalid video id")
    # Rate-limit only the expensive path — a fresh yt-dlp resolve. Seeking re-hits
    # this endpoint with Range requests against the already-cached URL; charging
    # those against the budget would 429 a scrub mid-track.
    if not _preview_pending(video_id):
        _enforce_extraction_budget(user)
    range_header = request.headers.get("range") or request.headers.get("Range")

    async def resolve() -> _Resolved:
        """Resolve (and cache) the formats in the extraction pool. Safe to
        abandon on timeout — it opens no socket, so nothing leaks."""
        try:
            resolved = await run_extraction(
                lambda: _resolve_formats(video_id),
                timeout=config.EXTRACTION_TIMEOUT_SEC,
            )
        except asyncio.TimeoutError:
            raise HTTPException(status_code=504, detail="preview resolve timed out")
        if resolved is None:
            raise HTTPException(status_code=502, detail="could not resolve audio")
        return resolved

    async def open_upstream(direct: str):
        """Open the upstream off the event loop. Unlike the extraction pool (which
        abandons its worker on timeout, stranding an opened connection), to_thread
        isn't abandoned and httpx's own timeouts bound the open and close the
        socket on failure — so a slow open can't leak the client/response."""
        try:
            return await asyncio.to_thread(_open_preview_upstream, direct, range_header)
        except Exception:
            traceback.print_exc()
            raise HTTPException(status_code=502, detail="upstream fetch failed")

    served_key = (user.user_id, video_id)
    mid_file = _range_start(range_header) > 0
    # Mid-file, only the format it started with will do.
    want = _preview_served.get(served_key) if mid_file else None
    res = await resolve()
    renewed = False
    tries = 0
    while True:
        if want is not None:
            picked = _pick_format(res, want)
        else:
            picked = _pick_preview(res, fmt) if tries < _PREVIEW_FORMAT_TRIES else None
        if picked is None:
            # Every format tried (or refused): the URLs went stale — resolve once more.
            if renewed:
                raise HTTPException(status_code=502, detail="upstream refused the audio")
            with _preview_lock:
                if _preview_cache.get(video_id) is res:
                    _preview_cache.pop(video_id, None)
            res = await resolve()
            renewed, tries = True, 0
            continue
        direct, content_type = picked
        client, upstream = await open_upstream(direct)
        if upstream.status_code != 403:
            break
        upstream.close()
        client.close()
        res.refused.add(direct)
        tries += 1
        if mid_file and want is None:
            want = _format_id(direct)
    if not mid_file:
        _preview_served_put(served_key, _format_id(direct))

    headers = {"Accept-Ranges": "bytes"}
    for h in ("Content-Range", "Content-Length"):
        if h in upstream.headers:
            headers[h] = upstream.headers[h]

    def body():
        try:
            for chunk in upstream.iter_bytes(64 * 1024):
                yield chunk
        finally:
            upstream.close()
            client.close()

    return StreamingResponse(
        body(),
        status_code=upstream.status_code,
        media_type=upstream.headers.get("Content-Type", content_type),
        headers=headers,
    )


# Warm-ups resolve on a pool of their own so they never hold up a search or a
# tap waiting on the extraction pool. Every one is a request to YouTube with the
# shared cookies, hence the caps: per user, for everyone, and on the queue.
_warm_pool = ThreadPoolExecutor(max_workers=config.PREVIEW_WARM_WORKERS, thread_name_prefix="preview-warm")
_warm_user_limiter = rate_limit.SlidingWindowLimiter(config.PREVIEW_WARM_PER_MIN, 60)
_warm_global_limiter = rate_limit.SlidingWindowLimiter(config.PREVIEW_WARM_GLOBAL_PER_MIN, 60)
_warm_queued = {"n": 0}


class PreviewWarmRequest(BaseModel):
    # Most wanted first: the queue's next track, then what's on screen.
    ids: list[str] = Field(default_factory=list, max_length=20)


def _warm_one(video_id: str) -> None:
    try:
        _resolve_formats(video_id)
    finally:
        with _preview_lock:
            _warm_queued["n"] -= 1


@app.post("/api/preview/warm", status_code=202)
def warm_previews(body: PreviewWarmRequest, user: CurrentUser = Depends(current_user)):
    """Resolve previews in the background so a later tap starts at once. Takes
    what the caps allow, in order, and says how many it queued; the rest are
    simply resolved when played."""
    queued = 0
    for video_id in dict.fromkeys(body.ids):
        if not _VIDEO_ID_RE.match(video_id) or _preview_pending(video_id):
            continue
        with _preview_lock:
            if _warm_queued["n"] >= config.PREVIEW_WARM_QUEUE_MAX:
                break
        if not user.is_admin and not _warm_user_limiter.check(user.user_id)[0]:
            break
        if not _warm_global_limiter.check("*")[0]:
            break
        with _preview_lock:
            _warm_queued["n"] += 1
        _warm_pool.submit(_warm_one, video_id)
        queued += 1
    return {"queued": queued}


# ── Keeping a preview ─────────────────────────────────────────────────────────
# A preview heard for as long as a play takes to count (the client's 20 s) is
# downloaded into the shared catalog, in nobody's library, so its next play is
# a catalog track. One download per video however many listeners or tabs ask,
# and none when one is under way already (someone downloading it by hand); the
# play of each (and the listen, if the song ends first) is logged when the
# track lands. A download that failed isn't tried again for a while.

_KEEP_FORMAT = "mp3-320"
_KEEP_RETRY_AFTER_SEC = 3600
_KEEP_MAX_FAILED = 1000
# Events one download holds at most; more is a client gone wrong.
_KEEP_MAX_EVENTS = 200


class _Keep:
    """A video on its way into the catalog, or whose download failed at
    `failed_at`."""

    def __init__(self, job_id: str, format_code: str) -> None:
        self.job_id = job_id
        self.format_code = format_code
        self.failed_at: float | None = None
        # Who asked for it: they may follow its job, though it isn't theirs.
        self.asked_by: set[str] = set()
        # (user_id, when it was heard), and record_listen's arguments.
        self.plays: list[tuple[str, str]] = []
        self.listens: list[dict] = []


# video_id -> its keep
_keep_cache: dict[str, _Keep] = {}
# Reentrant: a job over before its end hook is set runs the hook right away,
# inside the request that sets it.
_keep_lock = threading.RLock()


def _utc_now() -> str:
    return datetime.now(timezone.utc).isoformat(timespec="seconds")


def _catalog_track(video_id: str, viewer_id: str) -> dict | None:
    return db.catalog_items([video_id], viewer_id).get(video_id)


def _live_keep(video_id: str) -> _Keep | None:
    """The video's keep, unless it failed long enough ago to be tried again.
    Under _keep_lock."""
    keep = _keep_cache.get(video_id)
    if keep is not None and keep.failed_at is not None and time.monotonic() - keep.failed_at > _KEEP_RETRY_AFTER_SEC:
        del _keep_cache[video_id]
        return None
    return keep


def _keep_state(keep: _Keep) -> dict:
    if keep.failed_at is not None:
        return {"status": "failed"}
    return {"status": "pending", "job_id": keep.job_id}


def _keep_ended(video_id: str, job_id: str, kind: str) -> None:
    """The download ended. Done, the plays and listens waiting for it are
    logged; failed, it's remembered; cancelled, forgotten (a later play asks
    again)."""
    with _keep_lock:
        keep = _keep_cache.get(video_id)
        if keep is None or keep.job_id != job_id:
            return
        plays, listens = keep.plays, keep.listens
        keep.plays, keep.listens = [], []
        if kind == "error":
            keep.failed_at = time.monotonic()
            failed = [k for k, v in _keep_cache.items() if v.failed_at is not None]
            for k in failed[: max(0, len(failed) - _KEEP_MAX_FAILED)]:
                del _keep_cache[k]
        else:
            del _keep_cache[video_id]
    if kind != "done":
        return
    codec, bitrate, _ext = ytDownloaderFunctions.parse_audio_quality(keep.format_code)
    for user_id, at in plays:
        try:
            db.record_play(user_id, video_id, codec, bitrate, at=at)
        except Exception:
            traceback.print_exc()
    for listen in listens:
        try:
            db.record_listen(**listen)
        except Exception:
            traceback.print_exc()


def _keep_on(video_id: str, job_id: str, format_code: str, user: CurrentUser, at: str) -> _Keep:
    """Hold the caller's play on this download until it ends. Under _keep_lock."""
    keep = _Keep(job_id, format_code)
    keep.asked_by.add(user.user_id)
    keep.plays.append((user.user_id, at))
    _keep_cache[video_id] = keep
    runtime = _jobs.get(job_id)
    if runtime is not None:
        runtime["queue"].on_end(lambda event: _keep_ended(video_id, job_id, event["type"]))
    else:
        # A job that failed or was cancelled drops its runtime: it's over.
        row = db.get(job_id)
        status = row["status"] if row else db.ERROR
        _keep_ended(video_id, job_id, {db.DONE: "done", db.CANCELLED: "cancelled"}.get(status, "error"))
    return keep


def _start_keep_job(video_id: str, user: CurrentUser) -> str:
    """Queue the download, in nobody's job list."""
    return _queue_download(
        DownloadRequest(url=f"https://music.youtube.com/watch?v={video_id}", format_code=_KEEP_FORMAT, own=False),
        user,
        job_owner=None,
    )["job_id"]


def _preview_not_music(video_id: str) -> bool:
    """Its preview already showed it isn't music, so a keep would only fail."""
    res = _preview_fresh(video_id)
    return res is not None and res.is_music is False


def _download_under_way(video_id: str) -> dict | None:
    """A library import of this video someone has running, to wait for."""
    for job in db.active_single_jobs(video_id):
        if ytDownloaderFunctions.is_audio_quality(job["format_code"]) and job["id"] in _jobs:
            return job
    return None


def _keep_followed_by(job_id: str, user_id: str) -> bool:
    with _keep_lock:
        return any(k.job_id == job_id and user_id in k.asked_by for k in _keep_cache.values())


def _hold_listen_for_keep(video_id: str, listen: dict) -> bool:
    """A listen of a song still on its way into the catalog waits for it, and
    goes if it never lands. False when the song isn't on its way."""
    with _keep_lock:
        keep = _keep_cache.get(video_id)
        if keep is None or keep.failed_at is not None:
            return False
        if len(keep.listens) < _KEEP_MAX_EVENTS:
            keep.listens.append(listen)
        return True


@app.post("/api/preview/{video_id}/keep")
def keep_preview(video_id: str, user: CurrentUser = Depends(current_user)):
    """The caller has heard this preview for as long as a play takes to count:
    download it into the catalog (not their library) and count the play once
    it's there. Asked again while it downloads (or while someone downloads it
    by hand), or for a while after it failed, nothing new starts. Answers
    `ready` with the catalog track, the
    play counted; `pending` with the job to follow on /ws/progress; `failed`,
    also when it isn't music (at once when its preview told, else its job
    fails); or `busy`, as many on their way as there are download slots. Only
    starting a download spends the extraction budget."""
    if not _VIDEO_ID_RE.match(video_id):
        raise HTTPException(status_code=400, detail="invalid video id")
    at = _utc_now()
    with _keep_lock:
        track = _catalog_track(video_id, user.user_id)
        if track is None:
            keep = _live_keep(video_id)
            if keep is not None:
                if keep.failed_at is None:
                    keep.asked_by.add(user.user_id)
                    if len(keep.plays) < _KEEP_MAX_EVENTS:
                        keep.plays.append((user.user_id, at))
            elif (job := _download_under_way(video_id)) is not None:
                keep = _keep_on(video_id, job["id"], job["format_code"], user, at)
            elif _preview_not_music(video_id):
                return {"status": "failed"}
            elif sum(k.failed_at is None for k in _keep_cache.values()) >= config.MAX_CONCURRENT_DOWNLOADS:
                return {"status": "busy"}
            else:
                _enforce_extraction_budget(user)
                keep = _keep_on(video_id, _start_keep_job(video_id, user), _KEEP_FORMAT, user, at)
            if _keep_cache.get(video_id) is keep:
                return _keep_state(keep)
            # Over before this answer, with the play logged.
            track = _catalog_track(video_id, user.user_id)
            return {"status": "ready", "track": track} if track else {"status": "none"}
    try:
        db.record_play(user.user_id, video_id, track["codec"], track["bitrate"], at=at)
    except Exception:
        traceback.print_exc()
    return {"status": "ready", "track": track}


@app.get("/api/preview/{video_id}/keep")
def preview_keep_state(video_id: str, user: CurrentUser = Depends(current_user)):
    """How keeping this preview goes, without asking for it or counting a
    play: `ready` with the catalog track, `pending`, `failed` or `none`."""
    if not _VIDEO_ID_RE.match(video_id):
        raise HTTPException(status_code=400, detail="invalid video id")
    track = _catalog_track(video_id, user.user_id)
    if track is not None:
        return {"status": "ready", "track": track}
    with _keep_lock:
        keep = _live_keep(video_id)
        return _keep_state(keep) if keep is not None else {"status": "none"}


# ── Job history / queue management ────────────────────────────────────────────

@app.get("/api/jobs")
def list_jobs(user: CurrentUser = Depends(current_user)):
    """The caller's own jobs, newest first — admins included. Everyone's jobs
    are on /api/admin/jobs; here a "clear finished" or a retry must only ever
    touch what's yours."""
    return {"jobs": [_listed_job(r) for r in db.list_jobs(owner_id=user.user_id)]}


def _listed_job(row: dict) -> dict:
    """`file_name` is set while a finished file / zip job still has its file
    waiting, so the job list can offer it again: the page that started it may
    have closed before the end, and the file is gone after one fetch."""
    out = _public_job(row)
    path = (_jobs.get(row["id"]) or {}).get("file_path")
    ready = row["status"] == db.DONE and path and os.path.isfile(path)
    out["file_name"] = os.path.basename(path) if ready else None
    return out


@app.get("/api/jobs/{job_id}")
def get_job(job_id: str, user: CurrentUser = Depends(current_user)):
    row = db.get(job_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Job not found.")
    _ensure_owner(row, user)
    return _public_job(row)


@app.post("/api/jobs/{job_id}/cancel")
def cancel_job(job_id: str, user: CurrentUser = Depends(current_user)):
    """Mark an active job for cancellation. The thread will abort at next progress tick."""
    row = db.get(job_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Job not found.")
    _ensure_owner(row, user)
    if row["status"] not in db.ACTIVE_STATUSES:
        raise HTTPException(status_code=409, detail=f"Job is not active (status={row['status']}).")
    _cancelled.add(job_id)
    return {"ok": True}


@app.post("/api/jobs/{job_id}/retry")
def retry_job(
    job_id: str,
    user: CurrentUser = Depends(current_user),
    _rl: CurrentUser = Depends(rate_limit_extraction),
):
    """Re-queue a previously completed/interrupted/failed job with its original
    parameters. Carries the extraction budget itself: it re-enters the download
    handlers as plain Python calls, so *their* rate-limit dependency never runs."""
    row = db.get(job_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Job not found.")
    _ensure_owner(row, user)
    if row["status"] in db.ACTIVE_STATUSES:
        raise HTTPException(status_code=409, detail="Job is still active.")
    # A second tap, or another device, would run it again: retry the new one.
    # Taken in one write, so two at once can't both pass.
    if not db.claim_retry(job_id):
        raise HTTPException(status_code=409, detail="Job was already retried.")
    try:
        started = _replay_job(row, _job_owner(row, user))
    except BaseException:
        db.release_retry(job_id)
        raise
    db.mark_retried(job_id, started["job_id"])
    return started


def _job_owner(row: dict, caller: CurrentUser) -> CurrentUser:
    """Who a retry runs as: the job's owner, even when an admin retries it from
    the admin page, so the song lands in the owner's library and playlist. The
    extraction budget was the caller's to spend (none, for an admin)."""
    owner_id = row.get("owner_id")
    if not owner_id or owner_id == caller.user_id:
        return caller
    username, role = db.user_identity(owner_id) or (owner_id, db.ROLE_USER)
    return CurrentUser(session_id="retry", user_id=owner_id, username=username, role=role)


def _replay_job(row: dict, user: CurrentUser) -> dict:
    as_file = bool(row["as_file"])
    # The playlist it went into, while it's still there and still the owner's:
    # a retry doesn't make another copy.
    into = db.get_playlist(row["playlist_id"]) if row.get("playlist_id") else None
    playlist_id = into["id"] if into and into["owner_id"] == user.user_id else None

    # A track-list import is flagged is_playlist but has no url of its own, so
    # dispatching on is_playlist alone sent it to the playlist handler and it
    # died on URL validation. Check the sentinel first.
    if row["url"] == _TRACKLIST_IMPORT_URL:
        source = row["import_source"]
        if not source:
            raise HTTPException(
                status_code=409,
                detail="this import can't be retried — paste the list again",
            )
        # A pasted list's name came from the client; a Spotify link reads its own again.
        name = None if spotify.looks_like_playlist_link(source) else row.get("playlist_title")
        return start_tracklist_import(
            TrackImportRequest(source=source, name=name, playlist_id=playlist_id), user=user,
        )

    if row["is_playlist"]:
        return start_playlist_download(
            PlaylistDownloadRequest(
                url=row["url"], quality=row["format_code"], as_file=as_file,
                # The name it was given, if it got that far.
                name=row.get("playlist_title"),
            ),
            user=user,
        )
    return start_download(
        DownloadRequest(
            url=row["url"],
            format_code=row["format_code"],
            resolution=row["resolution"],
            ext=row["ext"],
            as_file=as_file,
            # Defaults to True on the model, so omitting it turned a catalog-only
            # fetch into a favourite on every retry.
            own=bool(row["own"]),
            playlist_id=playlist_id,
        ),
        user=user,
    )


@app.delete("/api/jobs/{job_id}")
def delete_job(job_id: str, user: CurrentUser = Depends(current_user)):
    row = db.get(job_id)
    if row is None:
        raise HTTPException(status_code=404, detail="Job not found.")
    _ensure_owner(row, user)
    if row["status"] in db.ACTIVE_STATUSES:
        raise HTTPException(status_code=409, detail="Cancel the job before deleting it.")
    db.delete(job_id)
    return {"ok": True}


# ── Search ────────────────────────────────────────────────────────────────────

# Suggestions block on Google for up to 5 s: on a pool of their own, a burst
# of them can't hold up the searches, previews and covers on the extraction one.
_SUGGEST_POOL = concurrent.futures.ThreadPoolExecutor(max_workers=2, thread_name_prefix="suggest")
_suggest_limiter = rate_limit.SlidingWindowLimiter(config.SUGGEST_PER_MIN, 60)


@app.get("/api/search/suggest")
async def search_suggest(
    q: str = "",
    hl: str = "es",
    user: CurrentUser = Depends(current_user),
):
    """Autocomplete strings for the search bar dropdown. Cached 60s. Not on the
    extraction budget: it's Google's typeahead, not YouTube, and it goes with
    every search the user types. It has a limit of its own instead."""
    ok, retry_after = (True, 0) if user.is_admin else _suggest_limiter.check(user.user_id)
    if not ok:
        raise HTTPException(
            status_code=429,
            detail="too many requests — slow down a moment",
            headers={"Retry-After": str(retry_after)},
        )
    loop = asyncio.get_running_loop()
    try:
        suggestions = await asyncio.wait_for(
            loop.run_in_executor(_SUGGEST_POOL, lambda: search_mod.suggest(q, hl=hl)),
            timeout=config.EXTRACTION_TIMEOUT_SEC,
        )
        return {"suggestions": suggestions}
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="suggest timed out")


@app.get("/api/search")
async def search_videos(
    q: str = "",
    limit: int = 20,
    offset: int = 0,
    user: CurrentUser = Depends(current_user),
    _rl: CurrentUser = Depends(rate_limit_extraction),
):
    """yt-dlp ytsearch:<q> — listing-level metadata only. Cached 5min.
    `offset` pages on from where `next_offset` said, up to SEARCH_DEPTH
    results deep; `next_offset` is null on the last page."""
    limit = max(1, min(limit, 50))
    if offset >= search_mod.SEARCH_DEPTH:
        return {"results": [], "next_offset": None}
    try:
        results, next_offset = await run_extraction(
            lambda: search_mod.search_page(q, max(0, offset), limit),
            timeout=config.EXTRACTION_TIMEOUT_SEC,
        )
        return {"results": results, "next_offset": next_offset}
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="search timed out")
    except Exception as e:
        raise HTTPException(status_code=502, detail=f"search failed: {safe_error(e)}")


@app.get("/api/history")
def search_history(
    limit: int = 20,
    user: CurrentUser = Depends(current_user),
):
    """
    Recent completed downloads for the current user — used as the empty-state
    dropdown in the search bar. Returns the same shape the search results do
    so the frontend can render both with one card component.
    """
    rows = db.list_jobs(owner_id=user.user_id, limit=limit * 3)
    items = []
    for row in rows:
        if row.get("status") != db.DONE:
            continue
        items.append({
            "id": row["id"],
            "title": row.get("title"),
            "channel": row.get("uploader"),
            "thumbnail": row.get("thumbnail_url"),
            "duration_seconds": row.get("duration_sec"),
            "url": row["url"],
            "completed_at": row.get("completed_at"),
        })
        if len(items) >= limit:
            break
    return {"items": items}


# ── Health ─────────────────────────────────────────────────────────────────────
# yt-dlp is pinned for reproducibility, which means a YouTube-side change can
# silently break extraction with no version bump to notice. These endpoints make
# that observable: /api/health is a cheap liveness + version probe; the
# extraction check actually exercises yt-dlp against a known-stable video and
# returns 503 when it can't, so an uptime monitor can alert before users notice.

_HEALTH_PROBE_TTL = 300.0
# yt-dlp's own canonical test video — tiny, public, and effectively permanent.
_HEALTH_PROBE_URL = "https://www.youtube.com/watch?v=BaW_jenozKc"
# The app depends on TWO upstreams, and they fail independently: plain YouTube
# (downloads, search) and YouTube Music (every album screen). Probing only the
# first is how this endpoint could report "ok" while albums returned nothing at
# all — the exact state that sends you looking for a bug in your own code.
_HEALTH_PROBE_MUSIC_QUERY = "radiohead ok computer"
_health_probe: dict = {
    "checked_at": 0.0, "ok": None, "error": None, "video_ok": None, "music_ok": None,
}
_health_probe_lock = threading.Lock()


def _probe_video() -> tuple[bool, str | None]:
    try:
        info = ytDownloaderFunctions.get_basic_info(_HEALTH_PROBE_URL)
        if not info.get("title"):
            return False, "youtube: extraction returned no title"
        return True, None
    except Exception as e:
        return False, f"youtube: {safe_error(e)}"


def _probe_music() -> tuple[bool, str | None]:
    """Exercises the music.youtube.com search the album screens are built on —
    a different extractor from the video probe above, on a host that can be
    blocked on its own."""
    try:
        ids = search_mod._search_album_ids(_HEALTH_PROBE_MUSIC_QUERY, 1)
        if not ids:
            return False, "youtube music: album search returned nothing"
        return True, None
    except Exception as e:
        return False, f"youtube music: {safe_error(e)}"


def _run_extraction_probe() -> dict:
    """Cached real-extraction check. The 5-min TTL means a flood of health hits
    can't turn into a yt-dlp request flood.

    Never blocks. The route is unauthenticated and sync, so it runs on the anyio
    threadpool that also serves the app's other sync endpoints, and a yt-dlp call
    has no wall-clock bound — waiting on the mutex would let anyone pin every
    worker in that pool by opening concurrent health checks while a probe is slow.
    So: read the cache without the lock, and hand a caller that arrives mid-probe
    the last known result instead of a queue slot."""
    now = time.time()
    snapshot = dict(_health_probe)
    if snapshot["ok"] is not None and now - snapshot["checked_at"] < _HEALTH_PROBE_TTL:
        return snapshot
    if not _health_probe_lock.acquire(blocking=False):
        return snapshot  # a probe is already in flight — don't queue behind it
    try:
        # A probe may have landed between the snapshot and the lock.
        now = time.time()
        if _health_probe["ok"] is not None and now - _health_probe["checked_at"] < _HEALTH_PROBE_TTL:
            return dict(_health_probe)
        video_ok, video_err = _probe_video()
        music_ok, music_err = _probe_music()
        _health_probe.update(
            checked_at=now,
            ok=video_ok and music_ok,
            error=video_err or music_err,
            video_ok=video_ok,
            music_ok=music_ok,
        )
        return dict(_health_probe)
    finally:
        _health_probe_lock.release()


# YouTube Music channel ids. Checked before one reaches a browse request.
_ARTIST_ID_RE = re.compile(r"^UC[A-Za-z0-9_-]{1,40}$")


@app.get("/api/artists/page")
async def artist_page(
    name: str = Query(default="", max_length=200),
    id: str | None = Query(default=None, max_length=64),
    user: CurrentUser = Depends(current_user),
):
    """An artist's view: their most played songs on YouTube Music (marked with
    the catalog copy when there is one), releases, related artists, and the
    rest of the catalog by them. YouTube Music failing or not knowing them is
    an answer (`ytm`), not an error: the catalog part comes back regardless.
    Answers from the cache don't count against the extraction budget."""
    name = name.strip()
    if not name:
        raise HTTPException(status_code=400, detail="name required")
    if id is not None and not _ARTIST_ID_RE.match(id):
        raise HTTPException(status_code=400, detail="invalid artist id")

    def work():
        if artists.needs_network(name, id):
            _enforce_extraction_budget(user)
        return engine_artist.page(user.user_id, name, id)

    try:
        return await run_extraction(work, timeout=config.EXTRACTION_TIMEOUT_SEC)
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="artist page timed out")


@app.get("/api/artists/discography")
async def artist_discography(
    id: str = Query(max_length=64),
    kind: str = Query(),
    user: CurrentUser = Depends(current_user),
):
    """Every album (`kind=albums`) or single and EP (`kind=singles`) of an
    artist, for the page's "See all": the shelf there stops at about ten."""
    if not _ARTIST_ID_RE.match(id):
        raise HTTPException(status_code=400, detail="invalid artist id")
    if kind not in artists.KINDS:
        raise HTTPException(status_code=400, detail="invalid kind")

    def work():
        if artists.discography_needs_network(id, kind):
            _enforce_extraction_budget(user)
        return artists.discography(id, kind)

    try:
        items = await run_extraction(work, timeout=config.EXTRACTION_TIMEOUT_SEC)
    except asyncio.TimeoutError:
        raise HTTPException(status_code=504, detail="discography timed out")
    if items is None:
        raise HTTPException(status_code=502, detail="youtube music unavailable")
    return {"items": items}


@app.get("/api/artists/images")
def artist_images(
    name: Annotated[list[str], Query(max_length=60)] = [],
    user: CurrentUser = Depends(current_user),
):
    """Artist photos from their YouTube Music pages. Names not looked up yet
    come back in `pending` and are fetched behind the request; ask again."""
    names = [n.strip()[:200] for n in name if n.strip()]
    found, pending = artists.images(names)
    return {"images": found, "pending": pending}


# ── YouTube Music history sync ─────────────────────────────────────────────────
# Admin-only: it reads the history of whatever account the server's YouTube
# cookies belong to.

def _enqueue_ytm_play(user_id: str, username: str, video_id: str) -> str:
    owner = CurrentUser(session_id="ytm-sync", user_id=user_id, username=username, role=db.ROLE_USER)
    return start_download(
        DownloadRequest(url=f"https://music.youtube.com/watch?v={video_id}", format_code="mp3-320"),
        user=owner,
    )["job_id"]


class YtmSyncUpdate(BaseModel):
    enabled: bool


def _ytm_sync_view(user: CurrentUser) -> dict:
    s = db.get_ytm_sync()
    mine = s is not None and s["user_id"] == user.user_id
    return {
        "available": ytm_sync.available(),
        "enabled": bool(mine and s["enabled"]),
        "interval_sec": max(0, config.YTM_SYNC_INTERVAL_SEC),
        "last_run_at": s["last_run_at"] if mine else None,
        "last_error": s["last_error"] if mine else None,
        "last_added": s["last_added"] if mine else 0,
        "total_added": s["total_added"] if mine else 0,
    }


@app.get("/api/ytm-sync")
def get_ytm_sync(user: CurrentUser = Depends(require_admin)):
    return _ytm_sync_view(user)


@app.put("/api/ytm-sync")
def update_ytm_sync(body: YtmSyncUpdate, user: CurrentUser = Depends(require_admin)):
    """Turning it on runs a first pass straight away, so the answer already
    says what was queued."""
    if body.enabled and not ytm_sync.available():
        raise HTTPException(status_code=409, detail="no YouTube cookies configured on the server")
    db.set_ytm_sync(user_id=user.user_id, username=user.username, enabled=body.enabled)
    if body.enabled:
        ytm_sync.run(_enqueue_ytm_play)
    return _ytm_sync_view(user)


@app.post("/api/ytm-sync/run")
def run_ytm_sync(user: CurrentUser = Depends(require_admin)):
    if not _ytm_sync_view(user)["enabled"]:
        raise HTTPException(status_code=409, detail="the sync is off")
    ytm_sync.run(_enqueue_ytm_play)
    return _ytm_sync_view(user)


@app.get("/api/ytm/playlists")
def ytm_playlists(user: CurrentUser = Depends(require_admin)):
    """The playlists of the account behind the server's cookies, ready to
    import. Admin-only like the sync: private ones are listed too.
    `playlist_id` is the in-app copy when there is one already."""
    if not ytm_sync.available():
        raise HTTPException(status_code=409, detail="no YouTube cookies configured on the server")
    try:
        playlists = ytm_sync.library_playlists()
    except Exception as e:
        raise HTTPException(status_code=502, detail=safe_error(e))
    mirrors = _mirrors_by_list(user.user_id)
    return [
        {
            **p,
            "url": f"https://music.youtube.com/playlist?list={p['id']}",
            "playlist_id": mirrors.get(p["id"]),
        }
        for p in playlists
    ]


@app.get("/api/health")
def health():
    """Liveness, pinned yt-dlp version and the deployed commit (Coolify sets
    SOURCE_COMMIT in the container). Cheap and unauthenticated so the platform
    health check / uptime monitor can hit it freely."""
    return {
        "status": "ok",
        "yt_dlp_version": yt_dlp.version.__version__,
        "commit": os.environ.get("SOURCE_COMMIT") or None,
    }


@app.get("/api/health/extraction")
def health_extraction():
    """Can yt-dlp still pull metadata from YouTube? Cached 5min. Returns 503 when
    extraction is broken (bad cookies, YouTube change, stale yt-dlp) so it can be
    alerted on."""
    probe = _run_extraction_probe()
    unknown = probe["ok"] is None
    body = {
        "status": "ok" if probe["ok"] else ("probing" if unknown else "degraded"),
        "extraction_ok": bool(probe["ok"]),
        # Broken out because they fail apart: albums die with youtube music while
        # downloads keep working, and one number can't say that.
        "youtube_ok": probe.get("video_ok"),
        "youtube_music_ok": probe.get("music_ok"),
        "error": "extraction probe in progress" if unknown else probe["error"],
        "yt_dlp_version": yt_dlp.version.__version__,
        "checked_at": probe["checked_at"],
    }
    return body if probe["ok"] else JSONResponse(status_code=503, content=body)


# ── SPA fallback ──────────────────────────────────────────────────────────────
# Must be declared AFTER every /api and /ws route so it doesn't shadow them.
# Returns index.html for any GET that didn't match — the React router takes over
# on the client. If the build isn't present (dev), responds 404.

if _FRONTEND_DIST and os.path.isfile(os.path.join(_FRONTEND_DIST, "index.html")):
    _SPA_INDEX = os.path.join(_FRONTEND_DIST, "index.html")

    # index.html is the SPA's manifest — must always revalidate or the browser
    # ends up loading stale bundles after a deploy. Same for root-level static
    # files (favicon, manifest.json) that don't have a content hash in the name.
    _NO_CACHE = {"Cache-Control": "no-cache"}
    _FONT_CACHE = {"Cache-Control": "public, max-age=2592000, stale-while-revalidate=86400"}

    _SPA_ROOT = os.path.realpath(_FRONTEND_DIST)

    @app.get("/{full_path:path}", include_in_schema=False)
    def spa_fallback(full_path: str):
        if full_path.startswith(("api/", "ws/", "assets/")):
            raise HTTPException(status_code=404)
        # Contain the resolved path under the dist root: `full_path` is raw
        # URL-decoded input, so `../`-laden paths would otherwise escape the
        # directory and serve arbitrary files (path traversal). realpath +
        # prefix check rejects anything outside the SPA build.
        candidate = os.path.realpath(os.path.join(_FRONTEND_DIST, full_path))
        contained = candidate == _SPA_ROOT or candidate.startswith(_SPA_ROOT + os.sep)
        if full_path and contained and os.path.isfile(candidate):
            # Fonts never change in place (a new face gets a new file name);
            # revalidating them on every load cost a round-trip per font.
            if full_path.startswith("fonts/"):
                return FileResponse(candidate, headers=_FONT_CACHE)
            return FileResponse(candidate, headers=_NO_CACHE)
        return FileResponse(_SPA_INDEX, headers=_NO_CACHE)
