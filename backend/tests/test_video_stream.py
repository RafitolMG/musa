"""Watching a video through the server (docs/VIDEO.md): manifest filtering and
rewriting, the playback token, SSRF, Range, re-resolving and the limits. yt-dlp
and googlevideo are faked; the relay runs for real on an httpx MockTransport."""
import asyncio
import base64
import time

import httpx
import pytest
from fastapi.testclient import TestClient

from src import db, media_token, rate_limit
from src import video_stream as vs
from src.api import routes, video_routes
from src.api.routes import app

VID = "TTrGxtm72bk"
OTHER = "dQw4w9WgXcQ"
GV = "https://rr1---sn-abc.googlevideo.com"
MANIFEST = "https://manifest.googlevideo.com/api/manifest"

client = TestClient(app)


def master_text(gen: int, extra: str = "") -> str:
    pl = f"{MANIFEST}/hls_playlist/gen/{gen}"
    return f"""#EXTM3U
#EXT-X-INDEPENDENT-SEGMENTS
#EXT-X-MEDIA:URI="{pl}/itag/233/playlist/index.m3u8",TYPE=AUDIO,GROUP-ID="233",NAME="Default",DEFAULT=YES,AUTOSELECT=YES
#EXT-X-MEDIA:URI="{pl}/itag/234/playlist/index.m3u8",TYPE=AUDIO,GROUP-ID="234",NAME="Default",DEFAULT=YES,AUTOSELECT=YES
#EXT-X-MEDIA:URI="{pl}/itag/599/playlist/index.m3u8",TYPE=AUDIO,GROUP-ID="599",NAME="Opus",DEFAULT=YES,AUTOSELECT=YES
#EXT-X-STREAM-INF:BANDWIDTH=343738,CODECS="avc1.4D4015,mp4a.40.5",RESOLUTION=426x240,AUDIO="233"
{pl}/itag/229/playlist/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=3860064,CODECS="avc1.4D4020,mp4a.40.2",RESOLUTION=1280x720,FRAME-RATE=60,AUDIO="234"
{pl}/itag/311/playlist/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=6320542,CODECS="avc1.64002A,mp4a.40.2",RESOLUTION=1920x1080,FRAME-RATE=60,AUDIO="234"
{pl}/itag/312/playlist/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=9000000,CODECS="avc1.640032,mp4a.40.2",RESOLUTION=2560x1440,AUDIO="234"
{pl}/itag/999/playlist/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=2783508,CODECS="vp09.00.40.08,mp4a.40.2",RESOLUTION=1280x720,AUDIO="234"
{pl}/itag/612/playlist/index.m3u8
#EXT-X-STREAM-INF:BANDWIDTH=926609,CODECS="av01.0.08M.08,opus",RESOLUTION=1280x720,AUDIO="599"
{pl}/itag/398/playlist/index.m3u8
#EXT-X-I-FRAME-STREAM-INF:BANDWIDTH=1000,URI="{pl}/itag/311/iframes.m3u8"
{extra}"""


def media_text(gen: int, itag: str, n: int = 4) -> str:
    out = ["#EXTM3U", "#EXT-X-VERSION:3", "#EXT-X-PLAYLIST-TYPE:VOD", "#EXT-X-TARGETDURATION:6"]
    for i in range(n):
        out += ["#EXTINF:5.0,", f"{GV}/videoplayback/gen/{gen}/itag/{itag}/sig/x/slices%3D{i}/gosq/{i}/file/seg.ts"]
    return "\n".join(out + ["#EXT-X-ENDLIST", ""])


def _streamed(status: int, data: bytes, headers: dict | None = None) -> httpx.Response:
    # Given `content`, httpx reads the body up front; the relay wants a stream.
    return httpx.Response(status, stream=httpx.ByteStream(data),
                          headers={"Content-Length": str(len(data)), **(headers or {})})


