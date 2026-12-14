"""One field connection, one ordered policy and at most one unconfirmed command."""
from __future__ import annotations

from collections import deque
from contextlib import closing
from dataclasses import dataclass
import hashlib
import math
import os
from pathlib import Path
import secrets
import select
import sqlite3
import ssl
import time

from paho.mqtt import client as mqtt
from paho.mqtt.packettypes import PacketTypes
from paho.mqtt.properties import Properties

from aio.flight import wire
from . import site
from .field import Audit, Plant, PointTable, envelope, identity, millis, stamp
from .site import keys, require


class JournalUnavailable(RuntimeError):
    """Stop this session before advancing or acknowledging an unrecorded input."""


class Disconnected(RuntimeError):
    pass


@dataclass
class Pending:
    packet: dict
    ticket: object
    reference: list
    sent: object
    deadline: float
    started: float
    ack_ms: float | None = None
    mid: int = -1
    published: bool = False
    early: dict | None = None


class Station:
    """No MQTT callback runs on a second thread. All state changes are serialized here."""

    def __init__(self, cfg, profile, ctl, tap, emit):
        self.cfg, self.p, self.ctl, self.tap, self.emit = cfg, profile, ctl, tap, emit
        self.capture = cfg["mode"] == "acquire"
        self.model = None if self.capture else tap.model
        self.session = None
        self.plant = PointTable(profile) if self.capture else Plant(profile)
        self.info = site.public(profile)
        self.transport = profile.get("transport", "mqtt")
        self.origin = "replay" if profile.get("origin") == "replay" else profile["environment"]
        self.topics = self.info.get("topics", {})
        self.inbound = {self.topics[k]: k for k in site.INBOUND if k in self.topics}
        self.owner = None
        self.connection_info = profile["broker"]
        self.stop = self.taken_over = self.storage_failed = False
        self.client = self.log = None
        self.online = self.armed = self.permit = False
        self.shadow = True
        self.targets = {}
        self.target_pending = self.target_version = None
        self.epoch = secrets.token_hex(12)
        self.issue = "connecting"
        self.issue_ts = None
        self.last_message = {}
        self.counters = dict(published=0, applied=0, rejected=0, duplicates=0, timeouts=0, reconnects=0)
        self.last_status = self.last_ui = self.fresh_until = 0
        self.pending = self.prev = self.last_packet = None
        self.history = None
        self.latencies = {k: deque(maxlen=240) for k in ("input_age", "inference", "ack")}
        self.timings = {}
        self.seq = self.last_ts = 0
        self.input = b""
        self.last_acked = None

    def measure(self, name, ms):
        values = self.latencies[name]
        values.append(round(ms, 3))
        self.timings[name] = {"last_ms": values[-1], "count": len(values),
                              "p95_ms": sorted(values)[math.ceil(len(values) * 0.95) - 1]}
        return values[-1]

    def health(self):
        if self.storage_failed or (self.log and self.log.failed):
            return "journal_unavailable"
        if self.capture:
            if not self.online:
                return "offline"
            if not self.seq:
                return "waiting"
            return "stale" if time.monotonic() > self.fresh_until else ""
        stats = self.tap.stats()
        if self.ctl.flight_error or stats["dropped"] or stats["invalid_specs"] or stats["invalid_contexts"]:
            return "recorder_failed"
        if stats["last_error"] or stats["queued"] > 32:
            return "recorder_busy"
        if not self.online:
            return "offline"
        if not self.seq:
            return "waiting"
        if time.monotonic() > self.fresh_until:
            return "stale"
        if self.p.get("delivery") == "observe":
            return "observe_only"
        if self.shadow:
            return "shadow_on"
        if self.target_pending:
            return "target_pending"
        if not self.permit:
            return "no_permit"
        return ""

    def publish_ui(self, force=False):
        now = time.monotonic()
        if not force and now - self.last_ui < 0.3:
            return
        self.last_ui = now
        state = dict(self.counters, online=self.online, armed=self.armed, epoch=self.epoch,
                     shadow=self.shadow if not self.capture else None,
                     targets=self.targets.copy(), targetPending=self.target_pending, targetVersion=self.target_version,
                     reason=self.issue, reasonTime=self.issue_ts, block=self.health(), pending=bool(self.pending), last=self.last_message,
                     log=bool(self.log), bytes=self.log.written if self.log else 0, lastSample=self.last_ts,
                     timings=self.timings)
        self.emit(phase="running", episode=self.session, steps=self.seq, configured=self.online,
                  stats=None if self.capture else self.tap.stats(),
                  recorderError="" if self.capture else self.ctl.flight_error, mqtt=state)

    def status(self, online):
        return dict(v=1, session=self.session, online=online, armed=online and self.armed,
                    next_seq=self.seq, ts_ms=millis(), model=self.model, profile=self.info["id"],
                    environment=self.p["environment"], period_ms=self.p["period_ms"],
                    pending=self.pending.packet["command_id"] if self.pending and online else None)

    def send(self, topic, body, *, expiry=10):
        if self.capture and topic not in ("status", "event"):
            raise RuntimeError("capture cannot publish model output")
        props = Properties(PacketTypes.PUBLISH)
        props.MessageExpiryInterval = max(1, math.ceil(expiry))
        props.ContentType = "application/json"
        props.PayloadFormatIndicator = 1
        result = self.client.publish(self.topics[topic], wire.dumps(body), qos=1,
                                     retain=topic == "status", properties=props)
        if result.rc != mqtt.MQTT_ERR_SUCCESS:
            raise Disconnected("publish_failed")
        return result.mid

    def report(self):
        if self.online:
            self.send("status", self.status(True), expiry=15)
        self.last_status = time.monotonic()
        self.publish_ui(True)

    def event(self, reason, *, notify=True):
        self.issue = reason
        self.issue_ts = millis()
        data = dict(v=1, session=self.session, ts_ms=self.issue_ts, code=reason, next_seq=self.seq)
        if self.log:
            self.log.write("event", data)
        if self.online and notify:
            self.send("event", data)
        self.publish_ui(True)

    def inhibit(self, reason, *, notify=True):
        changed = self.armed
        self.armed = False
        self.epoch = secrets.token_hex(12)
        self.event(reason, notify=notify)
        if changed and self.online:
            self.report()

    def set_shadow(self, active):
        # Local session interlock. Never mutate the upstream mode, permit or profile.
        # Entering shadow must stop new output even if the journal has failed.
        self.armed = False
        self.epoch = secrets.token_hex(12)
        self.shadow = True
        if not self.log or not self.log.write("shadow", {"active": active, "next_seq": self.seq}, durable=True):
            raise JournalUnavailable
        self.shadow = active
        if self.issue == "enabled":
            self.issue, self.issue_ts = "", None
        self.report()

    def set_target(self, request):
        # Pipe messages are bound to the current generation. Check again after any in-flight inference.
        if (self.capture or request["epoch"] != self.epoch or self.p.get("origin") == "replay"
                or not self.online or self.armed or self.pending or self.target_pending
                or self.health() not in ("", "no_permit", "shadow_on", "observe_only")):
            return self.inhibit("target_denied", notify=False)
        point, value = request["id"], request["value"]
        channel = site.target_channel(self.p, point, value)
        last = self.last_message["cv"][point]
        if not last["known"]:
            return self.inhibit("target_denied", notify=False)
        change = dict(id=point, value=value, unit=channel["unit"], previous=last["effective_target"],
                      upstream=last["target"], next_seq=self.seq)
        if not self.log.write("target", change, durable=True):
            raise JournalUnavailable
        if value is None:
            self.targets.pop(point, None)
        else:
            self.targets[point] = value
        self.target_pending = point
        self.target_version = request["version"]
        self.epoch = secrets.token_hex(12)
        self.publish_ui(True)

    def operator(self):
        """A closed stdin also revokes permission if the launcher disappears."""
        while not self.stop and select.select([0], [], [], 0)[0]:
            raw = os.read(0, 4096)
            if not raw:
                self.stop = True
                self.armed = False
                break
            self.input += raw
            while b"\n" in self.input:
                line, self.input = self.input.split(b"\n", 1)
                if line == b"D":
                    self.inhibit("operator_pause")
                elif line.startswith(b"T"):
                    self.set_target(site.decode(line[1:]))
                elif not self.capture and line == b"H":
                    self.set_shadow(True)
                elif (not self.capture and line == b"U" + self.epoch.encode() and self.shadow
                      and self.p.get("delivery", "gated") == "gated" and self.p.get("origin") != "replay"
                      and self.online and not self.armed and self.pending is None):
                    self.set_shadow(False)
                elif (not self.capture and not self.shadow and line == b"A" + self.epoch.encode()
                      and not self.health() and self.pending is None
                      and not self.armed and self.log.write("enable", {"session": self.session}, durable=True)):
                    self.armed = True
                    self.epoch = secrets.token_hex(12)
                    self.event("enabled")
                    self.report()
                else:
                    self.inhibit("enable_denied")

    def tick(self):
        self.operator()
        if self.owner and self.owner.poll() is not None:
            raise RuntimeError("managed_broker_stopped")
        if self.log and self.log.failed:
            raise JournalUnavailable
        now = time.monotonic()
        if self.pending and now >= self.pending.deadline:
            self.log.write("ack_timeout", {"command_id": self.pending.packet["command_id"]})
            self.counters["timeouts"] += 1
            if self.last_message.get("command") == self.pending.packet["command_id"]:
                self.last_message["state"] = "timeout" if self.pending.published else "unknown"
            self.pending = None
            self.inhibit("ack_timeout")
        if self.armed and (reason := self.health()):
            self.inhibit(reason)
        if self.online and now - self.last_status >= 4:
            self.report()
        self.publish_ui()

    def observe(self, m):
        require("seq" in m and "request_id" in m, "observation_fields")
        identity(m)
        if self.p.get("origin") == "replay":
            require(m.get("mode") == "shadow" and m.get("permit") is False, "replay_only")
        digest = hashlib.sha256(wire.dumps(m)).digest()
        if m["seq"] < self.seq:
            row = self.history.execute("SELECT digest FROM requests WHERE id=?", (m["request_id"],)).fetchone()
            require(row == (digest,), "conflicting_step")
            self.counters["duplicates"] += 1
            # An application retry may read the last decision. It must never re-issue a command.
            if self.last_packet and self.last_packet["seq"] == m["seq"]:
                self.send("decision", self.last_packet)
            return
        require(m["seq"] == self.seq, "unexpected_step")
        received = millis()
        sample = self.plant.sample(m, received)
        require(m["ts_ms"] > self.last_ts, "non_monotonic_time")
        if self.last_ts:
            gap = m["ts_ms"] - self.last_ts
            require(gap >= self.p["period_ms"] * 0.5, "too_fast")
            if gap > self.p["period_ms"] * 1.5:
                self.inhibit("sample_gap")
        inserted = self.history.execute("INSERT INTO requests VALUES (?, ?) ON CONFLICT(id) DO NOTHING",
                                        (m["request_id"], digest))
        require(inserted.rowcount == 1, "unexpected_step")
        if not self.log.write("observation", m, durable=True, received_ms=received):
            raise JournalUnavailable
        self.measure("input_age", received - m["ts_ms"])
        permitted = sample.good and m["mode"] == "auto" and m["permit"]
        if not permitted and self.armed:
            self.inhibit("no_permit")
        if self.pending:
            self.inhibit("awaiting_ack")
        was_armed = self.armed
        if not self.capture:
            # Preserve the raw input, retry digest and original journal. cur and prev hold the
            # effective targets, so an SP change is observed by the model exactly once.
            for index, point in enumerate(self.plant.cv_names):
                if point in self.targets:
                    sample.target[index] = self.targets[point]
            started = time.monotonic()
            move, setpoints, change = self.infer(sample, m)
            inference_ms = self.measure("inference", (time.monotonic() - started) * 1000)
        self.remember(sample, m, permitted)
        if self.capture:
            self.report()
            return
        now = millis()
        base = dict(v=1, session=self.session, seq=m["seq"], request_id=m["request_id"])
        self.last_message.update(setpoints=setpoints)
        self.last_packet = dict(base, ts_ms=now, source_ms=self.last_ts, model=self.model,
                                move=dict(zip(self.plant.mv_names, move.tolist())), setpoints=setpoints)
        if not self.log.write("decision", self.last_packet, elapsed_ms=inference_ms):
            raise JournalUnavailable
        self.send("decision", self.last_packet)
        self.operator()
        if not self.stop and was_armed and self.armed and not self.shadow:
            if (reason := self.health()):
                self.inhibit(reason)
            else:
                self.command(base, setpoints, change)
        if not self.stop:
            self.report()

    def infer(self, sample, m):
        phase = f"scope.{self.transport}.{self.origin}"
        context = dict(request_id=m["request_id"], sample_ns=m["ts_ms"] * 1_000_000,
                       mode=m["mode"], phase=phase, quality="good" if sample.good else "bad")
        try:
            if self.shadow:
                context["reason"] = "scope_shadow"
            result = self.ctl.act(self.plant.observation(sample, self.prev), context=context)
            move = result.detach().cpu().numpy()
            setpoints, change = self.plant.propose(sample.u, move)
        except Exception as exc:
            # A stateful forward pass may have advanced partially. Never retry it on this controller.
            self.armed = False
            self.log.write("inference_failed", {"seq": m["seq"]})
            raise RuntimeError("field inference failed") from exc
        return move, setpoints, change

    def remember(self, sample, m, permitted):
        self.prev = sample
        self.target_pending = None
        self.seq += 1
        self.last_ts = m["ts_ms"]
        self.permit = permitted
        now = millis()
        self.fresh_until = time.monotonic() + (self.last_ts + self.p["period_ms"] * 1.5 - now) / 1000
        self.last_message = dict(request=m["request_id"], seq=m["seq"], state="observed",
                                 mode=m["mode"], permit=m["permit"], good=sample.good,
                                 cv={point: dict(m["cv"][point], known=known, effective_target=target,
                                                 local=point in self.targets)
                                     for point, known, target in zip(self.plant.cv_names, sample.known, sample.target)},
                                 current=dict(zip(self.plant.mv_names, sample.u)))
        if self.issue in ("waiting", "connecting"):
            self.issue = ""

    def command(self, base, setpoints, change):
        now = millis()
        expiry = min(now + self.p["command_ttl_ms"], self.last_ts + self.p["period_ms"])
        if now - self.prev.oldest_ms > self.p["max_age_ms"] or expiry <= now:
            return self.inhibit("expired")
        cmd = dict(base, command_id=f"{self.session}-{base['seq']}", kind="absolute",
                   issued_at_ms=now, expires_at_ms=expiry, setpoints=setpoints)
        if not self.log.write("intent", cmd, durable=True):
            return self.inhibit("journal_unavailable")
        self.operator()
        if (self.stop or not self.armed or self.pending or self.health() or millis() >= expiry
                or millis() - self.prev.oldest_ms > self.p["max_age_ms"]):
            self.log.write("cancelled", {"command_id": cmd["command_id"]})
            if self.armed:
                self.inhibit("cancelled")
            return
        start = time.monotonic()
        current = Pending(cmd, self.tap.ticket, self.prev.u, change,
                          deadline=start + self.p["ack_timeout_ms"] / 1000, started=start)
        self.pending = current
        current.mid = self.send("command", cmd, expiry=(expiry - millis()) / 1000)
        self.last_message.update(state="publishing", command=cmd["command_id"])

    def on_publish(self, client, userdata, mid, reason, props):
        q = self.pending
        if not q or mid != q.mid:
            if reason.is_failure:
                raise Disconnected("publish_denied")
            return
        if reason.value != 0:
            self.pending = None
            if self.last_message.get("command") == q.packet["command_id"]:
                self.last_message["state"] = "undelivered"
            self.log.write("publish_failed", {"command_id": q.packet["command_id"], "code": reason.value})
            self.inhibit("no_subscriber" if reason.value == 16 else "publish_denied")
            return
        self.delivered(q, "puback")

    def delivered(self, q, event):
        q.published = True
        self.counters["published"] += 1
        if self.last_message.get("command") == q.packet["command_id"]:
            self.last_message.update(state="published", sent=q.packet["setpoints"])
        self.log.write(event, {"command_id": q.packet["command_id"]})
        if not self.feedback(q, "sent", q.sent, millis()):
            self.inhibit("recorder_busy")
        if q.early:
            self.finish(q, q.early)
        self.publish_ui(True)

    def feedback(self, q, kind, delta, timestamp, *, matched=True):
        return self.tap.feedback(q.ticket, **{kind: delta}, actor="m2" if self.tap.runtime.get("arch") == wire.M2 else "m3", mode="auto",
                                 quality="good" if matched else "bad",
                                 request_id=q.packet["request_id"], command_id=q.packet["command_id"],
                                 phase=f"scope.{self.transport}.{self.origin}", sample_ns=timestamp * 1_000_000)

    def acknowledge(self, m):
        require(keys(m, ("v", "session", "seq", "request_id", "command_id", "ts_ms", "status"),
                     ("setpoints", "reason")), "ack_fields")
        identity(m)
        if self.last_acked == m:
            self.counters["duplicates"] += 1
            return
        q = self.pending
        require(q and all(m[k] == q.packet[k] for k in ("command_id", "request_id", "seq")), "unmatched_ack")
        received = time.monotonic()
        require(received < q.deadline, "late_ack")
        stamp(m["ts_ms"], millis(), self.p["ack_timeout_ms"])
        require(q.packet["issued_at_ms"] <= m["ts_ms"] < q.packet["expires_at_ms"], "ack_time")
        if m["status"] == "applied":
            require("setpoints" in m and "reason" not in m, "ack_fields")
            self.plant.applied(m, q.reference)
        else:
            require(m["status"] == "rejected" and "setpoints" not in m
                    and site.text(m.get("reason"), 128), "ack_status")
        if q.ack_ms is None:
            q.ack_ms = (received - q.started) * 1000
        if q.published:
            self.finish(q, m)
        else:
            require(q.early is None or q.early == m, "conflicting_ack")
            q.early = m

    def finish(self, q, m):
        self.pending = None
        self.last_acked = m
        elapsed = self.measure("ack", q.ack_ms)
        self.log.write("ack", m, durable=True, elapsed_ms=elapsed)
        if m["status"] == "rejected":
            if self.last_message.get("command") == q.packet["command_id"]:
                self.last_message["state"] = "rejected"
            self.inhibit("executor_rejected")
        else:
            delta = self.plant.applied(m, q.reference)
            self.counters["applied"] += 1
            if self.last_message.get("command") == q.packet["command_id"]:
                self.last_message.update(state="applied", actual=m["setpoints"])
            matched = all(abs(float(a - b)) < 1e-5 for a, b in zip(q.sent, delta))
            if not self.feedback(q, "applied", delta, m["ts_ms"], matched=matched):
                self.inhibit("recorder_busy")
            elif self.log.failed:
                self.inhibit("journal_unavailable")
            elif not matched:
                self.inhibit("applied_mismatch")
        self.report()

    def on_message(self, client, userdata, packet):
        self.receive(self.inbound.get(packet.topic), packet.payload, packet.qos == 1 and not packet.retain)
        if packet.qos and client.ack(packet.mid, packet.qos) != mqtt.MQTT_ERR_SUCCESS:
            raise Disconnected("disconnected")

    def receive(self, kind, raw, valid=True):
        code = None
        try:
            require(self.online and kind and valid, "retained_or_qos")
            require(0 < len(raw) <= site.MAX_PAYLOAD, "message_size")
            message = site.decode(raw)
            envelope(message, self.session)
            if kind == "observation":
                self.observe(message)
            elif kind == "ack":
                require(not self.capture, "unmatched_ack")
                self.acknowledge(message)
            else:
                require(keys(message, ("v", "session", "op", "ts_ms")) and message["op"] == "disarm",
                        "control_fields")
                stamp(message["ts_ms"], millis(), self.p["max_age_ms"])
                self.log.write("control", message)
                self.inhibit("remote_pause")
        except ValueError as exc:
            self.counters["rejected"] += 1
            code = str(exc)
            if not (code.isascii() and code.replace("_", "").isalpha() and len(code) <= 48):
                code = "invalid_frame"
            if self.log:
                self.log.write("invalid", dict(topic=kind, code=code, size=len(raw),
                                               sha256=hashlib.sha256(raw).hexdigest()))
            self.inhibit(code)
        if self.log and self.log.failed:
            raise JournalUnavailable
        return code

    def on_connect(self, client, userdata, flags, reason, props):
        if reason.is_failure:
            raise Disconnected("connection_denied")
        options = mqtt.SubscribeOptions(qos=1, noLocal=True, retainAsPublished=True, retainHandling=2)
        rc, _ = client.subscribe([(topic, options) for topic in self.inbound])
        if rc != mqtt.MQTT_ERR_SUCCESS:
            raise Disconnected("subscribe_failed")

    def on_disconnect(self, client, userdata, flags, reason, props):
        # MQTT 5 Session taken over. Don't start an ownership contest with the new process.
        if reason.value == 0x8E:
            self.issue = "session_taken_over"
            self.taken_over = self.stop = True

    def on_subscribe(self, client, userdata, mid, reasons, props):
        if len(reasons) != len(self.inbound) or any(r.value != 1 for r in reasons):
            raise Disconnected("subscribe_denied")
        self.activate()

    def activate(self):
        try:
            self.log = Audit(Path(self.cfg["state"]), self.session, self.cfg["reserve"], self.cfg["limit"],
                             dict(self.info, session=self.session, model=self.model, service=self.cfg["mode"]))
        except (OSError, ValueError) as exc:
            raise JournalUnavailable from exc
        self.online = True
        self.issue = "waiting"
        self.report()

    def reset(self):
        # A brand new client intentionally discards the previous connection's unacknowledged
        # outgoing QoS packets. Never carry a command or permission across a reconnect.
        if self.capture:
            self.session = secrets.token_hex(16)
        else:
            self.ctl.reset(self.plant.spec)
            self.session = self.tap.episode
            if self.ctl.flight_error or self.tap.stats()["invalid_specs"]:
                raise RuntimeError("invalid_capture_spec")
        self.seq = self.last_ts = 0
        self.pending = self.prev = self.last_packet = self.last_acked = None
        for values in self.latencies.values():
            values.clear()
        self.timings.clear()
        self.last_message = {}
        self.epoch = secrets.token_hex(12)
        self.online = self.armed = self.permit = False
        self.shadow = True
        self.targets = {}
        self.target_pending = self.target_version = None
        self.issue = "connecting"
        self.publish_ui(True)

    def connection(self):
        owner = hashlib.sha256(self.topics["command"].encode()).hexdigest()[:16]
        c = self.client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2,
                                     client_id="scope-" + owner,
                                     protocol=mqtt.MQTTv5, reconnect_on_failure=False, manual_ack=True)
        c.connect_timeout = 4
        c.max_inflight_messages_set(16)
        c.max_queued_messages_set(32)
        c.on_connect = self.on_connect
        c.on_disconnect = self.on_disconnect
        c.on_subscribe = self.on_subscribe
        c.on_message = self.on_message
        c.on_publish = self.on_publish
        b = self.connection_info
        site.credentials(c, b)
        c.will_set(self.topics["status"], wire.dumps(self.status(False)), qos=1, retain=True)
        props = Properties(PacketTypes.CONNECT)
        props.SessionExpiryInterval = 0
        props.ReceiveMaximum = 8
        props.MaximumPacketSize = site.MAX_PAYLOAD + 1024
        c.connect(b["host"], b["port"], keepalive=10, clean_start=True, properties=props)
        deadline = time.monotonic() + 8
        while not self.stop:
            self.tick()
            if self.stop:
                break
            rc = c.loop(timeout=0.04)
            if self.taken_over:
                return
            if rc != mqtt.MQTT_ERR_SUCCESS:
                raise Disconnected("disconnected")
            if not self.online and time.monotonic() > deadline:
                raise Disconnected("connect_timeout")

    def run(self):
        backoff = 0.5
        while not self.stop:
            start = time.monotonic()
            try:
                # The private index lives for one session. SQLite can spill pages
                # to a temporary file instead of keeping a growing Python dict in RAM.
                with closing(sqlite3.connect("", isolation_level=None)) as self.history:
                    self.history.execute("PRAGMA cache_size=-2048")
                    self.history.execute("CREATE TABLE requests(id TEXT PRIMARY KEY, digest BLOB) WITHOUT ROWID")
                    self.reset()
                    self.connection()
            except (JournalUnavailable, sqlite3.Error):
                self.storage_failed = self.stop = True
                self.issue = "journal_unavailable"
            except (Disconnected, OSError, ssl.SSLError) as exc:
                if self.transport == "http":
                    raise
                if isinstance(exc, Disconnected):
                    self.issue = str(exc)
                elif isinstance(exc, ssl.SSLError):
                    self.issue = "tls_error"
                else:
                    self.issue = "disconnected"
            finally:
                self.armed = self.permit = False
                # Clear the retained online state even for a local failure before a graceful disconnect.
                if self.online and not self.taken_over and self.client and self.client.is_connected():
                    try:
                        self.send("status", self.status(False), expiry=15)
                        self.client.loop_write()
                    except (Disconnected, OSError):
                        pass
                self.online = False
                if self.pending and self.last_message.get("command") == self.pending.packet["command_id"]:
                    self.last_message["state"] = "unknown"
                self.epoch = secrets.token_hex(12)
                if self.log:
                    stopped = self.stop and not (self.taken_over or self.storage_failed)
                    self.log.write("offline", {"reason": "stopped" if stopped else self.issue,
                                               "observations": self.seq,
                                               "unconfirmed": self.pending.packet["command_id"] if self.pending else None})
                    self.log.close()
                    if self.log.failed:
                        self.storage_failed = self.stop = True
                        self.issue = "journal_unavailable"
                self.publish_ui(True)
                self.log = None
                if self.client:
                    try:
                        self.client.disconnect()
                    except OSError:
                        pass
            if self.stop:
                break
            self.counters["reconnects"] += 1
            if time.monotonic() - start > 30:
                backoff = 0.5
            end = time.monotonic() + backoff
            while not self.stop and time.monotonic() < end:
                self.operator()
                time.sleep(0.08)
            backoff = min(20, backoff * 2)
        return "stopped"
