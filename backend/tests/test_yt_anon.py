"""Listings (searches, mixes, album pages) go out without the server's YouTube
cookies and only retry with them when YouTube asks to sign in; downloads and
streams keep them. The YouTube Music history sync can use its own account."""
import base64
import importlib
import logging
import os
import stat
import tempfile

import pytest
import yt_dlp
from yt_dlp.utils import DownloadError

from src import config, explore, search, video_stream, ytm_sync, ytmusic
from src import ytDownloaderFunctions as ytf
from src.api import admin_routes, routes
from src.auth import CurrentUser

BOT_CHECK = (
    "ERROR: [youtube:search] anon: Sign in to confirm you’re not a bot. Use "
    "--cookies-from-browser or --cookies for the authentication. See  "
    "https://github.com/yt-dlp/yt-dlp/wiki/FAQ#how-do-i-pass-cookies-to-yt-dlp  "
    "for how to manually pass cookies"
)
JAR = "# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSAPISID\t{}\n"


@pytest.fixture
def account(monkeypatch, tmp_path):
    """The server's yt-dlp cookies, as a file. Returns its path."""
    jar = tmp_path / "server-cookies.txt"
    jar.write_text(JAR.format("server"))
    monkeypatch.delenv("YT_COOKIES_DATA", raising=False)
    monkeypatch.setenv("YT_COOKIES_FILE", str(jar))
    return str(jar)


@pytest.fixture
def no_account(monkeypatch):
    monkeypatch.delenv("YT_COOKIES_DATA", raising=False)
    monkeypatch.delenv("YT_COOKIES_FILE", raising=False)
    monkeypatch.setattr(ytf, "_PROJECT_ROOT", "/nonexistent")


@pytest.fixture
def ydl(monkeypatch):
    """yt-dlp faked. `answer(url, params)` is set by the test; every call is
    recorded as (url, params). Background refreshes other tests left running
    can land here too, so assertions filter by url."""
    state = {"answer": lambda url, params: {"entries": []}, "calls": []}

    class FakeYDL:
        def __init__(self, params):
            self.params = params

        def __enter__(self):
            return self

        def __exit__(self, *exc):
            return False

        def extract_info(self, url, download=True, process=True):
            state["calls"].append((url, self.params))
            return state["answer"](url, self.params)

        def download(self, urls):
            state["calls"].append((urls[0], self.params))
            return 0

    monkeypatch.setattr(yt_dlp, "YoutubeDL", FakeYDL)
    return state


def _calls_for(state, needle):
    return [params for url, params in state["calls"] if needle in url]


def test_listings_go_out_without_the_cookies(account, ydl, monkeypatch):
    for cache in ("_SEARCH_CACHE", "_RELATED_CACHE"):
        monkeypatch.setattr(search, cache, search._TTLCache(ttl_seconds=60))
    monkeypatch.setattr(search, "_ytm_album_ids", lambda q, limit: None)

    search.search("anonsearch")
    search.related("anonmixseed")
    search._extract_album_raw("MPREbAnonAlbum")
    search._search_album_ids("anonalbums", 3)

    for needle in ("ytsearch20:anonsearch", "list=RDanonmixseed", "MPREbAnonAlbum", "q=anonalbums"):
        calls = _calls_for(ydl, needle)
        assert len(calls) == 1, needle
        params = calls[0]
        assert "cookiefile" not in params and "cookiesfrombrowser" not in params, needle
        # Everything else _get_cookie_opts sets is still there.
        assert params["cachedir"] == config.YTDLP_CACHE_DIR
        assert params["js_runtimes"] and params["retries"] == 5
        assert params["extract_flat"] == "in_playlist"


def test_a_sign_in_check_is_asked_again_with_the_cookies(account, ydl, caplog):
    def answer(url, params):
        if "cookiefile" not in params:
            raise DownloadError(BOT_CHECK)
        return {"entries": [{"id": "abc"}]}

    ydl["answer"] = answer
    before = ytf.anon_fallback_stats()["count"]
    with caplog.at_level(logging.INFO, logger="uvicorn.error"):
        info = ytf.extract_listing("ytsearch5:botcheck", {"quiet": True})

    assert info == {"entries": [{"id": "abc"}]}
    calls = _calls_for(ydl, "ytsearch5:botcheck")
    assert [p.get("cookiefile") for p in calls] == [None, account]
    assert all(p["quiet"] for p in calls)
    stats = ytf.anon_fallback_stats()
    assert stats["count"] == before + 1 and stats["last_at"]
    assert "ytsearch5:botcheck asked to sign in" in caplog.text


