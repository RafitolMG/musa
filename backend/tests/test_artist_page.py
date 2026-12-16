"""The artist view (YouTube Music's most played songs and releases next to the
catalog) and the queue that keeps to an artist before falling back to radio."""
import asyncio
import time

import pytest
from fastapi import HTTPException

from src import artists, config, db, rate_limit, ytmusic
from src.api import routes
from src.auth import CurrentUser
from src.engine import artist as engine_artist
from src.engine import model

USER = "u-artistview"
ME = CurrentUser("s-artistview", USER, "artistview", "USER")
ART = "UCvegalunar"
NAME = "Vega Lunar"

# Most played first, the way the artist's songs playlist lists them.
SONGS = [
    ("avA00000001", "Primera"),
    ("avYT0000002", "Segunda"),      # downloaded from another upload: avB00000002
    ("avYT0000003", "Tercera"),
    ("avYT0000004", "Cuarta"),
    ("avYT0000005", "Quinta"),
    ("avYT0000006", "Sexta"),
    ("avYT0000007", "Septima"),
    ("avYT0000008", "Octava"),
    ("avYT0000009", "Novena"),
    ("avYT0000010", "Decima"),
    ("avYT0000011", "Undecima"),
    ("avYT0000012", "Duodecima"),
]


def _song(vid, title):
    return {
        "videoId": vid, "title": title, "artists": [{"name": NAME, "id": ART}],
        "thumbnails": [{"url": f"https://lh3/{vid}=w60-h60-l90-rj"}], "duration_seconds": 200,
        "isAvailable": True,
    }


class FakeYTM:
    def __init__(self):
        self.calls: list[tuple[str, str]] = []
        self.down = False

    def _hit(self, what, arg):
        self.calls.append((what, arg))
        if self.down:
            raise RuntimeError("HTTP 429")

    def search(self, query, filter=None, limit=20):
        self._hit("search", query)
        if db.fold(query) == db.fold(NAME):
            return [{"artist": NAME, "browseId": ART}]
        return [{"artist": "Somebody Else", "browseId": "UCsomebody"}]

    def get_artist(self, channel_id):
        self._hit("artist", channel_id)
        return {
            "name": NAME,
            "thumbnails": [{"url": "https://lh3/vega=w1440-h600-p-l90-rj"}],
            "songs": {"browseId": "VLPLvegasongs", "results": [_song(*s) for s in SONGS[:5]]},
            "albums": {"results": [
                {"title": "Disco", "year": "2024", "browseId": "MPREb_vegadisco",
                 "thumbnails": [{"url": "https://lh3/disco=w226-h226-l90-rj"}]},
                {"title": "Not an album", "browseId": "UCnotanalbum"},
            ]},
            "singles": {"results": [{"title": "Corto", "type": "EP", "year": "2025", "browseId": "MPREb_vegacorto"}]},
            "related": {"results": [{"title": "Prima Vega", "browseId": "UCprimavega",
                                     "thumbnails": [{"url": "https://lh3/prima=w226-h226-p-l90-rj"}]}]},
        }

    def get_playlist(self, playlist_id, limit=100):
        self._hit("songs", playlist_id)
        return {"tracks": [_song(*s) for s in SONGS][:limit]}


def _track(vid, title, artist, owner=None):
    db.register_track(
        video_id=vid, codec="mp3", bitrate="320", title=title, artist=artist, duration_sec=200,
        thumbnail_url=None, source_url=f"https://www.youtube.com/watch?v={vid}",
        file_path=f"/nonexistent/{vid}.mp3", file_size=1, sha256=None,
    )
    if owner:
        db.link_owner(owner_id=owner, video_id=vid, codec="mp3", bitrate="320")


@pytest.fixture
def ytm(monkeypatch):
    if "avA00000001" not in model.snapshot().tracks:
        _track("avA00000001", "Primera", NAME)
        _track("avB00000002", "Segunda (Official Video)", NAME, owner=USER)
        _track("avC00000003", "Solo En El Catalogo", f"{NAME}, Otra Gente")
        _track("avD00000004", "Ajena", "Otra Gente")
    fake = FakeYTM()
    monkeypatch.setattr(config, "YTMUSIC_ENABLED", True)
    monkeypatch.setattr(ytmusic, "_get_client", lambda: fake)
    artists._page_cache.clear()
    artists._miss_cache.clear()
    with db._write() as c:
        for table in ("artists", "artist_names"):
            c.execute(f"DELETE FROM {table}")
        c.execute("DELETE FROM ytm_cache WHERE key LIKE 'artist%'")
    return fake


def test_popular_songs_play_the_catalog_copy_when_there_is_one(ytm):
    p = engine_artist.page(USER, "vega lunar")
    assert (p["ytm"], p["id"], p["name"]) == ("ok", ART, NAME)
    assert [(s["video_id"], (s["db"] or {}).get("video_id")) for s in p["top"][:3]] == [
        ("avA00000001", "avA00000001"),
        ("avYT0000002", "avB00000002"),
        ("avYT0000003", None),
    ]
    assert len(p["top"]) == engine_artist.TOP
    assert p["top"][1]["db"]["codec"] == "mp3" and p["top"][1]["db"]["is_owned"] == 1
    # The catalog's other songs by them; not what only credits someone else.
    assert [c["video_id"] for c in p["catalog"]] == ["avC00000003"]
    assert p["albums"] == [{"album_id": "MPREb_vegadisco", "title": "Disco", "year": "2024",
                            "thumbnail": "https://lh3/disco=w544-h544-l90-rj", "type": "album"}]
    assert [(s["album_id"], s["type"]) for s in p["singles"]] == [("MPREb_vegacorto", "ep")]
    assert p["related"] == [{"id": "UCprimavega", "name": "Prima Vega", "image": "https://lh3/prima=w544-h544-p-l90-rj"}]
    assert p["image"] == "https://lh3/vega=w544-h544-p-l90-rj"


