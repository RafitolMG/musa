"""Golden media + the per-test database seed (fixtures/world.json → `seed`)."""
from __future__ import annotations

import os
import shutil
import subprocess
import uuid
from datetime import datetime, timedelta, timezone

import world as W

CODEC, BITRATE = "mp3", "320"
_TABLES = ("playlist_tracks", "playlists", "listen_events", "plays", "track_owners",
           "tracks", "jobs", "sessions", "related_cache", "ytm_cache", "ytm_sync",
           "ytm_sync_seen", "artists", "artist_names", "artist_credits", "video_history",
           "video_dismissed", "youtube_links", "youtube_oauth_states", "youtube_subscriptions",
           "youtube_likes", "youtube_feeds", "youtube_uploads")


def _ff(*args: str) -> None:
    subprocess.run(["ffmpeg", "-hide_banner", "-loglevel", "error", "-y", *args], check=True)


def prepare_media(golden_dir: str) -> dict[str, str]:
    """Small valid files, generated once per launcher run. 30s of audio so a
    track doesn't end under a test's feet; tests that need an ending seek."""
    os.makedirs(golden_dir, exist_ok=True)
    silence = ["-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo", "-t", "30"]
    color = ["-f", "lavfi", "-i", "color=c=0x6a1b9a:s=160x90:r=30", "-t", "2"]
    out = {
        "mp3": os.path.join(golden_dir, "silence.mp3"),
        "m4a": os.path.join(golden_dir, "silence.m4a"),
        "video_only": os.path.join(golden_dir, "video_only.mp4"),
        "progressive": os.path.join(golden_dir, "progressive.mp4"),
    }
    _ff(*silence, "-c:a", "libmp3lame", "-b:a", "32k", out["mp3"])
    _ff(*silence, "-c:a", "aac", "-b:a", "32k", out["m4a"])
    _ff(*color, "-c:v", "libx264", "-pix_fmt", "yuv420p", "-an", out["video_only"])
    _ff(*color, "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo", "-t", "2",
        "-c:v", "libx264", "-pix_fmt", "yuv420p", "-c:a", "aac", "-shortest", out["progressive"])
    out["hls"] = _prepare_hls(os.path.join(golden_dir, "hls"))
    return out


# What the fake YouTube master offers: two H.264 variants and their AAC audio,
# 40 s cut into 4 s segments (fakes._media serves them). Long enough to resume
# a video past its first 30 s and to see one end.
HLS_VIDEO = {"230": (640, 360), "231": (854, 480)}
HLS_AUDIO = "234"
HLS_SECONDS = 40


def _prepare_hls(out_dir: str) -> str:
    os.makedirs(out_dir, exist_ok=True)

    def cut(itag: str, *args: str) -> None:
        _ff(*args, "-t", str(HLS_SECONDS), "-f", "hls", "-hls_time", "4", "-hls_list_size", "0",
            "-hls_segment_filename", os.path.join(out_dir, f"{itag}_%d.ts"),
            os.path.join(out_dir, f"{itag}.m3u8"))

    for itag, (w, h) in HLS_VIDEO.items():
        cut(itag, "-f", "lavfi", "-i", f"testsrc2=s={w}x{h}:r=30", "-c:v", "libx264", "-profile:v", "main",
            "-level", "3.0", "-pix_fmt", "yuv420p", "-crf", "40", "-g", "30", "-force_key_frames", "expr:gte(t,n_forced*4)", "-an")
    cut(HLS_AUDIO, "-f", "lavfi", "-i", "anullsrc=r=44100:cl=stereo", "-c:a", "aac", "-b:a", "32k")
    return out_dir


def _ago(now: datetime, days: float, minutes: int = 0) -> str:
    return (now - timedelta(days=days, minutes=minutes)).isoformat(timespec="seconds")


