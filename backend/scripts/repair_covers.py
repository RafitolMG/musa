"""Point the catalog's low-resolution covers at the biggest frame each video
has (src/thumbnails.py). Run it where the database is, in the server's container:

    python scripts/repair_covers.py --dry-run     counts only, no requests, no writes
    python scripts/repair_covers.py               the repair, 4 requests a second
    python scripts/repair_covers.py --limit 50    the first 50 videos only

Every request is a HEAD to i.ytimg.com, never googleusercontent.com or YouTube
Music. A 429 or a network error stops it with what's done already written;
running it again picks up from there.

The server keeps the catalog in memory for its mixes and radio and only reads
it again when the catalog changes from inside the server (the next download or
library change), so those lists show the new covers from then on. Library,
playlists and search read the database and show them straight away.
"""
from __future__ import annotations

import argparse
import json
import os
import sys

sys.path.insert(0, os.path.dirname(os.path.dirname(os.path.abspath(__file__))))

from src import thumbnails


def main(argv: list[str] | None = None) -> int:
    p = argparse.ArgumentParser(description=__doc__.split("\n\n")[0])
    p.add_argument("--dry-run", action="store_true", help="count what would be asked, change nothing")
    p.add_argument("--limit", type=int, default=None, help="at most this many videos")
    p.add_argument("--rate", type=float, default=thumbnails.RATE_PER_SEC, help="requests a second")
    a = p.parse_args(argv)
    if a.rate <= 0 or a.rate > 10:
        p.error("--rate goes from above 0 to 10")
    out = thumbnails.repair(dry_run=a.dry_run, limit=a.limit, rate=a.rate,
                            progress=lambda line: print(line, file=sys.stderr, flush=True))
    print(json.dumps(out, indent=2))
    return 1 if out.get("stopped") else 0


if __name__ == "__main__":
    sys.exit(main())
