#!/usr/bin/env python3
"""Test backend launcher for the Playwright suite.

Runs the real FastAPI app against a throwaway data dir, with YouTube / YouTube
Music / HomeAuth / Spotify faked at the library boundary (see fakes.py),
HomeAuth's Google accounts and Google's Data API and feeds as google_fakes.py
has them, a seeded library, and — only inside this launcher — a
POST /__e2e/reset route that restores the seed between tests.

  python run_backend.py --port 8701 --mode bypass   # DEV_AUTH_BYPASS, user "dev"
  python run_backend.py --port 8703 --mode auth     # real sessions vs fake HomeAuth

`--public-origin` is where the browser loads the app (the Vite dev server,
which passes /api on): MUSA's address in the fake HomeAuth, which sends the
browser back there once it has connected Google.
"""
from __future__ import annotations

import argparse
import asyncio
import atexit
import logging
import os
import shutil
import sys
import tempfile
import time

HERE = os.path.dirname(os.path.abspath(__file__))
BACKEND = os.path.normpath(os.path.join(HERE, "..", "..", "backend"))


def _configure_env(mode: str, run_dir: str, origin: str) -> None:
    for var in ("YT_COOKIES_FILE", "YT_COOKIES_DATA", "YTDL_FRONTEND_DIST", "FRONTEND_ORIGIN"):
        os.environ.pop(var, None)
    os.environ.update({
        "YTDL_E2E": "1",
        "APP_ENV": "development",
        "SESSION_COOKIE_SECURE": "0",
        "YTDL_DATA_DIR": os.path.join(run_dir, "data"),
        "LIBRARY_DIR": os.path.join(run_dir, "library"),
        "YTDLP_CACHE_DIR": os.path.join(run_dir, "ytdlp-cache"),
        "YTMUSIC_ENABLED": "1",
        "MEDIA_TOKEN_SECRET": "e2e-media-token-secret",
        "YTDL_RATELIMIT_PER_MIN": "100000",
        "YTDL_LOGIN_RATELIMIT_MAX": "100000",
        "YTDL_LOGIN_RATELIMIT_GLOBAL_MAX": "100000",
        "YTDL_LOGIN_FAIL_DELAY_SEC": "0",
    })
    # HomeAuth is the fake of fakes.py either way: without the bypass for the
    # sign-in, and in both for the Google accounts (google_fakes.py).
    import fakes
    os.environ["HOMEAUTH_BASE_URL"] = f"http://{fakes.FAKE_HOMEAUTH_HOST}"
    os.environ["HOMEAUTH_APP_API_KEY"] = "e2e-homeauth-api-key"
    if mode == "bypass":
        os.environ["DEV_AUTH_BYPASS"] = "1"
        # Its pages, where the browser goes to connect Google, are served by
        # this launcher (google_fakes.py).
        os.environ["HOMEAUTH_PUBLIC_URL"] = f"{origin}/__e2e/homeauth"
    else:
        os.environ.pop("DEV_AUTH_BYPASS", None)
        os.environ["HOMEAUTH_PUBLIC_URL"] = f"http://{fakes.FAKE_HOMEAUTH_HOST}"
    os.makedirs(os.environ["YTDL_DATA_DIR"], exist_ok=True)
    # The history sync reads its own cookies file, so the yt-dlp cookies stay
    # unconfigured (the admin System tab asserts that). No background loop: the
    # specs drive every pass.
    jar = os.path.join(run_dir, "ytm-cookies.txt")
    with open(jar, "w") as f:
        f.write("# Netscape HTTP Cookie File\n.youtube.com\tTRUE\t/\tTRUE\t0\tSAPISID\te2e\n")
    os.environ["YTDL_YTM_SYNC_COOKIES_FILE"] = jar
    os.environ["YTDL_YTM_SYNC_INTERVAL_SEC"] = "0"
    # The backend sweeps every ytdl_* dir in the system temp on boot, so stacks
    # sharing /tmp would delete each other's in-flight downloads. tempfile has
    # already cached /tmp by now, hence the explicit override too.
    tmp = os.path.join(run_dir, "tmp")
    os.makedirs(tmp, exist_ok=True)
    os.environ["TMPDIR"] = tmp
    tempfile.tempdir = tmp


