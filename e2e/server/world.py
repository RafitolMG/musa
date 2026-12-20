"""The fake upstream universe (fixtures/world.json) plus the lookups the fakes
need: text search, radio/mix neighbours, albums. Everything is deterministic —
same query, same order, every run."""
from __future__ import annotations

import json
import os
import unicodedata

_PATH = os.path.join(os.path.dirname(__file__), "..", "fixtures", "world.json")

with open(_PATH, encoding="utf-8") as _f:
    DATA = json.load(_f)

TRACKS: list[dict] = DATA["tracks"]
VIDEOS: list[dict] = DATA["videos"]
# What YouTube suggests next to a video: playable, but never a search result.
RELATED_VIDEOS: list[dict] = DATA["related_videos"]
# New uploads of the channels a linked YouTube account follows.
SUBSCRIPTION_VIDEOS: list[dict] = DATA["subscription_videos"]
ALBUMS: list[dict] = DATA["albums"]
PLAYLISTS: list[dict] = DATA["playlists"]
SPOTIFY: list[dict] = DATA["spotify"]
UNAVAILABLE: set[str] = set(DATA["unavailable"])
ARTIST_TAGS: dict[str, list[str]] = {a["name"]: a["tags"] for a in DATA["artists"]}
GENRE_ORDER: list[str] = [a["genre"] for a in DATA["artists"]]

TRACK_BY_ID = {t["id"]: t for t in TRACKS}
VIDEO_BY_ID = {v["id"]: v for v in VIDEOS + RELATED_VIDEOS + SUBSCRIPTION_VIDEOS}
ALBUM_BY_ID = {a["id"]: a for a in ALBUMS}
PLAYLIST_BY_ID = {p["id"]: p for p in PLAYLISTS}

# Words every generic seed query carries ("best synthwave songs 2024"); matching
# on them would pull the whole world into every category.
_STOPWORDS = {
    "songs", "song", "best", "type", "the", "official", "music", "video", "audio",
    "2023", "2024", "2025", "top", "mix", "a", "of", "de", "la", "el", "and", "&",
}


def fold(text: str | None) -> str:
    text = unicodedata.normalize("NFKD", text or "")
    text = "".join(c for c in text if not unicodedata.combining(c)).lower()
    return "".join(c if c.isalnum() else " " for c in text)


def tokens(text: str | None) -> list[str]:
    return fold(text).split()


def _haystack(item: dict) -> list[str]:
    if "artist" in item:
        words = tokens(item["title"]) + tokens(item["artist"]) + tokens(item.get("album"))
        words += ARTIST_TAGS.get(item["artist"], [])
    else:
        words = tokens(item["title"]) + tokens(item["channel"])
    return words


def search_items(q: str, *, include_videos: bool = True) -> list[dict]:
    """AND-match on word prefixes; score = how many query words hit the title."""
    want = [w for w in tokens(q) if w not in _STOPWORDS]
    if not want:
        return []
    pool = TRACKS + (VIDEOS if include_videos else [])
    scored: list[tuple[int, int, dict]] = []
    for i, item in enumerate(pool):
        hay = _haystack(item)
        if all(any(h.startswith(w) for h in hay) for w in want):
            title_words = tokens(item["title"])
            score = sum(1 for w in want if any(h.startswith(w) for h in title_words))
            scored.append((-score, i, item))
    scored.sort(key=lambda s: (s[0], s[1]))
    return [s[2] for s in scored]


def search_albums(q: str) -> list[dict]:
    want = [w for w in tokens(q) if w not in _STOPWORDS]
    if not want:
        return []
    out = []
    for a in ALBUMS:
        hay = tokens(a["title"]) + tokens(a["artist"])
        if all(any(h.startswith(w) for h in hay) for w in want):
            out.append(a)
    return out


def album_tracks(album_id: str) -> list[dict]:
    return [t for t in TRACKS if t["album_id"] == album_id]


def neighbours(video_id: str, limit: int = 25) -> list[dict]:
    """Radio/mix order for a seed: same artist, then same genre, then the next
    genres round-robin. Seed excluded (callers prepend it when YouTube would)."""
    seed = TRACK_BY_ID.get(video_id)
    if seed is None:
        pool = [t for t in TRACKS]
        return pool[:limit]
    same_artist = [t for t in TRACKS if t["artist"] == seed["artist"] and t["id"] != video_id]
    same_genre = [t for t in TRACKS if t["genre"] == seed["genre"] and t["artist"] != seed["artist"]]
    gi = GENRE_ORDER.index(seed["genre"]) if seed["genre"] in GENRE_ORDER else 0
    rest: list[dict] = []
    for step in range(1, len(GENRE_ORDER)):
        g = GENRE_ORDER[(gi + step) % len(GENRE_ORDER)]
        rest += [t for t in TRACKS if t["genre"] == g][:3]
    out, seen = [], set()
    for t in same_artist + same_genre + rest:
        if t["id"] not in seen:
            seen.add(t["id"])
            out.append(t)
    return out[:limit]


ARTISTS: list[str] = [a["name"] for a in DATA["artists"]]
# A song without an album is out as a single of its own.
SINGLE_BY_ID = {"MPREb_s" + t["id"]: t for t in TRACKS if not t["album_id"]}


SONGS_LISTED = 7


def artist_songs(name: str) -> list[dict]:
    """The songs on an artist's YouTube Music "Songs" list, most played first.
    Views grow with length in the fake (see fakes._flat_entry), so the longest
    lead; ties keep world order. Like the real list it isn't everything: only
    the SONGS_LISTED most played are on it."""
    ranked = sorted((t for t in TRACKS if t["artist"] == name), key=lambda t: -t["duration"])
    return ranked[:SONGS_LISTED]


def related_artists(name: str, n: int = 4) -> list[str]:
    """The artists listed after `name` in world.json, going round."""
    if name not in ARTISTS:
        return []
    i = ARTISTS.index(name)
    return [ARTISTS[(i + k) % len(ARTISTS)] for k in range(1, n + 1)]


def thumb(video_id: str) -> str:
    return f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg"


def watch_url(video_id: str) -> str:
    return f"https://www.youtube.com/watch?v={video_id}"


def related_videos(video_id: str) -> list[dict]:
    """What YouTube suggests next to a video: its channel's first, then the
    rest of the fake YouTube's videos. Never the video itself."""
    pool = VIDEOS + RELATED_VIDEOS
    seed = VIDEO_BY_ID.get(video_id)
    channel = seed["channel"] if seed else None
    first = [v for v in pool if channel and v["channel"] == channel]
    rest = [v for v in pool if v not in first]
    return [v for v in first + rest if v["id"] != video_id and v["id"] not in UNAVAILABLE]


def generic_video(video_id: str) -> dict:
    """Unknown-but-valid ids (e.g. the health probe) resolve to a bland video so
    nothing in the app depends on the fixture list being exhaustive."""
    return {"id": video_id, "title": f"Video {video_id}", "channel": "Some Channel",
            "duration": 212, "category": "Entertainment"}