class Upstream:
    """googlevideo as far as these tests need it. Each resolution hands out the
    URLs of a new generation; `refuse` makes the old ones answer 403."""

    def __init__(self):
        self.requests: list[httpx.Request] = []
        self.refuse: set[int] = set()
        self.redirect_to: str | None = None
        self.progressive = bytes(range(256)) * 40

    def __call__(self, request: httpx.Request) -> httpx.Response:
        self.requests.append(request)
        url = str(request.url)
        gen = int(url.split("/gen/")[1].split("/")[0]) if "/gen/" in url else 0
        if gen in self.refuse:
            return httpx.Response(403)
        if self.redirect_to and "/videoplayback" in url:
            return httpx.Response(302, headers={"Location": self.redirect_to})
        if "hls_variant" in url:
            return httpx.Response(200, text=master_text(gen))
        if "hls_playlist" in url:
            itag = url.split("/itag/")[1].split("/")[0]
            return httpx.Response(200, text=media_text(gen, itag))
        if "/seg.ts" in url:
            return _streamed(200, f"segment {url.split('/itag/')[1]}".encode())
        if "itag=18" in url:
            data = self.progressive
            rng = request.headers.get("Range")
            if rng:
                a, _, b = rng.removeprefix("bytes=").partition("-")
                start, end = int(a), int(b) if b else len(data) - 1
                return _streamed(206, data[start:end + 1], {
                    "Content-Range": f"bytes {start}-{end}/{len(data)}", "Content-Type": "video/mp4"})
            return _streamed(200, data, {"Content-Type": "video/mp4"})
        return httpx.Response(404)

    def paths(self, needle: str) -> list[str]:
        return [str(r.url) for r in self.requests if needle in str(r.url)]


class Extractor:
    def __init__(self):
        self.calls: list[str] = []
        self.live_status = "not_live"
        self.delay = 0.0

    def __call__(self, video_id: str) -> dict:
        self.calls.append(video_id)
        if self.delay:
            time.sleep(self.delay)
        gen = len(self.calls)
        exp = int(time.time()) + 6 * 3600
        manifest = f"{MANIFEST}/hls_variant/expire/{exp}/gen/{gen}/file/index.m3u8"
        return {
            "title": "A video", "channel": "Someone", "duration": 3802,
            "thumbnail": f"https://i.ytimg.com/vi/{video_id}/maxresdefault.jpg",
            "categories": ["Gaming"], "live_status": self.live_status,
            "formats": [
                {"format_id": "233", "protocol": "m3u8_native", "vcodec": "none", "manifest_url": manifest},
                {"format_id": "311", "protocol": "m3u8_native", "vcodec": "avc1.4D4020", "manifest_url": manifest},
                {"format_id": "18", "protocol": "https", "vcodec": "avc1.42001E",
                 "url": f"{GV}/videoplayback?expire={exp}&gen={gen}&itag=18"},
            ],
        }


@pytest.fixture(autouse=True)
def fakes(monkeypatch):
    up, ex = Upstream(), Extractor()
    monkeypatch.setattr(vs, "_transport", httpx.MockTransport(up))
    monkeypatch.setattr(vs, "_extract", ex)
    for state in (vs._cache, vs._inflight, vs._streams, vs._client_state, video_routes._sessions):
        state.clear()
    vs._streams_total["n"] = 0
    yield up, ex
    vs._cache.clear()
    vs._client_state.clear()


@pytest.fixture
def up(fakes):
    return fakes[0]


@pytest.fixture
def ex(fakes):
    return fakes[1]


@pytest.fixture
def user(new_session):
    sid, uid = new_session(role="USER")
    mt, _ = media_token.mint(uid, sid)
    return {"sid": sid, "uid": uid, "mt": mt}


def open_video(user, video_id=VID) -> dict:
    r = client.get(f"/api/video/{video_id}", params={"mt": user["mt"]})
    assert r.status_code == 200, r.text
    return r.json()


def base(info: dict) -> str:
    return info["hls"].removesuffix("/master.m3u8")


