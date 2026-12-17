"""Promotion surfaces: "for you" suggestions, daily mixes and "more like this".

All of them reuse the queue engine's ingredients (snapshot, similarity graph,
taste, persisted upstream radio) so the home page, the radio card and autoplay
agree on what the listener likes.
"""
from __future__ import annotations

import copy
import hashlib
import math
import threading
from dataclasses import dataclass
from datetime import UTC, datetime

from src.engine import graph as graph_mod
from src.engine import queue as queue_mod
from src.engine import reach as reach_mod
from src.engine import related as related_mod
from src.engine import taste as taste_mod
from src.engine import text
from src.engine.model import Snapshot, snapshot


def _unit(*parts) -> float:
    h = hashlib.blake2b(":".join(map(str, parts)).encode(), digest_size=8)
    return int.from_bytes(h.digest(), "big") / 2**64


def _day() -> int:
    return int(datetime.now(UTC).strftime("%Y%m%d"))


def taste_seeds(snap: Snapshot, t: taste_mod.Taste, *, count: int, nonce: int,
                artist_cap: int = 2) -> list[str]:
    """Weighted draw (Efraimidis-Spirakis) over what the listener likes, so a
    refresh re-rolls the seeds but favourites stay the likeliest."""
    pool = [(v, s) for v, s in t.track.items() if s > 0 and v in snap.tracks]
    if not pool:
        pool = [(v, 0.1) for v in sorted(snap.tracks, key=lambda v: snap.tracks[v].downloaded_at, reverse=True)[:200]]
    day = _day()
    keyed = sorted(
        ((_unit(day, nonce, v) ** (1.0 / max(1e-6, math.tanh(s) + 0.05)), v) for v, s in pool),
        reverse=True,
    )
    out: list[str] = []
    per: dict[str, int] = {}
    for _k, v in keyed:
        p = snap.tracks[v].primary
        if per.get(p, 0) >= artist_cap:
            continue
        out.append(v)
        per[p] = per.get(p, 0) + 1
        if len(out) >= count:
            break
    return out


def suggestions(user_id: str, *, limit: int = 18, nonce: int = 0,
                exclude: set[str] | None = None, snap: Snapshot | None = None,
                taste: taste_mod.Taste | None = None) -> list[dict]:
    """Songs NOT on the server yet, ranked by how many of the listener's seeds
    point at them (consensus), their rank in each radio, and artist affinity,
    with a slice reserved for artists the listener has never heard."""
    snap = snap or snapshot()
    t = taste or taste_mod.taste(snap, user_id)
    seeds = taste_seeds(snap, t, count=8, nonce=nonce)
    if not seeds:
        return []
    lists = related_mod.related_many(seeds, timeout=6.0)
    seed_w = {s: 0.5 + 0.5 * math.tanh(t.track.get(s, 0.0)) for s in seeds}
    agg: dict[str, dict] = {}
    for s in seeds:
        for rank, it in enumerate(lists.get(s, [])):
            if "UGC" in (it.get("video_type") or ""):
                continue
            if related_mod.match_catalog(snap, it) is not None:
                continue
            r = seed_w[s] / (1.0 + rank / 8.0)
            e = agg.setdefault(it["video_id"], {"item": it, "score": 0.0, "votes": 0})
            e["score"] += r
            e["votes"] += 1
    exclude = exclude or set()
    ranked = []
    for vid, e in agg.items():
        keys = tuple(text.artist_keys(e["item"].get("artist")))
        aff = t.artist_score(keys)
        known = aff > 0
        score = e["score"] + 0.4 * max(0.0, aff) + 0.03 * _unit(nonce, vid)
        ranked.append((score, known, vid, e["item"]))
    ranked.sort(key=lambda x: x[0], reverse=True)

    fresh = [r for r in ranked if r[2] not in exclude]
    stale = [r for r in ranked if r[2] in exclude]
    picked: list[dict] = []
    kept: list[frozenset] = []
    per: dict[str, int] = {}
    new_quota = max(1, round(limit * 0.3))
    new_taken = 0

    def take(rows, *, only_new: bool):
        nonlocal new_taken
        for _score, known, _vid, it in rows:
            if len(picked) >= limit or (only_new and new_taken >= new_quota):
                return
            if only_new and known:
                continue
            dur = it.get("duration_sec")
            if dur is not None and not (45 <= dur <= 1800):
                continue
            fp = text.fingerprint(it.get("title"), it.get("artist"))
            if any(text.same_recording(fp, k) for k in kept):
                continue
            prim = (text.artist_keys(it.get("artist")) or [""])[0]
            if per.get(prim, 0) >= 2:
                continue
            kept.append(fp)
            per[prim] = per.get(prim, 0) + 1
            if not known:
                new_taken += 1
            picked.append({k: it.get(k) for k in ("video_id", "title", "artist", "thumbnail_url", "duration_sec", "source_url")})

    take(fresh, only_new=True)
    take(fresh, only_new=False)
    take(stale, only_new=False)
    return _interleave_known(picked, t)


