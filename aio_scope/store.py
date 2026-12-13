"""Bounded, local-only inference history. Input is one complete v1 JSON frame."""
from __future__ import annotations

import json
import math
import os
import re
import sqlite3
import stat
import threading
import time

MAX_PACKET = 65536
MAX_FRAMES = 1200
MAX_RUNS = 16
MAX_BYTES = 64 * 1024 * 1024
MAX_FILE = MAX_BYTES + 2 * 1024 * 1024  # JSON envelope and up to 1,200 notes
MAX_RESPONSE = 8 * 1024 * 1024
MAX_SEQ = 2**53 - 1
RUN_ID = re.compile(r"[0-9a-f]{32}")
IDENTITY = ("instance", "model", "version", "units")
HEADER = ("run", *IDENTITY, "seq", "ts", "dt", "period")
CV_FIELDS = {"id", "name", "unit", "role", "value", "target", "lo", "hi", "tol", "age", "priority"}
MV_FIELDS = {"id", "name", "unit", "value", "lo", "hi", "slew", "move", "pairs"}


def encode(obj) -> bytes:
    return json.dumps(obj, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()


def _check(ok: bool) -> None:
    if not ok:
        raise ValueError("invalid frame")


def _object(items):
    obj = dict(items)
    _check(len(obj) == len(items))  # duplicate keys are ambiguous across parsers
    return obj


def _text(s, *, empty=False):
    return isinstance(s, str) and (empty or bool(s.strip())) and len(s) <= 192 and s.isprintable()


def _number(x):
    return type(x) in (int, float) and math.isfinite(x)


def _recording(stream):
    """Stream a Scope export. Decode one bounded object at a time, including on malformed input."""
    decoder = json.JSONDecoder(object_pairs_hook=_object)
    buf = ""

    def refill():
        nonlocal buf
        chunk = stream.read(MAX_PACKET)
        _check(stream.buffer.tell() <= MAX_FILE)
        buf += chunk
        return bool(chunk)

    def peek():
        nonlocal buf
        while True:
            buf = buf.lstrip(" \n\t\r")
            if buf or not refill():
                return buf[:1]

    def expect(char):
        nonlocal buf
        _check(peek() == char)
        buf = buf[1:]

    def value(first):
        nonlocal buf
        _check(peek() == first)
        while True:
            try:
                obj, end = decoder.raw_decode(buf)
                buf = buf[end:]
                return obj
            except json.JSONDecodeError:
                _check(len(buf) <= 4 * MAX_PACKET and refill())

    expect("{")
    fields = {"source", "frames", "notes"}
    while fields:
        key = value('"')
        _check(key in fields)
        fields.remove(key)
        expect(":")
        if key == "source":
            yield key, value('"')
        else:
            expect("[")
            count = 0
            while peek() != "]":
                _check(count < MAX_FRAMES)
                if count:
                    expect(",")
                yield key, value("{")
                count += 1
            expect("]")
        if fields:
            expect(",")
    expect("}")
    _check(not peek())


def _decode(raw: bytes) -> dict:
    _check(0 < len(raw) <= MAX_PACKET)
    frame = json.loads(raw.decode("utf-8"), object_pairs_hook=_object)
    _check(isinstance(frame, dict) and frame.keys() - {"probes", "trace"} == {*HEADER, "v", "latency_ms", "cv", "mv"})
    _check(type(frame["v"]) is int and frame["v"] == 1 and RUN_ID.fullmatch(frame["run"]))
    _check(type(frame["seq"]) is int and 1 <= frame["seq"] <= MAX_SEQ)
    _check(_text(frame["instance"]) and _text(frame["model"]) and _text(frame["version"], empty=True))
    _check(frame["units"] in ("physical", "normalized"))
    _check(all(_number(frame[k]) and frame[k] > 0 for k in ("ts", "dt", "period")))
    _check(frame["ts"] <= 8_640_000_000_000)  # JavaScript Date's upper bound, in seconds
    _check(_number(frame["latency_ms"]) and frame["latency_ms"] >= 0)
    ids = set()
    for key, fields in (("cv", CV_FIELDS), ("mv", MV_FIELDS)):
        _check(isinstance(frame[key], list) and frame[key])
        for row in frame[key]:
            _check(isinstance(row, dict) and row.keys() == fields)
            _check(_text(row["name"]) and _text(row["unit"], empty=True))
            _check(re.fullmatch(key.upper() + r"[0-9]{2,6}", row["id"]) and row["id"] not in ids)
            ids.add(row["id"])
            if key == "cv":
                _check(row["role"] in ("track", "zone", "dv"))
                _check(all(_number(row[k]) for k in ("target", "age", "priority")))
                _check(all(row[k] is None or _number(row[k]) for k in ("value", "lo", "hi", "tol")))
            else:
                # Values outside limits are observations, not malformed records.
                _check(all(_number(row[k]) for k in ("value", "lo", "hi", "slew", "move")))
                pairs = row["pairs"]
                _check(isinstance(pairs, list) and len(set(pairs)) == len(pairs))
                _check(all(p in ids and p.startswith("CV") for p in pairs))
    if "trace" in frame:
        from .trace import validate_trace
        validate_trace(frame["trace"], frame)
    probes = frame.get("probes", [])
    _check(isinstance(probes, list) and len(probes) <= 256)
    tracked = {r["id"] for r in frame["cv"] if r["role"] == "track"}
    seen = set()
    for p in probes:
        _check(isinstance(p, dict) and p.keys() == {"id", "target", "moves"})
        _check(p["id"] in tracked and _number(p["target"]))
        _check(isinstance(p["moves"], list) and len(p["moves"]) == len(frame["mv"]))
        _check(all(_number(x) for x in p["moves"]))
        _check((p["id"], p["target"]) not in seen)
        seen.add((p["id"], p["target"]))
    return frame


class Store:
    """One SQLite writer, short serialized reads, no client-controlled SQL or file paths."""

    def __init__(self, database: str, *, demo: bool, replay: bool = False):
        self.demo = demo
        self.replay = replay
        self.recording = {}
        self.lock = threading.Lock()
        self.rejected = 0
        self.ticks = {}
        self.db = sqlite3.connect(database, check_same_thread=False, timeout=1)
        # A second service must not concurrently change our retention accounting.
        self.db.execute("PRAGMA locking_mode=EXCLUSIVE")
        with self.db:
            self.db.execute("BEGIN EXCLUSIVE")
            self.db.execute("""CREATE TABLE IF NOT EXISTS scope_frames (
                id INTEGER PRIMARY KEY, run TEXT NOT NULL, seq INTEGER NOT NULL,
                received REAL NOT NULL, payload BLOB NOT NULL, UNIQUE(run, seq)
            )""")
        self.size = self.db.execute("SELECT COALESCE(SUM(length(payload)),0) FROM scope_frames").fetchone()[0]

    def close(self):
        with self.lock:
            self.db.close()

    def load_recording(self, path):
        """Complete validation before binding HTTP. No imported paths or network targets."""
        _check(self.replay)
        flags = os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK
        with os.fdopen(os.open(path, flags), "r", encoding="utf-8-sig") as stream:
            meta = os.fstat(stream.fileno())
            if not stat.S_ISREG(meta.st_mode) or not 0 < meta.st_size <= MAX_FILE:
                raise ValueError("回放文件必须是非空普通文件，最大 66 MiB")
            source, run, seqs, notes = None, None, set(), {}
            try:
                for key, item in _recording(stream):
                    if key == "source":
                        _check(item in ("simulation", "inference", "replay"))
                        source = item
                    elif key == "frames":
                        _check("run" in item and (run is None or item["run"] == run))
                        raw = encode(item)
                        _check(self.size + len(raw) <= MAX_BYTES and self.append(raw))
                        run = item["run"]
                        seqs.add(item["seq"])
                    else:
                        _check(item.keys() == {"seq", "text"})
                        seq, text = item["seq"], item["text"]
                        _check(type(seq) is int and seq not in notes)
                        _check(isinstance(text, str) and text.strip() and len(text.encode("utf-16-le")) <= 300)
                        _check(all(ord(c) >= 32 and ord(c) != 127 for c in text))
                        notes[seq] = item
                _check(run and notes.keys() <= seqs)
            except (ValueError, TypeError, OverflowError, RecursionError):
                raise ValueError("回放文件无效，请使用 AIO Scope 导出的单次运行 JSON") from None
            self.recording = {"replay": True, "source": source, "notes": list(notes.values())}

    def append(self, raw: bytes) -> bool:
        """Reject a bad packet without killing the feed. Database failures propagate."""
        try:
            frame = _decode(raw)
            received = time.time()
            _check(self.demo or self.replay or frame["ts"] <= received + 5)
            with self.lock, self.db:
                run = frame["run"]
                prev = self.db.execute(
                    "SELECT payload FROM scope_frames WHERE run=? ORDER BY seq DESC LIMIT 1", (run,)
                ).fetchone()
                if prev:
                    last = json.loads(prev[0])
                    _check(frame["seq"] > last["seq"])
                    # Flight independently records the source clock, which may jump backwards.
                    _check(("trace" in frame) == ("trace" in last))
                    if "trace" in frame:
                        _check(frame["trace"]["lane"] == last["trace"]["lane"])
                    else:
                        _check(frame["ts"] >= last["ts"])
                    _check(all(frame[k] == last[k] for k in IDENTITY))
                self.db.execute(
                    "INSERT INTO scope_frames(run,seq,received,payload) VALUES(?,?,?,?)",
                    (run, frame["seq"], received, raw),
                )
                size = self._trim(run, bool(prev), self.size + len(raw))
        except (ValueError, TypeError, OverflowError, RecursionError):
            with self.lock:
                self.rejected += 1
            return False
        # Only the datagram reader writes. Update the budget after a successful commit.
        self.size = size
        return True

    def _trim(self, run, existing, size):
        if existing:
            old = self.db.execute(
                "SELECT id,length(payload) FROM scope_frames WHERE run=? ORDER BY seq DESC LIMIT 1 OFFSET ?",
                (run, MAX_FRAMES),
            ).fetchone()
            if old:
                self.db.execute("DELETE FROM scope_frames WHERE id=?", (old[0],))
                size -= old[1]
        else:
            stale = self.db.execute(
                """SELECT run,SUM(length(payload)) FROM scope_frames GROUP BY run
                   ORDER BY MAX(id) DESC LIMIT 1 OFFSET ?""", (MAX_RUNS,)
            ).fetchone()
            if stale:
                self.db.execute("DELETE FROM scope_frames WHERE run=?", (stale[0],))
                size -= stale[1]
        if size > MAX_BYTES:
            for oldest, n in self.db.execute("SELECT id,length(payload) FROM scope_frames ORDER BY id"):
                size -= n
                if size <= MAX_BYTES:
                    break
            self.db.execute("DELETE FROM scope_frames WHERE id<=?", (oldest,))
        if not existing or len(self.ticks) > MAX_RUNS:
            self.ticks = {k: self.ticks[k] for k, in self.db.execute("SELECT DISTINCT run FROM scope_frames")
                          if k in self.ticks}
        self.ticks[run] = time.monotonic()
        return size

    def runs(self) -> bytes:
        with self.lock:
            rows = self.db.execute("""
                SELECT payload, received, first, n FROM scope_frames
                JOIN (SELECT MAX(id) AS newest, MIN(seq) AS first, COUNT(*) AS n
                      FROM scope_frames GROUP BY run) ON id=newest
                ORDER BY id DESC
            """).fetchall()
            rejected = self.rejected
            ticks = self.ticks.copy()
        runs = []
        now, tick = time.time(), time.monotonic()
        for payload, received, first, count in rows:
            f = json.loads(payload)
            age = max(0, now - min(f["ts"], received), tick - ticks.get(f["run"], tick))
            runs.append({**{k: f[k] for k in HEADER}, "first": first, "count": count,
                         "age": 0 if self.demo or self.replay else age})
        return encode({"demo": self.demo, "rejected": rejected, "runs": runs, **self.recording})

    def frames(self, run: str, after: int, before: int, limit: int) -> bytes:
        records, total = [], 0
        with self.lock:
            if not self.db.execute("SELECT 1 FROM scope_frames WHERE run=? LIMIT 1", (run,)).fetchone():
                raise KeyError(run)
            for payload, in self.db.execute(
                """SELECT payload FROM scope_frames WHERE run=? AND seq>? AND seq<?
                   ORDER BY seq DESC LIMIT ?""", (run, after, before, limit),
            ):
                total += len(payload) + 1
                if total > MAX_RESPONSE - 14:
                    break
                records.append(payload)
        return b'{"frames":[' + b",".join(reversed(records)) + b"]}"
