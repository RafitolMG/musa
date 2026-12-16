"""A synthetic server shaped like the case that made the engine per-user.

One heavy listener owns nearly the whole catalog and has thousands of plays
across many scenes, with the cross-genre habits, shuffle sessions and mixed
playlists of a real library. One light listener imported a single artist's playlist (that only she
has) and has a few dozen plays in two scenes, nearly all of tracks only the
heavy one owns.

Genres stand in for "related": YouTube Music's radio of a song is its genre
(its own artist first), and a pick suits the light listener when it is in one
of her genres. Everything is drawn from a seeded RNG, so runs are repeatable.
The snapshot is built through `model._load` on an in-memory SQLite, so it goes
through the same loading code as the real one.
"""
from __future__ import annotations

import hashlib
import json
import random
import sqlite3
import time
from dataclasses import dataclass, field
from datetime import UTC, datetime

from src import db
from src.engine import model

HEAVY = "u-heavy"
LIGHT = "u-light"
GENRES = (
    "indie", "rap", "techno", "metal", "jazz", "flamenco",
    "kpop", "rock", "trap", "lofi", "reggaeton", "poprock",
)
LIGHT_GENRES = frozenset({"reggaeton", "poprock"})
# Heavy listener's share of sessions per genre: reggaeton is a side taste,
# poprock almost absent.
HEAVY_PREFS = (0.18, 0.14, 0.12, 0.10, 0.08, 0.08, 0.06, 0.07, 0.06, 0.05, 0.05, 0.01)
IMPORT = "Pop Rock Favoritas"


@dataclass
class World:
    snap: model.Snapshot
    now: float
    genre: dict[str, str]                    # catalog or upstream video id → genre
    artist_genre: dict[str, str]             # display name → genre
    upstream: dict[str, list[dict]]          # genre → upstream-only songs
    catalog_by_genre: dict[str, list[str]]
    by_artist: dict[str, list[str]]          # display name → catalog ids
    upstream_by_artist: dict[str, list[dict]]
    items: dict[str, dict] = field(default_factory=dict)  # video id → radio item shape
    light_artist: str = ""

    def radio(self, seed: str, n: int = 50) -> list[dict]:
        """Deterministic stand-in for YouTube Music's watch-playlist radio."""
        g = self.genre.get(seed)
        if g is None:
            return []
        rng = random.Random(int.from_bytes(hashlib.blake2b(seed.encode(), digest_size=6).digest(), "big"))
        artist = self.items[seed]["artist"]
        same = [v for v in self.by_artist.get(artist, []) if v != seed]
        same += [it["video_id"] for it in self.upstream_by_artist.get(artist, [])]
        pool = [v for v in self.catalog_by_genre[g] if self.items[v]["artist"] != artist]
        pool += [it["video_id"] for it in self.upstream[g] if it["artist"] != artist]
        rng.shuffle(same)
        rng.shuffle(pool)
        out: list[str] = []
        while len(out) < n and (same or pool):
            if same and (len(out) % 3 == 0 or not pool):
                out.append(same.pop())
            elif pool:
                out.append(pool.pop())
        return [dict(self.items[v]) for v in out]

    def radio_many(self, seeds, **_kw) -> dict[str, list[dict]]:
        return {s: self.radio(s) for s in dict.fromkeys(seeds) if s}

    def peek(self, seed: str) -> list[dict] | None:
        return self.radio(seed) or None

    def genre_of(self, vid: str) -> str | None:
        return self.genre.get(vid)


def _item(vid: str, title: str, artist: str, duration: int) -> dict:
    return {
        "video_id": vid, "title": title, "artist": artist, "duration_sec": duration,
        "thumbnail_url": f"https://i.ytimg.com/vi/{vid}/mqdefault.jpg",
        "video_type": "MUSIC_VIDEO_TYPE_ATV",
        "source_url": f"https://www.youtube.com/watch?v={vid}",
    }


def _vid(*parts) -> str:
    return "s" + hashlib.blake2b(":".join(map(str, parts)).encode(), digest_size=6).hexdigest()[:10]