def _interleave_known(items: list[dict], t: taste_mod.Taste) -> list[dict]:
    """Spread never-heard artists through the list instead of bunching them."""
    known = [i for i in items if t.artist_score(tuple(text.artist_keys(i.get("artist")))) > 0]
    new = [i for i in items if i not in known]
    out: list[dict] = []
    while known or new:
        for _ in range(2):
            if known:
                out.append(known.pop(0))
        if new:
            out.append(new.pop(0))
    return out


def radio(user_id: str, video_id: str, *, external_limit: int = 18, nonce: int = 0,
          count: int = 30) -> dict:
    """"More like this": the queue engine seeded on a single track."""
    snap = snapshot()
    res = queue_mod.continue_queue(
        user_id, [(video_id, False)], count=count, external=external_limit, nonce=nonce, snap=snap,
    )
    return {
        "db": [snap.tracks[p.video_id].row(user_id) | {"reason": p.reason} for p in res.picks],
        "external": res.external,
    }


# Every song in a playlist counts the same (no recency), and more of them seed
# the upstream radio than a listening session does.
PLAYLIST = queue_mod.Params(recency_decay=1.0, max_context=24, radio_seeds=5, w_taste=0.05)


def for_playlist(user_id: str, video_ids: list[str], *, limit: int = 10, nonce: int = 0,
                 exclude: set[str] | frozenset[str] = frozenset(), skipped: list[str] | None = None,
                 snap: Snapshot | None = None) -> list[dict]:
    """Songs like the ones in a playlist and not in it, for adding to it: catalog
    tracks (added at once) interleaved with YouTube Music ones (downloaded when
    added). Each item says which with `source`. A refresh seeds from other songs
    of the playlist. `exclude`: songs already offered (a queue going through
    them); `skipped`: ones the listener passed on, whose likes count against."""
    snap = snap or snapshot()
    members = [v for v in dict.fromkeys(video_ids) if v in snap.tracks]
    if not members:
        return []
    order = sorted(members, key=lambda v: _unit(nonce, user_id, "playlist", v))
    context = [(v, False) for v in order[: PLAYLIST.max_context]]
    context += [(v, True) for v in dict.fromkeys(skipped or ())]
    res = queue_mod.continue_queue(
        user_id, context, exclude=set(video_ids) | set(exclude), count=limit, external=limit,
        nonce=nonce, params=PLAYLIST, snap=snap,
    )
    have = [snap.tracks[v].fp for v in members]

    def fresh(fp) -> bool:
        return not any(text.same_recording(fp, k) for k in have)

    db = [
        snap.tracks[p.video_id].row(user_id) | {"reason": p.reason, "source": "catalog"}
        for p in res.picks
        if fresh(snap.tracks[p.video_id].fp)
    ]
    ext = [
        it | {"source": "external"}
        for it in res.external
        if fresh(text.fingerprint(it.get("title"), it.get("artist")))
    ]
    out: list[dict] = []
    while (db or ext) and len(out) < limit:
        if db:
            out.append(db.pop(0))
        if ext and len(out) < limit:
            out.append(ext.pop(0))
    return out


