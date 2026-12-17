"""Offline checks of the recommendation engine. Nothing here writes anywhere or
goes to the network.

    cd backend
    .venv/bin/python scripts/engine_eval.py synth
    .venv/bin/python scripts/engine_eval.py replay --db /path/to/copy.db [--cut 2026-11-20] [--previews 15]
    .venv/bin/python scripts/engine_eval.py whose --db /path/to/copy.db --user esthersita [--vs rafa] [--before]

`synth` runs the synthetic heavy + light listener world (tests/engine_synth.py)
before and after the per-user changes. `replay` is the evaluation in
docs/engine.md: the graph learns from plays before the cut, then every later
session asks for the next 20 at each step and checks whether the song that
really came next is there. `whose` prints, for one listener, where each
surface's picks come from: their own library, someone else's, or YouTube Music.

A database is opened read-only (`mode=ro`); make the copy with
`sqlite3 queue.db ".backup copy.db"`. Upstream radio comes only from the
copy's `related_cache`.
"""
from __future__ import annotations

import argparse
import os
import sqlite3
import sys
import tempfile
from collections import Counter
from datetime import UTC, datetime

os.environ.setdefault("YTDL_DATA_DIR", tempfile.mkdtemp(prefix="engine_eval_"))
_HERE = os.path.dirname(os.path.abspath(__file__))
sys.path[:0] = [os.path.dirname(_HERE), os.path.join(os.path.dirname(_HERE), "tests")]

from src import config, db  # noqa: E402
from src.engine import graph, model, queue, reach, recommend, related, taste  # noqa: E402

LEGACY_QUEUE = queue.Params(w_reach=0.0, w_foreign=0.0, foreign_min=0.0, cold_artists=0, cold_seeds=0,
                            session_reach=False, preview_share=0.0, fill_from=1.1,
                            unseen_radio=0.0, unseen_share=0.0, unseen_proxies=0)
LEGACY_GRAPH = graph.Weights(per_user=False)
CONFIGS = {
    "before": (LEGACY_QUEUE, LEGACY_GRAPH, recommend.LEGACY_MIXES),
    "graph only": (LEGACY_QUEUE, graph.DEFAULT, recommend.LEGACY_MIXES),
    "after": (queue.DEFAULT, graph.DEFAULT, recommend.MIXES),
}


def _offline(peek) -> None:
    """Upstream radio from `peek` only; nothing is fetched or refreshed."""
    config.YTMUSIC_ENABLED = False
    related.peek = peek
    related.prime = lambda seeds: None
    related._refresh_async = lambda seed: None
    related.related_many = lambda seeds, **_kw: {s: peek(s) or [] for s in dict.fromkeys(seeds) if s}


def _open_ro(path: str) -> sqlite3.Connection:
    uri = f"file:{os.path.abspath(path)}?mode=ro"
    try:
        conn = sqlite3.connect(uri, uri=True, check_same_thread=False)
        conn.execute("SELECT 1 FROM tracks LIMIT 1")
    except sqlite3.OperationalError:
        conn = sqlite3.connect(uri + "&immutable=1", uri=True, check_same_thread=False)
    conn.row_factory = sqlite3.Row
    conn.create_function("fold", 1, db._fold, deterministic=True)
    return conn


def _load_db(path: str) -> tuple[model.Snapshot, dict[str, str]]:
    conn = _open_ro(path)
    db._local.conn = conn  # related_cache reads go to the copy
    snap = model._load(conn, model._fingerprint(conn))
    names: dict[str, str] = {}
    for r in conn.execute("SELECT user_id, username FROM sessions ORDER BY last_seen_at"):
        names[r[0]] = r[1]
    try:
        for r in conn.execute("SELECT user_id, name FROM user_profiles WHERE name IS NOT NULL"):
            names.setdefault(r[0], r[1])
    except sqlite3.OperationalError:
        pass
    _offline(lambda seed: (lambda hit: hit[1] if hit else None)(related._cached(seed)))
    return snap, names


def _date(s: str) -> float:
    return datetime.fromisoformat(s).replace(tzinfo=UTC).timestamp()