# ── Manifests ──────────────────────────────────────────────────────────────────


def test_master_keeps_h264_up_to_1080_and_their_audio():
    m = vs.parse_master(master_text(1), f"{MANIFEST}/hls_variant/x", 1080)
    text = m.render()
    assert [v.itag for v in m.variants] == ["229", "311", "312"]
    assert sorted(m.renditions) == ["229", "233", "234", "311", "312"]
    assert 'URI="233.m3u8"' in text and 'URI="234.m3u8"' in text
    assert "599" not in text and "vp09" not in text and "av01" not in text and "I-FRAME" not in text
    assert "googlevideo" not in text
    assert text.splitlines()[:2] == ["#EXTM3U", "#EXT-X-INDEPENDENT-SEGMENTS"]
    assert text.count("#EXT-X-STREAM-INF") == 3 and "\n311.m3u8\n" in text


def test_master_lower_cap_and_single_variant():
    m = vs.parse_master(master_text(1), f"{MANIFEST}/hls_variant/x", 1080)
    assert m.render(720).count("#EXT-X-STREAM-INF") == 2
    # Nothing that small: the smallest one, and only the audio it uses.
    low = m.render(144)
    assert low.count("#EXT-X-STREAM-INF") == 1 and "229.m3u8" in low and "234.m3u8" not in low
    one = m.render(720, single=True)
    assert one.count("#EXT-X-STREAM-INF") == 1 and "311.m3u8" in one
    assert 'URI="234.m3u8"' in one and 'URI="233.m3u8"' not in one
    assert vs.parse_master(master_text(1), "x", 100) is None


def _vp9(itag: int, size: str, codec: str = "vp09.00.51.08", more: str = "") -> str:
    return (f'#EXT-X-STREAM-INF:BANDWIDTH={itag}0000,CODECS="{codec},mp4a.40.2",RESOLUTION={size},AUDIO="234"{more}\n'
            f"{MANIFEST}/hls_playlist/gen/1/itag/{itag}/playlist/index.m3u8\n")


def test_past_1080_there_is_vp9_for_who_asks():
    extra = (_vp9(617, "1920x1080") + _vp9(623, "2560x1440", more=",VIDEO-RANGE=SDR") + _vp9(628, "3840x2160")
             + _vp9(642, "3840x2160", "vp09.02.51.10.01.09.16.09.00", ",VIDEO-RANGE=PQ") + _vp9(700, "7680x4320"))
    m = vs.parse_master(master_text(1, extra), f"{MANIFEST}/hls_variant/x", 1080)
    assert m.qualities() == [2160, 1440, 1080, 720, 240]
    assert sorted(m.renditions) == ["229", "233", "234", "311", "312", "623", "628"]
    # Every phone and browser gets what it always did.
    assert "vp09" not in m.render() and "vp09" not in m.render(1080)
    assert "628.m3u8" in m.render(2160, single=True)
    assert "623.m3u8" in m.render(1440, single=True)
    assert "312.m3u8" in m.render(1080, single=True)
    # A video with nothing taller gives its best H.264.
    plain = vs.parse_master(master_text(1), f"{MANIFEST}/hls_variant/x", 1080)
    assert "312.m3u8" in plain.render(2160, single=True)


def test_a_wide_film_in_4k_goes_by_its_width():
    text = "\n".join([
        "#EXTM3U",
        '#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.64002A,mp4a.40.2",RESOLUTION=1920x800', f"{MANIFEST}/hls_playlist/itag/270/index.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=2,CODECS="vp09.00.50.08,mp4a.40.2",RESOLUTION=2560x1066', f"{MANIFEST}/hls_playlist/itag/623/index.m3u8",
        '#EXT-X-STREAM-INF:BANDWIDTH=3,CODECS="vp09.00.51.08,mp4a.40.2",RESOLUTION=3840x1600', f"{MANIFEST}/hls_playlist/itag/628/index.m3u8",
    ]) + "\n"
    m = vs.parse_master(text, f"{MANIFEST}/hls_variant/x", 1080)
    assert m.qualities() == [2160, 1440, 1080]
    assert [m.render(q, single=True).splitlines()[-1] for q in (2160, 1440, 1080)] == ["628.m3u8", "623.m3u8", "270.m3u8"]


