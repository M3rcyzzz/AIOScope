"""Loopback viewer. Flight journals are always opened read-only."""
from __future__ import annotations

import fcntl
import hmac
import json
import os
import re
import secrets
import shutil
import signal
import socket
import sqlite3
import stat
import subprocess
import sys
import tempfile
import threading
from concurrent.futures import ThreadPoolExecutor
from contextlib import ExitStack, closing, contextmanager
from http.server import BaseHTTPRequestHandler, ThreadingHTTPServer
from importlib.resources import files
from pathlib import Path
from socketserver import TCPServer
from urllib.parse import parse_qsl, unquote

from .portable import portable_head
from .store import MAX_FRAMES, MAX_PACKET, MAX_SEQ, RUN_ID, Store, encode

MIME = {
    ".html": "text/html; charset=utf-8", ".js": "text/javascript; charset=utf-8",
    ".css": "text/css; charset=utf-8", ".svg": "image/svg+xml", ".ico": "image/x-icon",
    ".png": "image/png", ".woff": "font/woff", ".woff2": "font/woff2", ".txt": "text/plain; charset=utf-8",
}
CSP = (
    "default-src 'none'; script-src 'self'; style-src 'self' 'unsafe-inline'; "
    "img-src 'self' data:; font-src 'self' data:; connect-src 'self'; "
    "base-uri 'none'; frame-ancestors 'none'; form-action 'none'"
)


def _assets(directory, prefix=""):
    """Build a static allowlist once, never translating a URL into a filesystem path."""
    if not directory.is_dir():
        return
    for item in directory.iterdir():
        if isinstance(item, Path) and item.is_symlink():
            continue
        path = prefix + "/" + item.name
        if item.is_dir():
            yield from _assets(item, path)
        elif Path(item.name).suffix in MIME and item.is_file():
            yield path, (MIME[Path(item.name).suffix], item.read_bytes())


def _query(query):
    items = parse_qsl(query, strict_parsing=True, keep_blank_values=True, max_num_fields=4)
    args = dict(items)
    if len(args) != len(items) or args.keys() - {"run", "after", "before", "limit"}:
        raise ValueError
    run = args.pop("run", "")
    if not RUN_ID.fullmatch(run) or not all(re.fullmatch(r"[0-9]{1,16}", s) for s in args.values()):
        raise ValueError
    after = int(args.get("after", 0))
    before = int(args.get("before", MAX_SEQ + 1))
    limit = int(args.get("limit", 600))
    if not 1 <= limit <= MAX_FRAMES or not 0 <= after < before <= MAX_SEQ + 1:
        raise ValueError
    return run, after, before, limit


class Viewer(ThreadingHTTPServer):
    allow_reuse_port = False
    launcher = None
    monitor_token = None

    def __init__(self, port, store, token):
        self.store = store
        self.token = token
        self.assets = dict(_assets(files("aio_scope").joinpath("static")))
        self.assets["/replay-assets.txt"] = (MIME[".txt"], portable_head().encode())
        self.slots = threading.BoundedSemaphore(8)
        self.packing = threading.Lock()
        super().__init__(("127.0.0.1", port), Handler)
        self.timeout = 0.25

    def server_bind(self):
        # Skip HTTPServer's unnecessary reverse DNS lookup on an isolated host.
        TCPServer.server_bind(self)
        self.server_name, self.server_port = self.server_address

    def process_request(self, request, address):
        if not self.slots.acquire(blocking=False):
            self.shutdown_request(request)
            return
        request.settimeout(5)
        super().process_request(request, address)

    def process_request_thread(self, request, address):
        try:
            super().process_request_thread(request, address)
        finally:
            self.slots.release()