# ── replay ────────────────────────────────────────────────────────────────────

def _train(full: model.Snapshot, cut: float) -> model.Snapshot:
    plays = {u: [e for e in evs if e.ts < cut] for u, evs in full.plays.items()}
    return model.Snapshot(
        built_at=0.0, fingerprint=("train", cut), generation=-1, tracks=full.tracks,
        by_artist=full.by_artist, by_title_key=full.by_title_key, by_album=full.by_album,
        plays={u: v for u, v in plays.items() if v},
        skips={u: [e for e in evs if e.ts < cut] for u, evs in full.skips.items()},
        sessions={u: s for u in plays if (s := [x for x in full.sessions[u] if x[-1].ts < cut])},
        playlists=full.playlists, source_groups=full.source_groups,
        max_owner_count=full.max_owner_count,
    )


def _spread(items: list, previews: list) -> list:
    """frontend/src/features/player/spreadPreviews.ts: how the player lays them out."""
    if not previews or not items:
        return items or previews
    total, out, i, j = len(items) + len(previews), [], 0, 0
    for n in range(total):
        due = (n + 1) * (len(previews) + 1) >= (j + 1) * (total + 1)
        if j < len(previews) and (due or i >= len(items)):
            out.append(previews[j]); j += 1
        else:
            out.append(items[i]); i += 1
    return out


def replay(full: model.Snapshot, cut: float, end: float, users, radio, cfg,
           previews: int = 0) -> dict[str, dict]:
    """Every target also counts in one of three sides, by reach: `theirs`
    when their history leads to it, `session` when only the session so far
    does (its artists, mostly), `foreign` when nothing does. A listener whose
    history the old engine filled with someone else's catalog has foreign
    targets that no per-user ranking is meant to hit.

    With `previews` the queue is asked for them as the player does: they take
    slots and never hit. `hr10` then counts catalog slots only and `played10`
    the first ten of the queue as the player lays it out."""
    params, weights, _mixes = cfg
    train = _train(full, cut)
    g = graph.graph(train, graph.DEFAULT)  # the split is the same for every config
    out: dict[str, dict] = {}
    for u in users:
        m = Counter()
        rr = div = 0.0
        for s in full.sessions.get(u, []):
            if not (cut <= s[0].ts < end) or len(s) < 2:
                continue
            t = taste.build(full, u, now=s[0].ts, until=s[0].ts)
            for i in range(1, len(s)):
                target = s[i]
                before = {e.video_id for e in s[:i]}
                if target.video_id in before or (target.listened is not None and target.listened < 0.5):
                    continue
                ctx = [(e.video_id, False) for e in s[:i]]
                seeds = [v for v, _ in ctx][-4:]
                res = queue.continue_queue(
                    u, ctx, count=20, previews=previews, params=params, graph_weights=weights,
                    snap=train, taste=t, radio_lists=radio(seeds),
                )
                vids = [p.video_id for p in res.picks]
                rc = reach.reach(train, g, t)
                tr = full.tracks.get(target.video_id)
                side = ("theirs" if rc.of(tr) >= reach.FLOOR else
                        "session" if rc.with_session(train, g, [v for v, _ in ctx], {}).of(tr) >= reach.FLOOR else
                        "foreign")
                hit = target.video_id in vids[:10]
                m["n"] += 1
                m["n_" + side] += 1
                m["hr10"] += hit
                m["hr10_" + side] += hit
                if target.video_id in vids:
                    m["hr20"] += 1
                    rr += 1.0 / (vids.index(target.video_id) + 1)
                played = _spread(vids, [None] * len(res.external))[:10]
                m["played10"] += target.video_id in played
                m["slots10"] += sum(1 for v in played if v is not None)
                top = vids[:10]
                div += len({full.tracks[v].primary for v in top}) / max(1, len(top))
        if n := m["n"]:
            out[u] = {"n": n, "hr10": m["hr10"] / n, "hr20": m["hr20"] / n, "mrr": rr / n, "div": div / n,
                      "played10": m["played10"] / n, "slots10": m["slots10"] / n}
            for side in ("theirs", "session", "foreign"):
                out[u]["n_" + side] = m["n_" + side]
                out[u]["hr10_" + side] = m["hr10_" + side] / m["n_" + side] if m["n_" + side] else None
    return out


