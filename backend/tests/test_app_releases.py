import httpx
import pytest
from fastapi.testclient import TestClient

from src import app_releases
from src.api.routes import app

client = TestClient(app)

REPO = "https://github.com/RafitolMG/ytDownloader"


def _asset(tag, name, digest="sha256:" + "ab" * 32):
    return {
        "name": name,
        "state": "uploaded",
        "size": 1234,
        "digest": digest,
        "browser_download_url": f"{REPO}/releases/download/{tag}/{name}",
    }


def _release(tag, *names, draft=False, prerelease=False, published="2026-12-11T18:43:21Z"):
    return {
        "tag_name": tag,
        "draft": draft,
        "prerelease": prerelease,
        "published_at": published,
        "html_url": f"{REPO}/releases/tag/{tag}",
        "body": f"notes for {tag}",
        "assets": [_asset(tag, n) for n in names],
    }


RELEASES = [
    _release("mobile-v1.2.0", "YTDL-android.apk", "YTDL-ios.ipa", draft=True),
    _release("desktop-v1.0.5", "YTDL-linux-x86_64.AppImage", "YTDL-windows-x64-setup.exe"),
    _release("mobile-v1.1.0", "YTDL-android.apk", "YTDL-ios.ipa"),
    _release("desktop-v1.0.10", "YTDL-linux-x86_64.AppImage", published="2026-12-01T00:00:00Z"),
    _release("mobile-v1.3.0-beta", "YTDL-android.apk"),
    _release("desktop-v2.0.0", "YTDL-linux-x86_64.AppImage", prerelease=True),
    _release("v1.0.0"),
    _release("mobile-v1.0.0", "YTDL-android.apk"),
]


@pytest.fixture(autouse=True)
def fresh_cache():
    app_releases._reset_for_tests()
    yield
    app_releases._reset_for_tests()


@pytest.fixture
def github(monkeypatch):
    """Stands in for GitHub; `calls` records the ETag each request sent."""
    state = {"releases": RELEASES, "etag": '"gh-1"', "calls": [], "fail": False}

    def fake_fetch(gh_etag):
        state["calls"].append(gh_etag)
        if state["fail"]:
            raise httpx.ConnectError("down")
        if gh_etag == state["etag"]:
            return 304, None, gh_etag
        return 200, state["releases"], state["etag"]

    monkeypatch.setattr(app_releases, "_fetch", fake_fetch)
    return state


def test_newest_by_version_skipping_drafts_prereleases_and_other_tags():
    r = app_releases.parse(RELEASES)
    assert r["desktop"]["version"] == "1.0.10"
    assert r["mobile"]["version"] == "1.1.0"
    assert r["mobile"]["build"] == 10100
    assert [m["version"] for m in r["mobile_history"]] == ["1.1.0", "1.0.0"]


def test_files_carry_url_size_and_digest():
    apk = app_releases.parse(RELEASES)["mobile"]["files"]["YTDL-android.apk"]
    assert apk == {
        "url": f"{REPO}/releases/download/mobile-v1.1.0/YTDL-android.apk",
        "size": 1234,
        "sha256": "ab" * 32,
    }


def test_a_missing_or_odd_digest_is_null():
    rel = _release("mobile-v1.0.0")
    rel["assets"] = [_asset("mobile-v1.0.0", "YTDL-android.apk", digest=None), _asset("mobile-v1.0.0", "YTDL-ios.ipa", digest="md5:x")]
    files = app_releases.parse([rel])["mobile"]["files"]
    assert files["YTDL-android.apk"]["sha256"] is None
    assert files["YTDL-ios.ipa"]["sha256"] is None


def test_nothing_of_a_kind_is_null():
    r = app_releases.parse([_release("desktop-v1.0.0")])
    assert r["mobile"] is None and r["mobile_history"] == []


def test_build_number():
    assert app_releases.build_number(1, 2, 3) == 10203
    assert app_releases.build_number(2, 0, 0) == 20000