class Handler(BaseHTTPRequestHandler):
    server: Viewer

    def version_string(self):
        return "AIO-Scope"

    def log_message(self, *args):
        pass  # Never log credentials, query strings or payloads.

    def _headers(self, status, size, mime):
        self.send_response(status)
        self.send_header("Content-Type", mime)
        self.send_header("Content-Length", str(size))
        if mime == "application/zip":
            self.send_header("Content-Disposition", 'attachment; filename="inference.flight.zip"')
        self.send_header("Cache-Control", "no-store")
        self.send_header("Content-Security-Policy", CSP)
        self.send_header("Cross-Origin-Resource-Policy", "same-origin")
        self.send_header("X-Content-Type-Options", "nosniff")
        self.send_header("Referrer-Policy", "no-referrer")
        self.send_header("X-Frame-Options", "DENY")
        self.send_header("Connection", "close")
        for k, v in getattr(self, "response_headers", {}).items():
            self.send_header(k, v)
        self.end_headers()

    def _send(self, status, body, mime="application/json"):
        self._headers(status, len(body), mime)
        if self.command != "HEAD":
            self.wfile.write(body)

    def send_error(self, code, message=None, explain=None):
        self._send(code, encode({"error": self.responses[code][0]}))

    def do_GET(self):
        try:
            self._get()
        except OSError:  # Browser already disconnected
            pass
        except sqlite3.Error:
            self.send_error(503)

    def _authorized(self, route, *, write=False):
        self.monitor = False
        host = self.headers.get("Host", "")
        # Opening a direct link to the public app shell is OK. Never accept
        # cross-origin API calls, iframes or embedded resources.
        navigation = (route in ("/", "/index.html", "/monitor")
                      and self.headers.get("Sec-Fetch-Mode") == "navigate"
                      and self.headers.get("Sec-Fetch-Dest") == "document")
        if (len(self.headers.get_all("Host", [])) != 1 or len(self.headers.get_all("Origin", [])) > 1
                or not re.fullmatch(r"(localhost|127\.0\.0\.1)(:[0-9]{1,5})?", host)
                or self.headers.get("Origin") not in (None, "http://" + host)
                or (write and (self.headers.get("Origin") != "http://" + host
                               or self.headers.get("X-Scope-Action") != "launcher"))
                or (not navigation and self.headers.get("Sec-Fetch-Site") not in (None, "same-origin", "none"))):
            self.send_error(403)
            return False
        if route.startswith("/api/") and self.server.token:
            auth = self.headers.get_all("Authorization", [])
            # The loopback UI trusts access to the workstation. Fetch metadata
            # protects against foreign pages, not other local users or tunnels.
            # Explicit API credentials never fall back to browser access.
            if auth:
                supplied = auth[0].encode() if len(auth) == 1 else b""
                if self.server.monitor_token and hmac.compare_digest(supplied, b"Bearer " + self.server.monitor_token):
                    self.monitor = True
                elif not hmac.compare_digest(supplied, b"Bearer " + self.server.token):
                    self.send_error(401)
                    return False
            else:
                view = self.headers.get_all("X-Scope-View", [])
                if (view not in (["workbench"], ["monitor"])
                        or self.headers.get_all("Sec-Fetch-Site") != ["same-origin"]):
                    self.send_error(401)
                    return False
                self.monitor = view == ["monitor"]
            if self.monitor and (not self.server.launcher or write
                                 or route not in ("/api/health", "/api/runs", "/api/launcher/trend")):
                self.send_error(403)
                return False
        return True

    def do_POST(self):
        launcher = self.server.launcher
        if not launcher or not self.server.token or self.path not in (
                "/api/launcher", "/api/launcher/import", "/api/launcher/site",
                "/api/launcher/site/preview", "/api/launcher/site/apply", "/api/launcher/site/plan",
                "/api/launcher/bundle", "/api/launcher/vfsdk"):
            return self.send_error(404)
        if not self._authorized(self.path, write=True):
            return
        from .launcher import Conflict
        sizes = self.headers.get_all("Content-Length", [])
        if ("Transfer-Encoding" in self.headers or len(sizes) != 1
                or not re.fullmatch(r"[1-9][0-9]{0,9}", sizes[0])):
            return self.send_error(400)
        size = int(sizes[0])
        if self.path == "/api/launcher/bundle":
            if self.headers.get_content_type() != "application/json" or size > 128:
                return self.send_error(400)
            try:
                body = json.loads(self.rfile.read(size))
            except (ValueError, OSError):
                return self.send_error(400)
            if (not isinstance(body, dict) or set(body) != {"episode"}
                    or not isinstance(body["episode"], str) or not re.fullmatch("[0-9a-f]{32}", body["episode"])):
                return self.send_error(400)
            if not self.server.packing.acquire(blocking=False):
                return self.send_error(429)
            try:
                self._bundle(launcher, body["episode"])
            except OSError:
                self.close_connection = True
            finally:
                self.server.packing.release()
            return
        try:
            if self.path == "/api/launcher/vfsdk":
                from .vfsdk import MAX_DRAFT
                if not launcher.editable:
                    return self.send_error(403)
                revisions = self.headers.get_all("X-Scope-Revision", [])
                if self.headers.get_content_type() != "application/json" or len(revisions) != 1:
                    return self.send_error(400)
                if size > MAX_DRAFT:
                    return self._send(413, encode({"error": "VFSDK 草稿不能超过 1 MiB"}))
                payload = self.rfile.read(size)
                if len(payload) != size:
                    return self.send_error(400)
                data = launcher.vfsdk_draft(payload, revisions[0])
            elif self.path.startswith("/api/launcher/site"):
                from .site import MAX_PROFILE
                if not launcher.editable:
                    return self.send_error(403)
                if self.headers.get_content_type() != "application/json" or size > MAX_PROFILE:
                    return self.send_error(400)
                data = launcher.configure(self.rfile.read(size), self.headers.get("X-Scope-Revision"),
                                          preview=self.path.endswith(("/preview", "/plan")),
                                          guided=self.path.endswith(("/apply", "/plan")))
            elif self.path == "/api/launcher/import":
                if not launcher.allow_import:
                    return self.send_error(403)
                if self.headers.get_content_type() != "application/octet-stream":
                    return self.send_error(415)
                name = unquote(self.headers.get("X-Scope-Name", ""), errors="strict")
                data = launcher.receive(name, self.rfile, size)
            else:
                if self.headers.get_content_type() != "application/json" or size > 4096:
                    return self.send_error(400)
                data = launcher.control(json.loads(self.rfile.read(size)))
        except Conflict as exc:
            return self._send(409, encode({"error": str(exc)}))
        except (UnicodeError, json.JSONDecodeError, RecursionError):
            return self.send_error(400)
        except ValueError as exc:
            return self._send(400, encode({"error": str(exc)}))
        except OSError:
            return self._send(503, encode({"error": "操作未完成，请检查权限、空间或进程状态"}))
        return self._send(200, encode(data))

    def _bundle(self, launcher, episode):
        # Do not import torch or run a training export inside the HTTP server.
        archive = getattr(__loader__, "archive", None)
        entry = ["-I", str(Path(archive).resolve())] if archive else ["-m", "aio_scope"]
        with tempfile.TemporaryDirectory(prefix="scope-export-") as folder:
            dest = Path(folder) / "session.zip"
            args = [sys.executable, *entry, "bundle", "--state", str(launcher.state),
                    "--episode", episode, "--out", str(dest), "--web"]
            try:
                r = subprocess.run(args, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, timeout=180,
                                   env={**os.environ, "CUDA_VISIBLE_DEVICES": "", "OMP_NUM_THREADS": "1",
                                        "OPENBLAS_NUM_THREADS": "1", "MKL_NUM_THREADS": "1"})
            except subprocess.TimeoutExpired:
                return self.send_error(504)
            if r.returncode:
                return self.send_error(413 if r.returncode == 3 else 422)
            info = json.loads(r.stdout)
            self.response_headers = {
                "X-Scope-Actions": info["training"]["actions"],
                "X-Scope-Steps": str(info["training"]["steps"]),
                "X-Scope-Protocol": (info["protocol"] or {}).get("state", "none"),
                "X-Scope-Open": str((info.get("snapshot") or {}).get("open", 0)),
            }
            with dest.open("rb") as f:
                self._headers(200, os.fstat(f.fileno()).st_size, "application/zip")
                shutil.copyfileobj(f, self.wfile, length=256 << 10)

    def _get(self):
        route, _, query = self.path.partition("?")
        if not self._authorized(route):
            return
        if not route.startswith("/api/"):
            asset = self.server.assets.get("/index.html" if route in ("/", "/monitor") else route)
            if asset is None:
                return self.send_error(404)
            mime, body = asset
            return self._send(200, body, mime)
        if route == "/api/health" and self.server.launcher:
            from .flight import _heartbeat
            health = self.server.launcher.health(_heartbeat(self.server.store.path))
            return self._send(200, encode(health))
        if route == "/api/launcher/contract" and self.server.launcher and self.server.token:
            try:
                return self._send(200, encode(self.server.launcher.handoff()))
            except (OSError, ValueError):
                return self._send(409, encode({"error": "接口或公钥证书不可用，请检查现场配置"}))
        if route == "/api/launcher/vfsdk" and self.server.launcher and self.server.token:
            from .launcher import Conflict
            if not self.server.launcher.editable:
                return self.send_error(403)
            if query:
                return self.send_error(400)
            try:
                draft = self.server.launcher.vfsdk_draft()
            except Conflict as exc:
                return self._send(409, encode({"error": str(exc)}))
            except (OSError, ValueError):
                return self._send(503, encode({"error": "无法读取 VFSDK 草稿，请检查文件内容和权限"}))
            return self._send(200, encode(draft))
        if route == "/api/launcher/trend" and self.server.launcher:
            match = re.fullmatch(r"episode=([0-9a-f]{32})&cv=([0-9]{1,3})&mv=([0-9]{1,3})", query)
            if not match:
                return self.send_error(400)
            try:
                rows = self.server.launcher.trend(match[1], int(match[2]), int(match[3]))
            except ValueError:
                return self.send_error(400)
            return self._send(200, encode({"rows": rows}))
        if route == "/api/runs":
            if self.monitor:
                from .flight import _heartbeat
                return self._send(200, encode({"demo": False, "flight": True, "runs": [], "rejected": 0,
                                               "receiver": _heartbeat(self.server.store.path),
                                               "launcher": self.server.launcher.snapshot(monitor=True)}))
            data = self.server.store.runs()
            if self.server.launcher:
                data = encode({**json.loads(data), "launcher": self.server.launcher.snapshot()})
            return self._send(200, data)
        journal = re.fullmatch(r"/api/launcher/journal/([0-9a-f]{32})", route)
        if journal and self.server.launcher and self.server.token:
            from .bundle import journal as open_journal, WEB_LIMIT
            try:
                with open_journal(self.server.launcher.state, journal[1]) as (f, size):
                    if size > WEB_LIMIT:
                        return self.send_error(413)
                    data = f.read(size)
            except PermissionError:
                return self.send_error(403)
            except OSError:
                return self.send_error(404)
            return self._send(200, data[:data.rfind(b"\n") + 1], "application/x-ndjson")
        if route == "/api/pack" and self.server.token and hasattr(self.server.store, "incident"):
            if not self.server.packing.acquire(blocking=False):
                return self.send_error(429)
            try:
                run, after, before, _ = _query(query)
                data = self.server.store.incident(run, after, before - 2)
                return self._send(200, data, "application/zip")
            except (ValueError, TypeError, KeyError, IndexError, OverflowError):
                return self.send_error(400)
            except BufferError:
                return self.send_error(413)
            except (OSError, sqlite3.Error):
                return self.send_error(503)
            finally:
                self.server.packing.release()
        if route == "/api/frames":
            try:
                args = _query(query)
                result = self.server.store.frames(*args)
            except ValueError:
                return self.send_error(400)
            except KeyError:
                return self.send_error(404)
            except OSError:
                return self.send_error(503)
            return self._send(200, result)
        return self.send_error(404)


