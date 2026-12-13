"""Read-only projection of AIO Flight. No telemetry socket, writer, or mirror database."""

from __future__ import annotations

import contextlib
import json
import os
import re
import sqlite3
import stat
import threading
import time
import uuid
from collections import OrderedDict
from pathlib import Path
from types import SimpleNamespace

from aio.flight import wire
from aio.flight.store import _row, _setup

from .publisher import Publisher
from .store import (
    HEADER,
    MAX_FRAMES,
    MAX_RESPONSE,
    MAX_RUNS,
    MAX_SEQ,
    RUN_ID,
    _decode,
    encode,
)
from .trace import make_trace

# Compressed source rows can represent full batches. Cache only the encoded visible lane.
_CACHE_BYTES = 32 << 20
_INVALID = (ValueError, TypeError, KeyError, IndexError, OverflowError, RecursionError)


def _project(decision, sent, applied, lane):
    """Map one actual call, preserving public order, holes and the original clocks."""
    batch, n, m, batched = wire.dimensions(decision)
    if lane >= batch:
        raise ValueError(f"批次下标 {lane} 超出范围，原批量为 {batch}")
    spec = decision["spec"]
    if (spec.get("ncv"), spec.get("nmv")) != (n, m):
        raise ValueError("缺少匹配的 PublicSpec，无法确定通道和量纲")
    if n * m > 262144:
        raise ValueError("通道矩阵超过单拍展示预算")
    arrays = decision["arrays"]
    idx = lane if batched else None
    obs = {k: wire.values(arrays[k], idx) for k in (*wire.CV, *wire.MV) if k in arrays}
    pairs = wire.values(arrays["pairing"], idx)
    obs["pairing"] = [pairs[i : i + m] for i in range(0, n * m, m)]
    dt = arrays["dt"]
    obs["dt"] = wire.values(dt, idx if dt[1] and dt[1][0] > 1 else None)[0]
    moves = wire.values(arrays["proposed"], idx)
    # Publisher.frame is the normalizer shared with direct telemetry. It never opens a socket.
    pub = Publisher(decision["stream"], wire.NAMES[decision["runtime"].get("arch", wire.M3)], decision["model"])
    pub.run, pub.seq = decision["episode"], decision["step"]
    frame = pub.frame(obs, moves, decision["elapsed"] / 1e6, spec=SimpleNamespace(**spec))
    frame["ts"] = decision["context"].get("sample_ns", decision["ts"]) / 1e9
    frame["trace"] = make_trace(decision, sent, applied, lane)
    raw = encode(frame)
    _decode(raw)  # Also enforce the offline import contract and size bound.
    return raw


