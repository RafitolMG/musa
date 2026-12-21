"""
The video frame a catalog track keeps as its cover (tracks.thumbnail_url).

YouTube keeps a few sizes of each frame on i.ytimg.com:

    maxresdefault  1280×720, missing on some old or low-resolution uploads
    sddefault       640×480, the 16:9 picture between black bars
    hqdefault       480×360, likewise, and there for as long as the video is

A URL with `?sqp=` (`hqdefault.jpg?sqp=…`) is a copy cut down for a list,
336×188 for a playlist entry. The web and desktop apps rebuild the frame
they draw from the video id, but the car, the phone's offline copy and the
desktop's media controls take the stored URL as it is, so the stored one has
to be the biggest the video has.

Tracklist imports stored hqdefault and playlist downloads that 336×188 copy;
`repair` moves those rows to the biggest frame that exists. Asking whether a
frame exists is a HEAD to i.ytimg.com, a static file: it isn't the resizer on
googleusercontent.com that answers 429 after a burst, and it doesn't touch
YouTube Music. One at a time and paced all the same.
"""
from __future__ import annotations

import re
import time
from collections import Counter
from collections.abc import Callable
from typing import Any

from src import db

_FRAME_RE = re.compile(
    r"^https?://i\d?\.ytimg\.com/vi(?:_webp)?/([A-Za-z0-9_-]{11})/([A-Za-z0-9_]+)\.(?:jpg|webp)(\?.*)?$"
)
# Tried best first. A stored hq720, 1280×720 too, is already big enough.
FRAMES = ("maxresdefault", "sddefault", "hqdefault")
_FULL = frozenset({"maxresdefault", "hq720"})

RATE_PER_SEC = 4.0


class ProbeRefused(Exception):
    """i.ytimg.com said 429 or failed: stop, the rest waits for the next run."""


def frame_of(url: str | None) -> tuple[str, str, bool] | None:
    """(video id, frame name, cut down) of an i.ytimg.com frame URL, else None.
    `?v=` only dates a changed thumbnail; `sqp=` is what asks for a smaller one."""
    m = _FRAME_RE.match(url or "")
    return (m.group(1), m.group(2), "sqp=" in (m.group(3) or "")) if m else None


def frame_url(video_id: str, name: str) -> str:
    return f"https://i.ytimg.com/vi/{video_id}/{name}.jpg"


def is_low_res(url: str | None) -> bool:
    f = frame_of(url)
    return f is not None and (f[2] or f[1] not in _FULL)


def better_frames(url: str | None) -> list[str]:
    """The frames that would beat `url`, best first. A cut-down copy loses to
    the plain frame of its own name too."""
    f = frame_of(url)
    if f is None or not is_low_res(url):
        return []
    vid, name, cut = f
    rank = FRAMES.index(name) if name in FRAMES else len(FRAMES)
    return [frame_url(vid, n) for n in FRAMES[: rank + 1 if cut else rank]]


def _kind(url: str) -> str:
    _, name, cut = frame_of(url)  # type: ignore[misc]
    return f"{name} (cut down)" if cut else name


def http_probe(timeout: float = 10.0) -> Callable[[str], bool]:
    """HEAD over one kept-alive connection: True for 200, False for 404/410."""
    import httpx

    client = httpx.Client(timeout=timeout, follow_redirects=True,
                          headers={"User-Agent": "Mozilla/5.0"})

    def probe(url: str) -> bool:
        try:
            r = client.head(url)
        except httpx.HTTPError as e:
            raise ProbeRefused(f"{type(e).__name__} on {url}") from e
        if r.status_code == 200:
            return True
        if r.status_code in (404, 410):
            return False
        raise ProbeRefused(f"HTTP {r.status_code} on {url}")

    return probe


def repair(*, dry_run: bool = False, limit: int | None = None, rate: float = RATE_PER_SEC,
           probe: Callable[[str], bool] | None = None,
           sleep: Callable[[float], None] = time.sleep, clock: Callable[[], float] = time.monotonic,
           progress: Callable[[str], None] | None = None) -> dict[str, Any]:
    """Point every track with a low-resolution frame at the biggest frame its
    video has. Safe to run again: what it fixed no longer matches, so a second
    run only asks again about the few videos with nothing better. Each row is
    written as soon as it's known, so a run cut short (Ctrl-C, a 429) resumes
    where it stopped. `dry_run` asks nothing and writes nothing."""
    rows = [r for r in db.list_track_covers() if is_low_res(r["thumbnail_url"])]
    # Codec/bitrate copies of a video share the frame: one question each.
    videos = list(dict.fromkeys((r["video_id"], r["thumbnail_url"]) for r in rows))
    todo = videos[:limit] if limit is not None else videos
    out: dict[str, Any] = {
        "low_res_rows": len(rows),
        "videos": len(videos),
        "by_kind": dict(Counter(_kind(r["thumbnail_url"]) for r in rows).most_common()),
    }
    if dry_run:
        # Nearly every one has its 1280×720 frame: mostly one request each.
        out.update(to_ask=len(todo), requests_at_most=sum(len(better_frames(u)) for _, u in todo),
                   seconds_at_least=round(len(todo) / rate))
        return out

    probe = probe or http_probe()
    gap = 1.0 / rate
    last = None
    upgraded: Counter[str] = Counter()
    kept = rows_updated = requests = 0
    stopped = None
    for i, (vid, url) in enumerate(todo, 1):
        found = None
        try:
            for cand in better_frames(url):
                if last is not None and (wait := gap - (clock() - last)) > 0:
                    sleep(wait)
                last = clock()
                requests += 1
                if probe(cand):
                    found = cand
                    break
        except ProbeRefused as e:
            stopped = str(e)
            break
        if found:
            rows_updated += db.set_track_cover(vid, url, found)
            upgraded[frame_of(found)[1]] += 1  # type: ignore[index]
        else:
            kept += 1  # nothing bigger, or the video is gone
        if progress and i % 100 == 0:
            progress(f"{i}/{len(todo)} videos, {sum(upgraded.values())} upgraded")
    out.update(upgraded=dict(upgraded), nothing_better=kept, rows_updated=rows_updated,
               requests=requests, stopped=stopped)
    return out
