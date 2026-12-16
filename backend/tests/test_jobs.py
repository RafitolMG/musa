"""The user-facing job list and what retry leaves behind."""
import uuid

from src import db
from src.api import routes
from src.auth import CurrentUser


def _user(uid: str, role: str = "USER") -> CurrentUser:
    return CurrentUser(session_id=f"s-{uid}", user_id=uid, username=uid, role=role)


def _job(owner: str, **over) -> str:
    jid = f"job-{uuid.uuid4()}"
    db.create_job(job_id=jid, url="https://www.youtube.com/watch?v=abc", format_code="mp3-320", owner_id=owner)
    if over:
        sets = ", ".join(f"{k}=?" for k in over)
        with db._write() as c:
            c.execute(f"UPDATE jobs SET {sets} WHERE id=?", (*over.values(), jid))
    return jid


def test_the_job_list_only_holds_your_own_jobs_even_for_an_admin():
    admin = f"admin-{uuid.uuid4()}"
    other = f"user-{uuid.uuid4()}"
    mine = _job(admin)
    theirs = _job(other)

    ids = {j["id"] for j in routes.list_jobs(user=_user(admin, role=db.ROLE_ADMIN))["jobs"]}
    assert mine in ids
    assert theirs not in ids

    ids = {j["id"] for j in routes.list_jobs(user=_user(other))["jobs"]}
    assert ids == {theirs}


def test_a_finished_file_waiting_to_be_fetched_is_listed_with_its_name(tmp_path):
    owner = f"user-{uuid.uuid4()}"
    waiting = _job(owner, status=db.DONE, as_file=1)
    fetched = _job(owner, status=db.DONE, as_file=1)
    library = _job(owner, status=db.DONE)
    path = tmp_path / "Song.mp3"
    path.write_bytes(b"x")
    routes._jobs[waiting] = {"queue": None, "file_path": str(path), "tmp_dir": str(tmp_path)}
    try:
        jobs = {j["id"]: j for j in routes.list_jobs(user=_user(owner))["jobs"]}
    finally:
        routes._jobs.pop(waiting, None)

    assert jobs[waiting]["file_name"] == "Song.mp3"
    assert jobs[fetched]["file_name"] is None
    assert jobs[library]["file_name"] is None
