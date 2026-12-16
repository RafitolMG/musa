"""An artist's page, and the queue that keeps to them.

The page pairs what YouTube Music says about the artist (their most played
songs, releases, related artists; see src/artists.py) with what the catalog has
by them, so a popular song already downloaded plays from the server.

A queue started from an artist continues with that artist: their catalog songs
not queued yet, then their YouTube Music songs as previews, most played first.
Only once both run out does `/api/queue/next` fall back to the radio
(queue.continue_queue), which caps any one artist's share of the queue.
"""
from __future__ import annotations

from src import artists, config, db
from src.engine import related as related_mod
from src.engine import text
from src.engine.model import Snapshot, snapshot
from src.engine.queue import Pick, Result, _dedup_external

TOP = 10


class _Upstream:
    """What YouTube Music knows about the artist, as far as it answered."""

    def __init__(self, name: str, artist_id: str | None):
        self.id = artist_id
        self.page: dict | None = None
        self.songs: list[dict] = []
        self.status = "ok"
        if not config.YTMUSIC_ENABLED:
            self.status = "failed"
            return
        if self.id is None:
            self.id, asked = artists.resolve(name)
            if self.id is None:
                self.status = "unknown" if asked else "failed"
                return
        self.page = artists.releases(self.id)
        if self.page is None:
            self.status = "failed"
            return
        self.songs = artists.songs(self.id, self.page)

    @property
    def name(self) -> str | None:
        return self.page["name"] if self.page else None


def _ranked(snap: Snapshot, user_id: str, keys: set[str], songs: list[dict]) -> tuple[list[str], dict[int, str]]:
    """The catalog's songs by the artist, the most played upstream first, then
    the viewer's own, then the most saved. Also which upstream song (by
    position) each matched catalog song is."""
    ids = {v for k in keys for v in snap.by_artist.get(k, ())}
    rank: dict[str, int] = {}
    matched: dict[int, str] = {}
    for i, it in enumerate(songs):
        vid = related_mod.match_catalog(snap, it)
        if vid is None:
            continue
        matched[i] = vid
        ids.add(vid)
        rank.setdefault(vid, i)
    newest = sorted(ids, key=lambda v: snap.tracks[v].downloaded_at, reverse=True)
    far = len(songs) + 1
    order = sorted(newest, key=lambda v: (
        rank.get(v, far), user_id not in snap.tracks[v].owners, -len(snap.tracks[v].owners),
    ))
    return order, matched


def _keys(*names: str | None) -> set[str]:
    return {k for n in names if (k := text.fold(n))}


def page(user_id: str, name: str, artist_id: str | None = None, *, snap: Snapshot | None = None) -> dict:
    """`top`: their most played songs (up to TOP), each with the catalog row
    that plays it when there is one (`db`); `catalog`: the rest of what the
    catalog has by them. `ytm` says whether YouTube Music answered ("ok"),
    doesn't know them ("unknown") or couldn't be asked ("failed"); the catalog
    part is there either way."""
    snap = snap or snapshot()
    up = _Upstream(name, artist_id)
    order, matched = _ranked(snap, user_id, _keys(name, up.name), up.songs)

    top: list[dict] = []
    in_top: set[str] = set()
    kept: list[frozenset[str]] = []
    for i, it in enumerate(up.songs):
        if len(top) >= TOP:
            break
        vid = matched.get(i)
        if vid is not None:
            if vid in in_top:
                continue
            in_top.add(vid)
            top.append({**it, "db": snap.tracks[vid].row(user_id)})
            continue
        fp = text.fingerprint(it.get("title"), it.get("artist"))
        if any(text.same_recording(fp, k) for k in kept):
            continue
        kept.append(fp)
        top.append({**it, "db": None})

    image = (up.page or {}).get("image")
    if image is None and up.id:
        row = db.get_artist(up.id)
        image = row["image_url"] if row else None
    return {
        "id": up.id,
        "name": up.name or name,
        "image": image,
        "ytm": up.status,
        "top": top,
        "albums": (up.page or {}).get("albums") or [],
        "singles": (up.page or {}).get("singles") or [],
        "related": (up.page or {}).get("related") or [],
        "catalog": [snap.tracks[v].row(user_id) for v in order if v not in in_top],
    }


def continue_artist(
    user_id: str,
    name: str,
    artist_id: str | None = None,
    *,
    exclude: set[str] | frozenset[str] = frozenset(),
    count: int = 15,
    snap: Snapshot | None = None,
) -> Result | None:
    """More of the artist for a queue started from them, or None once nothing
    of theirs is left to add (the caller then continues with the radio)."""
    snap = snap or snapshot()
    up = _Upstream(name, artist_id)
    order, matched = _ranked(snap, user_id, _keys(name, up.name), up.songs)
    banned = set(exclude)
    picks = [Pick(v, 1.0, "artist") for v in order if v not in banned][:count]
    externals: list[dict] = []
    room = count - len(picks)
    if room > 0:
        fresh = [it for i, it in enumerate(up.songs) if i not in matched]
        externals = _dedup_external(snap, fresh, banned)[:room]
    if not picks and not externals:
        return None
    return Result(picks=picks, external=externals)