def _xtags(acont: str) -> str:
    # What YouTube writes: a protobuf with acont and lang, in base64.
    raw = b"\n" + bytes([7 + len(acont)]) + b"\n\x05acont\x12" + bytes([len(acont)]) + acont.encode()
    return base64.b64encode(raw).decode()


def test_master_keeps_one_variant_per_itag_with_the_original_audio():
    inf = '#EXT-X-STREAM-INF:BANDWIDTH={bw},CODECS="mp4a.40.2,avc1.64002A",RESOLUTION=1920x1080{tags}'
    url = f"{MANIFEST}/hls_playlist/itag/301/{{track}}/index.m3u8"
    text = "\n".join([
        "#EXTM3U",
        inf.format(bw=7205989, tags=""), url.format(track="default"),
        inf.format(bw=7205819, tags=f',YT-EXT-XTAGS="{_xtags("dubbed-auto")}"'), url.format(track="dubbed"),
        inf.format(bw=7205989, tags=f',YT-EXT-XTAGS="{_xtags("original")}"'), url.format(track="original"),
    ]) + "\n"
    m = vs.parse_master(text, f"{MANIFEST}/hls_variant/x", 1080)
    assert [v.itag for v in m.variants] == ["301"]
    assert m.render().count("#EXT-X-STREAM-INF") == 1
    assert m.renditions["301"].endswith("/original/index.m3u8")
    # With only the default and a dub, the default.
    no_original = "\n".join(text.splitlines()[:5]) + "\n"
    assert vs.parse_master(no_original, f"{MANIFEST}/hls_variant/x", 1080).renditions["301"].endswith("/default/index.m3u8")


def test_master_drops_what_points_off_googlevideo():
    evil = '#EXT-X-STREAM-INF:BANDWIDTH=1,CODECS="avc1.4D401E,mp4a.40.2",RESOLUTION=640x360,AUDIO="234"\nhttps://evil.example/itag/230/x.m3u8\n'
    m = vs.parse_master(master_text(1, extra=evil), f"{MANIFEST}/hls_variant/x", 1080)
    assert "230" not in m.renditions and "evil" not in m.render()


def test_media_playlist_is_rewritten_and_kept_compact():
    text = media_text(3, "311", n=5).replace(
        "#EXT-X-TARGETDURATION:6",
        f'#EXT-X-TARGETDURATION:6\n#EXT-X-MAP:URI="{GV}/videoplayback/init.mp4"\n#EXT-X-PRELOAD-HINT:TYPE=PART,URI="{GV}/p"')
    pl = vs.parse_media(text, f"{MANIFEST}/hls_playlist/x", "311")
    lines = pl.text.splitlines()
    assert '#EXT-X-MAP:URI="311/0.mp4"' in lines
    assert [ln for ln in lines if not ln.startswith("#")] == [f"311/{i}.ts" for i in range(1, 6)]
    assert "PRELOAD-HINT" not in pl.text and "googlevideo" not in pl.text
    assert pl.url(3) == f"{GV}/videoplayback/gen/3/itag/311/sig/x/slices%3D2/gosq/2/file/seg.ts"
    plain = vs.parse_media(media_text(3, "311", n=5), f"{MANIFEST}/x", "311")
    assert plain.suffixes[2] == "2/gosq/2/file/seg.ts"


def test_media_playlist_pointing_elsewhere_is_refused():
    with pytest.raises(vs.UpstreamFailed):
        vs.parse_media(media_text(1, "311") + "http://169.254.169.254/latest\n", f"{MANIFEST}/x", "311")


