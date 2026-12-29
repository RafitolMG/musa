"""
Watching a YouTube video through the server (contract: docs/VIDEO.md).

googlevideo URLs only work from the IP that resolved them, so every byte is
relayed. One resolution per video is shared by every viewer: yt-dlp's metadata,
YouTube's HLS master playlist cut down to H.264, format 18's URL and the media
playlists fetched so far. Clients name a playlist by its itag and a segment by
its index, never by URL: nothing they send can point the server elsewhere, and
their URLs outlive a re-resolution.

Only the yt-dlp call leaves the event loop (for the extraction pool). The relay
is async end to end, on one shared httpx client that keeps its connections to
googlevideo alive, and passes raw chunks on as they arrive: the backend is a
single process and video is most of what it sends.
"""
from __future__ import annotations

import asyncio
import base64
import binascii
import functools
import logging
import math
import os
import re
import time
from collections import OrderedDict
from collections.abc import Awaitable, Callable
from dataclasses import dataclass, field
from typing import TypeVar
from urllib.parse import parse_qs, urljoin, urlparse

import httpx
import yt_dlp

from src import config, ytDownloaderFunctions
from src.extraction_pool import run_extraction

log = logging.getLogger("uvicorn.error")

VIDEO_ID_RE = re.compile(r"^[A-Za-z0-9_-]{11}$")


class VideoError(Exception):
    status = 502
    retry_after: int | None = None

    def __init__(self, detail: str):
        super().__init__(detail)
        self.detail = detail


class Unavailable(VideoError):
    status = 404


class NotFound(VideoError):
    status = 404


class LiveRefused(VideoError):
    status = 422


class ResolveTimeout(VideoError):
    status = 504


class UpstreamFailed(VideoError):
    status = 502


class Refused(UpstreamFailed):
    """YouTube answered 403/410: this resolution's URLs went stale."""


class UserBusy(VideoError):
    status = 429
    retry_after = 1


class ServerBusy(VideoError):
    status = 503
    retry_after = 2


# ── Upstream HTTP ──────────────────────────────────────────────────────────────


def allowed_upstream(url: str | None) -> bool:
    """Only googlevideo over HTTPS, whatever a manifest says."""
    if not url:
        return False
    try:
        u = urlparse(url)
        port = u.port
    except ValueError:
        return False
    host = (u.hostname or "").lower()
    return (
        u.scheme == "https"
        and host.endswith(".googlevideo.com")
        and u.username is None
        and u.password is None
        and port in (None, 443)
    )


async def _check_host(request: httpx.Request) -> None:
    # Runs for every hop of a redirect too.
    if not allowed_upstream(str(request.url)):
        raise UpstreamFailed("upstream host refused")


# Tests put an httpx.MockTransport here.
_transport: httpx.AsyncBaseTransport | None = None
_client_state: dict = {}


def _client() -> httpx.AsyncClient:
    """The shared client of the running loop (the app has one; tests make
    several)."""
    loop = asyncio.get_running_loop()
    if _client_state.get("loop") is not loop:
        _client_state["loop"] = loop
        _client_state["client"] = httpx.AsyncClient(
            transport=_transport,
            timeout=httpx.Timeout(10.0, read=30.0),
            follow_redirects=True,
            limits=httpx.Limits(max_connections=128, max_keepalive_connections=32, keepalive_expiry=30.0),
            headers={"User-Agent": "Mozilla/5.0", "Accept-Encoding": "identity"},
            event_hooks={"request": [_check_host]},
        )
    return _client_state["client"]


_PLAYLIST_MAX_BYTES = 16 << 20


async def _fetch_playlist(url: str) -> str:
    try:
        async with _client().stream("GET", url) as r:
            if r.status_code in (403, 410):
                raise Refused("upstream refused the playlist")
            if r.status_code != 200:
                raise UpstreamFailed(f"upstream answered {r.status_code}")
            buf = bytearray()
            async for chunk in r.aiter_bytes():
                buf += chunk
                if len(buf) > _PLAYLIST_MAX_BYTES:
                    raise UpstreamFailed("upstream playlist too large")
    except httpx.HTTPError as e:
        raise UpstreamFailed("upstream fetch failed") from e
    return buf.decode("utf-8", "replace")


