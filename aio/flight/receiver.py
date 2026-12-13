"""Local receiver. The only response is one byte: committed, retry later, or invalid."""

from __future__ import annotations

import contextlib
import json
import os
import signal
import socket
import sqlite3
import stat
import sys
import tempfile
import threading
import time
from pathlib import Path

from . import wire
from .store import Journal, writer_lock


@contextlib.contextmanager
def _listener(path):
    path.parent.mkdir(mode=0o750, parents=True, exist_ok=True)
    info = path.parent.stat()
    if info.st_uid != os.getuid() or info.st_mode & 0o022:
        raise PermissionError("use a dedicated socket directory owned by the recorder, mode 0750 or 0700")
    with writer_lock(path), socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
        if path.exists() or path.is_symlink():
            old = path.lstat()
            if not stat.S_ISSOCK(old.st_mode) or old.st_uid != os.getuid():
                raise FileExistsError("not an owned socket")
            with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as probe:
                probe.settimeout(0.25)
                try:
                    probe.connect(str(path))
                except ConnectionRefusedError:
                    path.unlink()
                else:
                    raise FileExistsError("socket in use")
        sock.bind(str(path))
        ino = path.lstat().st_ino
        try:
            path.chmod(0o660)
            sock.listen(16)
            sock.settimeout(0.25)
            yield sock
        finally:
            if path.exists() and path.lstat().st_ino == ino:
                path.unlink()


class Receiver:
    def __init__(self, journal, uid):
        self.journal = journal
        self.uid = uid
        self.lock = threading.Lock()
        # Idle sockets do not hold permits. Bound concurrent payloads and JSON decoding.
        self.readers = threading.BoundedSemaphore(4)
        self.stopping = threading.Event()
        self.clients = {}
        self.started = time.time_ns()
        self.blocked = ""
        self.counters = {"commits": 0, "duplicates": 0, "rejected": 0, "denied": 0, "busy": 0}

    def write(self, body, received):
        f = wire.decode(body)
        with self.lock:
            try:
                new = self.journal.append(body, f, received)
            except (BufferError, OSError, sqlite3.Error) as exc:
                self.counters["busy"] += 1
                reason = (
                    str(exc)
                    if isinstance(exc, BufferError)
                    else getattr(exc, "sqlite_errorname", type(exc).__name__)
                )
                if reason != self.blocked:
                    print(f"storage paused: {reason}", file=sys.stderr, flush=True)
                self.blocked = reason
                return wire.BUSY
            if new:
                self.counters["commits"] += 1
                self.blocked = ""
            else:
                self.counters["duplicates"] += 1
            return wire.ACK

    def handle(self, conn):
        with conn:
            try:
                conn.settimeout(30)
                while not self.stopping.is_set():
                    (size,) = wire.LENGTH.unpack(wire.read_exact(conn, wire.LENGTH.size))
                    if not 0 < size <= wire.MAX_FRAME:
                        self.counters["rejected"] += 1
                        conn.sendall(wire.REJECT)
                        return
                    with self.readers:
                        try:
                            ack = self.write(wire.read_exact(conn, size), time.time_ns())
                        except (KeyError, TypeError, ValueError, IndexError, OverflowError, RecursionError):
                            self.counters["rejected"] += 1
                            ack = wire.REJECT
                    conn.sendall(ack)
            except (OSError, EOFError):
                pass

    def heartbeat(self):
        j = self.journal
        used, free = j.space()
        data = dict(
            ts=time.time_ns(),
            started=self.started,
            pid=os.getpid(),
            clients=len(self.clients),
            running=not self.stopping.is_set(),
            blocked=self.blocked,
            head=j.head,
            used=used,
            limit=j.limit,
            reserve=j.reserve,
            free=free,
            last_commit=j.last_commit,
            **self.counters,
        )
        name = j.path.with_name(j.path.name + ".status")
        with tempfile.NamedTemporaryFile(dir=name.parent, delete=False) as file:
            try:
                file.write(wire.dumps(data))
                file.close()
                os.replace(file.name, name)
            finally:
                Path(file.name).unlink(missing_ok=True)

    def run(self, sock):
        update = 0
        owner = os.environ.get("AIO_SCOPE_COLLECTOR_PARENT")
        while not self.stopping.is_set() and (not owner or str(os.getppid()) == owner):
            self.clients = {t: c for t, c in self.clients.items() if t.is_alive()}
            if time.monotonic() >= update:
                try:
                    self.heartbeat()
                except OSError as exc:
                    print(f"heartbeat unavailable: {type(exc).__name__}", file=sys.stderr, flush=True)
                update = time.monotonic() + 2
            try:
                conn, _ = sock.accept()
            except TimeoutError:
                continue
            try:
                if wire.peer_uid(conn) != self.uid or len(self.clients) >= 32:
                    self.counters["denied"] += 1
                    conn.close()
                    continue
            except OSError:
                conn.close()
                continue
            worker = threading.Thread(target=self.handle, args=(conn,), daemon=True)
            try:
                worker.start()
            except RuntimeError:
                # A process/thread limit is transient. Keep existing streams alive
                # and let this client retry without acknowledging an unread frame.
                self.counters["busy"] += 1
                conn.close()
                continue
            self.clients[worker] = conn

    def shutdown(self):
        self.stopping.set()
        for conn in self.clients.values():
            with contextlib.suppress(OSError):
                conn.shutdown(socket.SHUT_RDWR)
        for worker in self.clients:
            worker.join()
        # The last writer normally removes -shm and -wal. A read-only mount
        # cannot recreate them. Return to rollback mode if no readers pin WAL;
        # the next collector enables WAL again before accepting any records.
        with contextlib.suppress(sqlite3.OperationalError):
            self.journal.db.execute("PRAGMA busy_timeout=250")
            self.journal.db.execute("PRAGMA journal_mode=DELETE").fetchone()
        with contextlib.suppress(OSError):
            self.heartbeat()


def serve(db, path, uid, limit, reserve):
    os.umask(0o077)
    db.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    if db.parent.stat().st_uid != os.getuid() or db.parent.stat().st_mode & 0o022:
        raise PermissionError("database requires a private state directory")
    with (
        writer_lock(db),
        _listener(path) as sock,
        contextlib.closing(Journal(db, limit=limit, reserve=reserve)) as journal,
    ):
        server = Receiver(journal, uid)
        for sig in (signal.SIGINT, signal.SIGTERM):
            signal.signal(sig, lambda *_: server.stopping.set())
        print(
            json.dumps({"ready": True, "socket": str(path), "sender_uid": uid, "records": journal.head}),
            flush=True,
        )
        try:
            server.run(sock)
        finally:
            server.shutdown()