@pytest.mark.parametrize("url,ok", [
    (f"{GV}/videoplayback?itag=18", True),
    ("https://manifest.googlevideo.com/api/manifest/x", True),
    ("http://rr1---sn-abc.googlevideo.com/videoplayback", False),
    ("https://googlevideo.com.evil.example/x", False),
    ("https://evil.example/googlevideo.com", False),
    ("https://rr1.googlevideo.com@evil.example/x", False),
    ("https://user@rr1.googlevideo.com/x", False),
    ("https://rr1.googlevideo.com:8443/x", False),
    ("https://169.254.169.254/latest", False),
    ("file:///etc/passwd", False),
    (None, False),
])
def test_only_googlevideo_is_fetched(url, ok):
    assert vs.allowed_upstream(url) is ok


# ── Endpoints ──────────────────────────────────────────────────────────────────


def test_json_needs_credentials():
    assert client.get(f"/api/video/{VID}").status_code == 401
    assert client.get(f"/api/video/{VID}", params={"mt": "forged.token"}).status_code == 401


def test_json_rejects_bad_ids(user):
    assert client.get("/api/video/short", params={"mt": user["mt"]}).status_code == 400


def test_a_whole_viewing(user, up, ex):
    info = open_video(user)
    assert info["title"] == "A video" and info["channel"] == "Someone" and info["duration_sec"] == 3802
    assert info["is_music"] is False
    assert info["progressive"].endswith("/progressive.mp4")
    assert info["expires_in"] == 6 * 3600
    b = base(info)
    assert b.startswith(f"/api/video/{VID}/p/")

    r = client.get(info["hls"])
    assert r.status_code == 200 and r.headers["content-type"] == "application/vnd.apple.mpegurl"
    assert r.headers["access-control-allow-origin"] == "*"
    assert "311.m3u8" in r.text

    r = client.get(f"{b}/311.m3u8")
    assert r.status_code == 200 and "311/2.ts" in r.text and "googlevideo" not in r.text

    r = client.get(f"{b}/311/2.ts")
    assert r.status_code == 200 and r.content == b"segment 311/sig/x/slices%3D2/gosq/2/file/seg.ts"
    assert r.headers["content-type"] == "video/mp2t"
    assert r.headers["access-control-allow-origin"] == "*"

    # Nothing re-resolved, one fetch per playlist.
    assert ex.calls == [VID]
    client.get(f"{b}/311/3.ts")
    assert len(up.paths("/itag/311/playlist")) == 1


def test_nothing_is_written_to_the_catalog(user):
    tables = ("tracks", "track_owners", "plays", "listen_events", "jobs", "playlists", "playlist_tracks")

    def counts():
        c = db._get_conn()
        return {t: c.execute(f"SELECT COUNT(*) FROM {t}").fetchone()[0] for t in tables}

    before = counts()
    info = open_video(user)
    client.get(f"{base(info)}/311.m3u8")
    client.get(f"{base(info)}/311/0.ts")
    client.get(info["progressive"])
    assert counts() == before


def test_playback_routes_take_only_their_own_token(user, new_session):
    info = open_video(user)
    b = base(info)
    vt = b.rsplit("/", 1)[1]
    # The stream token, the cookie: not here.
    assert client.get(f"/api/video/{VID}/p/{user['mt']}/master.m3u8").status_code == 401
    r = client.get(f"/api/video/{VID}/p/x/master.m3u8", cookies={"ytdl_session": user["sid"]})
    assert r.status_code == 401 and r.headers["access-control-allow-origin"] == "*"
    # Another video's path with this token.
    assert client.get(f"/api/video/{OTHER}/p/{vt}/master.m3u8").status_code == 401
    # Tampered.
    body, sig = vt.split(".")
    forged = body[:-1] + ("B" if body[-1] == "A" else "A")
    assert client.get(f"/api/video/{VID}/p/{forged}.{sig}/master.m3u8").status_code == 401
    # Expired.
    old, _ = media_token.mint(user["uid"], user["sid"], media_token.SCOPE_VIDEO, video_id=VID, ttl=-10)
    assert client.get(f"/api/video/{VID}/p/{old}/master.m3u8").status_code == 401


