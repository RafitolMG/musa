"""Item-to-item similarity built from local data only.

Signals, strongest first:
  - co-listening: tracks heard close together in the same session, by anyone.
    Each pair counts once per session, so a 6-song loop on repeat-all teaches
    the graph once rather than drowning every other signal; and each listener's
    sessions weigh 1/sqrt(how many they have), so the one who listens the most
    cannot drown everyone else on the tracks they share;
  - shared playlists / import labels (an explicit "these go together");
  - same album;
  - artist relations: same lead artist, shared credit, artists co-listened.

Weights live in `Weights` so the offline evaluation can tune them.
"""
from __future__ import annotations

import itertools
import math
from dataclasses import dataclass

from src.engine.model import Snapshot

_WINDOW = 4
_TOP_NEIGHBORS = 80


# Tuned together with queue.Params (see there).
@dataclass(frozen=True)
class Weights:
    colisten: float = 0.55
    playlist: float = 0.40
    album: float = 0.25
    same_primary: float = 0.30
    shared_member: float = 0.22
    artist_colisten: float = 0.18
    shrink: float = 0.5
    per_user: bool = True


DEFAULT = Weights()


class Graph:
    def __init__(self, snap: Snapshot, w: Weights = DEFAULT):
        self.snap = snap
        self.w = w
        self.colisten: dict[str, dict[str, float]] = {}
        self.artist_colisten: dict[str, dict[str, float]] = {}
        self.groups_of: dict[str, list[tuple[int, float]]] = {}
        self.group_members: list[list[str]] = []
        self.album_of: dict[str, tuple[str, str]] = {}
        self.credited: dict[str, set[str]] = {}   # artist → artists sharing a credit with them
        self._build()

    def _build(self) -> None:
        snap = self.snap
        pair: dict[tuple[str, str], float] = {}
        pair_n: dict[tuple[str, str], int] = {}
        occ: dict[str, float] = {}
        a_pair: dict[tuple[str, str], float] = {}
        a_pair_n: dict[tuple[str, str], int] = {}
        a_occ: dict[str, float] = {}
        for sessions in snap.sessions.values():
            # Cosine is a ratio, so on tracks only one listener played this
            # changes nothing; where listeners overlap, a heavy one counts
            # sqrt(sessions) instead of sessions. Shrinkage and the two-session
            # rule below still count raw sessions: they are about evidence.
            uw = 1.0 / math.sqrt(len(sessions)) if self.w.per_user and sessions else 1.0
            for s in sessions:
                vids = [e.video_id for e in s]
                weight = [0.35 if (e.listened is not None and e.listened < 0.5) else 1.0 for e in s]
                best: dict[tuple[str, str], float] = {}
                for i in range(len(vids)):
                    for j in range(i + 1, min(len(vids), i + 1 + _WINDOW)):
                        a, b = vids[i], vids[j]
                        if a == b:
                            continue
                        k = (a, b) if a < b else (b, a)
                        w = weight[i] * weight[j] / (j - i)
                        if w > best.get(k, 0.0):
                            best[k] = w
                for k, w in best.items():
                    pair[k] = pair.get(k, 0.0) + w * uw
                    pair_n[k] = pair_n.get(k, 0) + 1
                for v in set(vids):
                    occ[v] = occ.get(v, 0.0) + uw
                artists = {snap.tracks[v].primary for v in set(vids) if v in snap.tracks}
                artists.discard("")
                for a in artists:
                    a_occ[a] = a_occ.get(a, 0.0) + uw
                al = sorted(artists)
                for i in range(len(al)):
                    for j in range(i + 1, len(al)):
                        k = (al[i], al[j])
                        a_pair[k] = a_pair.get(k, 0.0) + uw
                        a_pair_n[k] = a_pair_n.get(k, 0) + 1

        shrink = self.w.shrink
        raw: dict[str, dict[str, float]] = {}
        for (a, b), w in pair.items():
            n = pair_n[(a, b)]
            s = w / math.sqrt(occ[a] * occ[b]) * (n / (n + shrink))
            raw.setdefault(a, {})[b] = s
            raw.setdefault(b, {})[a] = s
        for a, nb in raw.items():
            if len(nb) > _TOP_NEIGHBORS:
                nb = dict(sorted(nb.items(), key=lambda kv: kv[1], reverse=True)[:_TOP_NEIGHBORS])
            self.colisten[a] = nb

        for (a, b), w in a_pair.items():
            n = a_pair_n[(a, b)]
            if n < 2:
                continue  # one shared session is coincidence at artist level
            s = w / math.sqrt(a_occ[a] * a_occ[b]) * (n / (n + 3))
            self.artist_colisten.setdefault(a, {})[b] = s
            self.artist_colisten.setdefault(b, {})[a] = s

        groups: list[list[str]] = [vids for _owner, vids in snap.playlists.values()]
        for labels in snap.source_groups.values():
            groups.extend(labels.values())
        for gi, vids in enumerate(groups):
            members = [v for v in dict.fromkeys(vids) if v in snap.tracks]
            if len(members) < 2:
                self.group_members.append([])
                continue
            gw = 1.0 / math.log2(len(members) + 1)
            self.group_members.append(members)
            for v in members:
                self.groups_of.setdefault(v, []).append((gi, gw))

        for key, vids in snap.by_album.items():
            for v in vids:
                self.album_of[v] = key

        for tr in snap.tracks.values():
            ms = tr.members
            for i in range(len(ms)):
                for j in range(i + 1, len(ms)):
                    self.credited.setdefault(ms[i], set()).add(ms[j])
                    self.credited.setdefault(ms[j], set()).add(ms[i])

    def playlist_sim(self, a: str, b: str) -> float:
        ga = self.groups_of.get(a)
        gb = self.groups_of.get(b)
        if not ga or not gb:
            return 0.0
        bset = {g for g, _ in gb}
        return min(1.0, sum(w for g, w in ga if g in bset))

    def artist_sim(self, a: str, b: str) -> float:
        ta, tb = self.snap.tracks.get(a), self.snap.tracks.get(b)
        if ta is None or tb is None or not ta.members or not tb.members:
            return 0.0
        w = self.w
        if ta.primary == tb.primary:
            return w.same_primary
        for m in ta.members:  # tuples of 1-3 keys: no set allocation per call
            if m in tb.members:
                return w.shared_member
        return w.artist_colisten * min(1.0, self.artist_colisten.get(ta.primary, {}).get(tb.primary, 0.0) * 2)

    def sim(self, a: str, b: str) -> float:
        if a == b:
            return 0.0
        w = self.w
        s = w.colisten * min(1.0, self.colisten.get(a, {}).get(b, 0.0) * 1.5)
        s += w.playlist * self.playlist_sim(a, b)
        al = self.album_of.get(a)
        if al is not None and al == self.album_of.get(b):
            s += w.album
        s += self.artist_sim(a, b)
        return s

    def neighbors(self, a: str, *, per_source: int = 40) -> set[str]:
        """Candidate set worth scoring against `a` (not ranked)."""
        snap = self.snap
        out: set[str] = set(self.colisten.get(a, {}))
        t = snap.tracks.get(a)
        if t is not None:
            for m in t.members:
                out.update(snap.by_artist.get(m, ())[:per_source])
            for other, _ in sorted(
                self.artist_colisten.get(t.primary, {}).items(),
                key=lambda kv: kv[1], reverse=True,
            )[:6]:
                out.update(snap.by_artist.get(other, ())[:12])
        al = self.album_of.get(a)
        if al is not None:
            out.update(snap.by_album.get(al, ()))
        for g, _w in self.groups_of.get(a, ())[:8]:
            members = self.group_members[g]
            if len(members) <= 150:
                out.update(members)
        out.discard(a)
        return out


_serial = itertools.count(1)


def _built(snap: Snapshot, w: Weights) -> Graph:
    g = Graph(snap, w)
    g.serial = next(_serial)  # what caches built on a graph key on (an id can be reused)
    return g


def graph(snap: Snapshot, w: Weights = DEFAULT) -> Graph:
    """Kept across the plays that follow: the live snapshot rebuilds it in the
    background once it lags (model._GRAPH_MAX_AGE)."""
    return snap.memo(("graph", w), lambda: _built(snap, w), refresh=lambda s: _built(s, w))
