"""Track maintenance from the admin panel: one pass at a time, and the file's
tags only fill what's empty."""
import pytest
from fastapi import HTTPException

from src import db, ytDownloaderFunctions
from src.api import admin_routes
from src.auth import CurrentUser

ADMIN = CurrentUser("s-admin", "u-admin", "admin", db.ROLE_ADMIN)
TAGS = {"title": "Song (Official Video)", "artist": "A, B, C, D", "album": "LP",
        "album_artist": "A", "release_year": 2020}


@pytest.fixture
def writes(monkeypatch):
    out: list[dict] = []
    monkeypatch.setattr(ytDownloaderFunctions, "read_file_tags", lambda path: dict(TAGS))
    monkeypatch.setattr(db, "update_track_metadata", lambda vid, codec, br, **f: out.append(f) or True)
    return out


def _tracks(monkeypatch, *rows):
    monkeypatch.setattr(db, "list_tracks_for_backfill", lambda only_missing_album=False: [
        {"video_id": f"v{i}", "codec": "opus", "bitrate": "160", "file_path": "/x", **r} for i, r in enumerate(rows)])


def test_backfill_keeps_a_cleaned_title_and_artist(monkeypatch, writes):
    _tracks(monkeypatch, {"title": "Song", "artist": "A, B"}, {"title": "", "artist": None})
    admin_routes.backfill_metadata(only_missing=True, overwrite_artist=False, user=ADMIN)
    kept, filled = writes
    assert "title" not in kept and "artist" not in kept and kept["album"] == "LP"
    assert filled["title"] == TAGS["title"] and filled["artist"] == TAGS["artist"]


def test_one_maintenance_pass_at_a_time(monkeypatch, writes):
    _tracks(monkeypatch)
    with admin_routes._one_maintenance():
        for run in (lambda: admin_routes.backfill_metadata(user=ADMIN),
                    lambda: admin_routes.normalize_artists(user=ADMIN),
                    lambda: admin_routes.refetch_artists(user=ADMIN)):
            with pytest.raises(HTTPException) as exc:
                run()
            assert exc.value.status_code == 409
    assert admin_routes.normalize_artists(user=ADMIN)["scanned"] == 0