def _clear_process_caches() -> None:
    """Every module-level cache in src.* — search/ytmusic TTL caches, discovery
    lineups, db popularity memo... Found by name so a cache added by the
    in-flight rewrite is cleared without touching this file."""
    for name, mod in list(sys.modules.items()):
        if not name.startswith("src") or mod is None:
            continue
        # A module that knows how to reset itself does (app_releases: its cache
        # has fixed keys, and emptying it made the next request a KeyError).
        reset = getattr(mod, "_reset_for_tests", None)
        if callable(reset):
            reset()
            continue
        for attr, val in list(vars(mod).items()):
            low = attr.lower()
            if not ("cache" in low or attr in ("_roll_memory", "_last_touch", "_mem")):
                continue
            if isinstance(val, (dict, set, list)):
                val.clear()
            elif isinstance(val, tuple):
                setattr(mod, attr, None)
            elif isinstance(getattr(val, "_store", None), dict):
                with getattr(val, "_lock", None) or _NullCtx():
                    val._store.clear()
            elif hasattr(val, "cache_clear"):
                val.cache_clear()


class _NullCtx:
    def __enter__(self):
        return self

    def __exit__(self, *exc):
        return False


def main() -> None:
    ap = argparse.ArgumentParser()
    ap.add_argument("--port", type=int, required=True)
    ap.add_argument("--mode", choices=("bypass", "auth"), default="bypass")
    ap.add_argument("--public-origin", help="where the browser loads the app (default: this backend)")
    args = ap.parse_args()

    run_dir = tempfile.mkdtemp(prefix=f"ytdl-e2e-{args.mode}-")
    atexit.register(shutil.rmtree, run_dir, True)

    sys.path.insert(0, HERE)
    sys.path.insert(0, BACKEND)
    origin = f"http://127.0.0.1:{args.port}"
    _configure_env(args.mode, run_dir, origin)

    import fakes
    import seed

    fakes.install()
    fakes.MEDIA.update(seed.prepare_media(os.path.join(run_dir, "golden")))

    from src import config, db

    db.init()
    seed.seed(db, config.LIBRARY_DIR, fakes.MEDIA)

    from src.api import routes  # after the patches: routes imports yt_dlp/httpx at load
    from src.auth import media_user
    import google_fakes

    google_fakes.install(routes.app, media_user, origin, args.public_origin or origin)

    if os.environ.get("YTDL_E2E") == "1":
        def _reset() -> None:
            fakes.GENERATION["n"] += 1
            routes._cancelled.update(routes._jobs.keys())
            active = ",".join("?" * len(db.ACTIVE_STATUSES))
            deadline = time.time() + 15
            while time.time() < deadline:
                n = db._get_conn().execute(
                    f"SELECT COUNT(*) FROM jobs WHERE status IN ({active})", db.ACTIVE_STATUSES,
                ).fetchone()[0]
                if n == 0:
                    break
                time.sleep(0.05)
            routes._jobs.clear()
            routes._cancelled.clear()
            seed.seed(db, config.LIBRARY_DIR, fakes.MEDIA)
            _clear_process_caches()
            google_fakes.reset()

        async def e2e_reset():
            await asyncio.to_thread(_reset)
            return {"ok": True}

        routes.app.add_api_route("/__e2e/reset", e2e_reset, methods=["POST"], include_in_schema=False)

    import uvicorn

    logging.basicConfig(level=logging.WARNING)
    uvicorn.run(routes.app, host="127.0.0.1", port=args.port, log_level="warning", access_log=False)


if __name__ == "__main__":
    main()
