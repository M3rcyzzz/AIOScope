"""Optional AIO tap. Only snapshots happen on the caller. One Flight per serial controller."""

from __future__ import annotations

import base64
import hashlib
import inspect
import json
import os
import socket
import threading
import time
import uuid
import weakref
from collections import deque
from typing import NamedTuple

import numpy as np
import torch

from . import wire


def fingerprint(net) -> str:
    """Hash the effective policy at binding time, independent of optimizer/checkpoint format."""
    from aio.m2_net import _clean_state_dict_m2

    h = hashlib.sha256(wire.dumps(net.config()))
    for name, t in sorted(_clean_state_dict_m2(net.state_dict()).items()):
        h.update(wire.dumps([name, str(t.dtype), list(t.shape)]))
        h.update(t.detach().contiguous().reshape(-1).view(torch.uint8).cpu().numpy())
    return h.hexdigest()


class Ticket(NamedTuple):
    episode: str
    step: int


def _freeze(groups: dict[str, list], limit: int):
    """Own input memory before act() returns; do not wait for device data here."""
    arrays, devices, size = {}, set(), 0
    for key, parts in groups.items():
        copies = []
        for x in parts:
            if isinstance(x, torch.Tensor):
                if x.device.type not in ("cpu", "cuda") or x.layout != torch.strided:
                    raise ValueError("unsupported tensor device/layout")
                size += x.numel() * x.element_size()
                if size > limit:
                    raise OverflowError
                if x.is_cuda:
                    devices.add(x.device)
                copies.append(x.detach().clone(memory_format=torch.contiguous_format))
            else:
                a = np.asarray(x)
                if a.dtype.kind not in "biuf":
                    raise ValueError("unsupported array dtype")
                size += a.nbytes
                if size > limit:
                    raise OverflowError
                copies.append(a.copy(order="C"))
        arrays[key] = copies
    events = [torch.cuda.current_stream(dev).record_event() for dev in devices]
    return arrays, events, size


def _pack(parts: list) -> list:
    chunks = []
    bf = False
    for x in parts:
        if isinstance(x, torch.Tensor):
            x = x.cpu()
            if x.dtype == torch.bfloat16:
                x = x.view(torch.uint16)
                bf = True
            x = x.numpy()
        chunks.append(x)
    a = chunks[0] if len(chunks) == 1 else np.concatenate(chunks, axis=0)
    a = a.astype(a.dtype.newbyteorder("<"), copy=False)
    dtype = "bf16" if bf else a.dtype.str
    if dtype not in wire.FORMATS:
        raise ValueError("unsupported array dtype")
    return [dtype, list(a.shape), base64.b64encode(a.tobytes()).decode("ascii")]


