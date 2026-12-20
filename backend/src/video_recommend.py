"""
"Para ti" for someone who linked their YouTube account (docs/VIDEO.md,
docs/YOUTUBE-ACCOUNT.md).

Candidates: the recent uploads of the channels they follow, and the related
lists of their latest likes and of what they watched last in MUSA. Each is
scored by where it came from, how fresh it is (uploads only: related lists
carry no date) and how close the user is to its channel; then no channel gets
more than two of the first 24 places.

Channels are matched by name, folded: related lists and the history only
carry the name.
"""
from __future__ import annotations

import math
import random
from collections import Counter, OrderedDict
from dataclasses import dataclass
from datetime import date, datetime, timezone
from typing import Any

from src import db

DIVERSE_TOP = 24
PER_CHANNEL = 2
_LIKE_SEEDS_RECENT = 3
_LIKE_SEEDS_DAILY = 2
_LIKE_POOL = 50
UPLOADS_DAYS = 30
UPLOADS_MAX = 150

# Where a candidate came from.
_UPLOAD = 0.3
_FRESH = 1.2
_FRESH_HALF_LIFE_DAYS = 2.0
_WATCHED_SEED = 1.0
_LIKED_SEED = 0.8
_SEED_DECAY = 0.9
_MORE_THAN_ONE = 0.25
# How much the channel counts.
_AFFINITY = 0.5
_SUBSCRIBED = 2.0
_LIKES_MAX = 3.0
_WATCH_MAX = 2.0
_FINISHED = 0.4
_FINISHED_MAX = 1.6
_DISMISSED = 0.8
_DISMISSED_MAX = 4.0


def channel_key(name: str | None) -> str | None:
    name = (name or "").strip()
    return db.fold(name) if name else None


@dataclass
class Signals:
    subscribed: set[str]
    likes: Counter
    watch_minutes: Counter
    finished: Counter
    dismissed: Counter
    # Never recommended: watched (finished or not), liked, dismissed.
    excluded: set[str]

    @classmethod
    def of(cls, *, subscriptions: list[dict], likes: list[dict], history: list[dict],
           dismissed: dict[str, str | None]) -> Signals:
        watch: Counter = Counter()
        finished: Counter = Counter()
        for h in history:
            key = channel_key(h["channel"])
            if key:
                watch[key] += (h["position_sec"] or 0) / 60
                finished[key] += int(bool(h["finished"]))
        return cls(
            subscribed={k for s in subscriptions if (k := channel_key(s["title"]))},
            likes=Counter(k for v in likes if (k := channel_key(v["channel"]))),
            watch_minutes=watch,
            finished=finished,
            dismissed=Counter(k for c in dismissed.values() if (k := channel_key(c))),
            excluded={h["video_id"] for h in history} | {v["video_id"] for v in likes} | set(dismissed),
        )

    def affinity(self, key: str | None) -> float:
        if key is None:
            return 0.0
        a = _SUBSCRIBED if key in self.subscribed else 0.0
        a += min(_LIKES_MAX, math.log2(1 + self.likes[key]))
        a += min(_WATCH_MAX, 0.5 * math.log2(1 + self.watch_minutes[key] / 5))
        a += min(_FINISHED_MAX, _FINISHED * self.finished[key])
        a -= min(_DISMISSED_MAX, _DISMISSED * self.dismissed[key])
        return a


def like_seeds(user_id: str, likes: list[dict], today: date) -> list[tuple[str, str | None]]:
    """The latest three likes, and two older ones that change once a day (so
    their related lists stay cached for the day)."""
    recent = likes[:_LIKE_SEEDS_RECENT]
    pool = likes[_LIKE_SEEDS_RECENT:_LIKE_POOL]
    picked = random.Random(f"{user_id}:{today.isoformat()}").sample(pool, min(_LIKE_SEEDS_DAILY, len(pool)))
    return [(v["video_id"], v["title"]) for v in recent + picked]