_RANGE_RE = re.compile(r"^bytes=(\d{1,15}-\d{0,15}|-\d{1,15})$")


async def _open(url: str, range_header: str | None) -> httpx.Response:
    """A streaming GET; the caller closes it. A malformed or multi-part Range is
    dropped rather than passed on."""
    headers = {}
    if range_header and _RANGE_RE.match(range_header.strip()):
        headers["Range"] = range_header.strip()
    client = _client()
    try:
        resp = await client.send(client.build_request("GET", url, headers=headers), stream=True)
    except httpx.HTTPError as e:
        raise UpstreamFailed("upstream fetch failed") from e
    if resp.status_code in (200, 206, 416):
        return resp
    await resp.aclose()
    if resp.status_code in (403, 410):
        raise Refused("upstream refused the media")
    raise UpstreamFailed(f"upstream answered {resp.status_code}")


# ── Playlists ──────────────────────────────────────────────────────────────────

_ATTR_RE = re.compile(r'([A-Z0-9-]+)=("[^"]*"|[^",]*)')
_URI_RE = re.compile(r'URI="([^"]*)"')
_ITAG_RE = re.compile(r"/itag/(\d+)(?:/|$)")
_EXT_RE = re.compile(r"\.([A-Za-z0-9]{1,5})$")
_MASTER_HEAD = ("#EXT-X-VERSION:", "#EXT-X-INDEPENDENT-SEGMENTS", "#EXT-X-START:")
_H264 = {"avc1", "avc3"}
_OTHER_VIDEO = {"vp09", "vp9", "vp8", "av01", "hvc1", "hev1", "dvh1", "dvhe"}


def _attrs(line: str) -> dict[str, str]:
    _, _, body = line.partition(":")
    return {k: v.strip('"') for k, v in _ATTR_RE.findall(body)}


def _absolute(uri: str, base: str) -> str:
    return uri if uri.startswith(("https://", "http://")) else urljoin(base, uri)


def _itag_of(url: str) -> str | None:
    u = urlparse(url)
    m = _ITAG_RE.search(u.path)
    if m:
        return m.group(1)
    q = parse_qs(u.query).get("itag", [""])[0]
    return q if q.isdigit() else None


def _audio_rank(attrs: dict[str, str]) -> int:
    """YouTube lists a variant again for each audio track it has, the track in
    YT-EXT-XTAGS (base64 protobuf: acont "original", "dubbed-auto"...). They
    share the itag, so only one can stay: the original first, then the one
    with no tag (the default), an automatic dub last."""
    tags = attrs.get("YT-EXT-XTAGS")
    if not tags:
        return 1
    try:
        raw = base64.b64decode(tags + "=" * (-len(tags) % 4))
    except (binascii.Error, ValueError):
        return 2
    if b"original" in raw:
        return 0
    return 3 if b"dubbed" in raw else 2


def _size(attrs: dict[str, str]) -> tuple[int, int]:
    w, _, h = attrs.get("RESOLUTION", "").partition("x")
    return (int(w), int(h)) if w.isdigit() and h.isdigit() else (0, 0)


def _sdr_vp9(attrs: dict[str, str]) -> bool:
    """8-bit VP9. The HDR ones (profile 2) would need tone mapping."""
    return "vp09.00." in attrs.get("CODECS", "") and attrs.get("VIDEO-RANGE", "SDR") == "SDR"


_CLASSES = (144, 240, 360, 480, 720, 1080, 1440, 2160)


def quality_of(width: int, height: int) -> int:
    """The "p" a picture goes by: the smallest 16:9 frame it fits in. A
    1920x800 film is 1080p, as YouTube calls it, though it's 800 tall."""
    return next((p for p in _CLASSES if height <= p and width <= math.ceil(p * 16 / 9)), _CLASSES[-1])


