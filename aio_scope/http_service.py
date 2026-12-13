"""A dedicated HTTP/1.1 field listener. No UI, launcher or administrative API on this port."""
from __future__ import annotations

import asyncio
import hashlib
import hmac
from http import HTTPStatus
import re
import time

import h11

from aio.flight import wire
from . import contract, managed, site
from .mqtt_service import Station


class Rejected(Exception):
    def __init__(self, status, reason):
        self.status, self.reason = status, reason


class HttpStation(Station):
    """One event loop owns the policy. Parsing sockets may overlap, inference never does."""

    def send(self, topic, body, *, expiry=10):
        if topic in ("decision", "command"):
            if self.capture or self.reply is None:
                raise RuntimeError("unrequested output")
            self.reply[topic] = body
        return -1

    def report(self):
        self.last_status = time.monotonic()
        self.publish_ui(True)

    def connection(self):
        self.reply = None
        self.clients = set()
        self.fatal = None
        self.spec = wire.dumps(contract.openapi(self.info))
        self.routes = {v.encode("ascii"): k for k, v in self.info["endpoints"].items()}
        asyncio.run(self.listen())

    async def listen(self):
        b = self.p["broker"]
        ctx = managed.ssl_context(self.p, self.cfg["state"])
        options = dict(ssl=ctx, ssl_handshake_timeout=4) if ctx else {}
        server = await asyncio.start_server(self.accept, b["host"], b["port"], limit=32768, backlog=32, **options)
        async with server:
            self.activate()
            while not self.stop and self.fatal is None:
                self.tick()
                await asyncio.sleep(.025)
            self.armed = self.online = False
            server.close()
            for task in list(self.clients):
                task.cancel()
            await asyncio.gather(*self.clients, return_exceptions=True)
        if self.fatal:
            raise self.fatal

    def accept(self, reader, writer):
        if len(self.clients) >= 16 or self.stop:
            writer.close()
            return
        task = asyncio.create_task(self.serve_one(reader, writer))
        self.clients.add(task)
        task.add_done_callback(self.clients.discard)

    def authorize(self, request):
        headers = {}
        for name, value in request.headers:
            if name in headers:
                raise Rejected(400, "duplicate_header")
            headers[name] = value
        auth = headers.get(b"authorization", b"")
        if (not re.fullmatch(rb"Bearer [A-Za-z0-9_-]{48}", auth) or not hmac.compare_digest(
                hashlib.sha256(auth[7:]).hexdigest(), self.p["broker"]["verifier"])):
            raise Rejected(401, "unauthorized")
        if any(k in headers for k in (b"origin", b"upgrade", b"expect", b"transfer-encoding", b"content-encoding")):
            raise Rejected(400, "unsupported_headers")
        kind = self.routes.get(request.target)
        if not kind:
            raise Rejected(404, "unknown_endpoint")
        read = kind in ("status", "openapi.json")
        if request.method != (b"GET" if read else b"POST"):
            raise Rejected(405, "method_not_allowed")
        n = headers.get(b"content-length", b"0")
        if not re.fullmatch(rb"[0-9]{1,9}", n) or int(n) > site.MAX_PAYLOAD:
            raise Rejected(413, "message_size")
        if read != (int(n) == 0):
            raise Rejected(400, "content_length")
        if not read and headers.get(b"content-type", b"").split(b";", 1)[0].strip().lower() != b"application/json":
            raise Rejected(415, "expected_json")
        return kind

    async def parse(self, reader, conn):
        body = bytearray()
        while True:
            event = conn.next_event()
            if event is h11.NEED_DATA:
                data = await reader.read(8192)
                if not data:
                    raise ConnectionError("eof")
                conn.receive_data(data)
            elif isinstance(event, h11.Request):
                kind = self.authorize(event)
            elif isinstance(event, h11.Data):
                body.extend(event.data)
                if len(body) > site.MAX_PAYLOAD:
                    raise Rejected(413, "message_size")
            elif isinstance(event, h11.EndOfMessage):
                if event.headers or conn.trailing_data[0]:
                    raise Rejected(400, "unexpected_data")
                return kind, bytes(body)
            else:
                raise Rejected(400, "bad_request")

    def dispatch(self, kind, raw):
        self.tick()
        if self.stop or not self.online or self.fatal:
            raise Rejected(503, "unavailable")
        if kind == "status":
            return wire.dumps(self.status(True))
        if kind == "openapi.json":
            return self.spec
        before = self.counters["duplicates"]
        self.reply = {}
        try:
            error = self.receive(kind, raw)
            if error:
                conflict = error in ("wrong_session", "unexpected_step", "conflicting_step", "unmatched_ack")
                raise Rejected(409 if conflict else 422, error)
            self.reply.update(status=self.status(True), duplicate=self.counters["duplicates"] > before)
            return wire.dumps(self.reply)
        finally:
            self.reply = None

    @staticmethod
    def write(writer, conn, status, body):
        headers = [(b"Content-Type", b"application/json"), (b"Content-Length", str(len(body)).encode()),
                   (b"Cache-Control", b"no-store"), (b"Connection", b"close"), (b"X-Content-Type-Options", b"nosniff")]
        if status == 401:
            headers.append((b"WWW-Authenticate", b'Bearer realm="scope"'))
        start = h11.Response(status_code=status, headers=headers, reason=HTTPStatus(status).phrase.encode())
        writer.write(conn.send(start) + conn.send(h11.Data(data=body)) + conn.send(h11.EndOfMessage()))

    async def serve_one(self, reader, writer):
        conn = h11.Connection(h11.SERVER, max_incomplete_event_size=8192)
        sent = None
        try:
            try:
                kind, raw = await asyncio.wait_for(self.parse(reader, conn), 4)
                previous = self.pending
                try:
                    body = self.dispatch(kind, raw)
                except OSError as exc:
                    raise RuntimeError("field_io_failed") from exc
                if self.pending and self.pending is not previous:
                    sent = self.pending
                status = 200
            except Rejected as e:
                status, body = e.status, wire.dumps({"error": e.reason})
            except (h11.RemoteProtocolError, asyncio.TimeoutError):
                status, body = 400, b'{"error":"bad_request"}'
            self.write(writer, conn, status, body)
            await asyncio.wait_for(writer.drain(), 1)
            if sent and self.pending is sent:
                self.delivered(sent, "response_sent")
        except (OSError, asyncio.TimeoutError, h11.LocalProtocolError):
            if sent and self.pending is sent:
                self.inhibit("response_unknown")
        except Exception as exc:
            # Never keep serving after an uncertain model, index or journal mutation.
            self.armed = False
            self.fatal = exc
        finally:
            writer.close()
