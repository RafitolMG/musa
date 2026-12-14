"""The newest desktop and mobile builds, read from the repo's GitHub releases.

The apps ask this server instead of GitHub: the list is fetched here with a
conditional request every few minutes and handed out as one small JSON with
its own ETag (the SideStore source answers that with a 304; the releases
themselves always go out whole, see api/app_routes.py).
"""
from __future__ import annotations

import hashlib
import json
import logging
import re
import threading
import time

import httpx

from src import config

log = logging.getLogger("uvicorn.error")

REFRESH_SEC = 600
# After a failed refresh, the stale copy is served and GitHub asked again this soon.
RETRY_SEC = 60

_TAG = re.compile(r"^(desktop|mobile)-v(\d+)\.(\d+)\.(\d+)$")
_DIGEST = re.compile(r"^sha256:([0-9a-f]{64})$")

_lock = threading.Lock()
_cache: dict = {"gh_etag": None, "releases": None, "checked": 0.0, "body": None, "etag": None, "source": None, "source_etag": None}

IPA = "YTDL-ios.ipa"
BUNDLE_ID = "com.rafitol.ytdownloader"
# Capacitor 8's floor, and the deployment target of frontend/ios.
IOS_MIN = "15.0"


def build_number(major: int, minor: int, patch: int) -> int:
    """Android versionCode / iOS CFBundleVersion for a mobile version."""
    return major * 10000 + minor * 100 + patch


# The repo was called RafitolMG/ytDownloader and the apps installed before the
# rename only download from there. GitHub redirects the old URLs, so keep
# handing them out until those installs have updated.
LEGACY_DOWNLOADS = "https://github.com/RafitolMG/ytDownloader/releases/download/"


def _download_url(url: str) -> str:
    current = f"https://github.com/{config.APP_RELEASES_REPO}/releases/download/"
    if url.startswith(current):
        return LEGACY_DOWNLOADS + url[len(current):]
    return url


def _files(release: dict) -> dict:
    out = {}
    for a in release.get("assets") or []:
        if a.get("state") not in (None, "uploaded"):
            continue
        m = _DIGEST.match(a.get("digest") or "")
        out[a["name"]] = {"url": _download_url(a["browser_download_url"]), "size": a.get("size"), "sha256": m.group(1) if m else None}
    return out


def parse(releases: list[dict]) -> dict:
    """Newest published release of each kind, by version (not by date: a fix
    to an older line published later mustn't win), plus every mobile one for
    the SideStore source, newest first."""
    found: dict[str, list[tuple[tuple[int, int, int], dict]]] = {"desktop": [], "mobile": []}
    for r in releases:
        if r.get("draft") or r.get("prerelease"):
            continue
        m = _TAG.match(r.get("tag_name") or "")
        if not m:
            continue
        kind, ver = m.group(1), tuple(int(x) for x in m.group(2, 3, 4))
        entry = {
            "version": "%d.%d.%d" % ver,
            "published_at": r.get("published_at"),
            "page": r.get("html_url"),
            "notes": r.get("body") or "",
            "files": _files(r),
        }
        if kind == "mobile":
            entry = {"version": entry["version"], "build": build_number(*ver), **{k: v for k, v in entry.items() if k != "version"}}
        found[kind].append((ver, entry))
    for kind in found:
        found[kind].sort(key=lambda x: x[0], reverse=True)
    return {
        "desktop": found["desktop"][0][1] if found["desktop"] else None,
        "mobile": found["mobile"][0][1] if found["mobile"] else None,
        "mobile_history": [e for _, e in found["mobile"]],
    }


