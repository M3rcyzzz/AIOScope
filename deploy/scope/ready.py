"""Local systemd readiness checks. Never inject a synthetic record or send credentials."""
from __future__ import annotations

import http.client
import json
import os
import sqlite3
import stat
import sys
import time
from contextlib import closing
from pathlib import Path

DB = Path("/var/lib/aio-flight/flight.db")
TOKEN = Path("/run/aio-scope/token")


def collector():
    if not Path("/run/aio-flight/feed.sock").is_socket():
        return False
    beat = json.loads(Path(f"{DB}.status").read_bytes())
    if (not beat["running"] or time.time_ns() - beat["ts"] > 6_000_000_000
            or str(beat["pid"]) != os.getenv("MAINPID", str(beat["pid"]))):
        return False
    # The live writer must initialize both WAL side files before a reader in a
    # read-only mount can attach. Never use immutable=1 on the active journal.
    with closing(sqlite3.connect(DB.as_uri() + "?mode=ro", uri=True, timeout=1)) as conn:
        conn.execute("SELECT id FROM head").fetchone()
    return all(Path(f"{DB}-{suffix}").is_file() for suffix in ("wal", "shm"))


def viewer():
    info = TOKEN.lstat()
    if not (stat.S_ISREG(info.st_mode) and stat.S_IMODE(info.st_mode) == 0o600
            and info.st_uid == os.getuid() and info.st_size >= 32):
        return False
    port = int(os.getenv("AIO_SCOPE_PORT", "8765"))
    with closing(http.client.HTTPConnection("127.0.0.1", port, timeout=1)) as connection:
        connection.request("GET", "/api/runs")
        return connection.getresponse().status == 401


if __name__ == "__main__":
    check = {"collect": collector, "view": viewer}[sys.argv[1]]
    deadline = time.monotonic() + 25
    while time.monotonic() < deadline:
        try:
            if check():
                sys.exit(0)
        except (OSError, ValueError, http.client.HTTPException, sqlite3.Error):
            pass
        time.sleep(0.25)
    sys.exit(f"AIO Scope {sys.argv[1]} did not become ready")