def _heartbeat(path):
    """Only expose the recorder's documented fields. Never follow a status symlink."""
    try:
        status = path.with_name(path.name + ".status")
        with os.fdopen(os.open(status, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
            if not stat.S_ISREG(os.fstat(f.fileno()).st_mode):
                return None
            data = json.loads(f.read(8192))
        fields = (
            "used",
            "limit",
            "free",
            "reserve",
            "head",
            "clients",
            "commits",
            "duplicates",
            "rejected",
            "denied",
            "busy",
            "ts",
            "started",
        )
        if not all(type(data[k]) is int and data[k] >= 0 for k in fields):
            return None
        if type(data["running"]) is not bool or not isinstance(data["blocked"], str):
            return None
        age = (time.time_ns() - data["ts"]) / 1e9
        return {
            **{k: data[k] for k in fields},
            "live": data["running"] and 0 <= age <= 6,
            "running": data["running"],
            "age_s": age,
            "blocked": data["blocked"][:96],
        }
    except (OSError, *_INVALID):
        return None


def _keys(db, head, episode, after, before, limit):
    # The unique index on (episode,step,kind) covers this query; never sort BLOBs.
    # Join each receipt by exact step, including a confirmation committed after reset.
    return db.execute(
        """
        SELECT d.step, d.id,
          (SELECT id FROM events WHERE episode=d.episode AND step=d.step AND kind='sent' AND id<=?),
          (SELECT id FROM events WHERE episode=d.episode AND step=d.step AND kind='applied' AND id<=?)
        FROM events d WHERE d.episode=? AND d.kind='decision' AND d.id<=?
          AND d.step BETWEEN ? AND ? ORDER BY d.step DESC LIMIT ?
    """,
        (head, head, episode, head, after, before - 2, limit),
    ).fetchall()


class FlightStore:
    """Short read-only snapshots over Flight's append-only journal.

    Reader normally enumerates every session for export. Here we reuse its
    header and record integrity checks but select just the visible sessions.
    Each request fixes the committed high-water mark, then releases the WAL
    snapshot before decoding any tensors or waiting for a browser.
    """

    def __init__(self, path: Path, *, lane=0, episode=None, snapshot=False):
        self.path = Path(path)
        if type(lane) is not int or not 0 <= lane < 65536:
            raise ValueError("批次下标应为 0 至 65535")
        if episode is not None and not re.fullmatch("[0-9a-f]{1,32}", episode):
            raise ValueError("请提供 Flight 会话 ID 或唯一前缀")
        self.lane = lane
        self.episode = episode
        self.snapshot = snapshot
        self.lock = threading.Lock()
        self._identity = None
        self._head = 0
        self._cache = OrderedDict()
        self._bytes = 0
        self._views = {}
        self._issues = {}
        self._closed = False
        if snapshot:
            with self._read() as (_, sessions):
                if not sessions:
                    raise ValueError("此 Flight 文件没有推理调用")

    def close(self):
        with self.lock:
            self._closed = True
            self._clear()

    def _clear(self):
        self._cache.clear()
        self._bytes = 0
        self._views.clear()
        self._issues.clear()
        self._epoch = uuid.uuid4().hex

    def _sessions(self, db):
        if self.episode:
            rows = db.execute(
                "SELECT * FROM sessions WHERE episode BETWEEN ? AND ? LIMIT 2",
                (self.episode, self.episode.ljust(32, "f")),
            ).fetchall()
            if len(rows) != 1:
                raise ValueError("Flight 会话不存在或前缀不唯一")
            if not rows[0]["calls"]:
                raise ValueError("所选会话没有推理调用")
            self.episode = rows[0]["episode"]
            return rows
        # A late receipt may promote an old session in the recent index. Always
        # include the last actual inference and order the result by call ID.
        rows = db.execute("SELECT * FROM sessions ORDER BY last_ts DESC LIMIT ?", (MAX_RUNS,)).fetchall()
        newest = db.execute("""SELECT episode FROM events WHERE kind IN ('decision','error')
                               ORDER BY id DESC LIMIT 1""").fetchone()
        if newest and all(r["episode"] != newest[0] for r in rows):
            rows.extend(db.execute("SELECT * FROM sessions WHERE episode=?", (newest[0],)).fetchall())
        return [r for r in rows if r["calls"]]

    @contextlib.contextmanager
    def _read(self, run=None):
        if self._closed:
            raise RuntimeError("Flight 读取器已关闭")
        st = self.path.lstat()
        if not stat.S_ISREG(st.st_mode):
            raise ValueError("Flight 日志必须是普通文件")
        uri = self.path.resolve().as_uri() + "?mode=ro"
        with contextlib.closing(sqlite3.connect(uri, uri=True, timeout=0.25)) as db:
            db.execute("PRAGMA query_only=ON")
            if hasattr(db, "setlimit"):
                db.setlimit(sqlite3.SQLITE_LIMIT_LENGTH, wire.MAX_FRAME + (1 << 20))
            with db:
                db.execute("BEGIN")
                head, chain = _setup(db)
                identity = (st.st_dev, st.st_ino)
                replaced = self._identity != identity or head < self._head
                if not replaced and self._head:
                    row = db.execute("SELECT chain FROM events WHERE id=?", (self._head,)).fetchone()
                    replaced = not row or row[0] != self._chain
                if self.snapshot and self._identity and (replaced or head != self._head):
                    raise ValueError("Flight 快照已被替换，请重新打开")
                if replaced:
                    self._clear()
                self._identity, self._head, self._chain = identity, head, chain
                if run is None:
                    sessions = self._sessions(db)
                else:
                    if self.episode and len(self.episode) < 32:
                        self._sessions(db)
                    if self.episode and self.episode != run:
                        raise KeyError(run)
                    sessions = db.execute("SELECT * FROM sessions WHERE episode=?", (run,)).fetchall()
                    if not sessions:
                        raise KeyError(run)
            yield db, sessions

    def _frame(self, db, session, keys):
        step, call, sent, applied = keys
        ep = session["episode"]
        key = ep, step, call, sent, applied
        if key in self._cache:
            self._cache.move_to_end(key)
            return self._cache[key]
        try:
            group = {}
            for row in db.execute(
                "SELECT * FROM events WHERE id IN (?,?,?)", (call, sent, applied)
            ).fetchall():
                event = _row(row)[0]
                if (event["episode"], event["step"], event["stream"], event["model"]) != (
                    ep,
                    step,
                    session["stream"],
                    session["model"],
                ):
                    raise ValueError("记录与会话不匹配")
                group[event["kind"]] = event
            raw = _project(group["decision"], group.get("sent"), group.get("applied"), self.lane)
        except _INVALID as exc:
            # One malformed observation must not suppress unrelated calls.
            self._issues[ep] = f"步骤 {step} 无法展示，{str(exc)[:100]}"
            raw = b""
        self._cache[key] = raw
        self._bytes += len(raw)
        while self._bytes > _CACHE_BYTES or len(self._cache) > 4096:
            self._bytes -= len(self._cache.popitem(last=False)[1])
        return raw

    def _revision(self, db, session, old):
        if not old:
            return {"revision": f"{self._epoch}-{self._head}"}
        prior_head, prior, _, view = old
        revision = {k: view[k] for k in ("revision", "previousRevision", "revisedFrom") if k in view}
        if not view["seq"] or all(prior[k] == session[k] for k in ("sent", "applied")):
            return revision
        # Only acknowledgements for a step the client could have seen require a
        # patch. Synchronous feedback on newly appended calls stays incremental.
        if self._head - prior_head > 4096:
            first = view["first"] - 1
        else:
            first = db.execute(
                """SELECT min(step) FROM events INDEXED BY episode_rows
                WHERE episode=? AND id>? AND id<=? AND kind IN ('sent','applied') AND step BETWEEN ? AND ?""",
                (session["episode"], prior_head, self._head, view["first"] - 1, view["seq"] - 1),
            ).fetchone()[0]
        if first is None:
            return revision
        return {
            "revision": f"{self._epoch}-{self._head}",
            "previousRevision": view["revision"],
            "revisedFrom": first + 1,
        }

    def _summary(self, db, session):
        ep = session["episode"]
        counters = ("calls", "errors", "sent", "applied", "expected", "dropped")
        if not (
            RUN_ID.fullmatch(ep)
            and re.fullmatch("[0-9a-f]{64}", session["model"])
            and isinstance(session["stream"], str)
            and 0 < len(session["stream"]) <= 96
            and session["stream"].isprintable()
            and all(type(session[k]) is int and session[k] >= 0 for k in counters)
            and session["errors"] <= session["calls"] <= session["expected"] <= MAX_SEQ
        ):
            raise ValueError("会话索引无效")
        old = self._views.get(ep)
        if old and session == old[1]:
            return self._head, session, old[2], old[3]
        call = db.execute(
            """SELECT id, step, kind, received, ts FROM events WHERE episode=?
            AND step>=0 AND kind IN ('decision','error') AND id<=? ORDER BY step DESC LIMIT 1""",
            (ep, self._head),
        ).fetchone()
        if not call or not all(type(call[k]) is int and call[k] > 0 for k in ("received", "ts")):
            raise ValueError("缺少推理调用")
        call = dict(call, fresh=min(call["received"], call["ts"]))
        last_error = ""
        if call["kind"] == "error":
            last_error = _row(db.execute("SELECT * FROM events WHERE id=?", (call["id"],)).fetchone())[0][
                "error"
            ]
        count = session["calls"] - session["errors"]
        header = {
            "run": ep,
            "instance": session["stream"],
            "model": "AIO",
            "version": session["model"],
            "units": None,
            "seq": 0,
            "first": 0,
            "ts": call["ts"] / 1e9,
            "dt": 0,
            "period": 1,
            "batch": 0,
        }
        # No tensor scan of the entire session just to populate the run switcher.
        for keys in _keys(db, self._head, ep, 0, MAX_SEQ + 1, min(count, 8)):
            raw = self._frame(db, session, keys)
            if raw:
                f = json.loads(raw)
                header.update({k: f[k] for k in HEADER}, batch=f["trace"]["batch"])
                # A later failed call or an acknowledgement cannot refresh an old decision.
                if call["id"] != keys[1]:
                    received = db.execute(
                        "SELECT received FROM events WHERE id=?", (keys[1],)
                    ).fetchone()[0]
                    call["fresh"] = min(received, int(f["trace"]["host_ns"]))
                count = min(count, MAX_FRAMES)
                first = db.execute(
                    """SELECT step FROM events WHERE episode=? AND kind='decision'
                      AND step BETWEEN 0 AND ? AND id<=? ORDER BY step DESC LIMIT 1 OFFSET ?""",
                    (ep, keys[0], self._head, count - 1),
                ).fetchone()
                header["first"] = first[0] + 1 if first else header["seq"]
                break
            count -= 1
        view = {
            **header,
            **self._revision(db, session, old),
            **{k: session[k] for k in ("calls", "errors", "sent", "applied", "dropped")},
            "lastStep": call["step"],
            "lastError": last_error,
            "lane": self.lane,
            "missing": session["expected"] - session["calls"],
            "ended": bool(session["ended"]),
            "count": count if header["seq"] else 0,
        }
        return self._head, session, call, view

    def runs(self) -> bytes:
        state = {"demo": False, "flight": True, "rejected": 0, "runs": []}
        warnings = []
        if self.snapshot:
            state.update(replay=True, source="inference")
        else:
            health = _heartbeat(self.path)
            state.update(receiver=health, rejected=health["rejected"] if health else 0)
            if not health or not health["live"]:
                warnings.append("未收到有效采集心跳，等待接收器恢复")
            elif health["blocked"]:
                warnings.append("采集暂停，" + health["blocked"])
        with self.lock:
            try:
                with self._read() as (db, sessions):
                    views = {}
                    for session in sessions:
                        try:
                            views[session["episode"]] = self._summary(db, session)
                        except _INVALID as exc:
                            warnings.append(
                                f"会话 {str(session['episode'])[:8]} 无法读取，{str(exc)[:100]}"
                            )
                    self._views = views
                    self._issues = {ep: msg for ep, msg in self._issues.items() if ep in views}
            except (OSError, sqlite3.Error):
                warnings.append("无法只读打开 Flight 日志，请检查文件权限或等待采集服务恢复")
                views = {}
            except ValueError as exc:
                warnings.append(str(exc))
                views = {}
            now = time.time_ns()
            for _, _, call, view in sorted(views.values(), key=lambda v: v[2]["id"], reverse=True)[
                :MAX_RUNS
            ]:
                age = max(0, (now - call["fresh"]) / 1e9)
                run = dict(view, age=0 if self.snapshot else age)
                if view["run"] in self._issues:
                    run["warning"] = self._issues[view["run"]]
                state["runs"].append(run)
        if warnings:
            state["warning"] = "。".join(dict.fromkeys(warnings))
        return encode(state)

    def frames(self, run, after, before, limit) -> bytes:
        if not (
            isinstance(run, str)
            and RUN_ID.fullmatch(run)
            and all(type(x) is int for x in (after, before, limit))
            and 0 <= after < before <= MAX_SEQ + 1
            and 1 <= limit <= MAX_FRAMES
        ):
            raise ValueError("无效的时间窗口")
        with self.lock, self._read(run) as (db, sessions):
            records, total = [], 0
            deadline = time.monotonic() + 2
            for keys in _keys(db, self._head, run, after, before, limit):
                # Extremely large batches can be costly even for one small lane.
                # The same backwards pagination works for time and payload bounds.
                if records and time.monotonic() >= deadline:
                    break
                raw = self._frame(db, sessions[0], keys)
                if not raw:
                    continue
                total += len(raw) + 1
                if total > MAX_RESPONSE - 14:
                    break
                records.append(raw)
        return b'{"frames":[' + b",".join(reversed(records)) + b"]}"

    def incident(self, run, first, last):
        """Only expose bounded single-lane windows. Raw Flight packs include the entire batch."""
        import shutil
        import tempfile
        from aio.flight.pack import pack
        from aio.flight.store import Reader

        if not 0 <= first <= last or last - first >= 240:
            raise BufferError
        with self.lock:
            if self.lane != 0 or run not in self._views or self._closed:
                raise ValueError
            head, session, _, view = self._views[run]
            if not view["first"] <= first + 1 <= last + 1 <= view["seq"] or view["batch"] != 1:
                raise ValueError
            identity = self._identity

        # A separate reader fixes one high-water mark, with no long WAL transaction.
        with contextlib.closing(Reader(self.path, episode=run)) as reader, tempfile.TemporaryDirectory() as tmp:
            st = self.path.lstat()
            if not stat.S_ISREG(st.st_mode) or (st.st_dev, st.st_ino) != identity or reader.head < head:
                raise ValueError
            if reader.by_id[run]["model"] != session["model"] or reader.by_id[run]["stream"] != session["stream"]:
                raise ValueError
            if self.snapshot and reader.head != head:
                raise ValueError
            base = Path(tmp)
            if shutil.disk_usage(base).free <= reader.reserve_for(base) + (96 << 20):
                raise OSError("insufficient scratch space")
            size, steps = 0, set()
            end = last + int(reader.by_id[run]["ended"] and last == reader.by_id[run]["expected"] - 1)
            for f, body, _ in reader.scan(run, first, end):
                size += len(body)
                if size > 16 << 20:
                    raise BufferError
                if f["kind"] == "decision":
                    if wire.dimensions(f)[0] != 1:
                        raise ValueError
                    steps.add(f["step"])
                elif f["kind"] in ("sent", "applied"):
                    shape = f["arrays"]["action"][1]
                    if len(shape) == 2 and shape[0] != 1:
                        raise ValueError
                elif f["kind"] != "end":
                    # Error payloads can contain incomplete or unidentifiable batches.
                    raise ValueError
            if first not in steps or last not in steps:
                raise ValueError
            dest = base / "case.zip"
            pack(reader, run, dest, 0, first, last)
            return dest.read_bytes()