@dataclass
class _Variant:
    inf: str  # the #EXT-X-STREAM-INF line as YouTube wrote it
    itag: str
    width: int
    height: int
    bandwidth: int
    audio: str | None


@dataclass
class _Audio:
    line: str  # the #EXT-X-MEDIA line, its URI made relative
    group: str
    itag: str


@dataclass
class Master:
    head: list[str]
    audio: list[_Audio]
    variants: list[_Variant]
    renditions: dict[str, str]  # itag -> upstream media playlist
    tall: list[_Variant] = field(default_factory=list)  # VP9, taller than any H.264 one

    def qualities(self) -> list[int]:
        """What a client that plays VP9 can ask for, best first."""
        return sorted({quality_of(v.width, v.height) for v in self.variants + self.tall}, reverse=True)

    def render(self, max_height: int | None = None, single: bool = False) -> str:
        vs = self.variants
        if max_height and max_height > config.VIDEO_MAX_HEIGHT:
            vs = vs + self.tall
        if max_height:
            vs = [v for v in vs if v.height <= max_height] or [min(vs, key=lambda v: v.height)]
        if single:
            vs = [max(vs, key=lambda v: (v.height, v.bandwidth))]
        groups = {v.audio for v in vs}
        out = ["#EXTM3U", *self.head, *(a.line for a in self.audio if a.group in groups)]
        for v in vs:
            out += [v.inf, f"{v.itag}.m3u8"]
        return "\n".join(out) + "\n"


def parse_master(text: str, base: str, max_height: int) -> Master | None:
    """YouTube's master playlist cut down to H.264 variants up to `max_height`
    and the audio renditions they use, every URI made relative (`{itag}.m3u8`).
    The VP9 ones past those are kept apart (`Master.tall`). None when no H.264
    variant is left."""
    lines = [ln.strip() for ln in text.splitlines()]
    if not lines or lines[0] != "#EXTM3U":
        raise UpstreamFailed("upstream master is not a playlist")
    head: list[str] = []
    media: list[tuple[str, dict[str, str]]] = []
    raw_variants: list[tuple[str, dict[str, str], str]] = []
    inf: str | None = None
    for line in lines[1:]:
        if not line:
            continue
        if inf is not None:
            if not line.startswith("#"):
                raw_variants.append((inf, _attrs(inf), _absolute(line, base)))
                inf = None
            continue
        if line.startswith("#EXT-X-STREAM-INF:"):
            inf = line
        elif line.startswith("#EXT-X-MEDIA:"):
            a = _attrs(line)
            if a.get("TYPE") == "AUDIO" and a.get("URI"):
                media.append((line, a))
        elif line.startswith(_MASTER_HEAD):
            head.append(line)

    renditions: dict[str, str] = {}
    audio: list[_Audio] = []
    for line, a in media:
        url = _absolute(a["URI"], base)
        itag = _itag_of(url)
        if itag is None or not allowed_upstream(url):
            continue
        renditions.setdefault(itag, url)
        audio.append(_Audio(_URI_RE.sub(f'URI="{itag}.m3u8"', line, count=1), a.get("GROUP-ID", ""), itag))
    groups = {a.group for a in audio}

    variants: list[_Variant] = []
    tall: list[_Variant] = []
    ranks: dict[str, int] = {}
    for line, a, url in raw_variants:
        kinds = {c.strip().split(".")[0] for c in a.get("CODECS", "").split(",") if c.strip()}
        width, height = _size(a)
        if kinds & _H264 and not kinds & _OTHER_VIDEO:
            into, cap = variants, max_height
        elif _sdr_vp9(a):
            into, cap = tall, config.VIDEO_MAX_HEIGHT_VP9
        else:
            continue
        if height > cap:
            continue
        group = a.get("AUDIO")
        # A variant whose audio isn't there would play silent.
        if group is not None and group not in groups:
            continue
        if group is None and "mp4a" not in kinds:
            continue
        itag = _itag_of(url)
        if itag is None or not allowed_upstream(url):
            continue
        bandwidth = a.get("BANDWIDTH", "")
        v = _Variant(line, itag, width, height, int(bandwidth) if bandwidth.isdigit() else 0, group)
        # One variant per itag: two with the same playlist name left hls.js
        # waiting for the first segment once it picked the second.
        rank = _audio_rank(a)
        if itag in ranks:
            if rank >= ranks[itag]:
                continue
            # In its place: Apple's player starts with the first one listed.
            into[:] = [v if x.itag == itag else x for x in into]
        else:
            into.append(v)
        ranks[itag] = rank
        renditions[itag] = url
    if not variants:
        return None
    best = max(v.height for v in variants)
    tall = [v for v in tall if v.height > best]
    used = {v.audio for v in variants + tall}
    audio = [a for a in audio if a.group in used]
    keep = {v.itag for v in variants + tall} | {a.itag for a in audio}
    return Master(head, audio, variants, {k: v for k, v in renditions.items() if k in keep}, tall)