def test_logout_stops_the_stream(user):
    info = open_video(user)
    assert client.get(info["hls"]).status_code == 200
    db.delete_session(user["sid"])
    video_routes._sessions.clear()  # what a minute does
    assert client.get(info["hls"]).status_code == 401


def test_token_outlives_the_video():
    v = vs.Video(VID, None, None, 3802, None, False, None, None, 0)
    assert vs.token_ttl(v) == 6 * 3600
    v.duration = 5 * 3600
    assert vs.token_ttl(v) == 10 * 3600
    v.duration = 20 * 3600
    assert vs.token_ttl(v) == 24 * 3600
    v.duration = None
    assert vs.token_ttl(v) == 6 * 3600


def test_video_tokens_need_their_video():
    with pytest.raises(ValueError):
        media_token.mint("u", "s", media_token.SCOPE_VIDEO)
    with pytest.raises(ValueError):
        media_token.mint("u", "s", media_token.SCOPE_STREAM, video_id=VID)
    token, ttl = media_token.mint("u", "s", media_token.SCOPE_VIDEO, video_id=VID, ttl=100)
    assert ttl == 100 and media_token.verify(token, scope=media_token.SCOPE_VIDEO)["vid"] == VID
    assert media_token.verify(token) is None  # not a stream token


def test_no_url_is_taken_from_the_request(user, up):
    b = base(open_video(user))
    # An itag YouTube has but the master dropped (VP9), one it doesn't have, an
    # index past the end: all refused without fetching anything.
    seen = len(up.requests)
    assert client.get(f"{b}/612.m3u8").status_code == 404
    assert client.get(f"{b}/612/0.ts").status_code == 404
    assert client.get(f"{b}/311/4.ts").status_code == 404
    assert client.get(f"{b}/311/-1.ts").status_code == 400
    assert client.get(f"{b}/311/0.ts/x").status_code == 404
    assert client.get(f"{b}/https%3A%2F%2Fevil.example%2Fx.m3u8").status_code == 404
    assert [r for r in up.requests[seen:] if "/videoplayback" in str(r.url)] == []


def test_a_redirect_off_googlevideo_is_not_followed(user, up):
    b = base(open_video(user))
    up.redirect_to = "https://evil.example/steal"
    assert client.get(f"{b}/311/0.ts").status_code == 502
    assert up.paths("evil.example") == []


def test_range_is_passed_through(user, up):
    info = open_video(user)
    r = client.get(info["progressive"], headers={"Range": "bytes=100-199"})
    assert r.status_code == 206
    assert r.headers["content-range"] == f"bytes 100-199/{len(up.progressive)}"
    assert r.content == up.progressive[100:200]
    assert r.headers["accept-ranges"] == "bytes" and r.headers["content-type"] == "video/mp4"
    assert up.requests[-1].headers["Range"] == "bytes=100-199"
    # A range we don't pass on: the whole file.
    r = client.get(info["progressive"], headers={"Range": "bytes=0-1,5-9"})
    assert r.status_code == 200 and "Range" not in up.requests[-1].headers
    # Segments pass it on too.
    client.get(f"{base(info)}/311/1.ts", headers={"Range": "bytes=0-"})
    assert up.requests[-1].headers["Range"] == "bytes=0-"


def test_expired_resolution_is_resolved_again_and_urls_keep_working(user, up, ex):
    info = open_video(user)
    b = base(info)
    assert client.get(f"{b}/311/1.ts").status_code == 200
    vs._cache[VID].expires = time.time() - 1
    r = client.get(f"{b}/311/1.ts")
    assert r.status_code == 200 and ex.calls == [VID, VID]
    assert "/gen/2/" in up.paths("/seg.ts")[-1]