def test_the_view_is_asked_upstream_once_and_then_cached(ytm):
    assert artists.needs_network(NAME, None)
    engine_artist.page(USER, NAME)
    asked = list(ytm.calls)
    assert [c[0] for c in asked] == ["search", "artist", "songs"]
    assert not artists.needs_network(NAME, None)
    engine_artist.page(USER, NAME)
    assert ytm.calls == asked
    # A related artist opens without a search.
    assert artists.resolve("Prima Vega") == ("UCprimavega", True)
    assert ytm.calls == asked


def test_youtube_music_down_still_lists_the_catalog(ytm):
    ytm.down = True
    p = engine_artist.page(USER, NAME)
    assert p["ytm"] == "failed"
    assert p["top"] == [] and p["albums"] == [] and p["related"] == []
    assert {c["video_id"] for c in p["catalog"]} == {"avA00000001", "avB00000002", "avC00000003"}
    # Not asked again straight away.
    n = len(ytm.calls)
    engine_artist.page(USER, NAME)
    assert len(ytm.calls) == n


def test_an_artist_youtube_music_doesnt_know_is_not_a_failure(ytm):
    p = engine_artist.page(USER, "Banda Que No Existe")
    assert (p["ytm"], p["id"], p["top"], p["catalog"]) == ("unknown", None, [], [])


def test_a_stale_page_beats_none_when_the_refresh_fails(ytm):
    engine_artist.page(USER, NAME)
    old = time.time() - artists.RELEASES_TTL_SEC - 60
    with db._write() as c:
        c.execute("UPDATE ytm_cache SET fetched_at = ? WHERE key LIKE 'artist%'", (old,))
    artists._page_cache.clear()
    ytm.down = True
    p = engine_artist.page(USER, NAME)
    assert p["ytm"] == "ok"
    assert [a["album_id"] for a in p["albums"]] == ["MPREb_vegadisco"]
    assert p["top"][0]["video_id"] == "avA00000001"


def test_a_queue_from_the_artist_keeps_to_them(ytm):
    res = engine_artist.continue_artist(USER, NAME, exclude={"avA00000001"}, count=4)
    assert [p.video_id for p in res.picks] == ["avB00000002", "avC00000003"]
    assert {p.reason for p in res.picks} == {"artist"}
    # Then their songs not downloaded yet, as previews, most played first.
    assert [e["video_id"] for e in res.external] == ["avYT0000003", "avYT0000004"]
    assert set(res.external[0]) == {"video_id", "title", "artist", "thumbnail_url", "duration_sec", "source_url"}


def test_an_artist_spent_hands_over_to_the_radio(ytm):
    spent = {"avA00000001", "avB00000002", "avC00000003", *(vid for vid, _ in SONGS)}
    assert engine_artist.continue_artist(USER, NAME, exclude=spent) is None

    body = routes.QueueNextRequest(artist=NAME, exclude=sorted(spent), count=5)
    res = asyncio.run(routes.queue_next(body, user=ME, _rl=ME))
    assert res["items"] and all(it["reason"] != "artist" for it in res["items"])
    assert not spent & {it["video_id"] for it in res["items"]}

    body = routes.QueueNextRequest(artist=NAME, exclude=["avA00000001"], count=5)
    res = asyncio.run(routes.queue_next(body, user=ME, _rl=ME))
    assert [it["video_id"] for it in res["items"]] == ["avB00000002", "avC00000003"]
    assert [e["video_id"] for e in res["external"]] == ["avYT0000003", "avYT0000004", "avYT0000005"]


def test_without_an_artist_the_queue_is_the_radio(ytm):
    body = routes.QueueNextRequest(exclude=["avA00000001"], count=5)
    res = asyncio.run(routes.queue_next(body, user=ME, _rl=ME))
    assert all(it["reason"] != "artist" for it in res["items"])
    assert res["external"] == []
    assert ytm.calls == []


def test_the_view_costs_budget_only_when_it_asks_upstream(ytm, monkeypatch):
    monkeypatch.setattr(routes, "_extraction_limiter", rate_limit.SlidingWindowLimiter(1, 60))
    first = asyncio.run(routes.artist_page(name=NAME, id=None, user=ME))
    assert first["ytm"] == "ok"
    for _ in range(3):
        assert asyncio.run(routes.artist_page(name=NAME, id=None, user=ME))["top"] == first["top"]
    with pytest.raises(HTTPException) as e:
        asyncio.run(routes.artist_page(name="Otra Banda Nueva", id=None, user=ME))
    assert e.value.status_code == 429


def test_the_view_refuses_a_bad_channel_id(ytm):
    with pytest.raises(HTTPException) as e:
        asyncio.run(routes.artist_page(name=NAME, id="MPREb_notachannel", user=ME))
    assert e.value.status_code == 400
    assert ytm.calls == []