def _print_replay(rows: dict[str, dict[str, dict]], names: dict[str, str], previews: int = 0) -> None:
    extra = f" {'played@10':>9} {'slots':>5}" if previews else ""
    print(f"{'config':<12} {'user':<16} {'n':>5} {'HR@10':>6} {'HR@20':>6} {'MRR':>6} {'div@10':>6}"
          f" {'theirs':>12} {'session':>12} {'foreign':>12}{extra}")
    side = lambda m, k: f"{m['hr10_' + k]:.3f} ({m['n_' + k]})" if m["n_" + k] else "-"  # noqa: E731
    for cfg, per in rows.items():
        for u, m in sorted(per.items(), key=lambda kv: -kv[1]["n"]):
            more = f" {m['played10']:>9.3f} {m['slots10']:>5.1f}" if previews else ""
            print(f"{cfg:<12} {names.get(u, u)[:16]:<16} {m['n']:>5} {m['hr10']:>6.3f} {m['hr20']:>6.3f} "
                  f"{m['mrr']:>6.3f} {m['div']:>6.2f} {side(m, 'theirs'):>12} {side(m, 'session'):>12} "
                  f"{side(m, 'foreign'):>12}{more}")


# ── synthetic world ───────────────────────────────────────────────────────────

def synth_numbers(w) -> dict[str, dict]:
    """Per config: how much of the light listener's mixes and continuation
    is outside her genres, the previews she gets, and the heavy listener's
    replay."""
    import engine_synth as es

    _offline(w.peek)
    off = lambda vids: sum(1 for v in vids if w.genre_of(v) not in es.LIGHT_GENRES)  # noqa: E731
    played = list(dict.fromkeys(e.video_id for e in w.snap.plays[es.LIGHT]))
    ctxs = [[(v, False)] for v in played]
    for s in w.snap.sessions[es.LIGHT]:
        ctxs += [[(e.video_id, False) for e in s[:i]] for i in range(1, len(s))]
    cut = w.now - 20 * 86400
    out: dict[str, dict] = {}
    for name, cfg in CONFIGS.items():
        params, weights, mp = cfg
        res = recommend._build_mixes(es.LIGHT, 6, 40, 20261216, snap=w.snap, mp=mp, graph_weights=weights,
                                     taste=taste.build(w.snap, es.LIGHT, now=w.now))
        mixes = [m for m in res["mixes"] if m["kind"] == "cluster"]
        tracks = [x["video_id"] for m in mixes for x in m["tracks"]]
        ext = [x["video_id"] for m in mixes for x in m["external"]]
        mine = {x["video_id"] for m in res["mixes"] for k in ("tracks", "external") for x in m[k]}
        hres = recommend._build_mixes(es.HEAVY, 6, 40, 20261216, snap=w.snap, mp=mp, graph_weights=weights,
                                      taste=taste.build(w.snap, es.HEAVY, now=w.now))
        theirs = {x["video_id"] for m in hres["mixes"] for k in ("tracks", "external") for x in m[k]}
        t = taste.build(w.snap, es.LIGHT, now=w.now)
        q_off = q_n = q_prev = 0
        for ctx in ctxs:
            r = queue.continue_queue(
                es.LIGHT, ctx, count=15, previews=0 if name == "before" else 15, params=params,
                graph_weights=weights, snap=w.snap, taste=t, radio_lists=w.radio_many([v for v, _ in ctx][-4:]),
            )
            vids = [p.video_id for p in r.picks]
            q_off += off(vids)
            q_n += len(vids)
            q_prev += len(r.external)
        heavy = replay(w.snap, cut, w.now + 1, [es.HEAVY], w.radio_many, cfg)[es.HEAVY]
        out[name] = {
            "mix_tracks": len(tracks), "mix_off": off(tracks) / max(1, len(tracks)),
            "mix_previews": len(ext), "mix_prev_off": off(ext) / max(1, len(ext)),
            "queue_off": q_off / max(1, q_n), "queue_previews": q_prev / len(ctxs),
            "shared": len(mine & theirs), "all_mixes": len(mine),
            "heavy": heavy,
        }
    return out