@dataclass
class MediaPlaylist:
    text: str  # rewritten: relative URIs, nothing of the token or of YouTube's URLs
    prefix: str  # what every upstream URI shares
    suffixes: list[str]  # the rest of each, by index

    def __len__(self) -> int:
        return len(self.suffixes)

    def url(self, n: int) -> str:
        return self.prefix + self.suffixes[n]


def parse_media(text: str, base: str, itag: str) -> MediaPlaylist:
    """A media playlist with each segment (and EXT-X-MAP/KEY) URI replaced by
    `{itag}/{n}.{ext}`. Only the part where the upstream URIs differ is kept per
    segment: an hour of video is ~800 URIs of 1.2 KB sharing all but ~60 bytes."""
    lines = text.splitlines()
    if not lines or lines[0].strip() != "#EXTM3U":
        raise UpstreamFailed("upstream playlist is not a playlist")
    urls: list[str] = []

    def index(uri: str) -> str:
        url = _absolute(uri, base)
        if not allowed_upstream(url):
            raise UpstreamFailed("upstream playlist points off googlevideo")
        urls.append(url)
        m = _EXT_RE.search(urlparse(url).path)
        return f"{itag}/{len(urls) - 1}.{m.group(1).lower() if m else 'ts'}"

    out: list[str] = []
    for raw in lines:
        line = raw.strip()
        if not line:
            continue
        if not line.startswith("#"):
            out.append(index(line))
            continue
        m = _URI_RE.search(line)
        if m:
            # Low-latency tags and the like name URIs we wouldn't relay.
            if not line.startswith(("#EXT-X-MAP:", "#EXT-X-KEY:")):
                continue
            line = f'{line[:m.start()]}URI="{index(m.group(1))}"{line[m.end():]}'
        out.append(line)
    prefix = os.path.commonprefix(urls) if urls else ""
    return MediaPlaylist("\n".join(out) + "\n", prefix, [u[len(prefix):] for u in urls])


# ── Resolution ─────────────────────────────────────────────────────────────────


@dataclass
class Video:
    video_id: str
    title: str | None
    channel: str | None
    duration: int | None
    thumbnail: str | None
    is_music: bool
    master: Master | None
    progressive: str | None
    expires: float  # wall clock, shortly before YouTube's own `expire`
    resolved_at: float = field(default_factory=time.monotonic)
    playlists: dict[str, MediaPlaylist] = field(default_factory=dict)
    loading: dict[str, asyncio.Future] = field(default_factory=dict)

    def fresh(self) -> bool:
        return self.expires > time.time()


_TTL_DEFAULT = 3600.0  # when the URLs don't say when they expire
_TTL_MAX = 6 * 3600.0
# A video whose URLs YouTube refuses is resolved again, but not more often than
# this: a refusal that outlives a fresh resolution isn't about stale URLs.
_RERESOLVE_MIN_SEC = 60.0
_EXPIRE_RE = re.compile(r"(?:/|[?&])expire[/=](\d+)")
_LIVE = ("is_live", "is_upcoming", "post_live")
_LIVE_ERRORS = ("live event will begin", "premieres in", "premiere will begin", "this live event", "live stream recording")
_UNAVAILABLE_ERRORS = (
    "video unavailable",
    "private video",
    "has been removed",
    "no longer available",
    "available in your country",
    "this video available in your country",
    "confirm your age",
    "age-restricted",
    "members-only",
    "join this channel",
    "account associated with this video has been terminated",
)

