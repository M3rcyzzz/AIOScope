"""Single-writer local journal. Export/analysis readers fix their high-water mark at open."""

from __future__ import annotations

import contextlib
import json
import os
import shutil
import sqlite3
import stat
import struct
import tempfile
import time
import zlib
from pathlib import Path

from . import wire

APP = 0x41494F46  # AIOF
ARCHIVE = 0x41494F41  # AIOA. Only sync may append to these, never serve.
ZERO = "0" * 64
SCHEMA = f"""
BEGIN IMMEDIATE;
PRAGMA application_id={{app}};
PRAGMA user_version={wire.VERSION};
CREATE TABLE events(
 id INTEGER PRIMARY KEY, episode TEXT NOT NULL, step INTEGER NOT NULL, kind TEXT NOT NULL,
 ts INTEGER NOT NULL, received INTEGER NOT NULL, sha TEXT NOT NULL, chain TEXT NOT NULL,
 request_id TEXT, body BLOB NOT NULL, UNIQUE(episode, step, kind)
);
CREATE INDEX requests ON events(request_id) WHERE request_id IS NOT NULL;
CREATE INDEX episode_rows ON events(episode, id);
CREATE INDEX last_call ON events(id DESC) WHERE kind IN ('decision','error');
CREATE TABLE sessions(
 episode TEXT PRIMARY KEY, stream TEXT NOT NULL, model TEXT NOT NULL,
 first_ts INTEGER NOT NULL, last_ts INTEGER NOT NULL,
 calls INTEGER DEFAULT 0, errors INTEGER DEFAULT 0, sent INTEGER DEFAULT 0, applied INTEGER DEFAULT 0,
 expected INTEGER DEFAULT 0, ended INTEGER DEFAULT 0, dropped INTEGER DEFAULT 0
);
CREATE INDEX recent ON sessions(last_ts DESC);
CREATE TABLE head(id INTEGER NOT NULL, chain TEXT NOT NULL);
INSERT INTO head VALUES(0,'{ZERO}');
COMMIT;
"""


def link(parent, sha, received):
    return wire.digest(bytes.fromhex(parent + sha) + struct.pack("!Q", received))


def _private_file(info):
    if (
        not stat.S_ISREG(info.st_mode)
        or info.st_uid != os.getuid()
        or info.st_nlink != 1
        or info.st_mode & 0o077
    ):
        raise PermissionError("journal and lock files must be private, owned regular files without links")


@contextlib.contextmanager
def writer_lock(path):
    import fcntl

    flags = os.O_CREAT | os.O_WRONLY | os.O_NOFOLLOW | os.O_NONBLOCK
    fd = os.open(str(path) + ".lock", flags, 0o600)
    try:
        _private_file(os.fstat(fd))
        fcntl.flock(fd, fcntl.LOCK_EX | fcntl.LOCK_NB)
        yield
    finally:
        os.close(fd)


def _setup(db, allowed=(APP, ARCHIVE)):
    db.row_factory = sqlite3.Row
    db.execute("PRAGMA trusted_schema=OFF")
    if db.execute("PRAGMA application_id").fetchone()[0] not in allowed:
        raise ValueError("wrong journal type; sync can only extend its own archives")
    if db.execute("PRAGMA user_version").fetchone()[0] != wire.VERSION:
        raise ValueError("unsupported journal version")
    last = db.execute("SELECT id, chain FROM events ORDER BY id DESC LIMIT 1").fetchone()
    heads = db.execute("SELECT id, chain FROM head LIMIT 2").fetchall()
    wire.check(len(heads) == 1, "missing or ambiguous journal head")
    head, chain = heads[0]
    if (tuple(last) if last else (0, ZERO)) != (head, chain):
        raise ValueError("journal head mismatch")
    return head, chain


def _row(row):
    dec = zlib.decompressobj()
    try:
        body = dec.decompress(row["body"], wire.MAX_FRAME + 1)
    except zlib.error as exc:
        raise ValueError(f"damaged record at id={row['id']}") from exc
    wire.check(
        dec.eof and not dec.unused_data and wire.digest(body) == row["sha"], f"bad checksum at id={row['id']}"
    )
    f = wire.decode(body)
    wire.check(all(f[k] == row[k] for k in ("episode", "step", "kind", "ts")), "index mismatch")
    wire.check(_request(f) == row["request_id"], "request index mismatch")
    return f, body


def _request(f):
    if f["kind"] in ("decision", "error"):
        return f["context"].get("request_id") or None
    return None