def test_refused_urls_are_resolved_again_once(user, up, ex):
    info = open_video(user)
    b = base(info)
    client.get(f"{b}/311.m3u8")
    up.refuse.add(1)
    vs._cache[VID].resolved_at -= 120
    r = client.get(f"{b}/311/0.ts")
    assert r.status_code == 200 and len(ex.calls) == 2
    assert client.get(info["progressive"]).status_code == 200
    # Refused again within the minute: no new resolution, the player gets 502.
    up.refuse.add(2)
    assert client.get(f"{b}/311/1.ts").status_code == 502
    assert len(ex.calls) == 2


def test_a_failed_master_is_not_kept_for_long(user, up, ex):
    up.refuse.add(1)
    info = open_video(user)
    assert info["hls"] is None and info["progressive"]
    assert vs._cache[VID].expires < time.time() + 120
    vs._cache[VID].expires = time.time() - 1
    assert open_video(user)["hls"] and len(ex.calls) == 2


def test_one_resolution_for_concurrent_requests(ex):
    ex.delay = 0.2

    async def many():
        return await asyncio.gather(*(vs.resolve(VID) for _ in range(5)))

    got = asyncio.run(many())
    assert ex.calls == [VID] and all(v is got[0] for v in got)
    assert vs._inflight == {}


def test_only_a_resolution_is_charged(user, monkeypatch):
    monkeypatch.setattr(routes, "_extraction_limiter", rate_limit.SlidingWindowLimiter(1, 60))
    open_video(user)
    open_video(user)  # cached: free
    r = client.get(f"/api/video/{OTHER}", params={"mt": user["mt"]})
    assert r.status_code == 429 and "retry-after" in r.headers


def test_live_streams_are_refused(user, ex):
    ex.live_status = "is_live"
    assert client.get(f"/api/video/{VID}", params={"mt": user["mt"]}).status_code == 422


def test_yt_dlp_errors_map_to_codes(user, monkeypatch):
    def unavailable(video_id):
        raise vs.Unavailable("video unavailable")

    monkeypatch.setattr(vs, "_extract", unavailable)
    assert client.get(f"/api/video/{VID}", params={"mt": user["mt"]}).status_code == 404


def test_transfers_are_capped(monkeypatch):
    monkeypatch.setattr(vs.config, "VIDEO_STREAMS_PER_USER", 2)
    monkeypatch.setattr(vs.config, "VIDEO_STREAMS_MAX", 3)
    a1, a2 = vs.acquire_stream("a"), vs.acquire_stream("a")
    with pytest.raises(vs.UserBusy):
        vs.acquire_stream("a")
    b1 = vs.acquire_stream("b")
    with pytest.raises(vs.ServerBusy):
        vs.acquire_stream("c")
    a1()
    a1()  # twice is once
    assert vs._streams == {"a": 1, "b": 1} and vs._streams_total["n"] == 2
    a2(), b1()
    assert vs._streams == {} and vs._streams_total["n"] == 0


def test_a_finished_transfer_gives_its_slot_back(user, monkeypatch):
    monkeypatch.setattr(vs.config, "VIDEO_STREAMS_PER_USER", 1)
    b = base(open_video(user))
    for n in range(3):
        assert client.get(f"{b}/311/{n}.ts").status_code == 200
    assert vs._streams_total["n"] == 0


def test_max_height_is_checked(user):
    info = open_video(user)
    assert client.get(info["hls"], params={"max_height": "720"}).text.count("#EXT-X-STREAM-INF") == 2
    assert client.get(info["hls"], params={"single": "1"}).text.count("#EXT-X-STREAM-INF") == 1
    assert client.get(info["hls"], params={"max_height": "abc"}).status_code == 400
    assert client.get(info["hls"], params={"max_height": "4320"}).status_code == 400
    assert client.get(info["hls"], params={"single": "yes"}).status_code == 400
