"""Stand-ins for the third-party upstreams, patched in at the library boundary:

  yt_dlp.YoutubeDL     -> FakeYoutubeDL
  ytmusicapi.YTMusic   -> FakeYTMusic
  httpx transports     -> fixture handlers for suggestqueries / Spotify embed /
                          HomeAuth / googlevideo, ConnectError for anything else
  socket               -> loopback only, so a missed path fails loudly instead
                          of quietly reaching the internet

Nothing in backend/src is patched, so the app's own search/recommendation code
runs for real on top of these.
"""
from __future__ import annotations

import base64
import html
import json
import logging
import os
import re
import shutil
import socket
import subprocess
import sys
import threading
import time
import urllib.parse
import uuid

import httpx
import yt_dlp
from yt_dlp.utils import DownloadError, sanitize_filename

import world as W

log = logging.getLogger("e2e.fakes")

FAKE_MEDIA_HOST = "rr1---sn-e2e.googlevideo.com"
FAKE_HOMEAUTH_HOST = "homeauth.e2e.test"

# Bumped by every DB reset: an in-flight fake download from the previous test
# notices and aborts instead of registering a track into the fresh seed.
GENERATION = {"n": 0}

# golden media, filled by media.prepare()
MEDIA: dict[str, str] = {}

SLOW_STEP_SEC = 0.1
SLOW_MAX_STEPS = 1200  # 2 minutes, far longer than any test waits


# ── yt-dlp ────────────────────────────────────────────────────────────────────

def _fmt_len(sec: int) -> str:
    return f"{sec // 60}:{sec % 60:02d}"


def _thumbs(video_id: str) -> list[dict]:
    return [
        {"url": f"https://i.ytimg.com/vi/{video_id}/mqdefault.jpg", "width": 320, "height": 180},
        {"url": W.thumb(video_id), "width": 480, "height": 360},
    ]


def _formats(video_id: str) -> list[dict]:
    direct = f"https://{FAKE_MEDIA_HOST}/videoplayback?id={video_id}"
    audio = [
        {"format_id": "249", "ext": "webm", "acodec": "opus", "vcodec": "none", "abr": 50,
         "tbr": 50, "filesize": 900_000, "url": direct + "&itag=249", "format_note": "low"},
        {"format_id": "140", "ext": "m4a", "acodec": "mp4a.40.2", "vcodec": "none", "abr": 129,
         "tbr": 129, "filesize": 3_400_000, "url": direct + "&itag=140", "format_note": "medium"},
    ]
    video = []
    for fid, h, size in (("160", 144, 1_200_000), ("134", 360, 6_800_000),
                         ("136", 720, 21_000_000), ("137", 1080, 48_000_000)):
        video.append({
            "format_id": fid, "ext": "mp4", "acodec": "none", "vcodec": "avc1.4d401f",
            "height": h, "width": h * 16 // 9, "fps": 30, "filesize": size,
            "url": direct + f"&itag={fid}", "format_note": f"{h}p",
        })
    progressive = [{
        "format_id": "18", "ext": "mp4", "acodec": "mp4a.40.2", "vcodec": "avc1.42001E",
        "height": 360, "width": 640, "fps": 30, "filesize": 9_500_000,
        "url": direct + "&itag=18", "format_note": "360p",
    }]
    # What the video player streams (backend/src/video_stream.py). No height
    # nor size, so no download picks it.
    hls = [{
        "format_id": "hls-230", "ext": "mp4", "acodec": "none", "vcodec": "avc1.4d401e",
        "protocol": "m3u8_native", "url": _hls_master(video_id), "manifest_url": _hls_master(video_id),
        "format_note": "hls",
    }]
    return audio + video + progressive + hls


def _hls_master(video_id: str) -> str:
    return f"https://{FAKE_MEDIA_HOST}/api/manifest/hls_variant/id/{video_id}/file/index.m3u8"


def _flat_entry(item: dict, *, music_meta: bool = False) -> dict:
    vid = item["id"]
    if "artist" in item:
        entry = {
            "_type": "url", "ie_key": "Youtube", "id": vid, "url": W.watch_url(vid),
            "title": item["title"], "channel": item["artist"], "uploader": item["artist"],
            "channel_id": "UC" + vid * 2, "duration": item["duration"],
            "view_count": 10_000 + item["duration"] * 997, "thumbnails": _thumbs(vid),
        }
        if music_meta:
            entry.update({"artists": [item["artist"]], "album": item.get("album")})
        return entry
    return {
        "_type": "url", "ie_key": "Youtube", "id": vid, "url": W.watch_url(vid),
        "title": item["title"], "channel": item["channel"], "uploader": item["channel"],
        "channel_id": "UC" + vid * 2, "duration": item["duration"],
        "view_count": 1_000 + item["duration"] * 31, "thumbnails": _thumbs(vid),
    }


def _video_info(video_id: str) -> dict:
    if video_id in W.UNAVAILABLE:
        raise DownloadError(
            f"ERROR: [youtube] {video_id}: Private video. Sign in if you've been "
            "granted access to this video"
        )
    item = W.TRACK_BY_ID.get(video_id) or W.VIDEO_BY_ID.get(video_id) or W.generic_video(video_id)
    is_track = "artist" in item
    channel = item["artist"] if is_track else item["channel"]
    info = {
        "id": video_id, "title": item["title"], "fulltitle": item["title"],
        "webpage_url": W.watch_url(video_id), "original_url": W.watch_url(video_id),
        "extractor": "youtube", "extractor_key": "Youtube",
        "uploader": channel, "channel": channel, "uploader_id": "@" + W.fold(channel).replace(" ", ""),
        "channel_id": "UC" + video_id * 2, "duration": item["duration"],
        "thumbnail": W.thumb(video_id), "thumbnails": _thumbs(video_id),
        "view_count": 10_000 + item["duration"] * 997,
        "categories": ["Music"] if is_track else [item.get("category", "Entertainment")],
        "upload_date": f"{item.get('year', 2022)}0412", "formats": _formats(video_id),
        "_slow": bool(item.get("slow")),
    }
    if is_track:
        info.update({
            "artists": [item["artist"]], "artist": item["artist"], "creators": [item["artist"]],
            "track": item["title"], "album": item.get("album"),
            "album_artist": item["artist"] if item.get("album") else None,
            "release_year": item.get("year"),
        })
    return info