class _Outbox:
    """One in flight, bounded FIFO behind it. No I/O while holding the queue lock."""

    def __init__(self, path, capacity, budget, uid):
        self.path, self.capacity, self.budget, self.uid = os.fspath(path), capacity, budget, uid
        self.pid = os.getpid()
        self.pending = deque()
        self.cond = threading.Condition()
        self.closed = False
        self.busy = False
        self.size = self.dropped = self.acked = self.retries = self.unconfirmed = 0
        self.last_error = ""
        self.thread = threading.Thread(target=self._send, daemon=True, name="aio-flight")
        self.thread.start()

    def lost(self, why):
        if os.getpid() != self.pid:
            return  # a vanished parent thread may have held the condition across fork
        with self.cond:
            self.dropped += 1
            self.last_error = why

    def submit(self, meta, groups):
        if os.getpid() != self.pid or self.closed:
            self.lost("closed_or_forked")
            return False
        try:
            arrays, events, size = _freeze(groups, min(self.budget, wire.MAX_FRAME * 2 // 3))
            with self.cond:
                if self.closed:
                    self.lost("closed")
                    return False
                while self.pending and (len(self.pending) >= self.capacity or self.size + size > self.budget):
                    self.size -= self.pending.popleft()[-1]
                    self.lost("backlog_evicted")
                self.pending.append((meta, arrays, events, size))
                self.size += size
                self.cond.notify()
            return True
        except Exception as exc:  # noqa: BLE001 - preserve inference on a telemetry failure
            self.lost(type(exc).__name__)
            return False

    def _take(self):
        with self.cond:
            self.busy = False
            self.cond.notify_all()
            self.cond.wait_for(lambda: self.closed or self.pending)
            if self.closed:
                return None
            self.busy = True
            item = self.pending.popleft()
            self.size -= item[-1]
            return item

    def _encode(self, item):
        meta, arrays, events, _ = item
        for event in events:
            event.synchronize()
        # Earlier packets can fail encoding or be rejected after this one was queued.
        # Include those losses even when the queued item is the final end marker.
        meta["dropped"] = self.dropped
        payload = wire.dumps(dict(meta, arrays={k: _pack(v) for k, v in arrays.items()}))
        if len(payload) > wire.MAX_FRAME:
            raise OverflowError
        return wire.LENGTH.pack(len(payload)) + payload

    def _send(self):
        sock = None
        try:
            while (item := self._take()) is not None:
                try:
                    packet = self._encode(item)
                except Exception as exc:  # noqa: BLE001 - preserve inference on a telemetry failure
                    self.lost(type(exc).__name__)
                    continue
                finally:
                    del item  # never retain device allocations across socket retries
                delay = 0.025
                while not self.closed:
                    try:
                        if sock is None:
                            sock = socket.socket(socket.AF_UNIX, socket.SOCK_STREAM)
                            sock.settimeout(2)
                            sock.connect(self.path)
                            if wire.peer_uid(sock) != self.uid:
                                raise PermissionError("unexpected collector uid")
                        sock.sendall(packet)
                        ack = wire.read_exact(sock, 1)
                        if ack == wire.ACK:
                            self.acked += 1
                            self.last_error = ""
                            break
                        if ack == wire.REJECT:
                            self.lost("rejected")
                            break
                        raise OSError("receiver busy")
                    except (OSError, EOFError, ValueError) as exc:
                        if sock is not None:
                            sock.close()
                        sock = None
                        self.retries += 1
                        self.last_error = type(exc).__name__
                        with self.cond:
                            self.cond.wait_for(lambda: self.closed, timeout=delay)
                        delay = min(1.0, delay * 2)
        finally:
            if sock is not None:
                sock.close()

    def flush(self, timeout):
        if os.getpid() != self.pid:
            return False
        with self.cond:
            return self.cond.wait_for(lambda: not self.busy and not self.pending, timeout=timeout)

    def stop(self):
        if os.getpid() == self.pid:
            with self.cond:
                self.closed = True
                self.unconfirmed = len(self.pending) + int(self.busy)
                self.pending.clear()
                self.size = 0
                self.cond.notify_all()


class Flight:
    """Per-controller recorder. Call close() on graceful service shutdown, outside the control loop."""

    def __init__(
        self,
        stream: str,
        path="/run/aio-flight/feed.sock",
        *,
        receiver_uid=None,
        capacity=256,
        budget=32 * 1024 * 1024,
    ):
        wire.check(0 < len(stream) <= 96 and stream.isprintable(), "invalid stream")
        wire.check(capacity >= 1 and budget >= 1, "invalid limits")
        self.stream = stream
        self._box = _Outbox(
            path, capacity, budget, os.getuid() if receiver_uid is None else int(receiver_uid)
        )
        self._stop = weakref.finalize(self, self._box.stop)
        self.model = None
        self.ticket = None
        self._next = self._start = 0
        self._closed = False
        self._invalid_contexts = 0
        self._invalid_specs = 0

    def bind(self, controller, spec=None):
        if self.model is not None or self._closed:
            raise ValueError("each AIO controller needs its own Flight")
        # Legacy overrides may not accept the trace keyword. Discover that here,
        # never by catching TypeError and repeating a stateful policy step.
        inspect.signature(controller.net.forward_step).bind(*([None] * 6), _trace=[])
        self.runtime = {
            "config": controller.net.config(),
            "arch": getattr(controller.net, "architecture", wire.M3),
            "torch": str(torch.__version__),
            "threads": torch.get_num_threads(),
            "device": str(controller.device),
            "amp": controller.amp,
            "max_batch": controller.max_batch,
            "training": controller.net.training,
            "pid": os.getpid(),
        }
        self.model = fingerprint(controller.net)
        self.reset(spec)
        self._next = self._start = controller._step_cnt
        return self

    def _meta(self, kind, ticket, context=None, *, start=None, error=""):
        now = time.monotonic_ns()
        try:
            context = {} if context is None else dict(context)
            wire.validate_context(context)
        except (TypeError, ValueError):
            # Do not leak unexpected request fields or throw away the actual decision.
            context = {"quality": "bad", "reason": "invalid_context"}
            self._invalid_contexts += 1
        ts, mono = start if start else (time.time_ns(), now)
        runtime = self.runtime
        if self._start and kind not in ("sent", "applied"):
            runtime = dict(runtime, attached_after=self._start)
        return {
            "v": wire.VERSION,
            "kind": kind,
            "stream": self.stream,
            "episode": ticket.episode,
            "step": ticket.step,
            "ts": ts,
            "mono": mono,
            "elapsed": now - mono,
            "model": self.model,
            "context": context,
            "error": error,
            "spec": self.spec if kind in ("decision", "error") else {},
            "runtime": runtime,
        }

    def _end(self):
        if self._next > self._start:
            self._box.submit(self._meta("end", Ticket(self.episode, self._next)), {})

    def reset(self, spec):
        self._end()
        self.episode = uuid.uuid4().hex
        self._next = self._start = 0
        self.ticket = None
        self.spec = {}
        if spec is not None:
            try:
                data = wire.dumps({key: getattr(spec, key) for key in wire.SPEC})
                wire.check(len(data) < wire.MAX_META // 2, "oversize spec")
                self.spec = json.loads(data)
                wire.validate_spec(self.spec)
            except Exception as exc:  # noqa: BLE001 - preserve inference on a telemetry failure
                self.spec = {}
                self._invalid_specs += 1
                self._box.last_error = type(exc).__name__

    def capture(self, start, obs, trace, result, context, error=""):
        """Never change a model result or exception due to recording failures."""
        if self._closed:
            return
        self.ticket = Ticket(self.episode, self._next)
        self._next += 1
        try:
            meta = self._meta(
                "error" if error else "decision", self.ticket, context, start=start, error=error
            )
            groups = {k: [obs[k]] for k in wire.OBS if k in obs}
            if trace["previous"] is not None:
                groups["previous"] = [trace["previous"]]
            if not error:
                groups["proposed"] = [result]
                groups.update({k: [v] for k, v in zip(wire.FEATURES, trace["features"])})
                for block in trace["chunks"]:
                    for k, v in zip(wire.outputs(self.runtime), block[:4]):
                        groups.setdefault(k, []).append(v)
                    for j, stage in enumerate(block[4]):
                        groups.setdefault(f"plan_{j}", []).append(stage)
            self._box.submit(meta, groups)
        except Exception as exc:  # noqa: BLE001 - preserve inference on a telemetry failure
            self._box.lost(type(exc).__name__)

    def feedback(self, ticket: Ticket, *, sent=None, applied=None, **context) -> bool:
        """Optional service evidence in public slew units. Keep the original ticket for late feedback."""
        ok = False
        try:
            if self._closed or ticket is None:
                return False
            for k, action in (("sent", sent), ("applied", applied)):
                if action is not None:
                    if not self._box.submit(self._meta(k, ticket, context), {"action": [action]}):
                        return False
                    ok = True
        except Exception as exc:  # noqa: BLE001 - preserve inference on a telemetry failure
            self._box.lost(type(exc).__name__)
            return False
        return ok

    def stats(self):
        b = self._box
        return {
            "queued": len(b.pending) + int(b.busy),
            "queued_bytes": b.size,
            "dropped": b.dropped,
            "invalid_contexts": self._invalid_contexts,
            "invalid_specs": self._invalid_specs,
            "acked": b.acked,
            "retries": b.retries,
            "last_error": b.last_error,
            "unconfirmed": b.unconfirmed,
        }

    def flush(self, timeout=5.0) -> bool:
        return self._box.flush(timeout)

    def close(self, timeout=5.0) -> bool:
        if not self._closed:
            self._closed = True
            self._end()
            started = time.monotonic()
            drained = self.flush(timeout)
            self._stop()
            # A successful flush leaves the sender waiting on its condition,
            # with a connected socket. Reap it within the same shutdown budget.
            if os.getpid() == self._box.pid:
                remaining = None if timeout is None else max(0, timeout - (time.monotonic() - started))
                self._box.thread.join(remaining)
            return drained and not self._box.dropped
        return not (self._box.dropped or self._box.unconfirmed)


def bind(controller, flight=None):
    """Opt in explicitly or via the service environment; fail open if unavailable."""
    if flight is None:
        flight = Flight(
            os.environ.get("AIO_FLIGHT_STREAM", "m3"),
            os.environ["AIO_FLIGHT_SOCKET"],
            receiver_uid=os.environ.get("AIO_FLIGHT_UID"),
        )
    return flight.bind(controller)