@pytest.mark.parametrize("error", [
    "ERROR: [youtube:tab] PLnope: The playlist does not exist.",
    "ERROR: [youtube] abcdefghijk: Video unavailable. This video has been removed by the uploader",
    "ERROR: [youtube:search] q: Unable to download API page: <urlopen error [Errno -3] "
    "Temporary failure in name resolution> (caused by TransportError('...'))",
    "ERROR: [youtube:search] q: HTTP Error 404: Not Found",
])
def test_other_failures_are_not_retried_with_the_cookies(account, ydl, error):
    def answer(url, params):
        raise DownloadError(error)

    ydl["answer"] = answer
    before = ytf.anon_fallback_stats()["count"]
    with pytest.raises(DownloadError):
        ytf.extract_listing("ytsearch5:plainfailure", {})
    assert len(_calls_for(ydl, "ytsearch5:plainfailure")) == 1
    assert ytf.anon_fallback_stats()["count"] == before


def test_without_cookies_a_sign_in_check_just_fails(no_account, ydl):
    def answer(url, params):
        raise DownloadError(BOT_CHECK)

    ydl["answer"] = answer
    before = ytf.anon_fallback_stats()["count"]
    with pytest.raises(DownloadError, match="not a bot"):
        ytf.extract_listing("ytsearch5:nocookies", {})
    assert len(_calls_for(ydl, "ytsearch5:nocookies")) == 1
    assert ytf.anon_fallback_stats()["count"] == before


@pytest.mark.parametrize("text, check", [
    (BOT_CHECK, True),
    ("Sign in to confirm your age. This video may be inappropriate for some users.", True),
    ("This video is only available for registered users. Use --cookies-from-browser or --cookies", True),
    ("Login details are needed to download this content.", True),
    ("playability status: LOGIN_REQUIRED", True),
    ("The playlist does not exist.", False),
    ("Video unavailable", False),
    ("HTTP Error 429: Too Many Requests", False),
    ("Read timed out.", False),
])
def test_what_counts_as_a_sign_in_check(text, check):
    assert ytf.is_sign_in_check(DownloadError(text)) is check


def test_downloads_and_streams_still_carry_the_cookies(account, ydl, tmp_path):
    ydl["answer"] = lambda url, params: {"id": "x", "formats": []}
    ytf.download_audio_only("https://www.youtube.com/watch?v=dlcookie001", "bestaudio", str(tmp_path))
    video_stream._extract("strmcookie1")

    for needle in ("v=dlcookie001", "v=strmcookie1"):
        calls = _calls_for(ydl, needle)
        assert len(calls) == 1, needle
        assert calls[0]["cookiefile"] == account, needle


def test_youtube_music_listing_clients_carry_no_account(monkeypatch):
    built = []

    class FakeYTMusic:
        def __init__(self, *args, **kwargs):
            built.append((args, kwargs))

    import ytmusicapi

    monkeypatch.setattr(ytmusicapi, "YTMusic", FakeYTMusic)
    monkeypatch.setattr(config, "YTMUSIC_ENABLED", True)
    monkeypatch.setattr(ytmusic, "_client", None)
    monkeypatch.setattr(ytmusic, "_client_tried", False)
    monkeypatch.setattr(explore, "_clients", {})

    assert isinstance(ytmusic._get_client(), FakeYTMusic)
    assert isinstance(explore._client("es"), FakeYTMusic)
    assert len(built) == 2
    for args, kwargs in built:
        assert not args and "auth" not in kwargs and "oauth_credentials" not in kwargs


def test_admin_system_shows_the_fallback_count(monkeypatch):
    monkeypatch.setattr(routes, "_run_extraction_probe", lambda: {"ok": True, "error": None, "checked_at": 0})
    admin = CurrentUser(session_id="s", user_id="u-anon-admin", username="u-anon-admin", role="ADMIN")
    got = admin_routes.system(user=admin)["cookies"]["listing_fallbacks"]
    assert got == ytf.anon_fallback_stats()
    assert set(got) == {"count", "last_at"}


