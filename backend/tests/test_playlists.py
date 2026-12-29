"""Playlist covers and what an import carries over from the original list."""
import base64
import io
import json
import os
import uuid

import httpx
import pytest
from fastapi import HTTPException
from PIL import Image

from src import config, covers, db, spotify
from src.api import routes
from src.auth import CurrentUser


def _track(video_id: str, album: str | None) -> None:
    db.register_track(
        video_id=video_id, codec="mp3", bitrate="320", title=video_id, artist="a",
        album=album, album_artist=None, release_year=None, duration_sec=200,
        thumbnail_url=f"https://i.ytimg.com/vi/{video_id}/hqdefault.jpg",
        source_url=f"https://www.youtube.com/watch?v={video_id}",
        file_path=f"/tmp/{video_id}.mp3", file_size=1, sha256=None,
    )


def _playlist(owner: str, tracks: list[tuple[str, str | None]]) -> str:
    pid = f"pl-{uuid.uuid4().hex[:8]}"
    db.create_playlist(playlist_id=pid, owner_id=owner, name=pid)
    for vid, album in tracks:
        _track(vid, album)
        db.add_track_to_playlist(pid, vid, "mp3", "320")
    return pid


def _cover_ids(owner: str, pid: str) -> list[str]:
    row = next(p for p in db.list_playlists(owner) if p["id"] == pid)
    return [u.split("/vi/")[1].split("/")[0] for u in row["cover_urls"]]


def test_the_collage_takes_one_cover_per_album_in_playlist_order():
    pid = _playlist("u-collage", [
        ("c-a1", "Album A"), ("c-a2", "album a "), ("c-b1", "Album B"),
        ("c-x1", None), ("c-a3", "Album A"), ("c-c1", "Album C"), ("c-d1", "Album D"),
    ])
    # Album titles match case- and space-insensitively; a track with no album is its own.
    assert _cover_ids("u-collage", pid) == ["c-a1", "c-b1", "c-x1", "c-c1"]


def test_a_single_album_playlist_has_a_single_cover():
    pid = _playlist("u-collage-one", [(f"c-s{i}", "Same Album") for i in range(6)])
    assert _cover_ids("u-collage-one", pid) == ["c-s0"]


def test_an_empty_playlist_has_no_collage():
    pid = _playlist("u-collage-empty", [])
    assert _cover_ids("u-collage-empty", pid) == []


# ── uploaded covers ───────────────────────────────────────────────────────────

OWNER = CurrentUser("s", "u-cover", "owner", "USER")
STRANGER = CurrentUser("s", "u-cover-other", "other", "USER")


@pytest.fixture(autouse=True)
def _covers_dir(tmp_path, monkeypatch):
    monkeypatch.setattr(config, "PLAYLIST_COVERS_DIR", str(tmp_path / "covers"))
    monkeypatch.setattr(routes, "_cover_limiter", routes.rate_limit.SlidingWindowLimiter(100, 60))


def _data_url(img: Image.Image, fmt: str = "PNG", **save) -> str:
    buf = io.BytesIO()
    img.save(buf, fmt, **save)
    return f"data:image/{fmt.lower()};base64," + base64.b64encode(buf.getvalue()).decode()


def _upload(pid: str, image: str, user: CurrentUser = OWNER) -> str:
    return routes.upload_playlist_cover(pid, routes.PlaylistCoverUpload(image=image), user=user)["cover_url"]


def _stored(url: str) -> Image.Image:
    path = covers.path_for(url.removeprefix(covers.URL_PREFIX))
    return Image.open(path)


def test_an_upload_is_stored_as_a_square_jpeg_without_metadata():
    pid = _playlist(OWNER.user_id, [])
    exif = Image.Exif()
    exif[0x8825] = {2: (40.0, 25.0, 0.0)}  # GPS latitude
    url = _upload(pid, _data_url(Image.new("RGB", (1600, 900), "red"), "JPEG", exif=exif))

    assert db.get_playlist(pid)["cover_url"] == url
    with _stored(url) as im:
        assert (im.format, im.size) == ("JPEG", (900, 900))
        assert not im.getexif()


def test_a_big_image_is_scaled_down_and_a_small_one_kept():
    pid = _playlist(OWNER.user_id, [])
    with _stored(_upload(pid, _data_url(Image.new("RGB", (3000, 2000))))) as im:
        assert im.size == (covers.SIZE, covers.SIZE)
    with _stored(_upload(pid, _data_url(Image.new("RGBA", (300, 400), (0, 0, 0, 0))))) as im:
        assert (im.mode, im.size) == ("RGB", (300, 300))