def sidestore_source(history: list[dict]) -> dict:
    """An AltStore/SideStore source with every mobile release that has an
    .ipa, newest first. SideStore compares `version` with the app's
    CFBundleShortVersionString, which the mobile workflow sets from the tag.
    No `buildVersion`: when present it has to match CFBundleVersion exactly,
    and leaving it out can't go wrong."""
    repo = config.APP_RELEASES_REPO
    icon = f"https://raw.githubusercontent.com/{repo}/main/desktop/assets/icons/icon.png"
    versions = []
    for r in history:
        ipa = r["files"].get(IPA)
        if not ipa:
            continue
        v = {
            "version": r["version"],
            "date": r["published_at"],
            "localizedDescription": r["notes"],
            "downloadURL": ipa["url"],
            "size": ipa["size"] or 0,
            "minOSVersion": IOS_MIN,
        }
        if ipa["sha256"]:
            v["sha256"] = ipa["sha256"]
        versions.append(v)
    description = "Tu biblioteca, playlists, mixes y descargas de tu servidor MUSA."
    return {
        "name": "MUSA",
        "identifier": "dev.rafitolmg.ytdl",
        "subtitle": "La app de MUSA para iPhone",
        "description": description,
        "iconURL": icon,
        "website": f"https://github.com/{repo}",
        "tintColor": "#ff2975",
        "apps": [{
            "name": "MUSA",
            "bundleIdentifier": BUNDLE_ID,
            "developerName": "RafitolMG",
            "subtitle": "Tu música, de tu servidor",
            "localizedDescription": description,
            "iconURL": icon,
            "tintColor": "#ff2975",
            "category": "entertainment",
            # Read when the source says version 2 and the user has the check on:
            # the app declares no usage descriptions and no entitlements.
            "appPermissions": {"entitlements": [], "privacy": {}},
            "versions": versions,
        }] if versions else [],
        "news": [],
    }


def _etag(body: bytes) -> str:
    return '"%s"' % hashlib.sha256(body).hexdigest()[:20]


def _fetch(gh_etag: str | None) -> tuple[int, list | None, str | None]:
    headers = {
        "Accept": "application/vnd.github+json",
        "X-GitHub-Api-Version": "2022-11-28",
        "User-Agent": "musa-server",
    }
    if gh_etag:
        headers["If-None-Match"] = gh_etag
    r = httpx.get(
        f"https://api.github.com/repos/{config.APP_RELEASES_REPO}/releases",
        params={"per_page": 50},
        headers=headers,
        timeout=httpx.Timeout(10.0),
        follow_redirects=True,
    )
    if r.status_code == 304:
        return 304, None, gh_etag
    r.raise_for_status()
    return 200, r.json(), r.headers.get("ETag")


def current() -> dict | None:
    """The parsed releases, refreshed when due. None only when GitHub has
    never answered since this process started."""
    now = time.monotonic()
    if _cache["releases"] is not None and now - _cache["checked"] < REFRESH_SEC:
        return _cache["releases"]
    # One refresh at a time; whoever doesn't get the lock serves what's there.
    if not _lock.acquire(blocking=_cache["releases"] is None):
        return _cache["releases"]
    try:
        if _cache["releases"] is not None and time.monotonic() - _cache["checked"] < REFRESH_SEC:
            return _cache["releases"]
        try:
            status, data, gh_etag = _fetch(_cache["gh_etag"] if _cache["releases"] is not None else None)
        except (httpx.HTTPError, ValueError) as e:
            log.warning("app releases: GitHub didn't answer (%s); serving the last copy", e)
            _cache["checked"] = time.monotonic() - REFRESH_SEC + RETRY_SEC
            return _cache["releases"]
        if status == 200:
            releases = parse(data if isinstance(data, list) else [])
            body = json.dumps({"desktop": releases["desktop"], "mobile": releases["mobile"]}, separators=(",", ":")).encode()
            source = json.dumps(sidestore_source(releases["mobile_history"]), ensure_ascii=False).encode()
            _cache.update(
                releases=releases,
                gh_etag=gh_etag,
                body=body,
                etag=_etag(body),
                source=source,
                source_etag=_etag(source),
            )
        _cache["checked"] = time.monotonic()
        return _cache["releases"]
    finally:
        _lock.release()


def response_body() -> tuple[bytes, str] | None:
    """The /api/app/releases JSON and its ETag."""
    if current() is None:
        return None
    return _cache["body"], _cache["etag"]


def source_body() -> tuple[bytes, str] | None:
    """The SideStore source and its ETag."""
    if current() is None:
        return None
    return _cache["source"], _cache["source_etag"]


def _reset_for_tests() -> None:
    _cache.update(gh_etag=None, releases=None, checked=0.0, body=None, etag=None, source=None, source_etag=None)
