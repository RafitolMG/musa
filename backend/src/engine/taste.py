"""Per-user taste profile from implicit feedback.

Every play decays with a half-life instead of falling off a hard 90-day window,
so last week outweighs last spring without forgetting it. Early skips (explicit
events) and plays cut short (inferred from the gap to the next play) count
against a track. Library and playlist membership are a prior for tracks that
were saved but never played.
"""
from __future__ import annotations

import math
import time
from dataclasses import dataclass, field

from src.engine.model import Snapshot

PLAY_HALF_LIFE_DAYS = 30.0
SKIP_HALF_LIFE_DAYS = 14.0
_DAY = 86400.0


@dataclass
class Taste:
    user_id: str
    now: float
    track: dict[str, float] = field(default_factory=dict)      # raw affinity, can be < 0
    artist: dict[str, float] = field(default_factory=dict)     # 0..1
    plays: dict[str, int] = field(default_factory=dict)        # lifetime qualified plays
    last_played: dict[str, float] = field(default_factory=dict)
    skipped_recently: dict[str, float] = field(default_factory=dict)
    owned: frozenset[str] = frozenset()

    def track_score(self, vid: str) -> float:
        """Affinity squashed to (-1, 1)."""
        return math.tanh(self.track.get(vid, 0.0) / 2.0)

    def artist_score(self, members: tuple[str, ...]) -> float:
        if not members:
            return 0.0
        best = max(self.artist.get(m, 0.0) for m in members)
        return max(best, self.artist.get(members[0], 0.0))

    def fatigue(self, vid: str) -> float:
        """0 = fresh, → 1 = heard moments ago. Recovers over ~a day."""
        ts = self.last_played.get(vid)
        if ts is None:
            return 0.0
        hours = max(0.0, (self.now - ts) / 3600.0)
        return math.exp(-hours / 8.0)

    def is_new(self, vid: str) -> bool:
        return vid not in self.plays


def _decay(age_sec: float, half_life_days: float) -> float:
    return 0.5 ** (max(0.0, age_sec) / (half_life_days * _DAY))


def build(snap: Snapshot, user_id: str, now: float | None = None,
          until: float | None = None) -> Taste:
    """`until` hides events at or after that instant (offline evaluation)."""
    now = time.time() if now is None else now
    t = Taste(user_id=user_id, now=now)
    t.owned = frozenset(v for v, tr in snap.tracks.items() if user_id in tr.owners)

    for sessions in [snap.sessions.get(user_id, [])]:
        for s in sessions:
            for e in s:
                if until is not None and e.ts >= until:
                    continue
                w = _decay(now - e.ts, PLAY_HALF_LIFE_DAYS)
                if e.listened is not None and e.listened < 0.3:
                    w = -0.2 * w
                elif e.listened is not None and e.listened < 0.6:
                    w = 0.4 * w
                t.track[e.video_id] = t.track.get(e.video_id, 0.0) + w
                t.plays[e.video_id] = t.plays.get(e.video_id, 0) + 1
                if e.ts > t.last_played.get(e.video_id, 0.0):
                    t.last_played[e.video_id] = e.ts

    for e in snap.skips.get(user_id, ()):
        if until is not None and e.ts >= until:
            continue
        d = _decay(now - e.ts, SKIP_HALF_LIFE_DAYS)
        t.track[e.video_id] = t.track.get(e.video_id, 0.0) - 0.6 * d
        t.skipped_recently[e.video_id] = max(t.skipped_recently.get(e.video_id, 0.0), d)

    in_playlist: set[str] = set()
    for owner, vids in snap.playlists.values():
        if owner == user_id:
            in_playlist.update(vids)
    # Sorted: a set's order changes from process to process, and everything
    # ranked on taste breaks ties between these equal priors in this order.
    for v in sorted(t.owned):
        t.track[v] = t.track.get(v, 0.0) + 0.35
    for v in sorted(in_playlist):
        t.track[v] = t.track.get(v, 0.0) + 0.35

    raw: dict[str, float] = {}
    for vid, aff in t.track.items():
        tr = snap.tracks.get(vid)
        if tr is None or not tr.members:
            continue
        for i, m in enumerate(tr.members):
            raw[m] = raw.get(m, 0.0) + aff * (1.0 if i == 0 else 0.5)
    top = max((v for v in raw.values() if v > 0), default=0.0)
    if top > 0:
        norm = math.log1p(top)
        t.artist = {
            m: (math.log1p(v) / norm if v > 0 else max(-1.0, v))
            for m, v in raw.items()
        }
    return t


def taste(snap: Snapshot, user_id: str) -> Taste:
    """Cached per snapshot and refreshed at least every 10 minutes so fatigue
    and decay keep moving between DB changes."""
    bucket = int(time.time() // 600)
    return snap.memo(("taste", user_id, bucket), lambda: build(snap, user_id))