def cmd_synth(args) -> None:
    import engine_synth as es

    w = es.build(save=args.save)
    print(f"catalog {len(w.snap.tracks)} tracks; heavy {len(w.snap.plays[es.HEAVY])} plays, "
          f"light {len(w.snap.plays[es.LIGHT])} plays\n")
    nums = synth_numbers(w)
    print("light listener (her genres: " + ", ".join(sorted(es.LIGHT_GENRES)) + ")")
    print("  clusters: Daily Mix tracks and previews, share outside her genres;")
    print("  shared: songs of all her mixes also in the heavy listener's mixes")
    print(f"{'config':<12} {'mix tracks':>10} {'off taste':>9} {'previews':>8} {'off':>5} "
          f"{'shared':>10} {'queue off':>9} {'previews/ask':>12}")
    for name, m in nums.items():
        shared = f"{m['shared']}/{m['all_mixes']}"
        print(f"{name:<12} {m['mix_tracks']:>10} {m['mix_off']:>9.2f} {m['mix_previews']:>8} "
              f"{m['mix_prev_off']:>5.2f} {shared:>10} {m['queue_off']:>9.3f} {m['queue_previews']:>12.1f}")
    print("\nheavy listener, replay of the last 20 days")
    _print_replay({k: {es.HEAVY: v["heavy"]} for k, v in nums.items()}, {es.HEAVY: "heavy"})


def cmd_replay(args) -> None:
    full, names = _load_db(args.db)
    last = max((e.ts for evs in full.plays.values() for e in evs), default=0.0)
    cut = _date(args.cut) if args.cut else last - 21 * 86400
    end = _date(args.end) if args.end else last + 1
    users = [u for u in full.sessions if not args.user or names.get(u) == args.user or u == args.user]
    radio = related.related_many
    rows = {name: replay(full, cut, end, users, radio, cfg, args.previews) for name, cfg in CONFIGS.items()}
    print(f"cut {datetime.fromtimestamp(cut, UTC):%Y-%m-%d}, until {datetime.fromtimestamp(end, UTC):%Y-%m-%d}")
    _print_replay(rows, names, args.previews)


# ── whose ─────────────────────────────────────────────────────────────────────

def _origin(snap: model.Snapshot, t: taste.Taste, rc: reach.Reach, vid: str, names: dict[str, str]) -> tuple[str, str]:
    tr = snap.tracks[vid]
    if vid in t.chosen:
        src = "theirs"
    elif tr.owners:
        src = "only " + "+".join(sorted(names.get(o, o)[:12] for o in tr.owners))
    else:
        src = "nobody's"
    r = rc.of(tr)
    near = "own" if r >= 1.0 else "their artist" if r >= 0.5 else "related" if r >= reach.FLOOR else "foreign"
    return src, near


def _report(title: str, snap, t, rc, vids: list[str], n_ext: int, names) -> None:
    src = Counter()
    near = Counter()
    for v in vids:
        a, b = _origin(snap, t, rc, v, names)
        src[a] += 1
        near[b] += 1
    total = len(vids) + n_ext
    print(f"  {title[:34]:<34} {len(vids):>3} catalog + {n_ext:>2} previews")
    if not total:
        return
    for k, c in src.most_common(5):
        print(f"      {c / total:>5.0%}  {k}")
    if n_ext:
        print(f"      {n_ext / total:>5.0%}  YouTube Music (preview)")
    print("      reach: " + ", ".join(f"{k} {c}" for k, c in near.most_common()))


def _user(snap: model.Snapshot, names: dict[str, str], who: str) -> str:
    users = [u for u in set(snap.plays) | {o for tr in snap.tracks.values() for o in tr.owners}
             if u == who or (names.get(u) or "").lower() == who.lower()]
    if not users:
        sys.exit(f"no user {who!r}; known: {', '.join(sorted(set(names.values())))}")
    return users[0]