@pytest.mark.parametrize("image", [
    "data:image/png;base64,bm90IGFuIGltYWdl",  # "not an image"
    "data:image/png;base64,%%%",
    "data:image/svg+xml;base64," + base64.b64encode(b"<svg xmlns='http://www.w3.org/2000/svg'/>").decode(),
])
def test_anything_but_a_bitmap_is_refused(image):
    pid = _playlist(OWNER.user_id, [])
    with pytest.raises(HTTPException) as e:
        _upload(pid, image)
    assert e.value.status_code == 422
    assert db.get_playlist(pid)["cover_url"] is None


def test_a_huge_canvas_is_refused_before_it_is_decoded():
    pid = _playlist(OWNER.user_id, [])
    with pytest.raises(HTTPException) as e:
        _upload(pid, _data_url(Image.new("1", (5000, 5000))))
    assert e.value.status_code == 422


def test_only_the_owner_can_change_the_cover():
    pid = _playlist(OWNER.user_id, [])
    with pytest.raises(HTTPException) as e:
        _upload(pid, _data_url(Image.new("RGB", (10, 10))), user=STRANGER)
    assert e.value.status_code == 403
    with pytest.raises(HTTPException):
        routes.delete_playlist_cover(pid, user=STRANGER)


def test_replacing_or_removing_a_cover_deletes_the_old_file():
    pid = _playlist(OWNER.user_id, [])
    first = _upload(pid, _data_url(Image.new("RGB", (10, 10))))
    second = _upload(pid, _data_url(Image.new("RGB", (10, 10), "blue")))
    assert first != second
    assert not os.path.exists(covers.path_for(first.removeprefix(covers.URL_PREFIX)))

    routes.delete_playlist_cover(pid, user=OWNER)
    assert db.get_playlist(pid)["cover_url"] is None
    assert os.listdir(config.PLAYLIST_COVERS_DIR) == []


def test_deleting_a_playlist_deletes_its_cover():
    pid = _playlist(OWNER.user_id, [])
    _upload(pid, _data_url(Image.new("RGB", (10, 10))))
    routes.delete_playlist(pid, user=OWNER)
    assert os.listdir(config.PLAYLIST_COVERS_DIR) == []


def test_the_cover_route_only_serves_names_it_made():
    pid = _playlist(OWNER.user_id, [])
    url = _upload(pid, _data_url(Image.new("RGB", (10, 10))))
    res = routes.playlist_cover_file(url.removeprefix(covers.URL_PREFIX))
    assert res.media_type == "image/jpeg"
    assert res.headers["x-content-type-options"] == "nosniff"
    for name in ("../queue.db", "x.jpg", "0" * 32 + ".png"):
        with pytest.raises(HTTPException) as e:
            routes.playlist_cover_file(name)
        assert e.value.status_code == 404


def test_a_null_description_in_a_patch_clears_it():
    pid = _playlist(OWNER.user_id, [])
    db.update_playlist(pid, description="from the original")
    routes.patch_playlist(pid, routes.PlaylistUpdate(name="kept"), user=OWNER)
    assert db.get_playlist(pid)["description"] == "from the original"
    routes.patch_playlist(pid, routes.PlaylistUpdate(description=None), user=OWNER)
    assert db.get_playlist(pid)["description"] is None


# ── what an import carries over ───────────────────────────────────────────────

def test_old_imports_move_their_source_out_of_the_description():
    rows = {
        "pl-legacy-yt": "Imported from https://www.youtube.com/playlist?list=PL123",
        "pl-legacy-list": "Imported via track-list import",
        "pl-legacy-own": "Imported from https://example.com and then edited by hand",
        "pl-legacy-none": None,
    }
    for pid, description in rows.items():
        db.create_playlist(playlist_id=pid, owner_id="u-legacy", name=pid, description=description)
    with db._write() as conn:
        db._migrate_playlist_source_url(conn)

    got = {pid: (db.get_playlist(pid)["description"], db.get_playlist(pid)["source_url"]) for pid in rows}
    assert got == {
        "pl-legacy-yt": (None, "https://www.youtube.com/playlist?list=PL123"),
        "pl-legacy-list": (None, None),
        "pl-legacy-own": (rows["pl-legacy-own"], None),
        "pl-legacy-none": (None, None),
    }


def _spotify_page(state: dict) -> str:
    blob = base64.b64encode(json.dumps(state).encode()).decode()
    return f'<html><script id="initialState" type="text/plain">{blob}</script></html>'


def test_a_spotify_description_comes_back_as_plain_text(monkeypatch):
    pid = "37i9dQZF1DXcBWIGoYBM5M"
    state = {"entities": {"items": {f"spotify:playlist:{pid}": {
        "description": 'Rock &amp; roll, see <a href="spotify:playlist:abc">the sequel</a>',
    }}}}
    monkeypatch.setattr(spotify.httpx, "get", lambda *a, **k: httpx.Response(200, text=_spotify_page(state)))
    assert spotify.playlist_description(pid) == "Rock & roll, see the sequel"