def build(seed: int = 7, *, artists_per_genre: int = 10, tracks_per_artist: int = 14,
          heavy_sessions: int = 420, days: int = 200, shuffle_share: float = 0.35,
          save: str | None = None) -> World:
    """`save`: also write the world to this SQLite file, with the upstream
    radio of every played or owned song in `related_cache`."""
    rng = random.Random(seed)
    now = float(int(time.time()) // 3600 * 3600)
    genre: dict[str, str] = {}
    artist_genre: dict[str, str] = {}
    items: dict[str, dict] = {}
    catalog_by_genre: dict[str, list[str]] = {g: [] for g in GENRES}
    by_artist: dict[str, list[str]] = {}
    upstream: dict[str, list[dict]] = {g: [] for g in GENRES}
    upstream_by_artist: dict[str, list[dict]] = {}
    rows: list[tuple] = []          # (vid, title, artist, album, duration)
    names = ("Uno", "Dos", "Tres", "Cuatro", "Cinco", "Seis", "Siete", "Ocho", "Nueve", "Diez",
             "Once", "Doce", "Trece", "Catorce")

    for g in GENRES:
        roster = [f"{g.capitalize()} {names[i]}" for i in range(artists_per_genre)]
        for a in roster:
            artist_genre[a] = g
        for ai, a in enumerate(roster):
            n = tracks_per_artist + (35 if (g == "poprock" and ai == 0) else 0)
            for k in range(n):
                vid = _vid(g, ai, k)
                credit = a
                if rng.random() < 0.1:
                    credit = f"{a}, {rng.choice([x for x in roster if x != a])}"
                title = f"{a} Cancion {k}"
                dur = rng.randint(150, 260)
                album = f"{a} Album {k // 7}"
                rows.append((vid, title, credit, album, dur))
                genre[vid] = g
                items[vid] = _item(vid, title, credit, dur)
                catalog_by_genre[g].append(vid)
                by_artist.setdefault(a, []).append(vid)
            for k in range(6):
                vid = _vid("up", g, ai, k)
                it = _item(vid, f"{a} Inedita {k}", a, rng.randint(150, 260))
                genre[vid] = g
                items[vid] = it
                upstream[g].append(it)
                upstream_by_artist.setdefault(a, []).append(it)
        for j in range(5):
            a = f"{g.capitalize()} Nuevo {names[j]}"
            artist_genre[a] = g
            for k in range(8):
                vid = _vid("upnew", g, j, k)
                it = _item(vid, f"{a} Tema {k}", a, rng.randint(150, 260))
                genre[vid] = g
                items[vid] = it
                upstream[g].append(it)
                upstream_by_artist.setdefault(a, []).append(it)

    light_artist = "Poprock Uno"
    light_import = set(by_artist[light_artist][:49])
    heavy_owned = [r[0] for r in rows if r[0] not in light_import]

    # Habits: each track leads to a few others, one of them in another genre,
    # the way a real library is played.
    habit: dict[str, list[str]] = {}
    for r in rows:
        g = genre[r[0]]
        same = catalog_by_genre[g]
        other = catalog_by_genre[rng.choice([x for x in GENRES if x not in (g, "poprock")])]
        habit[r[0]] = [rng.choice(same), rng.choice(same), rng.choice(other)]
    pop = {v: 1.0 / (1 + i % 7) for g in GENRES for i, v in enumerate(catalog_by_genre[g])}

    def pick_in(g: str) -> str:
        vids = [v for v in catalog_by_genre[g] if v not in light_import]
        return rng.choices(vids, weights=[pop[v] for v in vids])[0]

    plays: list[tuple[str, str, float]] = []
    skips: list[tuple[str, str, float, float]] = []
    t0 = now - days * 86400
    ts = t0
    span = (now - 2 * 86400 - t0) / heavy_sessions
    for _ in range(heavy_sessions):
        ts += span * rng.uniform(0.6, 1.4)
        g = rng.choices(GENRES, weights=HEAVY_PREFS)[0]
        cur = pick_in(g)
        length = max(3, min(25, int(rng.expovariate(1 / 10))))
        shuffle = rng.random() < shuffle_share
        at = ts
        for _i in range(length):
            dur = items[cur]["duration_sec"]
            if rng.random() < 0.08:
                skips.append((HEAVY, cur, at, 0.05))
                at += 15
            else:
                plays.append((HEAVY, cur, at))
                at += dur * rng.uniform(0.9, 1.0)
            x = rng.random()
            if shuffle:
                cur = pick_in(rng.choices(GENRES, weights=HEAVY_PREFS)[0])
            elif x < 0.4:
                cur = rng.choice(habit[cur])
                if cur in light_import:
                    cur = pick_in(g)
            elif x < 0.6:
                a = items[cur]["artist"].split(",")[0]
                cur = rng.choice([v for v in by_artist[a] if v not in light_import] or [cur])
            elif x < 0.85:
                cur = pick_in(genre[cur])
            else:
                g = rng.choices(GENRES, weights=HEAVY_PREFS)[0]
                cur = pick_in(g)

    # The light listener: 42 plays of 32 songs in the last four days, one of
    # them from her import, the rest the heavy one's tracks in her two scenes.
    favs = ["Reggaeton Uno", "Reggaeton Dos", "Reggaeton Tres", "Reggaeton Cuatro"]
    mine = [by_artist[light_artist][0]]
    for a in favs:
        mine += by_artist[a][:6]
    mine += by_artist["Reggaeton Cinco"][:2] + by_artist["Poprock Dos"][:3] + by_artist["Poprock Tres"][:2]
    mine = mine[:32]
    order = mine + rng.sample(mine, 10)
    rng.shuffle(order)
    at = now - 4 * 86400
    for i, v in enumerate(order):
        if i and i % 8 == 0:
            at += 18 * 3600
        plays.append((LIGHT, v, at))
        at += items[v]["duration_sec"]

    # Mixed playlists of the heavy listener, two or three genres each.
    playlists: list[tuple[str, str, list[str]]] = []
    for k in range(8):
        gs = rng.sample([g for g in GENRES if g != "poprock"], 3)
        vids = rng.sample([v for g in gs for v in catalog_by_genre[g] if v not in light_import], 60)
        playlists.append((f"pl-heavy-{k}", HEAVY, vids))
    playlists.append(("pl-light-import", LIGHT, sorted(light_import, key=lambda v: by_artist[light_artist].index(v))))

    conn = sqlite3.connect(":memory:")
    conn.row_factory = sqlite3.Row
    conn.executescript(db._SCHEMA)
    db._run_migrations(conn)
    iso = lambda x: datetime.fromtimestamp(x, UTC).isoformat(timespec="seconds")  # noqa: E731
    conn.executemany(
        """INSERT INTO tracks (video_id, codec, bitrate, title, artist, album, duration_sec,
               thumbnail_url, source_url, file_path, file_size, downloaded_at)
           VALUES (?, 'mp3', '320', ?, ?, ?, ?, ?, ?, ?, 1, ?)""",
        [(v, ti, ar, al, d, items[v]["thumbnail_url"], items[v]["source_url"], f"/x/{v}.mp3", iso(t0))
         for v, ti, ar, al, d in rows],
    )
    conn.executemany(
        "INSERT INTO track_owners (owner_id, video_id, codec, bitrate, added_at) VALUES (?, ?, 'mp3', '320', ?)",
        [(HEAVY, v, iso(t0)) for v in heavy_owned],
    )
    conn.executemany(
        """INSERT INTO track_owners (owner_id, video_id, codec, bitrate, added_at, source_playlist_title)
           VALUES (?, ?, 'mp3', '320', ?, ?)""",
        [(LIGHT, v, iso(now - 5 * 86400), IMPORT) for v in light_import],
    )
    conn.executemany(
        "INSERT INTO plays (user_id, video_id, codec, bitrate, played_at) VALUES (?, ?, 'mp3', '320', ?)",
        [(u, v, iso(x)) for u, v, x in plays],
    )
    conn.executemany(
        "INSERT INTO listen_events (user_id, video_id, at, listened_frac, outcome) VALUES (?, ?, ?, ?, 'skip')",
        [(u, v, iso(x), f) for u, v, x, f in skips],
    )
    for pid, owner, vids in playlists:
        conn.execute(
            "INSERT INTO playlists (id, owner_id, name, created_at, updated_at) VALUES (?, ?, ?, ?, ?)",
            (pid, owner, pid, iso(t0), iso(t0)),
        )
        conn.executemany(
            "INSERT INTO playlist_tracks (playlist_id, video_id, codec, bitrate, position, added_at) "
            "VALUES (?, ?, 'mp3', '320', ?, ?)",
            [(pid, v, i, iso(t0)) for i, v in enumerate(vids)],
        )
    snap = model._load(conn, model._fingerprint(conn))
    world = World(
        snap=snap, now=now, genre=genre, artist_genre=artist_genre, upstream=upstream,
        catalog_by_genre=catalog_by_genre, by_artist=by_artist,
        upstream_by_artist=upstream_by_artist, items=items, light_artist=light_artist,
    )
    if save:
        seeds = {v for _u, v, _x in plays} | light_import
        conn.executemany(
            "INSERT INTO related_cache (seed, fetched_at, payload) VALUES (?, ?, ?)",
            [(v, now, json.dumps(world.radio(v))) for v in sorted(seeds)],
        )
        conn.executemany(
            "INSERT INTO sessions (id, user_id, username, role, access_token, access_expires_at, created_at, "
            "last_seen_at) VALUES (?, ?, ?, 'USER', '', '', '', '')",
            [("s-heavy", HEAVY, "heavy"), ("s-light", LIGHT, "light")],
        )
        conn.commit()
        disk = sqlite3.connect(save)
        conn.backup(disk)
        disk.close()
    conn.close()
    return world