def _private_dir(path: Path):
    path.mkdir(mode=0o700, parents=True, exist_ok=True)
    s = path.lstat()
    if not stat.S_ISDIR(s.st_mode) or s.st_uid != os.geteuid() or s.st_mode & 0o077:
        raise ValueError(f"请使用当前用户独占的 0700 目录：{path}")


def _private_file(path: Path):
    _private_dir(path.parent)
    try:
        with path.open("xb"):
            pass
        return True
    except FileExistsError:
        s = path.lstat()
        if (not stat.S_ISREG(s.st_mode) or s.st_uid != os.geteuid()
                or s.st_nlink != 1 or stat.S_IMODE(s.st_mode) != 0o600):
            raise ValueError(f"请使用当前用户持有的 0600 普通文件：{path}")
        return False


def _token(path: Path):
    if _private_file(path):
        path.write_bytes(secrets.token_urlsafe(32).encode() + b"\n")
    with path.open("rb") as f:
        token = f.read(260).strip()
    if not re.fullmatch(rb"[a-zA-Z0-9._~+/=-]{32,256}", token):
        raise ValueError("令牌须为 32 至 256 个有效字符")
    return token


@contextmanager
def _socket(path: Path):
    lock = path.with_name(path.name + ".lock")
    _private_file(lock)
    with lock.open("rb") as handle, socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as sock:
        fcntl.flock(handle, fcntl.LOCK_EX | fcntl.LOCK_NB)
        # Reclaim a crashed process's socket only. Never replace a file, link or live listener.
        if os.path.lexists(path):
            s = path.lstat()
            if not stat.S_ISSOCK(s.st_mode) or s.st_uid != os.geteuid():
                raise ValueError(f"拒绝覆盖已有路径：{path}")
            with socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM) as probe:
                try:
                    probe.connect(str(path))
                except ConnectionRefusedError:
                    path.unlink()
                else:
                    raise ValueError(f"接收端正在使用：{path}")
        sock.setsockopt(socket.SOL_SOCKET, socket.SO_RCVBUF, 262144)
        sock.settimeout(0.25)
        sock.bind(str(path))
        inode = path.lstat().st_ino
        try:
            path.chmod(0o600)
            yield sock
        finally:
            if os.path.lexists(path) and path.lstat().st_ino == inode:
                path.unlink()


