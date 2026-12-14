"""Small local operation history. Keep profile credentials and model paths out of operator events."""
from __future__ import annotations

from collections import deque
import heapq
import json
import os
import re
import stat
import time

from aio.flight import wire
from .bundle import journal


def _recent_acquisitions(state):
    folder = state / "mqtt"
    if not folder.is_dir() or folder.is_symlink():
        return
    paths = heapq.nlargest(64, folder.glob("*.jsonl"), key=lambda p: p.lstat().st_mtime_ns)
    for path in paths:
        try:
            with journal(state, path.stem) as (fp, size):
                first = json.loads(fp.readline(512 << 10))
                profile = first["data"]
                if (first["event"] != "profile" or profile.get("service") != "acquire"
                        or profile.get("session") != path.stem):
                    continue
                fp.seek(max(0, size - 2048))
                tail = fp.read(min(2048, size))
                lines = tail.split(b"\n")
                last = json.loads(lines[-2]) if len(lines) >= 2 and lines[-2].startswith(b"{") else {}
                closed = last.get("event") == "offline"
                yield dict(episode=path.stem, site=profile["site"], unit=profile["unit"],
                           environment=profile["environment"], started=first["at_ms"], size=size,
                           count=last["data"].get("observations") if closed else None, closed=closed)
        except (OSError, ValueError, KeyError, TypeError, IndexError, AttributeError):
            continue


class Operations:
    def __init__(self, state):
        self.state = state
        self.path = state / "operations.jsonl"
        self.recent = deque(maxlen=24)
        self.sessions = []
        self.refresh_at = 0
        self.failed = False
        if self.path.exists():
            with self._open(os.O_RDONLY, "rb") as f:
                size = os.fstat(f.fileno()).st_size
                f.seek(max(0, size - 65536))
                if f.tell():
                    f.readline()
                for raw in f:
                    try:
                        self.recent.appendleft(json.loads(raw))
                    except ValueError:
                        self.failed = True

    def _open(self, flags, mode):
        fd = os.open(self.path, flags | os.O_NOFOLLOW | os.O_NONBLOCK, 0o600)
        st = os.fstat(fd)
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or st.st_nlink != 1
                or st.st_mode & 0o077):
            os.close(fd)
            raise PermissionError("请检查操作记录的文件所有者和权限")
        return os.fdopen(fd, mode)

    def record(self, code, job, site, *, reason=None, model=None, point=None, target=None):
        row = dict(ms=time.time_ns() // 1_000_000, code=code, mode=job.get("mode"),
                   model=model or job.get("model", {}).get("name"), episode=job.get("episode"),
                   site=(site or {}).get("site"), unit=(site or {}).get("unit"))
        if point is not None:
            row.update(point=point, target=target)
        if reason and re.fullmatch(r"[a-z_]{1,48}", reason):
            row["reason"] = reason
        try:
            with self._open(os.O_CREAT | os.O_APPEND | os.O_WRONLY, "ab") as f:
                f.write(wire.dumps(row) + b"\n")
                f.flush()
                os.fsync(f.fileno())
            self.failed = False
            self.recent.appendleft(row)
        except OSError:
            self.failed = True
        if code in ("connected", "disconnected", "stopped", "failed"):
            self.refresh_at = 0
        return not self.failed

    def summary(self):
        if time.monotonic() >= self.refresh_at:
            try:
                self.sessions = list(_recent_acquisitions(self.state))
            except OSError:
                self.sessions = []
            self.refresh_at = time.monotonic() + 5
        return {"operations": list(self.recent), "operationError": self.failed, "acquisitions": self.sessions}