def _playlist_info(pl_id: str, title: str, entries: list[dict], *, channel: str | None = None,
                   playlist_count: int | None = None, description: str | None = None) -> dict:
    return {
        "_type": "playlist", "id": pl_id, "title": title, "description": description or "", "uploader": channel,
        "channel": channel, "webpage_url": f"https://www.youtube.com/playlist?list={pl_id}",
        "playlist_count": playlist_count if playlist_count is not None else len(entries),
        "thumbnails": _thumbs(entries[0]["id"]) if entries else [], "entries": entries,
    }


def _slice(entries: list[dict], params: dict) -> list[dict]:
    items = params.get("playlist_items")
    if items:
        m = re.fullmatch(r"(\d+)-(\d+)", str(items))
        if m:
            return entries[int(m.group(1)) - 1:int(m.group(2))]
    end = params.get("playlistend")
    return entries[:end] if end else entries


def resolve_url(url: str, params: dict) -> dict:
    """URL -> the info dict yt-dlp would return (flat where yt-dlp is flat)."""
    m = re.fullmatch(r"ytsearch(\d*):(.*)", url, re.S)
    if m:
        n = int(m.group(1) or 1)
        items = W.search_items(m.group(2))[:n]
        return _playlist_info(m.group(2), m.group(2), [_flat_entry(i) for i in items])

    u = urllib.parse.urlparse(url)
    host = (u.hostname or "").lower()
    qs = urllib.parse.parse_qs(u.query)
    if not (host.endswith("youtube.com") or host.endswith("youtu.be")):
        raise DownloadError(f"ERROR: Unsupported URL: {url}")

    if host == "music.youtube.com":
        if u.path == "/search":
            q = (qs.get("q") or [""])[0]
            albums = W.search_albums(q)
            entries = [{"_type": "url", "id": a["id"], "title": None,
                        "url": f"https://music.youtube.com/browse/{a['id']}"} for a in albums]
            return _playlist_info(f"search:{q}", q, entries)
        album_id = None
        if u.path.startswith("/browse/"):
            album_id = u.path.split("/browse/", 1)[1]
        elif "list" in qs and qs["list"][0].startswith("OLAK5uy_"):
            album_id = qs["list"][0]
        if album_id:
            album = W.ALBUM_BY_ID.get(album_id)
            if album is None:
                raise DownloadError(f"ERROR: [youtube:tab] {album_id}: This playlist does not exist")
            entries = [_flat_entry(t) for t in W.album_tracks(album_id)]
            return _playlist_info(album_id, f"Album - {album['title']}", entries, channel=album["artist"])

    list_id = (qs.get("list") or [""])[0]
    video_id = (qs.get("v") or [""])[0]
    if host == "youtu.be":
        video_id = u.path.lstrip("/")

    genre = next((g for g, _ in GENRES if featured_id(g) == list_id), None)
    if genre is not None:
        title, tracks = _featured(genre)
        return _playlist_info(list_id, title, _slice([_flat_entry(t) for t in tracks], params), channel="YouTube Music")

    if list_id.startswith("RD"):
        seed = video_id or list_id[2:]
        seed_item = W.TRACK_BY_ID.get(seed) or W.VIDEO_BY_ID.get(seed)
        items = ([seed_item] if seed_item else []) + W.neighbours(seed)
        return _playlist_info(list_id, f"Mix - {seed_item['title'] if seed_item else seed}",
                              _slice([_flat_entry(i) for i in items], params))

    if list_id == "LM" and u.path == "/playlist":
        return _playlist_info("LM", "Liked Music", [_flat_entry(t) for t in _liked_music()])

    if list_id and u.path in ("/playlist", "/watch"):
        if list_id in W.PLAYLIST_BY_ID:
            pl = W.PLAYLIST_BY_ID[list_id]
            entries = [_flat_entry(W.TRACK_BY_ID[t]) for t in pl["track_ids"]]
            return _playlist_info(list_id, pl["title"], _slice(entries, params), channel=pl["channel"],
                                  description=pl.get("description"))
        if list_id in W.ALBUM_BY_ID:
            album = W.ALBUM_BY_ID[list_id]
            entries = [_flat_entry(t) for t in W.album_tracks(list_id)]
            return _playlist_info(list_id, f"Album - {album['title']}", entries, channel=album["artist"])
        if u.path == "/playlist":
            raise DownloadError(f"ERROR: [youtube:tab] {list_id}: The playlist does not exist.")

    if video_id:
        return _video_info(video_id)
    raise DownloadError(f"ERROR: Unsupported URL: {url}")


def _liked_music() -> list[dict]:
    """The account's liked songs: the songs in its YouTube Music history."""
    return [W.TRACK_BY_ID[h["id"]] for h in W.DATA["ytm_history"] if h["id"] in W.TRACK_BY_ID]


def _pick_format(formats: list[dict], spec: str) -> dict | None:
    m = re.match(r"([\w-]+)(.*)", spec.strip())
    if not m:
        return None
    name, filters = m.group(1), m.group(2)
    max_h = re.search(r"height<=(\d+)", filters)
    ext = re.search(r"ext=(\w+)", filters)

    def ok(f: dict) -> bool:
        if max_h and (f.get("height") or 0) > int(max_h.group(1)):
            return False
        return not (ext and f.get("ext") != ext.group(1))

    audio = [f for f in formats if f["vcodec"] == "none" and ok(f)]
    vonly = [f for f in formats if f["vcodec"] != "none" and f["acodec"] == "none" and ok(f)]
    both = [f for f in formats if f["vcodec"] != "none" and f["acodec"] != "none" and ok(f)]
    if name == "bestaudio":
        return max(audio, key=lambda f: f.get("abr") or 0, default=None)
    if name == "bestvideo":
        return max(vonly, key=lambda f: f.get("height") or 0, default=None)
    if name == "best":
        return max(both, key=lambda f: f.get("height") or 0, default=None)
    if name == "worst":
        return min(both, key=lambda f: f.get("height") or 0, default=None)
    return next((f for f in formats if f["format_id"] == name and ok(f)), None)