# ── Daily mixes ───────────────────────────────────────────────────────────────

_ACCENTS = ("hot", "cool", "violet")
_lineup_cache: dict[tuple, tuple[int, dict]] = {}
_lineup_lock = threading.Lock()


def _sequence(snap: Snapshot, g, vids: list[str], start_scores: dict[str, float], seed: int) -> list[str]:
    """Order a mix so consecutive tracks flow: open with the strongest track,
    then repeatedly take the most similar remaining one, never the same lead
    artist twice in a row when avoidable."""
    if len(vids) <= 2:
        return vids
    left = set(vids)
    cur = max(left, key=lambda v: (start_scores.get(v, 0.0), _unit(seed, v)))
    out = [cur]
    left.discard(cur)
    while left:
        def key(v, prev=cur, prev_artist=snap.tracks[cur].primary):
            same = snap.tracks[v].primary == prev_artist
            return g.sim(prev, v) + 0.25 * start_scores.get(v, 0.0) + 0.1 * _unit(seed, prev, v) - (0.5 if same else 0.0)

        cur = max(left, key=key)
        out.append(cur)
        left.discard(cur)
    return out


def _communities(snap: Snapshot, g, t: taste_mod.Taste, seed: int, k: int) -> list[list[str]]:
    """Up to `k` artist groups of the listener's taste. Anchors are favourite
    artists that are NOT close to an already chosen anchor (so each mix is a
    different corner of the taste), then every liked artist joins the anchor
    it is most related to. Label propagation collapsed a densely connected
    taste into one giant group; anchoring keeps the groups apart by design."""
    liked = sorted((a for a, s in t.artist.items() if s > 0), key=lambda a: -t.artist[a])
    if not liked:
        return []
    def rel(a: str, b: str) -> float:
        credit = 0.5 if b in g.credited.get(a, ()) else 0.0
        return min(1.0, 2 * g.artist_colisten.get(a, {}).get(b, 0.0)) + credit

    head = liked[: max(k * 6, 30)]
    rot = int(_unit(seed, "rot") * min(len(head), k * 2))
    head = head[rot:] + head[:rot]
    anchors: list[str] = []
    for a in head:
        if all(rel(a, x) < 0.35 for x in anchors):
            anchors.append(a)
        if len(anchors) >= k:
            break
    groups: dict[str, list[str]] = {a: [a] for a in anchors}
    for a in liked:
        if a in groups:
            continue
        best, score = None, 0.15
        for x in anchors:
            r = rel(a, x)
            if r > score:
                best, score = x, r
        if best is not None:
            groups[best].append(a)
    return [groups[a] for a in anchors]


def _label(snap: Snapshot, members: list[str], t: taste_mod.Taste) -> str:
    display: dict[str, str] = {}
    for tr in snap.tracks.values():
        for name in text.artist_members(tr.artist):
            display.setdefault(text.fold(name), name)
    top = sorted(members, key=lambda a: t.artist.get(a, 0.0), reverse=True)[:3]
    names = [display.get(a, a) for a in top]
    extra = len(members) - len(names)
    return " · ".join(names) + (f" +{extra}" if extra > 0 else "")


@dataclass(frozen=True)
class MixParams:
    """Cold start in the mixes, scaled by Taste.cold. All zeros gives the
    mixes as they were before the engine went per-user."""
    w_reach: float = 0.4
    w_foreign: float = 0.6
    foreign_min: float = 0.0
    w_upstream: float = 0.3     # catalog tracks the core's upstream radio proposes
    fill_from: float = 0.25     # coldness from which foreign picks give way to previews
    preview_share: float = 0.3  # of a cold listener's mix, previews even when the catalog has enough
    fill_share: float = 0.5     # of a mix, at most this much previews
    fill_seeds: int = 3         # core songs per mix whose upstream radio is read


