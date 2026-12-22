"""The listen log and the plays: one reported late is dated when it was heard."""
from datetime import datetime, timedelta, timezone

import pytest
from pydantic import ValidationError

from src import db
from src.api import routes
from src.auth import CurrentUser

USER = CurrentUser("s", "u-listen", "listen", "USER")


def _events():
    return db._get_conn().execute(
        "SELECT at, listened_sec, outcome FROM listen_events WHERE user_id = ? ORDER BY rowid",
        (USER.user_id,),
    ).fetchall()


def _plays():
    return [r[0] for r in db._get_conn().execute(
        "SELECT played_at FROM plays WHERE user_id = ? ORDER BY rowid", (USER.user_id,),
    ).fetchall()]


@pytest.fixture(autouse=True)
def clean():
    with db._write() as c:
        c.execute("DELETE FROM listen_events WHERE user_id = ?", (USER.user_id,))
        c.execute("DELETE FROM plays WHERE user_id = ?", (USER.user_id,))
    db.register_track(
        video_id="lstA0000001", codec="mp3", bitrate="320", title="song", artist="A",
        album=None, duration_sec=210, thumbnail_url=None, source_url="u",
        file_path="/nonexistent", file_size=1, sha256=None,
    )


def test_a_listen_is_dated_now():
    routes.track_listen(routes.ListenEvent(
        video_id="lstA0000001", listened_sec=200, duration_sec=210, outcome="complete",
    ), USER)
    (at, sec, outcome), = _events()
    assert abs(datetime.fromisoformat(at) - datetime.now(timezone.utc)) < timedelta(seconds=5)
    assert (sec, outcome) == (200, "complete")


def test_a_late_listen_is_dated_when_it_ended():
    routes.track_listen(routes.ListenEvent(
        video_id="lstA0000001", listened_sec=90, duration_sec=210, outcome="partial",
        ago_sec=2 * 86400,
    ), USER)
    (at, _, _), = _events()
    ended = datetime.now(timezone.utc) - timedelta(days=2)
    assert abs(datetime.fromisoformat(at) - ended) < timedelta(seconds=5)


def test_a_listen_more_than_a_month_late_is_refused():
    with pytest.raises(ValidationError):
        routes.ListenEvent(
            video_id="lstA0000001", listened_sec=90, outcome="partial", ago_sec=31 * 86400,
        )


def test_a_play_is_dated_now():
    routes.track_play(routes.PlayEvent(video_id="lstA0000001", codec="mp3", bitrate="320"), USER)
    (at,) = _plays()
    assert abs(datetime.fromisoformat(at) - datetime.now(timezone.utc)) < timedelta(seconds=5)


def test_a_late_play_is_dated_when_it_was_heard():
    routes.track_play(routes.PlayEvent(video_id="lstA0000001", codec="mp3", bitrate="320", ago_sec=3 * 3600), USER)
    (at,) = _plays()
    heard = datetime.now(timezone.utc) - timedelta(hours=3)
    assert abs(datetime.fromisoformat(at) - heard) < timedelta(seconds=5)


def test_a_play_more_than_a_month_late_or_from_the_future_is_refused():
    with pytest.raises(ValidationError):
        routes.PlayEvent(video_id="lstA0000001", codec="mp3", bitrate="320", ago_sec=31 * 86400)
    with pytest.raises(ValidationError):
        routes.PlayEvent(video_id="lstA0000001", codec="mp3", bitrate="320", ago_sec=-1)
