"""Queue continuation ("what plays next") and single-seed radio.

Scores every plausible candidate against the whole recent session rather than
only the current track:

    score = local similarity to the session (recency-weighted)
          + upstream radio relatedness, with consensus across seeds
          + taste (track and artist affinity)
          - resemblance to what was skipped this session
          - fatigue (heard in the last hours) and recent skips
          + reach (leads back to the listener's own picks), by coldness
          - foreign (nothing of theirs leads to it)

then picks greedily with a diversity penalty (no artist back-to-back, capped
artist share, redundancy against already-picked tracks) and reserves a slice
for tracks the listener has never played, so the queue explores instead of
looping the same favourites.

A listener with little history of their own (`Taste.cold` near 1) would
otherwise get the graph's idea of a track, which is whoever listens the most:
their own picks and artists lead instead, and when the client takes previews,
what is left of someone else's catalog gives way to YouTube Music's radio of
the session.
"""
from __future__ import annotations

import hashlib
import math
from dataclasses import dataclass, field

from src.engine import graph as graph_mod
from src.engine import reach as reach_mod
from src.engine import related as related_mod
from src.engine import taste as taste_mod
from src.engine.model import Snapshot, snapshot


# Tuned by offline replay (docs/engine.md): coordinate search on a validation
# window, with the diversity terms chosen under an artist-diversity floor of
# 0.55 so accuracy isn't bought with single-artist runs.
@dataclass(frozen=True)
class Params:
    recency_decay: float = 0.4
    max_context: int = 8
    radio_seeds: int = 1
    w_local: float = 1.5
    w_radio: float = 0.5
    w_taste: float = 0.1
    w_skip_sim: float = 0.5
    w_fatigue: float = 0.2
    w_recent_skip: float = 0.8
    w_jitter: float = 0.04
    diversity_artist: float = 0.25
    diversity_redundancy: float = 0.3
    artist_share: float = 0.45
    explore_every: int = 4
    # Own picks over the shared graph, scaled by Taste.cold; `foreign_min` is
    # the share of the foreign penalty a long history still gets. Set by
    # replay on real history (docs/engine.md): past 0.2–0.3 w_reach only
    # narrows a new listener's queue to fewer artists, and any foreign_min
    # cost the heavy listener hits on songs nobody owns.
    w_reach: float = 0.2
    w_foreign: float = 0.6
    foreign_min: float = 0.0
    cold_artists: int = 12      # their nearest artists' tracks join the candidates
    cold_seeds: int = 3         # more positives whose cached upstream radio counts
    session_reach: bool = True  # the session's songs and artists count as theirs
    preview_share: float = 0.3  # of a cold listener's queue, previews when asked for
    fill_from: float = 0.25     # coldness from which previews replace foreign picks
    # A song the graph knows nothing of (a preview, or one with no neighbours
    # at all): its own radio stands for its neighbours, at this much a rank-1
    # item, and the queue takes previews of it by its share of the session,
    # for anyone.
    unseen_radio: float = 0.5
    unseen_share: float = 0.8
    unseen_proxies: int = 5


DEFAULT = Params()


@dataclass
class Pick:
    video_id: str
    score: float
    reason: str          # similar | radio | favorite | discovery
    seed: str | None = None


@dataclass
class Result:
    picks: list[Pick]
    external: list[dict] = field(default_factory=list)


def _unit(*parts) -> float:
    h = hashlib.blake2b(":".join(map(str, parts)).encode(), digest_size=8)
    return int.from_bytes(h.digest(), "big") / 2**64


def _radio_rel(snap: Snapshot, lists: dict[str, list[dict]]):
    """seed → {catalog vid: relatedness}, plus unmatched upstream items with
    their best relatedness, its sum over the seeds and how many seeds proposed
    them."""
    rel: dict[str, dict[str, float]] = {}
    ext: dict[str, dict] = {}
    for seed, items in lists.items():
        m: dict[str, float] = {}
        for rank, it in enumerate(items):
            r = 1.0 / (1.0 + rank / 10.0)
            vid = related_mod.match_catalog(snap, it)
            if vid is not None:
                if r > m.get(vid, 0.0):
                    m[vid] = r
                continue
            if "UGC" in (it.get("video_type") or ""):
                continue
            e = ext.get(it["video_id"])
            if e is None:
                ext[it["video_id"]] = {"item": it, "rel": r, "votes": 1, "sum": r}
            else:
                e["rel"] = max(e["rel"], r)
                e["votes"] += 1
                e["sum"] += r
        rel[seed] = m
    return rel, ext