MIXES = MixParams()
LEGACY_MIXES = MixParams(0.0, 0.0, 0.0, 0.0, 1.1, 0.0, 0.0, 0)


def _fill(snap: Snapshot, rc: reach_mod.Reach, lists: list[list[dict]], room: int,
          taken: set[str], kept: list[frozenset]) -> list[dict]:
    """Up to `room` songs not on the server from these upstream radios, by
    consensus and rank, the listener's nearer artists first, few per artist."""
    if room <= 0:
        return []
    agg: dict[str, list] = {}
    for items in lists:
        for rank, it in enumerate(items):
            vid = it.get("video_id")
            if not vid or vid in taken or "UGC" in (it.get("video_type") or ""):
                continue
            if related_mod.match_catalog(snap, it) is not None:
                continue
            e = agg.setdefault(vid, [0.0, it])
            e[0] += 1.0 / (1.0 + rank / 10.0)
    ranked = sorted(
        agg.values(),
        key=lambda e: e[0] + 0.3 * rc.of_artists(text.artist_keys(e[1].get("artist"))),
        reverse=True,
    )
    out: list[dict] = []
    per: dict[str, int] = {}
    for _score, it in ranked:
        dur = it.get("duration_sec")
        if dur is not None and not (45 <= dur <= 1800):
            continue
        fp = text.fingerprint(it.get("title"), it.get("artist"))
        if any(text.same_recording(fp, k) for k in kept):
            continue
        prim = (text.artist_keys(it.get("artist")) or [""])[0]
        if per.get(prim, 0) >= 3:
            continue
        per[prim] = per.get(prim, 0) + 1
        kept.append(fp)
        taken.add(it["video_id"])
        out.append({k: it.get(k) for k in ("video_id", "title", "artist", "thumbnail_url", "duration_sec", "source_url")})
        if len(out) >= room:
            break
    return out


