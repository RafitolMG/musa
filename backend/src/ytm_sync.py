"""
Download what the account behind the cookies plays on YouTube Music into one
user's library. Those are the sync's own cookies when configured (see
config.YTM_SYNC_COOKIES_DATA / _FILE), so yt-dlp can run on another account.

YouTube Music's history page (FEmusic_history) is the only place those plays
are readable: youtube.com's watch history leaves them out, and the page keeps
just the latest 200 songs, with no paging. So the sync polls it
(config.YTM_SYNC_INTERVAL_SEC) and queues each new song as an ordinary
mp3-320 library import through the caller-supplied `enqueue`.
"""
from __future__ import annotations

import asyncio
import logging
import os
import threading
import traceback
from dataclasses import dataclass, field
from http.cookiejar import LoadError, MozillaCookieJar
from typing import Callable

from src import config, db, ytDownloaderFunctions

log = logging.getLogger(__name__)

# Songs and official music videos. User uploads, podcast episodes and the like
# also land in the history, but they are not music the user chose to hear.
MUSIC_TYPES = frozenset({"MUSIC_VIDEO_TYPE_ATV", "MUSIC_VIDEO_TYPE_OMV"})
MAX_ATTEMPTS = 3
_RETRYABLE = frozenset({db.ERROR, db.INTERRUPTED})
_FIRST_RUN_DELAY_SEC = 60

Enqueue = Callable[[str, str, str], str]
"""(user_id, username, video_id) -> job_id"""

_run_lock = threading.Lock()


class SyncError(Exception):
    pass


# YTDL_YTM_SYNC_COOKIES_DATA decoded to a tempfile: the value it came from,
# the file, and why decoding failed.
_data_file: dict = {"data": None, "path": None, "error": None}
_data_lock = threading.Lock()


def _data_cookies_path() -> str | None:
    data = config.YTM_SYNC_COOKIES_DATA.strip()
    with _data_lock:
        path = _data_file["path"]
        if _data_file["data"] != data or (path and not os.path.isfile(path)):
            if path and os.path.isfile(path):
                os.unlink(path)  # someone's cookies: don't leave the old copy behind
            _data_file.update(data=data, path=None, error=None)
            try:
                _data_file["path"] = ytDownloaderFunctions.cookies_data_to_file(data, prefix="ytm-sync-cookies-")
            except ValueError as e:
                _data_file["error"] = str(e)
        return _data_file["path"]


def cookies_path() -> str | None:
    """The sync account's cookies.txt: YTDL_YTM_SYNC_COOKIES_DATA, then
    YTDL_YTM_SYNC_COOKIES_FILE, then the yt-dlp cookies. A sync variable that
    is set but unusable gives None rather than falling through to the yt-dlp
    account."""
    if config.YTM_SYNC_COOKIES_DATA.strip():
        return _data_cookies_path()
    if config.YTM_SYNC_COOKIES_FILE:
        return config.YTM_SYNC_COOKIES_FILE if os.path.isfile(config.YTM_SYNC_COOKIES_FILE) else None
    return ytDownloaderFunctions._resolve_cookies_file()


def available() -> bool:
    return cookies_path() is not None


def _client():
    path = cookies_path()
    if not path:
        if config.YTM_SYNC_COOKIES_DATA.strip() and _data_file["error"]:
            raise SyncError("YTDL_YTM_SYNC_COOKIES_DATA could not be read: " + _data_file["error"])
        raise SyncError("no YouTube cookies configured")
    jar = MozillaCookieJar(path)
    try:
        jar.load(ignore_discard=True, ignore_expires=True)
    except (LoadError, OSError):
        raise SyncError("the YouTube cookies file could not be read") from None
    cookies = {c.name: c.value for c in jar if c.domain.endswith("youtube.com")}
    if "SAPISID" not in cookies and "__Secure-3PAPISID" not in cookies:
        raise SyncError("the YouTube cookies are not signed in to an account")
    from ytmusicapi import YTMusic

    # ytmusicapi only takes a header dict as browser auth when `authorization`
    # holds a SAPISIDHASH; it recomputes the real one from the cookie per request.
    return YTMusic(auth={
        "cookie": "; ".join(f"{k}={v}" for k, v in cookies.items()),
        "authorization": "SAPISIDHASH 0",
        "x-goog-authuser": "0",
        "origin": "https://music.youtube.com",
    })