_cache: OrderedDict[str, Video] = OrderedDict()
_inflight: dict[str, asyncio.Future] = {}


def cached(video_id: str) -> Video | None:
    v = _cache.get(video_id)
    if v is None:
        return None
    if not v.fresh():
        _cache.pop(video_id, None)
        return None
    _cache.move_to_end(video_id)
    return v


def pending(video_id: str) -> bool:
    """Cached or being resolved: asking for it costs no new resolution."""
    return cached(video_id) is not None or video_id in _inflight


def _put(v: Video) -> None:
    _cache[v.video_id] = v
    _cache.move_to_end(v.video_id)
    while len(_cache) > config.VIDEO_CACHE_MAX:
        _cache.popitem(last=False)


def _expiry(urls: list[str | None]) -> float:
    now = time.time()
    for u in urls:
        m = _EXPIRE_RE.search(u or "")
        if m:
            return now + max(60.0, min(_TTL_MAX, int(m.group(1)) - now - 600))
    return now + _TTL_DEFAULT


def _extract(video_id: str) -> dict:
    """yt-dlp's info for the video. Blocking: runs on the extraction pool."""
    opts = {
        "quiet": True,
        "no_warnings": True,
        "skip_download": True,
        **ytDownloaderFunctions._get_cookie_opts(),
    }
    try:
        with yt_dlp.YoutubeDL(opts) as ydl:
            return ydl.extract_info(f"https://www.youtube.com/watch?v={video_id}", download=False)
    except yt_dlp.utils.DownloadError as e:
        msg = str(e).lower()
        if any(p in msg for p in _LIVE_ERRORS):
            raise LiveRefused("live streams and premieres can't be played")
        if "not a bot" not in msg and any(p in msg for p in _UNAVAILABLE_ERRORS):
            raise Unavailable("video unavailable")
        log.warning("video %s: yt-dlp failed: %s", video_id, e)
        raise UpstreamFailed("could not resolve the video")


async def _resolve(video_id: str) -> Video:
    try:
        info = await run_extraction(lambda: _extract(video_id), timeout=config.EXTRACTION_TIMEOUT_SEC)
    except TimeoutError:
        raise ResolveTimeout("video resolve timed out")
    if info.get("is_live") or info.get("live_status") in _LIVE:
        raise LiveRefused("live streams and premieres can't be played")
    formats = info.get("formats") or []
    hls = [f for f in formats if str(f.get("protocol") or "").startswith("m3u8") and f.get("manifest_url")]
    # Every HLS format names the same master; prefer one an H.264 variant came from.
    hls.sort(key=lambda f: not str(f.get("vcodec") or "").startswith("avc1"))
    manifest = hls[0]["manifest_url"] if hls else None
    progressive = next((f.get("url") for f in formats if f.get("format_id") == "18"), None)
    if not allowed_upstream(progressive):
        progressive = None
    master = None
    expires = _expiry([manifest, progressive])
    if allowed_upstream(manifest):
        try:
            master = parse_master(await _fetch_playlist(manifest), manifest, config.VIDEO_MAX_HEIGHT)
        except VideoError as e:
            log.warning("video %s: no HLS master: %s", video_id, e.detail)
            # Progressive only for now, but not for hours over a passing failure.
            expires = min(expires, time.time() + _RERESOLVE_MIN_SEC)
    if master is None and progressive is None:
        raise UpstreamFailed("the video has no stream that can be played here")
    duration = info.get("duration")
    v = Video(
        video_id=video_id,
        title=info.get("title"),
        channel=info.get("channel") or info.get("uploader"),
        duration=int(duration) if duration else None,
        thumbnail=info.get("thumbnail"),
        is_music="Music" in (info.get("categories") or []),
        master=master,
        progressive=progressive,
        expires=expires,
    )
    _put(v)
    return v