def _receive(sock, store, stop):
    try:
        while not stop.is_set():
            try:
                payload = sock.recv(MAX_PACKET + 1)
            except TimeoutError:
                continue
            if not store.append(payload) and store.rejected.bit_count() == 1:
                print(f"已拒收 {store.rejected} 个无效或乱序数据包", file=sys.stderr)
    finally:
        stop.set()


def serve(args):
    from .cli import local_collector, supervised_collector

    stop = threading.Event()
    signal.signal(signal.SIGTERM, lambda *_: stop.set())
    signal.signal(signal.SIGINT, lambda *_: stop.set())
    signal.signal(signal.SIGHUP, lambda *_: stop.set())
    os.umask(0o077)
    with ExitStack() as stack:
        token = feed = collector = None
        if args.command == "watch":
            feed = stack.enter_context(_socket(args.socket))
            args.token_file = args.token_file or args.socket.with_name("token")
            if args.database != ":memory:":
                path = Path(args.database)
                _private_file(path)
                if path.stat().st_size:
                    # Do not add tables to an existing Flight journal or unrelated SQLite file.
                    with closing(sqlite3.connect(path.resolve().as_uri() + "?mode=ro", uri=True)) as db:
                        if not db.execute("SELECT 1 FROM sqlite_schema WHERE type='table' AND name='scope_frames'").fetchone():
                            raise ValueError("轻量接收器只允许使用独立的 Scope 缓存")
            print(f"轻量接收套接字 {args.socket}", flush=True)
        if args.command in ("run", "launch"):
            _private_dir(args.state)
            from aio.flight.store import writer_lock
            stack.enter_context(writer_lock(args.state / "scope"))
        token = _token(args.token_file)
        if hasattr(args, "db"):
            from .flight import FlightStore
            store = FlightStore(args.db, lane=args.lane, episode=args.episode, snapshot=args.command == "open")
        else:
            store = Store(getattr(args, "database", ":memory:"), demo=False, replay=args.command == "open")
        stack.callback(store.close)
        if args.command == "open" and not hasattr(args, "db"):
            store.load_recording(args.file)
        server = stack.enter_context(Viewer(args.port, store, token))
        if args.command == "run":
            collector = stack.enter_context(local_collector(args))
        if args.command == "launch":
            from .launcher import Launcher
            monitor = args.state / "monitor.token"
            server.monitor_token = _token(monitor)
            if hmac.compare_digest(server.monitor_token, token):
                raise ValueError("操作令牌和监控令牌必须独立")
            stack.enter_context(supervised_collector(args))
            server.launcher = stack.enter_context(closing(Launcher(args)))
            if args.mqtt_model is not None:
                server.launcher.start_mqtt(args.mqtt_model, args.mqtt_device or "cpu", args.mqtt_weights or "policy")
            elif args.acquire:
                server.launcher.start_acquisition((server.launcher.profile or {}).get("id"))
            else:
                server.launcher.restore()
        if feed is not None:
            pool = stack.enter_context(ThreadPoolExecutor(max_workers=1, thread_name_prefix="inference-feed"))
            receiver = pool.submit(_receive, feed, store, stop)
            stack.callback(stop.set)
        label = {"open": "文件回放", "watch": "轻量观测",
                 "view": "采集记录", "run": "采集与观测", "launch": "现场运行"}[args.command]
        print(f"AIO Scope · {label}  http://127.0.0.1:{server.server_port}/", flush=True)
        if server.launcher:
            print(f"只读视图  http://127.0.0.1:{server.server_port}/monitor", flush=True)
        while not stop.is_set():
            if collector and collector.poll() is not None:
                raise RuntimeError("采集进程已提前退出")
            server.handle_request()
        if feed is not None:
            receiver.result()