def _select_formats(info: dict, spec: str | None) -> list[dict]:
    formats = info.get("formats") or []
    for alt in (spec or "best").split("/"):
        chosen = [_pick_format(formats, p) for p in alt.split("+")]
        if all(chosen):
            return chosen
    raise DownloadError("ERROR: Requested format is not available. Use --list-formats for a list of available formats")


def _render(template: str, info: dict, restricted: bool) -> str:
    def sub(m: re.Match) -> str:
        key = m.group(1)
        val = info.get(key)
        if val is None:
            val = "NA"
        text = str(val)
        if key in ("title", "uploader", "channel", "id", "playlist_title"):
            text = sanitize_filename(text, restricted=restricted)
        return text
    return re.sub(r"%\((\w+)\)s", sub, template)


def _ffmpeg(*args: str) -> None:
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], check=True)


class FakeYoutubeDL:
    """Implements the slice of the YoutubeDL API the backend uses."""

    def __init__(self, params: dict | None = None, auto_init: bool = True):
        self.params = dict(params or {})
        self._generation = GENERATION["n"]

    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False

    def close(self) -> None:
        pass

    def add_progress_hook(self, hook) -> None:
        self.params.setdefault("progress_hooks", []).append(hook)

    def _outtmpl(self) -> str:
        tmpl = self.params.get("outtmpl") or "%(title)s [%(id)s].%(ext)s"
        if isinstance(tmpl, dict):
            tmpl = tmpl.get("default") or next(iter(tmpl.values()))
        return tmpl

    def prepare_filename(self, info: dict, dir_type: str = "", *, outtmpl=None, warn=False) -> str:
        return _render(outtmpl or self._outtmpl(), info, bool(self.params.get("restrictfilenames")))

    def extract_info(self, url, download=True, ie_key=None, extra_info=None, process=True,
                     force_generic_extractor=False):
        info = resolve_url(url, self.params)
        if info.get("_type") == "playlist":
            if download:
                total = len(info["entries"])
                for idx, entry in enumerate(info["entries"], start=1):
                    try:
                        full = _video_info(entry["id"])
                        full.update(playlist_index=idx, n_entries=total, playlist_title=info["title"])
                        self._download(full)
                    except DownloadError:
                        if not self.params.get("ignoreerrors"):
                            raise
            return info
        if download:
            self._download(info)
        else:
            info.pop("_slow", None)
        return info

    def download(self, urls) -> int:
        for url in urls:
            self.extract_info(url, download=True)
        return 0

    def _check_live(self) -> None:
        if GENERATION["n"] != self._generation:
            raise DownloadError("ERROR: aborted — e2e database was reset")

    def _hooks(self, info: dict, downloaded: int, total: int, status: str = "downloading") -> None:
        for hook in self.params.get("progress_hooks") or []:
            hook({
                "status": status, "downloaded_bytes": downloaded, "total_bytes": total,
                "total_bytes_estimate": total, "speed": 2_500_000.0, "eta": 1,
                "elapsed": 0.2, "filename": info.get("_filename"), "info_dict": info,
            })

    def _download(self, info: dict) -> None:
        slow = info.pop("_slow", False)
        chosen = _select_formats(info, self.params.get("format"))
        audio_only = all(f["vcodec"] == "none" for f in chosen)
        video_only = len(chosen) == 1 and chosen[0]["acodec"] == "none"
        ext = chosen[0]["ext"] if len(chosen) == 1 else (self.params.get("merge_output_format") or "mp4")
        info.update(
            format_id="+".join(f["format_id"] for f in chosen), ext=ext,
            acodec="none" if video_only else next(f["acodec"] for f in chosen if f["acodec"] != "none"),
            vcodec="none" if audio_only else chosen[0]["vcodec"],
            fps=None if audio_only else 30,
        )
        path = self.prepare_filename(info)
        info["_filename"] = path
        os.makedirs(os.path.dirname(path) or ".", exist_ok=True)

        total = sum(f.get("filesize") or 0 for f in chosen) or 1_000_000
        steps = SLOW_MAX_STEPS if slow else 6
        for i in range(1, steps + 1):
            self._check_live()
            self._hooks(info, min(total, total * i // (steps if not slow else 2000)), total)
            time.sleep(SLOW_STEP_SEC if slow else 0.05)
        self._check_live()

        if audio_only:
            src = MEDIA["m4a"]
        elif video_only:
            src = MEDIA["video_only"]
        else:
            src = MEDIA["progressive"]
        shutil.copyfile(src, path)
        self._hooks(info, total, total, status="finished")

        path = self._postprocess(info, path)
        info["filepath"] = path
        info["requested_downloads"] = [{"filepath": path, "ext": info["ext"]}]

    def _postprocess(self, info: dict, path: str) -> str:
        pps = {p.get("key"): p for p in self.params.get("postprocessors") or []}
        extract = pps.get("FFmpegExtractAudio")
        if not extract:
            return path
        codec = extract.get("preferredcodec") or "mp3"
        quality = str(extract.get("preferredquality") or "0")
        out = os.path.splitext(path)[0] + f".{codec}"
        args = ["-i", path, "-vn"]
        if codec == "mp3":
            args += ["-c:a", "libmp3lame", "-b:a", f"{quality}k" if quality not in ("0", "") else "192k"]
        elif codec == "flac":
            args += ["-c:a", "flac"]
        else:
            args += ["-c:a", "aac", "-b:a", "128k"]
        if "FFmpegMetadata" in pps:
            for key, val in (("title", info.get("title")), ("artist", info.get("artist") or info.get("uploader")),
                             ("album", info.get("album")), ("date", info.get("release_year"))):
                if val:
                    args += ["-metadata", f"{key}={val}"]
        if out == path:
            tmp = out + ".tmp." + codec
            _ffmpeg(*args, tmp)
            os.replace(tmp, out)
        else:
            _ffmpeg(*args, out)
            os.remove(path)
        info["ext"] = codec
        return out


# ── ytmusicapi ────────────────────────────────────────────────────────────────

def _ytm_thumbs(video_id: str) -> list[dict]:
    base = f"https://lh3.googleusercontent.com/e2e-{video_id}"
    return [
        {"url": f"{base}=w60-h60-l90-rj", "width": 60, "height": 60},
        {"url": f"{base}=w544-h544-l90-rj", "width": 544, "height": 544},
    ]


def _ytm_song(t: dict) -> dict:
    album = W.ALBUM_BY_ID.get(t["album_id"]) if t.get("album_id") else None
    return {
        "category": "Songs", "resultType": "song", "videoId": t["id"], "title": t["title"],
        "artists": [{"name": t["artist"], "id": "UC" + t["id"] * 2}],
        "album": {"name": album["title"], "id": album["id"]} if album else None,
        "duration": _fmt_len(t["duration"]), "duration_seconds": t["duration"],
        "year": str(t.get("year") or ""), "isExplicit": False,
        "videoType": "MUSIC_VIDEO_TYPE_ATV", "thumbnails": _ytm_thumbs(t["id"]),
    }


def artist_id(name: str) -> str:
    return "UC" + W.fold(name).replace(" ", "")[:22]


_ARTIST_BY_ID = {artist_id(a["name"]): a["name"] for a in W.DATA["artists"]}


def songs_playlist_id(channel_id: str) -> str:
    """The playlist behind an artist page's "Songs" shelf."""
    return "PLe2esongs" + channel_id[2:]


# An artist page's release shelves stop here (YouTube Music's stop at about
# ten, but the world is small); the rest is behind "more", get_artist_albums.
RELEASE_SHELF = 1


def _artist_releases(name: str, kind: str) -> list[dict]:
    """Everything an artist has out of one kind, in get_artist_albums' shape."""
    if kind == "albums":
        return [{"title": a["title"], "type": "Album", "year": str(a["year"]), "browseId": a["id"],
                 "audioPlaylistId": "OLAK5uy_" + a["id"][6:], "isExplicit": False,
                 "thumbnails": _ytm_thumbs(W.album_tracks(a["id"])[0]["id"])}
                for a in W.ALBUMS if a["artist"] == name]
    return [{"title": t["title"], "type": "Single", "year": str(t["year"]), "browseId": sid,
             "audioPlaylistId": "OLAK5uy_" + sid[6:], "isExplicit": False, "thumbnails": _ytm_thumbs(t["id"])}
            for sid, t in W.SINGLE_BY_ID.items() if t["artist"] == name]


def _release_shelf(channel_id: str, name: str, kind: str) -> dict:
    every = _artist_releases(name, kind)
    more = len(every) > RELEASE_SHELF
    return {"browseId": channel_id if more else None, "params": f"e2e-{kind}-{channel_id}" if more else None,
            "results": every[:RELEASE_SHELF]}


def _ytm_watch_track(t: dict) -> dict:
    return {
        "videoId": t["id"], "title": t["title"], "length": _fmt_len(t["duration"]),
        "artists": [{"name": t["artist"], "id": artist_id(t["artist"])}],
        "album": {"name": t["album"], "id": t["album_id"]} if t.get("album") else None,
        "thumbnail": _ytm_thumbs(t["id"]), "videoType": "MUSIC_VIDEO_TYPE_ATV",
        "year": str(t.get("year") or ""),
    }


def _ytm_album_card(a: dict) -> dict:
    first = W.album_tracks(a["id"])[0]
    return {
        "category": "Albums", "resultType": "album", "browseId": a["id"], "title": a["title"],
        "type": "Album", "year": str(a["year"]), "isExplicit": False,
        "artists": [{"name": a["artist"], "id": "UC" + first["id"] * 2}],
        "thumbnails": _ytm_thumbs(first["id"]),
    }


# Moods & genres: one genre per world genre, three moods built from them.
GENRES = [("reggaeton", "Latin"), ("indie", "Indie & Alternative"), ("synthwave", "Synthwave"),
          ("lofi", "Lo-Fi"), ("hiphop", "Hip-Hop"), ("rock", "Rock"), ("pop", "Pop"),
          ("electronic", "Dance & Electronic"), ("jazz", "Jazz")]
MOODS = [("Chill", [("Chill out", ["lofi", "jazz"])]),
         ("Workout", [("Gym power", ["hiphop", "electronic"]), ("Running", ["electronic"])]),
         ("Party", [("Party now", ["reggaeton", "pop"])])]
_GENRE_TITLE = dict(GENRES)


def featured_id(genre: str) -> str:
    return f"RDCLAK5uy_e2e{genre}"


def _featured(genre: str) -> tuple[str, list[dict]]:
    return f"{_GENRE_TITLE[genre]} Essentials", [t for t in W.TRACKS if t["genre"] == genre]


def _runs(*runs) -> dict:
    return {"runs": [r if isinstance(r, dict) else {"text": r} for r in runs]}


def _link(text: str, browse_id: str) -> dict:
    return {"text": text, "navigationEndpoint": {"browseEndpoint": {"browseId": browse_id}}}


def _thumb_holder(video_id: str, size: int) -> dict:
    url = f"https://lh3.googleusercontent.com/e2e-{video_id}=w{size}-h{size}-l90-rj"
    return {"musicThumbnailRenderer": {"thumbnail": {"thumbnails": [{"url": url, "width": size, "height": size}]}}}


def _raw_song(t: dict) -> dict:
    col = lambda runs: {"musicResponsiveListItemFlexColumnRenderer": {"text": runs}}  # noqa: E731
    return {"musicResponsiveListItemRenderer": {
        "thumbnail": _thumb_holder(t["id"], 120),
        "flexColumns": [
            col(_runs({"text": t["title"], "navigationEndpoint": {"watchEndpoint": {"videoId": t["id"]}}})),
            col(_runs(_link(t["artist"], "UC" + t["id"] * 2), " • ", "1.2M plays")),
            col(_runs(_link(t["album"], t["album_id"]))) if t.get("album_id") else col(_runs()),
        ],
        "playlistItemData": {"videoId": t["id"]},
    }}


def _raw_card(browse_id: str, title: str, subtitle: dict, cover_of: str) -> dict:
    return {"musicTwoRowItemRenderer": {
        "thumbnailRenderer": _thumb_holder(cover_of, 544), "title": _runs(title), "subtitle": subtitle,
        "navigationEndpoint": {"browseEndpoint": {"browseId": browse_id}},
    }}


def _raw_playlist(genre: str, *, with_artists: bool) -> dict:
    title, tracks = _featured(genre)
    artists = list(dict.fromkeys(t["artist"] for t in tracks))
    sub = _runs(", ".join(artists)) if with_artists else _runs("Playlist", " • ", "YouTube Music")
    return _raw_card("VL" + featured_id(genre), title, sub, tracks[0]["id"])


def _shelf(title: str, items: list[dict]) -> dict:
    return {"musicCarouselShelfRenderer": {
        "header": {"musicCarouselShelfBasicHeaderRenderer": {"title": _runs(title)}}, "contents": items}}


def _category_page(params: str) -> dict:
    kind, _, name = params.partition(":")
    if kind == "genre":
        tracks = [t for t in W.TRACKS if t["genre"] == name]
        albums = [a for a in W.ALBUMS if any(t["album_id"] == a["id"] for t in tracks)]
        shelves = [
            _shelf("Songs", [_raw_song(t) for t in tracks]),
            _shelf("Featured playlists", [_raw_playlist(name, with_artists=True)]),
            _shelf("Community playlists", [_raw_card("VLPLe2ecommunity" + name, "Fan mix", _runs("Someone"), tracks[0]["id"])]),
            _shelf("Albums", [_raw_card(a["id"], a["title"], _runs("Album", " • ", _link(a["artist"], "UCe2e")),
                                        W.album_tracks(a["id"])[0]["id"]) for a in albums]),
        ]
    else:
        mood = next(m for m in MOODS if m[0] == name)
        shelves = [_shelf(t, [_raw_playlist(g, with_artists=False) for g in gs]) for t, gs in mood[1]]
    return {"contents": {"singleColumnBrowseResultsRenderer": {"tabs": [{"tabRenderer": {"content": {
        "sectionListRenderer": {"contents": shelves}}}}]}}}


class FakeYTMusic:
    def __init__(self, *args, **kwargs):
        pass

    def get_mood_categories(self):
        return {
            "Moods & moments": [{"title": m, "params": f"mood:{m}"} for m, _ in MOODS],
            "Genres": [{"title": title, "params": f"genre:{g}"} for g, title in GENRES],
        }

    def _send_request(self, endpoint, body, additionalParams=""):
        if endpoint == "browse" and body.get("browseId") == "FEmusic_moods_and_genres_category":
            return _category_page(body["params"])
        raise NotImplementedError(f"FakeYTMusic._send_request({endpoint}, {body.get('browseId')})")

    def search(self, query, filter=None, scope=None, limit=20, ignore_spelling=False):
        if filter == "albums":
            return [_ytm_album_card(a) for a in W.search_albums(query)][:limit]
        if filter == "artists":
            names = []
            for t in W.search_items(query, include_videos=False):
                if t["artist"] not in names:
                    names.append(t["artist"])
            return [{"category": "Artists", "resultType": "artist", "artist": n,
                     "browseId": artist_id(n)} for n in names][:limit]
        if filter == "videos":
            return [{"category": "Videos", "resultType": "video", "videoId": i["id"],
                     "title": i["title"], "artists": [{"name": i.get("artist") or i.get("channel")}],
                     "duration": _fmt_len(i["duration"]), "duration_seconds": i["duration"],
                     "thumbnails": _thumbs(i["id"]), "videoType": "MUSIC_VIDEO_TYPE_OMV"}
                    for i in W.search_items(query)][:limit]
        return [_ytm_song(t) for t in W.search_items(query, include_videos=False)][:limit]

    def get_search_suggestions(self, query, detailed_runs=False):
        return suggestions_for(query)

    def get_watch_playlist(self, videoId=None, playlistId=None, limit=25, radio=False,
                           shuffle=False):
        seed = W.TRACK_BY_ID.get(videoId or "")
        if seed is None:
            return {"tracks": [], "playlistId": None, "lyrics": None, "related": None}
        tracks = [seed] + W.neighbours(seed["id"], limit=limit)
        return {"tracks": [_ytm_watch_track(t) for t in tracks][:limit],
                "playlistId": f"RDAMVM{seed['id']}", "lyrics": None, "related": None}

    def get_artist(self, channelId):
        name = _ARTIST_BY_ID.get(channelId)
        if name is None:
            raise Exception(f"Server returned HTTP 404: Not Found ({channelId})")
        url = f"https://lh3.googleusercontent.com/e2e-artist-{channelId}=w1440-h600-p-l90-rj"
        songs = W.artist_songs(name)
        return {
            "name": name, "channelId": channelId, "thumbnails": [{"url": url, "width": 1440, "height": 600}],
            "songs": {"browseId": "VL" + songs_playlist_id(channelId), "results": [_ytm_song(t) for t in songs[:5]]},
            "albums": _release_shelf(channelId, name, "albums"),
            "singles": _release_shelf(channelId, name, "singles"),
            "related": {"browseId": None, "results": [
                {"title": other, "browseId": artist_id(other), "subscribers": "1.2M",
                 "thumbnails": [{"url": f"https://lh3.googleusercontent.com/e2e-artist-{artist_id(other)}=w226-h226-p-l90-rj",
                                 "width": 226, "height": 226}]}
                for other in W.related_artists(name)
            ]},
        }

    def get_artist_albums(self, channelId, params, limit=100, order=None):
        name = _ARTIST_BY_ID.get(channelId)
        kind = next((k for k in ("albums", "singles") if params == f"e2e-{k}-{channelId}"), None)
        if name is None or kind is None:
            raise Exception(f"Server returned HTTP 400: Bad Request ({channelId}, {params})")
        return _artist_releases(name, kind)[:limit]

    def get_song(self, videoId, signatureTimestamp=None):
        item = W.TRACK_BY_ID.get(videoId)
        if item is None:
            return {"playabilityStatus": {"status": "ERROR", "reason": "This video is unavailable"}}
        return {
            "playabilityStatus": {"status": "OK"},
            "videoDetails": {
                "videoId": videoId, "title": item["title"], "author": item["artist"],
                "lengthSeconds": str(item["duration"]), "musicVideoType": "MUSIC_VIDEO_TYPE_ATV",
                "thumbnail": {"thumbnails": _ytm_thumbs(videoId)},
            },
        }

    def get_album(self, browseId):
        single = W.SINGLE_BY_ID.get(browseId)
        if single is not None:
            return {
                "title": single["title"], "type": "Single", "year": str(single["year"]),
                "artists": [{"name": single["artist"], "id": artist_id(single["artist"])}],
                "trackCount": 1, "duration_seconds": single["duration"],
                "audioPlaylistId": "OLAK5uy_" + browseId[6:], "thumbnails": _ytm_thumbs(single["id"]),
                "tracks": [{**_ytm_song(single), "trackNumber": 1, "isAvailable": True}],
            }
        album = W.ALBUM_BY_ID.get(browseId)
        if album is None:
            raise Exception(f"Server returned HTTP 404: Not Found ({browseId})")
        tracks = W.album_tracks(browseId)
        return {
            "title": album["title"], "type": "Album", "year": str(album["year"]),
            "artists": [{"name": album["artist"], "id": None}],
            "trackCount": len(tracks), "duration_seconds": sum(t["duration"] for t in tracks),
            "audioPlaylistId": browseId if browseId.startswith("OLAK5uy_") else "OLAK5uy_" + browseId[6:],
            "thumbnails": _ytm_thumbs(tracks[0]["id"]),
            "tracks": [{**_ytm_song(t), "trackNumber": i + 1, "isAvailable": True}
                       for i, t in enumerate(tracks)],
        }

    def get_album_browse_id(self, audioPlaylistId):
        if audioPlaylistId in W.ALBUM_BY_ID:
            return audioPlaylistId
        return next((a["id"] for a in W.ALBUMS if "OLAK5uy_" + a["id"][6:] == audioPlaylistId), None)

    def get_playlist(self, playlistId, limit=100, related=False, suggestions_limit=0):
        playlistId = playlistId.removeprefix("VL")
        owner = next((cid for cid in _ARTIST_BY_ID if songs_playlist_id(cid) == playlistId), None)
        if owner is not None:
            songs = W.artist_songs(_ARTIST_BY_ID[owner])
            return {"id": playlistId, "title": f"Songs by {_ARTIST_BY_ID[owner]}", "trackCount": len(songs),
                    "tracks": [_ytm_song(t) for t in songs][:limit]}
        genre = next((g for g, _ in GENRES if featured_id(g) == playlistId), None)
        if genre is not None:
            title, tracks = _featured(genre)
            return {"id": playlistId, "title": title, "author": {"name": "YouTube Music"},
                    "trackCount": len(tracks), "thumbnails": _ytm_thumbs(tracks[0]["id"]),
                    "tracks": [_ytm_song(t) for t in tracks][:limit]}
        pl = W.PLAYLIST_BY_ID.get(playlistId)
        if pl is None:
            raise Exception(f"Server returned HTTP 404: Not Found ({playlistId})")
        tracks = [W.TRACK_BY_ID[t] for t in pl["track_ids"]]
        return {"id": playlistId, "title": pl["title"], "trackCount": len(tracks),
                "tracks": [_ytm_song(t) for t in tracks][:limit]}

    def get_library_playlists(self, limit=25):
        liked = _liked_music()
        return [
            {"playlistId": "LM", "title": "Liked Music", "thumbnails": _ytm_thumbs(liked[0]["id"])},
            {"playlistId": "SE", "title": "Episodes for Later", "count": "0", "thumbnails": []},
            *({"playlistId": p["id"], "title": p["title"], "count": str(len(p["track_ids"])),
               "thumbnails": _ytm_thumbs(p["track_ids"][0])} for p in W.PLAYLISTS),
        ]

    def get_history(self):
        out = []
        for h in W.DATA["ytm_history"]:
            item = W.TRACK_BY_ID.get(h["id"]) or W.VIDEO_BY_ID[h["id"]]
            out.append({
                "videoId": h["id"], "title": item["title"], "videoType": h["type"],
                "artists": [{"name": item.get("artist") or item["channel"], "id": None}],
                "played": "Today",
            })
        return out

    def __getattr__(self, name):
        log.warning("FakeYTMusic.%s is not implemented — add it to e2e/server/fakes.py", name)
        raise NotImplementedError(f"FakeYTMusic.{name}")


# ── httpx upstreams ───────────────────────────────────────────────────────────

def suggestions_for(q: str) -> list[str]:
    q = (q or "").strip()
    if not q:
        return []
    out = []
    for item in W.search_items(q):
        s = f"{item.get('artist') or item.get('channel')} {item['title']}".lower()
        if s not in out:
            out.append(s)
    return out[:8] or [q.lower()]


# "rafa" maps onto the seeded dev user so a real login lands on a real library.
# He has the second factor on: his authenticator always shows `mfaCode`.
HOMEAUTH_USERS = {
    "rafa": {"password": "correct-horse", "id": "dev-user", "role": "ADMIN",
             "name": "Rafa", "surname": "Molina", "email": "rafa@example.test",
             "mfaEnabled": True, "mfaCode": "246810", "createdAt": "2026-09-14T18:02:11"},
    "lola": {"password": "lola-pass-123", "id": "u-e2e-user", "role": "USER",
             "name": "Lola", "surname": None, "email": "lola@example.test",
             "mfaEnabled": False, "createdAt": "2026-11-02T10:31:00",
             # Photos are on their way in HomeAuth; lola already has one.
             "avatarUrl": "/avatars/lola-photo-e2e01.jpg"},
}


def _user_block(name: str) -> dict:
    """The `user` HomeAuth returns on login and refresh (its UserResponse)."""
    u = HOMEAUTH_USERS[name]
    return {"id": u["id"], "username": name, "name": u["name"], "surname": u["surname"],
            "email": u["email"], "role": u["role"], "enabled": True,
            "mfaEnabled": u["mfaEnabled"], "createdAt": u["createdAt"],
            **({"avatarUrl": u["avatarUrl"]} if "avatarUrl" in u else {})}
_refresh_tokens: dict[str, str] = {}
_refresh_lock = threading.Lock()


def _json(request: httpx.Request, status: int, body, headers=None) -> httpx.Response:
    return httpx.Response(status, json=body, headers=headers, request=request)


def _homeauth(request: httpx.Request) -> httpx.Response:
    path = request.url.path
    if path == "/auth/login":
        body = json.loads(request.content or b"{}")
        name = (body.get("usernameOrEmail") or "").split("@")[0].lower()
        user = HOMEAUTH_USERS.get(name)
        # The bodies HomeAuth's GlobalExceptionHandler sends for each refusal.
        if not user or body.get("password") != user["password"]:
            return _json(request, 401, {"status": 401, "error": "Unauthorized", "message": "Invalid credentials"})
        if user["mfaEnabled"]:
            code = (body.get("mfaCode") or "").strip()
            if not code:
                return _json(request, 401, {"status": 401, "error": "MFA_REQUIRED", "message": "MFA code required"})
            if code != user["mfaCode"]:
                return _json(request, 401, {"status": 401, "error": "Unauthorized", "message": "Invalid MFA code"})
        token = uuid.uuid4().hex
        with _refresh_lock:
            _refresh_tokens[token] = name
        return _json(
            request, 200,
            {"accessToken": "at-" + uuid.uuid4().hex, "expiresIn": 3600, "user": _user_block(name)},
            headers={"set-cookie": f"homeauth_refresh={token}; Path=/auth; HttpOnly"},
        )
    if path in ("/auth/refresh", "/auth/logout"):
        cookie = request.headers.get("cookie", "")
        m = re.search(r"homeauth_refresh=([^;]+)", cookie)
        token = m.group(1) if m else ""
        with _refresh_lock:
            name = _refresh_tokens.get(token)
            if path == "/auth/logout":
                _refresh_tokens.pop(token, None)
                return httpx.Response(204, request=request)
        if not name:
            return _json(request, 401, {"error": "invalid_refresh"})
        return _json(request, 200, {"accessToken": "at-" + uuid.uuid4().hex, "expiresIn": 3600,
                                    "user": _user_block(name)})
    if path == "/auth/validate-token":
        if request.headers.get("x-api-key") != os.environ.get("HOMEAUTH_APP_API_KEY"):
            return _json(request, 401, {"error": "bad_api_key"})
        return _json(request, 200, {"valid": False})
    return _json(request, 404, {"error": "not_found"})


def _suggest(request: httpx.Request) -> httpx.Response:
    q = request.url.params.get("q", "")
    return _json(request, 200, [q, suggestions_for(q)])


def _spotify(request: httpx.Request) -> httpx.Response:
    m = re.match(r"/(embed/)?playlist/([A-Za-z0-9]{22})", request.url.path)
    pl = next((p for p in W.SPOTIFY if m and p["id"] == m.group(2)), None)
    if pl is None:
        return httpx.Response(404, text="not found", request=request)
    if not m.group(1):
        # The public page: its description lives in base64 JSON.
        state = {"entities": {"items": {f"spotify:playlist:{pl['id']}": {
            "name": pl["name"], "description": pl.get("description", ""),
        }}}}
        page = ('<html><head><script id="initialState" type="text/plain">'
                + base64.b64encode(json.dumps(state).encode()).decode() + "</script></head></html>")
        return httpx.Response(200, text=page, headers={"content-type": "text/html"}, request=request)
    data = {"props": {"pageProps": {"state": {"data": {"entity": {
        "name": pl["name"],
        "trackList": [{"title": t["title"], "subtitle": t["artist"], "duration": t["duration_ms"]}
                      for t in pl["tracks"]],
    }}}}}}
    page = ('<html><body><script id="__NEXT_DATA__" type="application/json">'
            + html.escape(json.dumps(data), quote=False) + "</script></body></html>")
    return httpx.Response(200, text=page, headers={"content-type": "text/html"}, request=request)


_HLS_PLAYLIST_RE = re.compile(r"^/api/manifest/hls_playlist/id/([\w-]+)/itag/(\d+)/")
_HLS_SEGMENT_RE = re.compile(r"^/videoplayback/id/[\w-]+/itag/(\d+)/sq/(\d+)/")


def _hls_master_text(video_id: str) -> str:
    from seed import HLS_AUDIO, HLS_VIDEO

    def playlist(itag: str) -> str:
        return f"https://{FAKE_MEDIA_HOST}/api/manifest/hls_playlist/id/{video_id}/itag/{itag}/file/index.m3u8"

    lines = ["#EXTM3U", "#EXT-X-INDEPENDENT-SEGMENTS",
             f'#EXT-X-MEDIA:URI="{playlist(HLS_AUDIO)}",TYPE=AUDIO,GROUP-ID="{HLS_AUDIO}",'
             'DEFAULT=YES,AUTOSELECT=YES,NAME="Default"']
    for itag, (w, h) in HLS_VIDEO.items():
        lines += [f'#EXT-X-STREAM-INF:BANDWIDTH={w * h * 2},CODECS="avc1.4d401e,mp4a.40.2",'
                  f'RESOLUTION={w}x{h},FRAME-RATE=30,AUDIO="{HLS_AUDIO}"', playlist(itag)]
    return "\n".join(lines) + "\n"


def _hls_media_text(video_id: str, itag: str) -> str | None:
    path = os.path.join(MEDIA["hls"], f"{itag}.m3u8")
    if not os.path.exists(path):
        return None
    out = []
    with open(path) as f:
        for line in f.read().splitlines():
            m = re.fullmatch(rf"{itag}_(\d+)\.ts", line.strip())
            out.append(f"https://{FAKE_MEDIA_HOST}/videoplayback/id/{video_id}/itag/{itag}/sq/{m.group(1)}/file/seg.ts"
                       if m else line)
    return "\n".join(out) + "\n"


def _body(status: int, data: bytes, headers: dict[str, str], request: httpx.Request) -> httpx.Response:
    # A stream, not content=: video_stream relays with aiter_raw(), which a
    # response that already read its content refuses.
    return httpx.Response(status, stream=httpx.ByteStream(data), request=request,
                          headers={**headers, "content-length": str(len(data))})


def _media(request: httpx.Request) -> httpx.Response:
    path = request.url.path
    m3u8 = {"content-type": "application/vnd.apple.mpegurl"}
    if path.startswith("/api/manifest/hls_variant/id/"):
        return httpx.Response(200, text=_hls_master_text(path.split("/")[5]), headers=m3u8, request=request)
    m = _HLS_PLAYLIST_RE.match(path)
    if m:
        text = _hls_media_text(m.group(1), m.group(2))
        return httpx.Response(200 if text else 404, text=text or "", headers=m3u8, request=request)
    m = _HLS_SEGMENT_RE.match(path)
    if m:
        seg = os.path.join(MEDIA["hls"], f"{m.group(1)}_{m.group(2)}.ts")
        if not os.path.exists(seg):
            return httpx.Response(404, request=request)
        with open(seg, "rb") as f:
            return _body(200, f.read(), {"content-type": "video/mp2t"}, request)
    progressive = request.url.params.get("itag") == "18"
    with open(MEDIA["progressive" if progressive else "m4a"], "rb") as f:
        data = f.read()
    kind = "video/mp4" if progressive else "audio/mp4"
    size = len(data)
    rng = request.headers.get("range")
    m = re.match(r"bytes=(\d*)-(\d*)", rng or "")
    if m:
        start = int(m.group(1) or 0)
        end = int(m.group(2)) if m.group(2) else size - 1
        end = min(end, size - 1)
        return _body(206, data[start:end + 1], {
            "content-type": kind, "accept-ranges": "bytes", "content-range": f"bytes {start}-{end}/{size}",
        }, request)
    return _body(200, data, {"content-type": kind, "accept-ranges": "bytes"}, request)


def _fmt_clock(sec: int) -> str:
    h, rest = divmod(sec, 3600)
    m, s = divmod(rest, 60)
    return f"{h}:{m:02d}:{s:02d}" if h else f"{m}:{s:02d}"


def _youtube(request: httpx.Request) -> httpx.Response:
    """InnerTube's `next`, what fills the column beside youtube.com's player
    (backend/src/video_related.py), in its compactVideoRenderer shape. One
    page: a continuation gets nothing more."""
    if request.method != "POST" or request.url.path != "/youtubei/v1/next":
        return httpx.Response(404, request=request)
    body = json.loads(request.content or b"{}")
    video_id = body.get("videoId")
    items = []
    if isinstance(video_id, str):
        for v in W.related_videos(video_id):
            items.append({"compactVideoRenderer": {
                "videoId": v["id"],
                "title": {"simpleText": v["title"]},
                "longBylineText": {"runs": [{"text": v["channel"]}]},
                "lengthText": {"simpleText": _fmt_clock(v["duration"])},
                "navigationEndpoint": {"watchEndpoint": {"videoId": v["id"]}},
            }})
    data = {"contents": {"twoColumnWatchNextResults": {"secondaryResults": {"secondaryResults": {"results": items}}}}}
    return httpx.Response(200, json=data, request=request)


HTTP_ROUTES = {
    "www.youtube.com": _youtube,
    "suggestqueries.google.com": _suggest,
    "open.spotify.com": _spotify,
    FAKE_HOMEAUTH_HOST: _homeauth,
    FAKE_MEDIA_HOST: _media,
}
_LOOPBACK = {"localhost", "127.0.0.1", "::1"}


def _route(request: httpx.Request) -> httpx.Response | None:
    host = request.url.host
    if host in _LOOPBACK:
        return None
    handler = HTTP_ROUTES.get(host)
    if handler is None:
        log.warning("blocked outbound request to %s", request.url)
        raise httpx.ConnectError(f"e2e: network disabled ({host})", request=request)
    return handler(request)


def _install_httpx() -> None:
    sync_orig = httpx.HTTPTransport.handle_request
    async_orig = httpx.AsyncHTTPTransport.handle_async_request

    def handle_request(self, request):
        resp = _route(request)
        return resp if resp is not None else sync_orig(self, request)

    async def handle_async_request(self, request):
        resp = _route(request)
        return resp if resp is not None else await async_orig(self, request)

    httpx.HTTPTransport.handle_request = handle_request
    httpx.AsyncHTTPTransport.handle_async_request = handle_async_request


def _is_loopback(host) -> bool:
    if host is None:
        return True
    host = str(host)
    return host in _LOOPBACK or host.startswith("127.") or host == "0.0.0.0"


def _install_socket_guard() -> None:
    orig_connect = socket.socket.connect
    orig_connect_ex = socket.socket.connect_ex
    orig_getaddrinfo = socket.getaddrinfo

    def check(sock, address):
        if sock.family in (socket.AF_INET, socket.AF_INET6) and not _is_loopback(address[0]):
            raise OSError(101, f"e2e: network disabled ({address[0]})")

    def connect(self, address):
        check(self, address)
        return orig_connect(self, address)

    def connect_ex(self, address):
        check(self, address)
        return orig_connect_ex(self, address)

    def getaddrinfo(host, *args, **kwargs):
        if not _is_loopback(host if not isinstance(host, bytes) else host.decode()):
            raise socket.gaierror(socket.EAI_NONAME, f"e2e: network disabled ({host})")
        return orig_getaddrinfo(host, *args, **kwargs)

    socket.socket.connect = connect
    socket.socket.connect_ex = connect_ex
    socket.getaddrinfo = getaddrinfo


def install() -> None:
    """Patch every upstream entry point. Must run before src.* is imported."""
    yt_dlp.YoutubeDL = FakeYoutubeDL
    sys.modules["yt_dlp.YoutubeDL"].YoutubeDL = FakeYoutubeDL
    import ytmusicapi
    import ytmusicapi.ytmusic
    ytmusicapi.YTMusic = FakeYTMusic
    ytmusicapi.ytmusic.YTMusic = FakeYTMusic
    _install_httpx()
    _install_socket_guard()