def fetch_history() -> list[dict]:
    return _client().get_history()


def _count(value) -> int | None:
    try:
        return int(str(value).replace(",", "").replace(".", ""))
    except (TypeError, ValueError):
        return None


def library_playlists() -> list[dict]:
    """The account's playlists as its YouTube Music library lists them, liked
    songs (LM) included. "Episodes for later" is left out: it holds podcasts."""
    out = []
    for p in _client().get_library_playlists(limit=None):
        pid = p.get("playlistId")
        if not pid or pid == "SE":
            continue
        thumbs = p.get("thumbnails") or []
        out.append({
            "id": pid,
            "title": p.get("title") or pid,
            "count": _count(p.get("count")),
            "thumbnail": thumbs[-1].get("url") if thumbs else None,
        })
    return out


@dataclass
class Plan:
    download: list[str] = field(default_factory=list)
    already_owned: list[str] = field(default_factory=list)


def plan(history: list[dict], owned: set[str], seen: dict[str, dict]) -> Plan:
    """Decide what to queue. Oldest play first, so the library's newest-added
    order follows the listening order.

    A song seen before is only queued again when its last download failed on
    its own (error / interrupted) and has attempts left. A finished, cancelled
    or deleted job — or a song that was owned when first seen — means the user
    has had it, so its absence from the library now is their doing."""
    out = Plan()
    picked: set[str] = set()
    for item in reversed(history):
        vid = item.get("videoId")
        if not vid or vid in picked or item.get("videoType") not in MUSIC_TYPES:
            continue
        picked.add(vid)
        prev = seen.get(vid)
        if prev is None:
            (out.already_owned if vid in owned else out.download).append(vid)
        elif (
            vid not in owned
            and prev["job_status"] in _RETRYABLE
            and prev["attempts"] < MAX_ATTEMPTS
        ):
            out.download.append(vid)
    return out


def run(enqueue: Enqueue) -> dict | None:
    """One pass for whoever the sync belongs to (enabled or not — the callers
    decide). Returns the updated state row, or None when nobody has set it up."""
    with _run_lock:
        state = db.get_ytm_sync()
        if state is None:
            return None
        user_id, username = state["user_id"], state["username"]
        try:
            history = fetch_history()
        except SyncError as e:
            db.record_ytm_sync_run(error=str(e), added=0)
            return db.get_ytm_sync()
        except Exception as e:
            log.warning("ytm sync: history fetch failed: %r", e)
            db.record_ytm_sync_run(error=_describe(e), added=0)
            return db.get_ytm_sync()

        todo = plan(history, db.owned_video_ids(user_id), db.ytm_sync_seen(user_id))
        for vid in todo.already_owned:
            db.mark_ytm_seen(user_id=user_id, video_id=vid, job_id=None)
        added = 0
        for vid in todo.download:
            try:
                job_id = enqueue(user_id, username, vid)
            except Exception:
                traceback.print_exc()
                continue
            db.mark_ytm_seen(user_id=user_id, video_id=vid, job_id=job_id)
            added += 1
        db.record_ytm_sync_run(error=None, added=added)
        if added:
            log.info("ytm sync: queued %d song(s) for %s", added, username)
        return db.get_ytm_sync()


def _describe(e: Exception) -> str:
    text = " ".join(str(e).split()) or type(e).__name__
    return text[:200]


async def loop(enqueue: Enqueue) -> None:
    if config.YTM_SYNC_INTERVAL_SEC <= 0:
        return
    # A deploy shouldn't hold the next pass back a whole interval.
    await asyncio.sleep(_FIRST_RUN_DELAY_SEC)
    while True:
        try:
            state = await asyncio.to_thread(db.get_ytm_sync)
            if state and state["enabled"]:
                await asyncio.to_thread(run, enqueue)
        except Exception:
            traceback.print_exc()
        await asyncio.sleep(config.YTM_SYNC_INTERVAL_SEC)