def seed(db, library_dir: str, media: dict[str, str]) -> None:
    s = W.DATA["seed"]
    now = datetime.now(timezone.utc).replace(microsecond=0)

    with db._write() as c:
        for table in _TABLES:
            c.execute(f"DELETE FROM {table}")

    shutil.rmtree(library_dir, ignore_errors=True)
    os.makedirs(library_dir, exist_ok=True)

    library = [t for t in W.TRACKS if t["in_library"]]
    for i, t in enumerate(library):
        path = os.path.join(library_dir, t["id"], f"{CODEC}_{BITRATE}.mp3")
        os.makedirs(os.path.dirname(path), exist_ok=True)
        shutil.copyfile(media["mp3"], path)
        db.register_track(
            video_id=t["id"], codec=CODEC, bitrate=BITRATE, title=t["title"], artist=t["artist"],
            album=t["album"], album_artist=t["artist"], release_year=t["year"],
            duration_sec=t["duration"], thumbnail_url=W.thumb(t["id"]),
            source_url=W.watch_url(t["id"]), file_path=path, file_size=os.path.getsize(path),
            sha256=None,
        )

    owners: list[tuple[str, str]] = [(s["dev_user"], vid) for vid in s["liked"]]
    for u in s["other_users"]:
        owners += [(u["id"], vid) for vid in u["owns"]]
    for owner, vid in owners:
        db.link_owner(owner_id=owner, video_id=vid, codec=CODEC, bitrate=BITRATE)

    with db._write() as c:
        # Spread the timestamps so "newest" / "recent" sorts have something to sort.
        for i, t in enumerate(library):
            c.execute("UPDATE tracks SET downloaded_at=? WHERE video_id=?",
                      (_ago(now, 40 - i, minutes=i), t["id"]))
        for i, (owner, vid) in enumerate(owners):
            c.execute("UPDATE track_owners SET added_at=? WHERE owner_id=? AND video_id=?",
                      (_ago(now, 30 - (i % 30), minutes=i), owner, vid))

        for vid, days in s["dev_plays"]:
            for d in days:
                c.execute("INSERT INTO plays (user_id, video_id, codec, bitrate, played_at) "
                          "VALUES (?, ?, ?, ?, ?)", (s["dev_user"], vid, CODEC, BITRATE, _ago(now, d, 30)))
        for u in s["other_users"]:
            for j, vid in enumerate(u["owns"][:4]):
                c.execute("INSERT INTO plays (user_id, video_id, codec, bitrate, played_at) "
                          "VALUES (?, ?, ?, ?, ?)", (u["id"], vid, CODEC, BITRATE, _ago(now, j + 1)))
            c.execute(
                "INSERT INTO sessions (id, user_id, username, role, access_token, refresh_cookie, "
                "access_expires_at, created_at, last_seen_at) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?)",
                ("seed-" + uuid.uuid4().hex, u["id"], u["username"], u["role"], "seed", None,
                 _ago(now, 2), _ago(now, 3), _ago(now, 1)),
            )

    for i, p in enumerate(s["playlists"]):
        pid = f"pl-{p['key']}"
        db.create_playlist(playlist_id=pid, owner_id=p["owner"], name=p["name"],
                           description=p["description"], visibility=p["visibility"])
        db.add_tracks_to_playlist(pid, [(vid, CODEC, BITRATE) for vid in p["track_ids"]])
        with db._write() as c:
            c.execute("UPDATE playlists SET created_at=?, updated_at=? WHERE id=?",
                      (_ago(now, 20 + i), _ago(now, i + 1), pid))

    for j in s["jobs"]:
        _seed_job(db, s["dev_user"], j, now)
    for j in s["crew_jobs"]:
        _seed_job(db, j["owner"], j, now)


def _seed_job(db, owner: str, j: dict, now: datetime) -> None:
    jid = f"job-{j['key']}"
    if "playlist_id" in j:
        pl = W.PLAYLIST_BY_ID[j["playlist_id"]]
        db.create_job(job_id=jid, url=f"https://www.youtube.com/playlist?list={pl['id']}",
                      format_code=j["format_code"], is_playlist=True, owner_id=owner)
        meta = {"title": None, "uploader": pl["channel"], "thumbnail": W.thumb(pl["track_ids"][0]),
                "duration": None, "playlist_title": pl["title"], "playlist_count": len(pl["track_ids"])}
    else:
        vid = j.get("track_id") or j["video_id"]
        item = W.TRACK_BY_ID.get(vid) or W.VIDEO_BY_ID[vid]
        db.create_job(job_id=jid, url=W.watch_url(vid), format_code=j["format_code"],
                      resolution=j.get("resolution"), ext=j.get("ext"), owner_id=owner)
        meta = {"title": item["title"], "uploader": item.get("artist") or item.get("channel"),
                "thumbnail": W.thumb(vid), "duration": item["duration"],
                "playlist_title": None, "playlist_count": None}
    done = j["status"] == "done"
    with db._write() as c:
        c.execute(
            "UPDATE jobs SET title=?, uploader=?, thumbnail_url=?, duration_sec=?, playlist_title=?, "
            "playlist_count=?, status=?, progress_pct=?, error_message=?, size_bytes=?, created_at=?, "
            "started_at=?, completed_at=? WHERE id=?",
            (meta["title"], meta["uploader"], meta["thumbnail"], meta["duration"], meta["playlist_title"],
             meta["playlist_count"], j["status"], 100.0 if done else 37.0, j.get("error"),
             7_340_032 if done else None, _ago(now, j["days_ago"]), _ago(now, j["days_ago"], -1),
             _ago(now, j["days_ago"], -2), jid),
        )