# ── YouTube Music history sync account ────────────────────────────────────────

def _b64(text: str) -> str:
    return base64.b64encode(text.encode()).decode()


@pytest.fixture
def sync_env(monkeypatch, tmp_path):
    """Sync cookies unset, decoded files kept in tmp_path, a server account."""
    monkeypatch.setattr(tempfile, "tempdir", str(tmp_path))
    monkeypatch.setattr(ytm_sync, "_data_file", {"data": None, "path": None, "error": None})
    monkeypatch.setattr(config, "YTM_SYNC_COOKIES_DATA", "")
    monkeypatch.setattr(config, "YTM_SYNC_COOKIES_FILE", "")
    server = tmp_path / "server.txt"
    server.write_text(JAR.format("server"))
    monkeypatch.delenv("YT_COOKIES_DATA", raising=False)
    monkeypatch.setenv("YT_COOKIES_FILE", str(server))
    file_jar = tmp_path / "sync-file.txt"
    file_jar.write_text(JAR.format("fromfile"))
    return {"server": str(server), "file": str(file_jar)}


def test_sync_cookies_data_is_decoded_to_a_private_file_and_wins(sync_env, monkeypatch):
    monkeypatch.setattr(config, "YTM_SYNC_COOKIES_FILE", sync_env["file"])
    monkeypatch.setattr(config, "YTM_SYNC_COOKIES_DATA", _b64(JAR.format("owner")))

    path = ytm_sync.cookies_path()
    assert path not in (sync_env["file"], sync_env["server"])
    with open(path) as f:
        assert f.read() == JAR.format("owner")
    assert stat.S_IMODE(os.stat(path).st_mode) & 0o077 == 0
    assert ytm_sync.cookies_path() == path, "decoded once, not on every call"

    seen = {}
    import ytmusicapi

    monkeypatch.setattr(ytmusicapi, "YTMusic", lambda auth=None, **kw: seen.setdefault("auth", auth))
    ytm_sync._client()
    assert "SAPISID=owner" in seen["auth"]["cookie"]


def test_changing_the_sync_cookies_data_replaces_the_old_copy(sync_env, monkeypatch):
    monkeypatch.setattr(config, "YTM_SYNC_COOKIES_DATA", _b64(JAR.format("first")))
    first = ytm_sync.cookies_path()
    monkeypatch.setattr(config, "YTM_SYNC_COOKIES_DATA", _b64(JAR.format("second")))
    second = ytm_sync.cookies_path()
    assert second != first and not os.path.exists(first)
    with open(second) as f:
        assert "second" in f.read()


def test_unreadable_sync_cookies_data_does_not_fall_back(sync_env, monkeypatch):
    monkeypatch.setattr(config, "YTM_SYNC_COOKIES_FILE", sync_env["file"])
    monkeypatch.setattr(config, "YTM_SYNC_COOKIES_DATA", "not base64 at all!")
    assert ytm_sync.cookies_path() is None
    assert not ytm_sync.available()
    with pytest.raises(ytm_sync.SyncError, match="YTDL_YTM_SYNC_COOKIES_DATA could not be read"):
        ytm_sync._client()


def test_sync_cookies_without_data_use_the_file_then_the_server_account(sync_env, monkeypatch):
    monkeypatch.setattr(config, "YTM_SYNC_COOKIES_FILE", sync_env["file"])
    assert ytm_sync.cookies_path() == sync_env["file"]
    monkeypatch.setattr(config, "YTM_SYNC_COOKIES_FILE", "")
    assert ytm_sync.cookies_path() == sync_env["server"]


def test_config_reads_the_sync_cookies_data_variable(monkeypatch):
    monkeypatch.setenv("YTDL_YTM_SYNC_COOKIES_DATA", "c29tZQ==")
    try:
        importlib.reload(config)
        assert config.YTM_SYNC_COOKIES_DATA == "c29tZQ=="
    finally:
        monkeypatch.delenv("YTDL_YTM_SYNC_COOKIES_DATA")
        importlib.reload(config)
    assert config.YTM_SYNC_COOKIES_DATA == ""