def _build_mixes(user_id: str, count: int, size: int, seed: int, *, snap: Snapshot | None = None,
                 mp: MixParams = MIXES, graph_weights: graph_mod.Weights = graph_mod.DEFAULT,
                 taste: taste_mod.Taste | None = None) -> dict:
    snap = snap or snapshot()
    g = graph_mod.graph(snap, graph_weights)
    t = taste or taste_mod.taste(snap, user_id)
    rc = reach_mod.reach(snap, g, t)
    cold = t.cold
    filling = mp.fill_share > 0 and cold >= mp.fill_from
    personalized = bool(t.plays)
    used: set[str] = set()
    used_ext: set[str] = set()
    mixes: list[dict] = []

    def emit(kind: str, title: str, subtitle: str, vids: list[str], external: list[dict] | None = None):
        external = external or []
        if len(vids) + len(external) < 4:
            return
        used.update(vids)
        used_ext.update(e["video_id"] for e in external)
        tracks = [snap.tracks[v].row(user_id) for v in vids]
        covers: list[str] = []
        for it in tracks + external:
            u = it.get("thumbnail_url")
            if u and u not in covers:
                covers.append(u)
            if len(covers) >= 4:
                break
        mixes.append({
            "id": f"mix-{seed}-{len(mixes)}",
            "kind": kind, "title": title, "subtitle": subtitle,
            "accent": _ACCENTS[len(mixes) % 3],
            "tracks": tracks, "external": external, "cover_urls": covers,
        })

    def pick(cands: list[tuple[float, str]], n: int, cap_share: float = 0.34) -> list[str]:
        cap = max(2, math.ceil(n * cap_share))
        per: dict[str, int] = {}
        out: list[str] = []
        for _s, v in sorted(cands, reverse=True):
            if v in used or v in out:
                continue
            p = snap.tracks[v].primary
            if per.get(p, 0) >= cap:
                continue
            per[p] = per.get(p, 0) + 1
            out.append(v)
            if len(out) >= n:
                break
        return out

    def relevance(v: str, core: list[str]) -> float:
        return sum(g.sim(c, v) for c in core) / max(1, len(core))

    plan: list[tuple[str, object]] = []
    if personalized and len([1 for v in t.plays if v in snap.tracks]) >= 10:
        plan.append(("on_repeat", None))
    comms = _communities(snap, g, t, seed, count) if personalized else []
    cores: list[list[str]] = []
    for c in comms[: max(0, count)]:
        members = set(c)
        cores.append([v for v, s in sorted(t.track.items(), key=lambda kv: kv[1], reverse=True)
                      if v in snap.tracks and snap.tracks[v].primary in members][:12])
        plan.append(("cluster", (c, len(cores) - 1)))
    up_lists: dict[str, list[dict]] = {}
    if filling and mp.fill_seeds > 0:
        # One ask for every mix, and only a few seeds the cache lacks wait on
        # the network: the lineup is cached for the day anyway.
        up_seeds = [v for core in cores for v in core[: mp.fill_seeds]]
        if up_seeds:
            up_lists = related_mod.related_many(up_seeds, timeout=4.0, fetch_max=6)
    plan.insert(min(2, len(plan)), ("discovery", None))
    plan.insert(min(4, len(plan)), ("deep_cuts", None))
    plan.insert(min(5, len(plan)), ("rediscover", None))

    day_seed = seed
    for kind, payload in plan:
        if len(mixes) >= count:
            break
        if kind == "on_repeat":
            recent = [(t.track[v] * (1.0 - 0.5 * t.fatigue(v)), v) for v in t.plays if v in snap.tracks]
            vids = pick(recent, min(size, 30), cap_share=0.5)
            emit("on_repeat", "On Repeat", "your heavy rotation",
                 _sequence(snap, g, vids, {v: s for s, v in recent}, day_seed))
        elif kind == "cluster":
            group, ci = payload  # type: ignore[misc]
            members = set(group)
            core = cores[ci]
            if not core:
                continue
            cands: set[str] = set(core)
            for v in core:
                cands |= g.neighbors(v)
            up: dict[str, float] = {}
            lists = [up_lists.get(v, []) for v in core[: mp.fill_seeds]] if filling else []
            for items in lists:
                for rank, it in enumerate(items):
                    vid = related_mod.match_catalog(snap, it)
                    if vid is not None:
                        up[vid] = max(up.get(vid, 0.0), 1.0 / (1.0 + rank / 10.0))
            cands |= up.keys()
            lead = max(mp.foreign_min, cold)
            scored = [
                (0.6 * relevance(v, core) + 0.3 * t.track_score(v)
                 + 0.15 * (snap.tracks[v].primary in members) + 0.08 * _unit(day_seed, v)
                 - 0.3 * t.fatigue(v)
                 + mp.w_reach * cold * rc.of(snap.tracks[v]) + mp.w_upstream * cold * up.get(v, 0.0)
                 - mp.w_foreign * lead * rc.foreign(snap.tracks[v]), v)
                for v in cands if v in snap.tracks
            ]
            external: list[dict] = []
            if filling:
                # Someone else's tracks nothing of theirs leads to give way to
                # songs YouTube Music's radio of their own picks proposes.
                # A share of it is theirs to discover outside the catalog, which
                # is someone else's selection even within their genres.
                # With upstream down there is nothing to make room for.
                up_ok = any(lists)
                room = round(size * min(mp.fill_share, mp.preview_share * cold)) if up_ok else 0
                vids = pick([x for x in scored if rc.of(snap.tracks[x[1]]) >= reach_mod.FLOOR], size - room)
                room = min(size - len(vids), round(size * mp.fill_share)) if up_ok else 0
                external = _fill(snap, rc, lists, room, set(used_ext), [snap.tracks[v].fp for v in vids])
            else:
                vids = pick(scored, size)
            mix_n = sum(1 for m in mixes if m["kind"] == "cluster") + 1
            emit("cluster", f"Daily Mix {mix_n}", _label(snap, list(members), t),
                 _sequence(snap, g, vids, {v: s for s, v in scored}, day_seed), external)
        elif kind == "deep_cuts":
            core = [v for v, _ in sorted(t.track.items(), key=lambda kv: kv[1], reverse=True)[:40] if v in snap.tracks]
            never = [v for v in t.owned if t.is_new(v)]
            scored = [(relevance(v, core) + 0.1 * _unit(day_seed, "deep", v), v) for v in never]
            vids = pick(scored, min(size, 30))
            emit("deep_cuts", "Deep Cuts", "saved, never played — picked for your taste",
                 _sequence(snap, g, vids, {v: s for s, v in scored}, day_seed))
        elif kind == "rediscover":
            month = 30 * 86400
            old = [
                (t.track[v] + 0.1 * _unit(day_seed, "re", v), v)
                for v, ts in t.last_played.items()
                if v in snap.tracks and t.now - ts > 2 * month and t.plays.get(v, 0) >= 3
            ]
            vids = pick(old, min(size, 30))
            emit("rediscover", "Rediscover", "favourites you haven't played in a while",
                 _sequence(snap, g, vids, {v: s for s, v in old}, day_seed))
        elif kind == "discovery":
            ext = suggestions(user_id, limit=min(size, 25), nonce=seed % 1000, exclude=set(used_ext), snap=snap, taste=t)
            lead = [v for v, _ in sorted(t.track.items(), key=lambda kv: kv[1], reverse=True)
                    if v in snap.tracks and v not in used][:3]
            emit("discovery", "Fresh Finds", "new to you", lead, ext)
    return {"mixes": mixes, "personalized": personalized}