class Journal:
    def __init__(self, path, *, limit, reserve, mode="live"):
        self.path, self.limit, self.reserve = Path(path), limit, reserve
        self.path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        try:
            info = self.path.lstat()
        except FileNotFoundError:
            os.close(os.open(self.path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600))
            info = self.path.lstat()
        _private_file(info)
        new = info.st_size == 0
        self.db = db = sqlite3.connect(self.path, check_same_thread=False, timeout=2.0)
        self.archive = mode == "archive"
        app = ARCHIVE if self.archive else APP
        if new:
            db.executescript(SCHEMA.format(app=app))
        self.head, self.chain = _setup(db, (app,))
        if self.archive:
            db.execute("PRAGMA journal_mode=DELETE")
            db.execute("PRAGMA synchronous=EXTRA")
        elif mode == "snapshot":
            # A private, disposable scratch file. Verify and fsync before publication.
            db.execute("PRAGMA journal_mode=MEMORY")
            db.execute("PRAGMA synchronous=OFF")
        else:
            if db.execute("PRAGMA journal_mode=WAL").fetchone()[0] != "wal":
                raise RuntimeError("local WAL unavailable")
            db.execute("PRAGMA synchronous=FULL")
            db.execute("PRAGMA wal_autocheckpoint=512")
            db.execute("PRAGMA journal_size_limit=8388608")
        self.page = db.execute("PRAGMA page_size").fetchone()[0]
        if limit:
            db.execute(f"PRAGMA max_page_count={max(1, limit // self.page)}")
        self.last_commit = None

    def space(self):
        used = self.path.stat().st_size
        wal = self.path.with_name(self.path.name + "-wal")
        if wal.exists():
            used += wal.stat().st_size
        return used, shutil.disk_usage(self.path.parent).free

    def append(self, body, f, received, *, compressed=None):
        db = self.db
        ep, step, kind, ts = (f[k] for k in ("episode", "step", "kind", "ts"))
        sha = wire.digest(body)
        row = db.execute(
            "SELECT sha FROM events WHERE episode=? AND step=? AND kind=?", (ep, step, kind)
        ).fetchone()
        if row:
            wire.check(row[0] == sha, "conflicting duplicate")
            return False
        s = db.execute("SELECT * FROM sessions WHERE episode=?", (ep,)).fetchone()
        call = kind in ("decision", "error")
        if s:
            wire.check((s["model"], s["stream"]) == (f["model"], f["stream"]), "stream identity changed")
            if call or kind == "end":
                wire.check(not s["ended"] and step >= s["expected"], "out-of-order call")
        raw = zlib.compress(body, 3) if compressed is None else compressed
        if self.limit or self.reserve:
            used, free = self.space()
            growth = 2 * len(raw) + 65536
            if free < self.reserve + growth:
                raise BufferError("free_space")
            if self.limit and used + growth > self.limit:
                # Don't let a slow or abandoned reader pin an unbounded WAL. Only
                # this writer may checkpoint. Back off before consuming reserved space.
                db.execute("PRAGMA wal_checkpoint(TRUNCATE)").fetchone()
                if self.space()[0] + growth > self.limit:
                    raise BufferError("quota")
            pages = db.execute("PRAGMA page_count").fetchone()[0]
            if self.limit and pages * self.page + len(raw) > self.limit:
                raise BufferError("quota")
        chain = link(self.chain, sha, received)
        with contextlib.nullcontext() if self.archive else db:
            db.execute(
                "INSERT INTO events VALUES(?,?,?,?,?,?,?,?,?,?)",
                (self.head + 1, ep, step, kind, ts, received, sha, chain, _request(f), raw),
            )
            if not s:
                db.execute(
                    "INSERT INTO sessions(episode,stream,model,first_ts,last_ts) VALUES(?,?,?,?,?)",
                    (ep, f["stream"], f["model"], ts, ts),
                )
            db.execute(
                """UPDATE sessions SET first_ts=min(first_ts,?), last_ts=max(last_ts,?),
                          calls=calls+?, errors=errors+?, sent=sent+?, applied=applied+?, expected=max(expected,?),
                          ended=max(ended,?), dropped=max(dropped,?) WHERE episode=?""",
                (
                    ts,
                    ts,
                    call,
                    kind == "error",
                    kind == "sent",
                    kind == "applied",
                    step + int(call) if call or kind == "end" else 0,
                    kind == "end",
                    f["dropped"],
                    ep,
                ),
            )
            db.execute("UPDATE head SET id=?, chain=?", (self.head + 1, chain))
        self.head += 1
        self.chain = chain
        self.last_commit = time.time_ns()
        return True

    def close(self):
        self.db.close()