def test_endpoint_answers_with_an_etag_and_a_304_for_it(github):
    first = client.get("/api/app/releases")
    assert first.status_code == 200
    body = first.json()
    assert set(body) == {"desktop", "mobile"}
    assert body["mobile"]["build"] == 10100
    etag = first.headers["etag"]
    assert first.headers["cache-control"] == "public, max-age=300"

    again = client.get("/api/app/releases", headers={"If-None-Match": etag})
    assert again.status_code == 304
    assert again.content == b""
    assert again.headers["etag"] == etag

    weak = client.get("/api/app/releases", headers={"If-None-Match": f'"other", W/{etag}'})
    assert weak.status_code == 304


def test_github_is_asked_once_per_refresh_and_conditionally(github, monkeypatch):
    client.get("/api/app/releases")
    client.get("/api/app/releases")
    assert github["calls"] == [None]

    monkeypatch.setattr(app_releases, "REFRESH_SEC", 0)
    client.get("/api/app/releases")
    assert github["calls"] == [None, '"gh-1"']


def test_a_new_release_changes_the_etag(github, monkeypatch):
    etag = client.get("/api/app/releases").headers["etag"]
    monkeypatch.setattr(app_releases, "REFRESH_SEC", 0)
    github["releases"] = [_release("mobile-v1.1.1", "YTDL-android.apk"), *RELEASES]
    github["etag"] = '"gh-2"'
    r = client.get("/api/app/releases", headers={"If-None-Match": etag})
    assert r.status_code == 200
    assert r.json()["mobile"]["version"] == "1.1.1"
    assert r.headers["etag"] != etag


def test_github_down_serves_the_last_copy(github, monkeypatch):
    assert client.get("/api/app/releases").status_code == 200
    monkeypatch.setattr(app_releases, "REFRESH_SEC", 0)
    github["fail"] = True
    r = client.get("/api/app/releases")
    assert r.status_code == 200
    assert r.json()["desktop"]["version"] == "1.0.10"


def test_github_down_from_the_start_is_a_503(github):
    github["fail"] = True
    r = client.get("/api/app/releases")
    assert r.status_code == 503


def test_sidestore_source_lists_the_ipas_newest_first(github):
    r = client.get("/api/app/sidestore.json")
    assert r.status_code == 200
    src = r.json()
    assert src["name"] and "version" not in src
    (app,) = src["apps"]
    assert app["bundleIdentifier"] == "com.rafitol.ytdownloader"
    assert app["appPermissions"] == {"entitlements": [], "privacy": {}}
    assert "marketplaceID" not in app
    # 1.0.0 has no .ipa, the draft and the beta don't count
    (v,) = app["versions"]
    assert v["version"] == "1.1.0"
    assert v["downloadURL"] == f"{REPO}/releases/download/mobile-v1.1.0/YTDL-ios.ipa"
    assert v["size"] == 1234 and v["sha256"] == "ab" * 32
    assert v["date"] == "2026-12-11T18:43:21Z"
    assert "buildVersion" not in v

    again = client.get("/api/app/sidestore.json", headers={"If-None-Match": r.headers["etag"]})
    assert again.status_code == 304


def test_sidestore_source_without_ipas_has_no_apps():
    assert app_releases.sidestore_source([])["apps"] == []


def test_downloads_keep_the_old_repo_name(monkeypatch):
    # Apps installed before the rename only trust the old prefix; GitHub
    # redirects it to the renamed repo.
    monkeypatch.setattr(app_releases.config, "APP_RELEASES_REPO", "RafitolMG/musa")
    new = "https://github.com/RafitolMG/musa/releases/download/mobile-v1.1.0/YTDL-android.apk"
    rel = _release("mobile-v1.1.0", "YTDL-android.apk")
    rel["assets"][0]["browser_download_url"] = new
    apk = app_releases.parse([rel])["mobile"]["files"]["YTDL-android.apk"]
    assert apk["url"] == app_releases.LEGACY_DOWNLOADS + "mobile-v1.1.0/YTDL-android.apk"