def daily_mixes(user_id: str, *, count: int = 6, size: int = 40, nonce: int = 0) -> dict:
    count = max(1, min(count, 8))
    size = max(5, min(size, 60))
    nonce = max(0, int(nonce))
    day = _day()
    key = (user_id, count, size, nonce)
    with _lineup_lock:
        hit = _lineup_cache.get(key)
    if hit is not None and hit[0] == day:
        return _reconcile(hit[1], user_id)
    seed = day if nonce == 0 else int.from_bytes(hashlib.blake2b(f"{day}:{nonce}".encode(), digest_size=6).digest(), "big")
    result = _build_mixes(user_id, count, size, seed)
    with _lineup_lock:
        for k in [k for k, v in _lineup_cache.items() if v[0] != day]:
            _lineup_cache.pop(k, None)
        _lineup_cache[key] = (day, result)
        mine = sorted((k for k in _lineup_cache if k[:3] == key[:3]), key=lambda k: k[3])
        for k in mine[:-12]:
            _lineup_cache.pop(k, None)
    return _reconcile(result, user_id)


def _reconcile(result: dict, user_id: str) -> dict:
    """The lineup is cached for the day: drop tracks deleted since, and turn
    externals that got downloaded meanwhile into playable tracks."""
    snap = snapshot()
    out = copy.deepcopy(result)
    for m in out["mixes"]:
        m["tracks"] = [snap.tracks[t["video_id"]].row(user_id) for t in m["tracks"] if t["video_id"] in snap.tracks]
        have = {t["video_id"] for t in m["tracks"]}
        keep = []
        for e in m["external"]:
            vid = related_mod.match_catalog(snap, e)
            if vid is None:
                keep.append(e)
            elif vid not in have:
                m["tracks"].append(snap.tracks[vid].row(user_id))
                have.add(vid)
        m["external"] = keep
    out["mixes"] = [m for m in out["mixes"] if m["tracks"] or m["external"]]
    return out
