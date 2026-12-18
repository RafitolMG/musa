"""How close a catalog track is to what this listener picked themselves.

The similarity graph is shared: a track's neighbours are whatever the people
who played it played around it, and with one heavy listener that is their
taste. Reach says whether a candidate leads back to this listener's own picks:
their library, playlists and plays (1.0), their artists, and artists related to
those. A relation counts more the less it depends on someone else's listening:
a shared credit, or YouTube Music's radio of their own songs, says more than
co-listening, which is where another listener's taste gets in.

Upstream radio is read from the cache only (`related.peek`): reach never waits
on the network.
"""
from __future__ import annotations

from dataclasses import dataclass

from src.engine import related as related_mod
from src.engine import text
from src.engine.graph import Graph
from src.engine.model import Snapshot, Track
from src.engine.taste import Taste

# Below this nothing of the listener's leads to a track: it is someone else's.
FLOOR = 0.15
_CREDIT = 0.8
_UPSTREAM = 0.8
_COLISTEN = 0.5
_COLISTEN_TOP = 25
_SEEDS = 30


@dataclass
class Reach:
    own: frozenset[str]
    artists: dict[str, float]      # folded artist → 0..1
    tracks: dict[str, float]       # catalog tracks the radio of their songs proposes

    def of(self, tr: Track | None) -> float:
        if tr is None:
            return 0.0
        if tr.video_id in self.own:
            return 1.0
        best = self.tracks.get(tr.video_id, 0.0)
        for i, m in enumerate(tr.members):
            v = self.artists.get(m, 0.0) * (1.0 if i == 0 else 0.7)
            if v > best:
                best = v
        return best

    def of_artists(self, keys) -> float:
        return max((self.artists.get(k, 0.0) for k in keys), default=0.0)

    def foreign(self, tr: Track | None) -> float:
        """1 for a track nothing of theirs leads to, 0 from FLOOR up."""
        return max(0.0, 1.0 - self.of(tr) / FLOOR)

    def top_artists(self, n: int) -> list[str]:
        ranked = sorted(self.artists.items(), key=lambda kv: kv[1], reverse=True)
        return [a for a, s in ranked[:n] if s >= 2 * FLOOR]

    def with_session(self, snap: Snapshot, g: Graph, played: list[str],
                     radio: dict[str, dict[str, float]]) -> Reach:
        """What they are listening to now is theirs too, whatever the history
        says yet: its songs and artists, artists related to those, and what the
        session's upstream radio proposes. A first session has no history at
        all, and plays reach the profile only once they are recorded."""
        artists = dict(self.artists)

        def lift(b: str, v: float) -> None:
            if v > artists.get(b, 0.0):
                artists[b] = v

        for vid in played:
            tr = snap.tracks.get(vid)
            for m in tr.members if tr else ():
                lift(m, 1.0)
                _related(g, m, 1.0, lift)
        tracks = dict(self.tracks)
        for m in radio.values():
            for vid, r in m.items():
                if _UPSTREAM * r > tracks.get(vid, 0.0):
                    tracks[vid] = _UPSTREAM * r
        return Reach(own=self.own | frozenset(played), artists=artists, tracks=tracks)


def _related(g: Graph, a: str, s: float, lift) -> None:
    """Artists a shared credit or co-listening ties to `a`, scored from its `s`."""
    for b in g.credited.get(a, ()):
        lift(b, s * _CREDIT)
    nb = g.artist_colisten.get(a)
    if nb:
        for b, x in sorted(nb.items(), key=lambda kv: kv[1], reverse=True)[:_COLISTEN_TOP]:
            lift(b, s * _COLISTEN * min(1.0, 2 * x))


def build(snap: Snapshot, g: Graph, t: Taste) -> Reach:
    base = {a: s for a, s in t.artist.items() if s > 0}
    near = dict(base)

    def lift(b: str, v: float) -> None:
        if v > near.get(b, 0.0):
            near[b] = v

    for a, s in base.items():
        _related(g, a, s, lift)

    tracks: dict[str, float] = {}
    seeds = sorted(t.chosen, key=lambda v: (-t.track.get(v, 0.0), v))[:_SEEDS]
    for sd in seeds:
        for rank, it in enumerate(related_mod.peek(sd) or ()):
            r = _UPSTREAM / (1.0 + rank / 25.0)
            for k in text.artist_keys(it.get("artist"))[:2]:
                lift(k, r)
            vid = related_mod.match_catalog(snap, it)
            if vid is not None and r > tracks.get(vid, 0.0):
                tracks[vid] = r
    return Reach(own=t.chosen, artists=near, tracks=tracks)


def reach(snap: Snapshot, g: Graph, t: Taste) -> Reach:
    """Kept on the taste profile, which is dropped when that listener plays or
    the catalog changes; a refreshed graph builds it anew."""
    key = ("reach", getattr(g, "serial", id(g)), g.w)
    hit = t.memo.get(key)
    if hit is None:
        hit = t.memo[key] = build(snap, g, t)
    return hit