def seeds(watched: list[tuple[str, str | None]], liked: list[tuple[str, str | None]]) -> list[tuple[str, str | None, float]]:
    """Watched and liked seeds in turns, so a request's few calls to YouTube go
    to both; each with the weight of its list."""
    out: list[tuple[str, str | None, float]] = []
    seen: set[str] = set()
    for i in range(max(len(watched), len(liked))):
        for group, base in ((watched, _WATCHED_SEED), (liked, _LIKED_SEED)):
            if i < len(group) and group[i][0] not in seen:
                seen.add(group[i][0])
                out.append((group[i][0], group[i][1], base * _SEED_DECAY ** i))
    return out


@dataclass
class _Candidate:
    card: dict
    source: float
    fresh: float = 0.0
    hits: int = 1


def _age_days(published: str, now: datetime) -> float:
    try:
        dt = datetime.fromisoformat(published.replace("Z", "+00:00"))
    except ValueError:
        return float("inf")
    return max(0.0, (now - dt).total_seconds() / 86400)


def rank(
    uploads: list[dict[str, Any]],
    lists: list[tuple[float, list[dict]]],
    signals: Signals,
    limit: int,
    now: datetime | None = None,
) -> list[dict]:
    """`uploads`: cards with `published_at`; `lists`: (seed weight, related
    cards). Returns VideoCards, best first."""
    now = now or datetime.now(timezone.utc)
    found: dict[str, _Candidate] = {}

    def add(card: dict, source: float, fresh: float = 0.0) -> None:
        vid = card["video_id"]
        if vid in signals.excluded:
            return
        c = found.get(vid)
        if c is None:
            found[vid] = _Candidate(card, source, fresh)
        else:
            c.source, c.fresh, c.hits = max(c.source, source), max(c.fresh, fresh), c.hits + 1

    for u in uploads:
        card = {k: u[k] for k in ("video_id", "title", "channel", "duration_sec", "thumbnail")}
        add(card, _UPLOAD, _FRESH * 0.5 ** (_age_days(u["published_at"], now) / _FRESH_HALF_LIFE_DAYS))
    for weight, items in lists:
        for pos, card in enumerate(items):
            add(card, weight * max(0.3, 1 - pos / 25))

    def score(c: _Candidate) -> float:
        return (c.source + c.fresh + _MORE_THAN_ONE * (c.hits - 1)
                + _AFFINITY * signals.affinity(channel_key(c.card["channel"])))

    ordered = sorted(found.values(), key=score, reverse=True)
    top: list[_Candidate] = []
    rest: list[_Candidate] = []
    per: Counter = Counter()
    for c in ordered:
        key = channel_key(c.card["channel"])
        if len(top) < DIVERSE_TOP and (key is None or per[key] < PER_CHANNEL):
            top.append(c)
            if key:
                per[key] += 1
        else:
            rest.append(c)
    # Short of 24, what was held back stays out: it would land among the first.
    picked = top + rest if len(top) == DIVERSE_TOP else top
    return [c.card for c in picked[:limit]]


def demote_dismissed_channels(items: list[dict], dismissed: dict[str, str | None]) -> list[dict]:
    """Without a linked account: channels dismissed more than once go last."""
    repeated = {k for k, n in Counter(channel_key(c) for c in dismissed.values()).items() if k and n > 1}
    if not repeated:
        return items
    keep = [c for c in items if channel_key(c["channel"]) not in repeated]
    return keep + [c for c in items if channel_key(c["channel"]) in repeated]


# What each user was last shown, so "No me interesa" knows the video's channel.
_SERVED_USERS = 256
_served: OrderedDict[str, dict[str, str | None]] = OrderedDict()


def remember(user_id: str, items: list[dict]) -> None:
    _served[user_id] = {c["video_id"]: c["channel"] for c in items}
    _served.move_to_end(user_id)
    while len(_served) > _SERVED_USERS:
        _served.popitem(last=False)


def served_channel(user_id: str, video_id: str) -> str | None:
    return (_served.get(user_id) or {}).get(video_id)


def forget(user_id: str) -> None:
    _served.pop(user_id, None)