@pytest.mark.parametrize("response", [
    httpx.Response(404, text="not found"),
    httpx.Response(200, text="<html>no state here</html>"),
    httpx.Response(200, text='<script id="initialState" type="text/plain">%%%</script>'),
    httpx.Response(200, text=_spotify_page({"entities": {"items": {}}})),
])
def test_a_spotify_page_without_a_description_gives_none(monkeypatch, response):
    monkeypatch.setattr(spotify.httpx, "get", lambda *a, **k: response)
    assert spotify.playlist_description("37i9dQZF1DXcBWIGoYBM5M") is None


def test_a_spotify_page_that_wont_load_gives_none(monkeypatch):
    def boom(*a, **k):
        raise httpx.ConnectError("offline")
    monkeypatch.setattr(spotify.httpx, "get", boom)
    assert spotify.playlist_description("37i9dQZF1DXcBWIGoYBM5M") is None


def test_an_imported_description_fits_the_edit_form():
    assert routes._imported_description("  ") is None
    assert routes._imported_description(None) is None
    assert routes._imported_description(" hi \n") == "hi"
    assert len(routes._imported_description("x" * 5000)) == 2000


def _keys(pid: str) -> list[str]:
    return [t["video_id"] for t in db.list_playlist_tracks(pid)]


def _bulk(*ids: str) -> list[dict]:
    return [{"video_id": v, "codec": "mp3", "bitrate": "320"} for v in ids]


def _me(user_id: str) -> CurrentUser:
    return CurrentUser("s", user_id, user_id, "USER")


def test_moving_tracks_takes_them_out_of_one_and_into_the_other():
    me = _me("u-move")
    src = _playlist("u-move", [("mv-a", None), ("mv-b", None), ("mv-c", None), ("mv-d", None)])
    dst = _playlist("u-move", [("mv-c", None)])
    body = routes.PlaylistTracksMove(to=dst, tracks=_bulk("mv-d", "mv-b", "mv-c", "mv-elsewhere"))
    r = routes.move_tracks(src, body, me)
    # mv-c was there already: it only leaves the source
    assert (r["added"], r["removed"]) == (2, 3)
    assert _keys(src) == ["mv-a"]
    assert _keys(dst) == ["mv-c", "mv-d", "mv-b"]


def test_a_song_that_isnt_in_the_source_isnt_moved():
    me = _me("u-move2")
    src = _playlist("u-move2", [("mv2-a", None)])
    dst = _playlist("u-move2", [])
    _track("mv2-other", None)
    r = routes.move_tracks(src, routes.PlaylistTracksMove(to=dst, tracks=_bulk("mv2-other")), me)
    assert (r["added"], r["removed"]) == (0, 0)
    assert _keys(dst) == []


def test_moving_needs_both_playlists_to_be_yours():
    src = _playlist("u-move3", [("mv3-a", None)])
    dst = _playlist("someone-else", [])
    for source, target, who in ((src, dst, "u-move3"), (dst, src, "u-move3")):
        with pytest.raises(HTTPException) as e:
            routes.move_tracks(source, routes.PlaylistTracksMove(to=target, tracks=_bulk("mv3-a")), _me(who))
        assert e.value.status_code == 403
    with pytest.raises(HTTPException) as e:
        routes.move_tracks(src, routes.PlaylistTracksMove(to=src, tracks=_bulk("mv3-a")), _me("u-move3"))
    assert e.value.status_code == 400
    assert _keys(src) == ["mv3-a"]


def test_many_tracks_leave_a_playlist_at_once():
    pid = _playlist("u-rm", [("rm-a", None), ("rm-b", None), ("rm-c", None)])
    body = routes.PlaylistTracksBulk(tracks=_bulk("rm-a", "rm-c", "rm-gone"))
    with pytest.raises(HTTPException) as e:
        routes.remove_tracks(pid, body, _me("someone-else"))
    assert e.value.status_code == 403
    assert routes.remove_tracks(pid, body, _me("u-rm"))["removed"] == 2
    assert _keys(pid) == ["rm-b"]


def test_liking_many_keeps_their_order_and_skips_what_isnt_here():
    me = _me("u-many")
    for v in ("lk-a", "lk-b", "lk-c"):
        _track(v, None)
    body = routes.CatalogKeys(tracks=_bulk("lk-a", "lk-b", "lk-c", "lk-nowhere"))
    assert routes.catalog_adopt_many(body, me)["changed"] == 3
    assert routes.catalog_adopt_many(body, me)["changed"] == 0
    assert [t["video_id"] for t in db.list_library("u-many")] == ["lk-a", "lk-b", "lk-c"]
    assert routes.catalog_unown_many(routes.CatalogKeys(tracks=_bulk("lk-a", "lk-c")), me)["changed"] == 2
    assert [t["video_id"] for t in db.list_library("u-many")] == ["lk-b"]