def _settled(key: str, owner: dict, fut: asyncio.Future) -> None:
    if owner.get(key) is fut:
        owner.pop(key, None)
    if not fut.cancelled():
        fut.exception()  # read, so asyncio doesn't log it as never retrieved


async def resolve(video_id: str, *, stale: Video | None = None) -> Video:
    """The video, from the cache or yt-dlp; everyone asking while it resolves
    waits for that one resolution. `stale`: YouTube refused that resolution's
    URLs, so get another one (unless it is younger than a minute)."""
    v = cached(video_id)
    if v is not None and v is not stale:
        return v
    fut = _inflight.get(video_id)
    if fut is None:
        if stale is not None:
            if time.monotonic() - stale.resolved_at < _RERESOLVE_MIN_SEC:
                raise Refused("upstream refused the video")
            if _cache.get(video_id) is stale:
                _cache.pop(video_id, None)
        fut = asyncio.ensure_future(_resolve(video_id))
        _inflight[video_id] = fut
        fut.add_done_callback(functools.partial(_settled, video_id, _inflight))
    # Shielded: a viewer hanging up doesn't cancel it for the others.
    return await asyncio.shield(fut)


async def _load_playlist(video: Video, itag: str, url: str) -> MediaPlaylist:
    pl = parse_media(await _fetch_playlist(url), url, itag)
    video.playlists[itag] = pl
    return pl


async def media_playlist(video: Video, itag: str) -> MediaPlaylist:
    """A rendition's media playlist, fetched once per resolution."""
    pl = video.playlists.get(itag)
    if pl is not None:
        return pl
    url = video.master.renditions.get(itag) if video.master else None
    if url is None:
        raise NotFound("no such rendition")
    fut = video.loading.get(itag)
    if fut is None:
        fut = asyncio.ensure_future(_load_playlist(video, itag, url))
        video.loading[itag] = fut
        fut.add_done_callback(functools.partial(_settled, itag, video.loading))
    return await asyncio.shield(fut)


async def open_segment(video: Video, itag: str, n: int, range_header: str | None) -> httpx.Response:
    pl = await media_playlist(video, itag)
    if not 0 <= n < len(pl):
        raise NotFound("no such segment")
    return await _open(pl.url(n), range_header)


async def open_progressive(video: Video, range_header: str | None) -> httpx.Response:
    if video.progressive is None:
        raise NotFound("the video has no progressive stream")
    return await _open(video.progressive, range_header)


T = TypeVar("T")


async def with_video(video_id: str, op: Callable[[Video], Awaitable[T]]) -> T:
    """Run `op` on the video's resolution; if YouTube refuses its URLs, once
    more on a fresh one. Clients' URLs name itags and indexes, which a new
    resolution keeps, so the same request just goes on."""
    video = await resolve(video_id)
    try:
        return await op(video)
    except Refused:
        video = await resolve(video_id, stale=video)
        return await op(video)


# ── Transfers in flight ────────────────────────────────────────────────────────

_streams: dict[str, int] = {}
_streams_total = {"n": 0}


def acquire_stream(user_id: str) -> Callable[[], None]:
    """Count one open transfer for the user; returns its release (idempotent)."""
    if _streams_total["n"] >= config.VIDEO_STREAMS_MAX:
        raise ServerBusy("too many videos playing on the server")
    if _streams.get(user_id, 0) >= config.VIDEO_STREAMS_PER_USER:
        raise UserBusy("too many video transfers at once")
    _streams[user_id] = _streams.get(user_id, 0) + 1
    _streams_total["n"] += 1
    done = False

    def release() -> None:
        nonlocal done
        if done:
            return
        done = True
        _streams_total["n"] -= 1
        left = _streams.get(user_id, 1) - 1
        if left > 0:
            _streams[user_id] = left
        else:
            _streams.pop(user_id, None)

    return release


def token_ttl(video: Video) -> int:
    return min(config.VIDEO_TOKEN_TTL_MAX_SEC, max(config.VIDEO_TOKEN_TTL_SEC, 2 * (video.duration or 0)))