class Reader:
    """Bounded keyset scans: a slow export must never pin the writer's WAL for hours."""

    def __init__(self, path, *, episode=None):
        self.path = Path(path)
        self.db = db = sqlite3.connect(self.path.resolve().as_uri() + "?mode=ro", uri=True)
        try:
            db.execute("PRAGMA query_only=ON")
            with db:
                db.execute("BEGIN")
                self.head, self.chain = _setup(db)
                query = "SELECT *, expected-calls AS missing FROM sessions"
                rows = (db.execute(query + " WHERE episode=?", (episode,)) if episode is not None else
                        db.execute(query + " ORDER BY last_ts DESC, episode"))
                self.sessions = [dict(r) for r in rows]
        except Exception:
            db.close()
            raise
        self.by_id = {s["episode"]: s for s in self.sessions}

    def resolve(self, prefix):
        if not prefix:
            recent = self.last_call()
            if recent is None:
                raise ValueError("no recorded calls")
            return recent["episode"]
        matches = [ep for ep in self.by_id if ep.startswith(prefix)]
        if len(matches) != 1:
            raise ValueError(f"expected one session matching {prefix!r}, found {len(matches)}")
        return matches[0]

    def last_call(self, stream=None):
        if stream is not None:
            # One reverse index seek per session, even when this stream stopped
            # months ago. A late acknowledgement is never a live inference.
            return self.db.execute(
                """SELECT episode,step,kind,received,ts FROM events WHERE id=(
                       SELECT max((SELECT id FROM events AS e INDEXED BY episode_rows
                                   WHERE e.episode=s.episode AND e.id<=?
                                     AND e.kind IN ('decision','error') ORDER BY id DESC LIMIT 1))
                       FROM sessions AS s WHERE s.stream=? AND s.calls>0)""",
                (self.head, stream),
            ).fetchone()
        return self.db.execute(
            """SELECT episode,step,kind,received,ts FROM events
                                WHERE kind IN ('decision','error') AND id<=? ORDER BY id DESC LIMIT 1""",
            (self.head,),
        ).fetchone()

    def applied_coverage(self, episode, now, grace):
        """Presence only. Count recent decisions past the grace period and newer in-flight records."""
        counts = {"received": 0, "pending": 0, "overdue": 0}
        oldest = None
        cutoff = now - int(grace * 1e9)
        query = """SELECT d.step, d.received,
                          EXISTS(SELECT 1 FROM events a WHERE a.episode=d.episode AND a.step=d.step
                                 AND a.kind='applied' AND a.id<=?) AS confirmed
                   FROM events d INDEXED BY episode_rows
                   WHERE d.episode=? AND d.id<=? AND d.kind='decision'
                   ORDER BY d.id DESC LIMIT 4097"""
        mature = 0
        truncated = False
        with contextlib.closing(self.db.execute(query, (self.head, episode, self.head))) as rows:
            for index, (step, received, confirmed) in enumerate(rows):
                if index == 4096:
                    truncated = True
                    break
                due = received <= cutoff
                if confirmed:
                    counts["received"] += 1
                elif due:
                    counts["overdue"] += 1
                    oldest = step
                else:
                    counts["pending"] += 1
                mature += int(due)
                if mature == 64:
                    break
        return {
            "episode": episode,
            "grace_s": grace,
            "checked": sum(counts.values()),
            **counts,
            "oldest_overdue_step": oldest,
            "window_saturated": truncated,
        }

    def origin(self, episode):
        if self.by_id[episode]["missing"] == 0:
            return 0
        row = self.db.execute(
            """SELECT * FROM events WHERE episode=? AND id<=?
                              AND kind IN ('decision','error','end') ORDER BY id LIMIT 1""",
            (episode, self.head),
        ).fetchone()
        return _row(row)[0]["runtime"].get("attached_after", 0) if row else 0

    def heartbeat(self):
        status = self.path.with_name(self.path.name + ".status")
        try:
            fd = os.open(status, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
        except FileNotFoundError:
            return None
        with os.fdopen(fd, "rb") as stream:
            s = os.fstat(stream.fileno())
            wire.check(stat.S_ISREG(s.st_mode) and s.st_size <= 8192, "invalid status file")
            return json.loads(stream.read(8192))

    def reserve_for(self, directory):
        if directory.stat().st_dev != self.path.stat().st_dev:
            return 0
        return (self.heartbeat() or {}).get("reserve", 0)

    def locate(self, request, prefix=None):
        """Require an unambiguous request, even if several models share one receiver."""
        args = [request, self.head]
        where = "request_id=? AND id<=?"
        if prefix:
            where += " AND episode=?"
            args.append(self.resolve(prefix))
        rows = self.db.execute(f"SELECT * FROM events WHERE {where} LIMIT 2", args).fetchall()
        wire.check(len(rows) == 1, "request absent or ambiguous, narrow by --episode or use step numbers")
        f = _row(rows[0])[0]
        return f["episode"], f["step"]

    def scan(self, episode=None, first=0, last=None, *, after=0):
        if episode and last is not None and 0 <= last - first <= 4096:
            # Resolve bounded incident windows through the covering (episode, step, kind)
            # index. ORDER BY id on the original query can scan months of unrelated BLOBs.
            ids = sorted(
                i
                for (i,) in self.db.execute(
                    "SELECT id FROM events WHERE episode=? AND step BETWEEN ? AND ? AND id>? AND id<=?",
                    (episode, first, last, after, self.head),
                )
            )
            for pos in range(0, len(ids), 16):
                group = ids[pos : pos + 16]
                params = ",".join("?" for _ in group)
                rows = self.db.execute(f"SELECT * FROM events WHERE id IN ({params}) ORDER BY id", group)
                for row in rows.fetchall():
                    f, body = _row(row)
                    yield f, body, row
            return
        cursor = after
        where = "id<=?"
        args = [self.head]
        if episode:
            where += " AND episode=? AND step>=?"
            args += [episode, first]
            if last is not None:
                where += " AND step<=?"
                args.append(last)
        while cursor < self.head:
            rows = self.db.execute(
                f"SELECT * FROM events WHERE {where} AND id>? ORDER BY id LIMIT 16", [*args, cursor]
            ).fetchall()
            if not rows:
                break
            for row in rows:
                cursor = row["id"]
                f, body = _row(row)
                yield f, body, row

    def steps(self, episode, first=0, last=None):
        """Join late sent/applied evidence to its exact call, never to the nearest timestamp."""
        next_step = first
        while True:
            keys = self.db.execute(
                """SELECT step FROM events WHERE episode=? AND step>=? AND step<=?
                              AND id<=? AND kind IN ('decision','error') ORDER BY step LIMIT 64""",
                (episode, next_step, last if last is not None else 2**63 - 1, self.head),
            ).fetchall()
            if not keys:
                return
            for (idx,) in keys:
                events = self.db.execute(
                    "SELECT * FROM events WHERE episode=? AND step=? AND id<=?", (episode, idx, self.head)
                ).fetchall()
                group = {row["kind"]: _row(row)[0] for row in events}
                f = group.get("decision", group.get("error"))
                yield f, group.get("sent"), group.get("applied")
            next_step = keys[-1][0] + 1

    def verify(self):
        parent, count, orphans = ZERO, 0, 0
        paired = {"sent": 0, "applied": 0}
        summaries, origins = {}, {}
        for f, _, row in self.scan():
            parent = link(parent, row["sha"], row["received"])
            count += 1
            wire.check(count == row["id"] and parent == row["chain"], f"broken chain at {count}")
            ep, kind, step, ts = f["episode"], f["kind"], f["step"], f["ts"]
            s = summaries.setdefault(
                ep,
                {
                    "episode": ep,
                    "model": f["model"],
                    "stream": f["stream"],
                    "calls": 0,
                    "errors": 0,
                    "expected": 0,
                    "sent": 0,
                    "applied": 0,
                    "ended": 0,
                    "dropped": 0,
                    "first_ts": ts,
                    "last_ts": ts,
                },
            )
            wire.check(s["model"] == f["model"] and s["stream"] == f["stream"], "bad session identity")
            s["first_ts"] = min(s["first_ts"], ts)
            s["last_ts"] = max(s["last_ts"], ts)
            s["dropped"] = max(s["dropped"], f["dropped"])
            if kind in ("sent", "applied"):
                s[kind] += 1
                matched = self.db.execute(
                    "SELECT 1 FROM events WHERE episode=? AND step=? AND kind='decision' AND id<=?",
                    (ep, step, self.head),
                ).fetchone()
                orphans += int(matched is None)
                paired[kind] += int(matched is not None)
            else:
                start = f["runtime"].get("attached_after", 0)
                wire.check(origins.setdefault(ep, start) == start, "inconsistent capture start")
                wire.check(not s["ended"] and step >= s["expected"], "bad session order")
                s["calls"] += int(kind != "end")
                s["errors"] += int(kind == "error")
                s["ended"] = int(kind == "end")
                s["expected"] = step + int(kind != "end")
            s["missing"] = s["expected"] - s["calls"]
        wire.check((count, parent) == (self.head, self.chain), "incomplete chain")
        wire.check(summaries == self.by_id, "session index disagrees with journal")
        decisions = sum(s["calls"] - s["errors"] for s in self.sessions)
        return {
            "records": count,
            "unmatched_feedback": orphans,
            "decisions_without_sent": decisions - paired["sent"],
            "decisions_without_applied": decisions - paired["applied"],
            "chain": parent,
            "sessions": len(self.sessions),
            "calls": sum(s["calls"] for s in self.sessions),
            "errors": sum(s["errors"] for s in self.sessions),
            "before_attach": sum(origins.values()),
            "missing": sum(s["missing"] for s in self.sessions),
            "open": sum(not s["ended"] for s in self.sessions),
        }

    def export(self, dest, episode=None, first=0, last=None):
        """Publish a verified, self-contained SQLite copy. Never copy a live .db without its WAL."""
        if episode is not None:
            s = self.by_id[episode]
            if s["ended"] and last == s["expected"] - 1:
                last += 1  # include the actual end marker only if the selection reaches it
        with publication(dest) as tmp:
            out = Journal(tmp, limit=0, reserve=self.reserve_for(tmp.parent), mode="snapshot")
            try:
                for f, body, row in self.scan(episode, first, last):
                    out.append(body, f, row["received"], compressed=row["body"])
            finally:
                out.close()
            with contextlib.closing(Reader(tmp)) as check:
                result = check.verify()
                wire.check(check.head > 0, "empty export")
                if episode is None:
                    wire.check(check.chain == self.chain, "snapshot mismatch")
        return result

    def sync(self, dest):
        """Extend only an exact prefix, in receipt order. Late feedback is just another event."""
        path = Path(dest)
        path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
        info = path.parent.stat()
        if info.st_uid != os.getuid() or info.st_mode & 0o022:
            raise PermissionError("use a dedicated archive directory owned by the recorder")
        wire.check(self.head, "no records to archive")
        reserve = self.reserve_for(path.parent) + (8 << 20)
        with writer_lock(path):
            if not path.exists():
                with publication(path) as tmp:
                    Journal(tmp, limit=0, reserve=reserve, mode="archive").close()
            st = path.lstat()
            wire.check(
                not path.is_symlink()
                and path.is_file()
                and st.st_size > 0
                and st.st_nlink == 1
                and st.st_uid == os.getuid()
                and not st.st_mode & 0o077
                and not self.path.samefile(path),
                "unsafe archive path or permissions",
            )
            with contextlib.closing(Journal(path, limit=0, reserve=reserve, mode="archive")) as out:
                previous = out.head
                if previous:
                    row = self.db.execute(
                        "SELECT chain FROM events WHERE id=? AND id<=?", (previous, self.head)
                    ).fetchone()
                    wire.check(row and row[0] == out.chain, "archive is not a prefix of this recording")
                size = 0
                for f, body, row in self.scan(after=previous):
                    out.append(body, f, row["received"], compressed=row["body"])
                    wire.check((out.head, out.chain) == (row["id"], row["chain"]), "source chain mismatch")
                    size += len(row["body"])
                    if out.head % 128 == 0 or size >= 4 << 20:
                        out.db.commit()
                        size = 0
                wire.check((out.head, out.chain) == (self.head, self.chain), "archive incomplete")
                out.db.commit()
        return {"path": str(path), "added": self.head - previous, "records": self.head, "chain": self.chain}

    def close(self):
        self.db.close()


@contextlib.contextmanager
def publication(dest):
    """Publish private files atomically without replacing any existing artifact."""
    path = Path(dest)
    if path.exists():
        raise FileExistsError(str(path))
    path.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=path.parent) as folder:
        tmp = Path(folder) / "new"
        yield tmp
        tmp.chmod(0o600)
        with tmp.open("rb") as fd:
            os.fsync(fd.fileno())
        os.link(tmp, path)
        fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)