def continue_queue(
    user_id: str,
    context: list[tuple[str, bool]],
    *,
    exclude: set[str] | frozenset[str] = frozenset(),
    count: int = 15,
    external: int = 0,
    previews: int = 0,
    nonce: int = 0,
    params: Params = DEFAULT,
    snap: Snapshot | None = None,
    taste: taste_mod.Taste | None = None,
    radio_lists: dict[str, list[dict]] | None = None,
    graph_weights: graph_mod.Weights = graph_mod.DEFAULT,
) -> Result:
    """`context` is the session so far as (video_id, skipped), oldest first.
    `previews`: up to this many YouTube Music songs (in `external`) where a
    cold listener's own catalog runs thin; picks they replace are left out."""
    snap = snap or snapshot()
    g = graph_mod.graph(snap, graph_weights)
    t = taste or taste_mod.taste(snap, user_id)
    p = params
    rc = reach_mod.reach(snap, g, t)
    cold = t.cold

    positives: list[tuple[str, float]] = []
    skipped: list[str] = []
    seen_ctx: set[str] = set()
    w = 1.0
    for vid, was_skipped in reversed(context):
        seen_ctx.add(vid)
        if was_skipped:
            skipped.append(vid)
            continue
        if len(positives) < p.max_context and vid not in {v for v, _ in positives}:
            positives.append((vid, w))
            w *= p.recency_decay
    wsum = sum(x for _, x in positives) or 1.0

    unseen = {v for v, _ in positives if v not in snap.tracks or not g.neighbors(v)}
    seeds = [v for v, _ in positives[: p.radio_seeds]]
    # Cached radio only for these: they must not add a wait to the request.
    extra = [v for v, _ in positives[len(seeds): len(seeds) + round(p.cold_seeds * cold)]]
    extra += [v for v, _ in positives[len(seeds):] if v in unseen and v not in extra]
    if radio_lists is None:
        radio_lists = related_mod.related_many(seeds) if seeds else {}
        for v in extra:
            hit = related_mod.peek(v)
            if hit is None:
                related_mod.prime([v])
            else:
                radio_lists[v] = hit
    seeds += extra
    rel, ext = _radio_rel(snap, {s: radio_lists.get(s, []) for s in seeds})
    if p.session_reach and positives:
        rc = rc.with_session(snap, g, [v for v, _ in positives], rel)

    banned = set(exclude) | seen_ctx
    cands: set[str] = set()
    for vid, _ in positives[:5]:
        cands |= g.neighbors(vid)
    # An unseen song is like the catalog songs its radio leads to first, and
    # like what is like them.
    proxies = {v: sorted(rel.get(v, {}).items(), key=lambda kv: kv[1], reverse=True)[: p.unseen_proxies]
               for v in unseen}
    for v in list(unseen)[:5]:
        for m, _r in proxies[v]:
            cands |= g.neighbors(m)
    for m in rel.values():
        cands.update(m)
    favourites = sorted(t.track, key=t.track.get, reverse=True)[:40]
    cands.update(favourites)
    for a in rc.top_artists(round(p.cold_artists * cold)):
        cands.update(snap.by_artist.get(a, ())[:10])
    cands = {c for c in cands if c in snap.tracks and c not in banned}
    if len(cands) < count * 3:
        # A niche seed with no neighbours must not end the queue.
        backfill = sorted(
            (v for v in snap.tracks if v not in banned),
            key=lambda v: (t.artist_score(snap.tracks[v].members), len(snap.tracks[v].owners), v),
            reverse=True,
        )
        cands.update(backfill[: count * 6])

    scored: list[tuple[float, str, str, str | None]] = []
    for c in cands:
        tr = snap.tracks[c]
        local = 0.0
        best_seed, best_contrib = None, 0.0
        for vid, wi in positives:
            s = g.sim(vid, c)
            if vid in unseen:
                s = max(s, p.unseen_radio * rel.get(vid, {}).get(c, 0.0),
                        max((r * g.sim(m, c) for m, r in proxies[vid]), default=0.0))
            s *= wi
            local += s
            if s > best_contrib:
                best_seed, best_contrib = vid, s
        local /= wsum
        radio = 0.0
        if seeds:
            radio = sum(rel.get(s, {}).get(c, 0.0) * wi for s, wi in positives[: len(seeds)]) / wsum
        neg = max((g.sim(s, c) for s in skipped[:5]), default=0.0)
        taste_s = 0.5 * t.track_score(c) + 0.5 * t.artist_score(tr.members)
        score = (
            p.w_local * local + p.w_radio * radio + p.w_taste * taste_s
            - p.w_skip_sim * neg - p.w_fatigue * t.fatigue(c)
            - p.w_recent_skip * t.skipped_recently.get(c, 0.0)
            + p.w_jitter * _unit(nonce, user_id, c)
            + p.w_reach * cold * rc.of(tr)
            - p.w_foreign * max(p.foreign_min, cold) * rc.foreign(tr)
        )
        if radio > local and radio > 0:
            reason = "radio"
        elif local > 0.05:
            reason = "similar"
        elif t.is_new(c):
            reason = "discovery"
        else:
            reason = "favorite"
        scored.append((score, c, reason, best_seed))
    scored.sort(reverse=True)

    picks = _diverse_pick(snap, g, t, scored, count, p)

    externals: list[dict] = []
    if (external > 0 or previews > 0) and ext:
        def up_score(e):
            keys = tuple(_keys(e["item"].get("artist")))
            return (e["rel"] * (1 + 0.5 * (e["votes"] - 1))
                    + 0.3 * t.artist_score(keys) + 0.3 * cold * rc.of_artists(keys)
                    + p.w_jitter * _unit(nonce, e["item"]["video_id"]))

        ranked = sorted(ext.values(), key=up_score, reverse=True)
        externals = _dedup_external(snap, [e["item"] for e in ranked], banned)
        fill = 0
        away = sum(wi for v, wi in positives if v in unseen) / wsum
        share = max(p.preview_share * cold, p.unseen_share * away)
        if previews > 0 and (cold >= p.fill_from or away >= p.fill_from):
            picks, fill = _make_room(snap, rc, picks, count, min(previews, len(externals)), share)
        externals = externals[: max(external, fill)]
    return Result(picks=picks, external=externals)