def _mix_songs(res: dict) -> set[str]:
    return {x["video_id"] for m in res["mixes"] for k in ("tracks", "external") for x in m[k]}


def cmd_whose(args) -> None:
    snap, names = _load_db(args.db)
    uid = _user(snap, names, args.user)
    day = int(datetime.now(UTC).strftime("%Y%m%d"))
    params, weights, mp = CONFIGS["before" if args.before else "after"]
    g = graph.graph(snap, weights)
    t = taste.taste(snap, uid)
    rc = reach.reach(snap, g, t)
    owned = len(t.owned)
    only = sum(1 for tr in snap.tracks.values() if tr.owners and uid not in tr.owners)
    print(f"{names.get(uid, uid)}: {t.n_plays} plays of {len(t.plays)} songs, {owned} in their library; "
          f"coldness {t.cold:.2f}; {only} of {len(snap.tracks)} catalog songs are only other people's")
    top = sorted((a for a, s in t.artist.items() if s > 0), key=lambda a: -t.artist[a])[:12]
    print("top artists: " + ", ".join(top) + "\n")

    res = recommend._build_mixes(uid, 6, 40, day, snap=snap, mp=mp, graph_weights=weights)
    print("daily mixes")
    for m in res["mixes"]:
        _report(f"{m['kind']}: {m['subtitle']}", snap, t, rc, [x["video_id"] for x in m["tracks"]],
                len(m["external"]), names)
    if args.vs:
        other = _user(snap, names, args.vs)
        theirs = _mix_songs(recommend._build_mixes(other, 6, 40, day, snap=snap, mp=mp, graph_weights=weights))
        mine = _mix_songs(res)
        print(f"  {len(mine & theirs)} of their {len(mine)} mix songs are also in {names.get(other, other)}'s mixes")

    last = (snap.sessions.get(uid) or [[]])[-1]
    if last:
        ctx = [(e.video_id, False) for e in last]
        r = queue.continue_queue(uid, ctx, count=15, previews=0 if args.before else 15, params=params,
                                 graph_weights=weights, snap=snap, taste=t)
        print("\nqueue continuation from their last session")
        _report("next 15", snap, t, rc, [p.video_id for p in r.picks], len(r.external), names)
    fav = max(t.plays, key=lambda v: t.track.get(v, 0.0), default=None)
    if fav:
        r = queue.continue_queue(uid, [(fav, False)], count=30, external=18, params=params,
                                 graph_weights=weights, snap=snap, taste=t)
        print(f"\nradio of their favourite ({snap.tracks[fav].title})")
        _report("radio", snap, t, rc, [p.video_id for p in r.picks], len(r.external), names)


def main() -> None:
    ap = argparse.ArgumentParser(description=__doc__, formatter_class=argparse.RawDescriptionHelpFormatter)
    sub = ap.add_subparsers(dest="cmd", required=True)
    p = sub.add_parser("synth")
    p.add_argument("--save", help="also write the synthetic world to this SQLite file")
    p = sub.add_parser("replay")
    p.add_argument("--db", required=True)
    p.add_argument("--cut", help="YYYY-MM-DD; default three weeks before the last play")
    p.add_argument("--end", help="YYYY-MM-DD; default the last play")
    p.add_argument("--user", help="user id or username; default everyone with test sessions")
    p.add_argument("--previews", type=int, default=0, help="ask for previews too, as the player does (15)")
    p = sub.add_parser("whose")
    p.add_argument("--db", required=True)
    p.add_argument("--user", required=True, help="user id or username")
    p.add_argument("--before", action="store_true", help="with the engine as it was before it went per-user")
    p.add_argument("--vs", help="another user: how many mix songs the two share")
    args = ap.parse_args()
    {"synth": cmd_synth, "replay": cmd_replay, "whose": cmd_whose}[args.cmd](args)


if __name__ == "__main__":
    main()