def _make_room(snap, rc, picks: list[Pick], count: int, available: int,
               share: float) -> tuple[list[Pick], int]:
    """Previews take the place of picks nothing of the listener's leads to,
    then of the weakest ones, up to `share` of the queue, and of whatever the
    catalog could not fill."""
    if available <= 0:
        return picks, 0
    foreign = [pk for pk in picks if rc.of(snap.tracks[pk.video_id]) < reach_mod.FLOOR]
    missing = max(0, count - len(picks))
    want = min(available, max(round(count * share), len(foreign)) + missing)
    drop = want - missing
    if drop <= 0:
        return picks, want
    order = [pk for pk in reversed(picks) if pk in foreign] + [pk for pk in reversed(picks) if pk not in foreign]
    gone = {pk.video_id for pk in order[:drop]}
    return [pk for pk in picks if pk.video_id not in gone], want


def _keys(credit):
    from src.engine import text
    return text.artist_keys(credit)


def _dedup_external(snap: Snapshot, items: list[dict], banned: set[str]) -> list[dict]:
    from src.engine import text

    out: list[dict] = []
    kept: list[frozenset] = []
    for it in items:
        vid = it.get("video_id")
        if not vid or vid in banned:
            continue
        dur = it.get("duration_sec")
        if dur is not None and not (45 <= dur <= 1800):
            continue
        fp = text.fingerprint(it.get("title"), it.get("artist"))
        if any(text.same_recording(fp, k) for k in kept):
            continue
        kept.append(fp)
        out.append({k: it.get(k) for k in ("video_id", "title", "artist", "thumbnail_url", "duration_sec", "source_url")})
    return out


def _diverse_pick(snap, g, t, scored, count, p: Params) -> list[Pick]:
    if not scored:
        return []
    cap = max(1, math.ceil(count * p.artist_share))
    pool = scored[: max(count * 8, 60)]
    top = pool[0][0]
    picks: list[Pick] = []
    per_artist: dict[str, int] = {}
    used: set[str] = set()
    # sims[c][i] = sim(c, picks[i]), filled once per pick: recomputing the
    # window for every candidate on every slot made this O(pool * count^2).
    sims: dict[str, list[float]] = {c: [] for _, c, _, _ in pool}

    def best(only_new: bool):
        found = None
        recent = {snap.tracks[x.video_id].primary for x in picks[-2:]}
        for score, c, reason, seed in pool:
            if c in used or (only_new and not t.is_new(c)):
                continue
            tr = snap.tracks[c]
            if per_artist.get(tr.primary, 0) >= cap:
                continue
            adj = score
            if tr.primary in recent:
                adj -= p.diversity_artist
            if picks:
                adj -= p.diversity_redundancy * max(sims[c][-5:])
            if found is None or adj > found[0]:
                found = (adj, score, c, reason, seed)
        return found

    while len(picks) < count:
        choice = None
        if p.explore_every and (len(picks) + 1) % p.explore_every == 0:
            choice = best(only_new=True)
            if choice is not None and choice[1] < 0.35 * top:
                choice = None
            elif choice is not None:
                choice = (*choice[:3], "discovery", choice[4])
        if choice is None:
            choice = best(only_new=False)
        if choice is None:
            break
        _adj, score, c, reason, seed = choice
        used.add(c)
        tr = snap.tracks[c]
        per_artist[tr.primary] = per_artist.get(tr.primary, 0) + 1
        picks.append(Pick(c, round(score, 4), reason, seed))
        for _, other, _, _ in pool:
            if other not in used:
                sims[other].append(g.sim(c, other))
    return picks
