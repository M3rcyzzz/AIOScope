"""Private AIO inference socket. One serial policy history, explicit reset, no field adapters."""
from __future__ import annotations

import hashlib
import json
import math
import os
import socket
import time
from collections import OrderedDict
from dataclasses import asdict

import numpy as np

from aio.flight import wire
from aio.flight.client import Ticket
from aio.flight.receiver import _listener
from hflash.protocol.obs import PublicSpec

LIMIT = 2 * 1024**2
HISTORY = 256


def _spec(value):
    spec = PublicSpec(**value)
    body = wire.dumps(asdict(spec))
    wire.check(len(body) < wire.MAX_META // 2, "spec too large")
    wire.validate_spec(json.loads(body))
    wire.check(spec.ncv <= 256 and spec.nmv <= 128 and spec.ncv * spec.nmv <= 8192, "too many channels")
    for labels, size in ((spec.row_names, spec.ncv), (spec.mv_names, spec.nmv),
                         (spec.cv_units, spec.ncv), (spec.mv_units, spec.nmv)):
        wire.check(not labels or len(labels) == size, "label count")
    return spec


def _array(value, shape):
    a = np.asarray(value)
    wire.check(a.shape == shape and a.dtype.kind in "iufb" and np.isfinite(a).all(), "shape or value")
    wire.check(np.all(np.abs(a.astype(np.float64)) <= np.finfo(np.float32).max), "range")
    return a.astype(np.float64, copy=False)


def _observation(value, spec):
    wire.check(isinstance(value, dict) and set(value) == set(wire.OBS), "observation keys")
    n, m = spec.ncv, spec.nmv
    fields = {key: _array(value[key], (n,)) for key in wire.CV}
    fields.update({key: _array(value[key], (m,)) for key in wire.MV})
    fields["pairing"] = _array(value["pairing"], (n, m))
    dt = _array(value["dt"], ())
    wire.check(math.isclose(float(dt), spec.dt, rel_tol=1e-6), "sampling period changed")
    fields["dt"] = dt
    for key in ("cv_mask", "mv_mask", "cv_known", "cv_is_tracked", "cv_is_zone", "cv_is_dv"):
        wire.check(np.isin(fields[key], (0, 1)).all(), "invalid mask")
    cv, mv = fields["cv_mask"].astype(bool), fields["mv_mask"].astype(bool)
    wire.check(cv.any() and mv.any(), "empty observation")
    wire.check((fields["cv_band"][cv] > 0).all() and (fields["cv_age"][cv] >= 0).all(), "cv scales")
    wire.check((fields["mv_hi"][mv] > fields["mv_lo"][mv]).all()
               and (fields["mv_slew"][mv] > 0).all(), "mv scales")
    return fields


class Session:
    def __init__(self, ctl, tap):
        self.ctl = ctl
        self.tap = tap
        self.spec = None
        self.seq = 0
        self.last = None
        self.history = OrderedDict()
        self.rejected = 0

    def status(self):
        return {"episode": self.tap.episode, "next": self.seq, "configured": self.spec is not None,
                "model": self.tap.model}

    def handle(self, message):
        if not isinstance(message, dict):
            return {"error": "invalid_request"}
        op = message.get("op")
        if op == "status":
            return self.status()
        if message.get("episode") != self.tap.episode:
            return {"error": "stale_episode"}
        step = message.get("step")
        if type(step) is not int or step < 0:
            return {"error": "invalid_step"}
        if op == "reset":
            if step != self.seq:
                return {"error": "stale_step"}
            try:
                spec = _spec(message["spec"])
            except (ValueError, TypeError, KeyError, OverflowError, RecursionError):
                return {"error": "invalid_spec"}
            self.ctl.reset(spec)
            self.spec, self.seq, self.last = spec, 0, None
            self.history.clear()
            return self.status()
        if self.spec is None:
            return {"error": "reset_required"}
        try:
            context = message.get("context", {})
            wire.validate_context(context)
            digest = hashlib.sha256(wire.dumps(message)).digest()
            if op in ("sent", "applied"):
                if step not in self.history:
                    return {"error": "feedback_out_of_window"}
                previous = self.history[step]
                if op in previous:
                    return {"queued": True} if previous[op] == digest else {"error": "feedback_conflict"}
                if any(k in previous and context.get(k, previous[k]) != previous[k] for k in ("request_id", "batch_id")):
                    return {"error": "feedback_identity"}
                action = _array(message["action"], (self.spec.nmv,))
                if not self.tap.feedback(Ticket(self.tap.episode, step), **{op: action}, **context):
                    return {"error": "recorder_busy"}
                previous[op] = digest
                return {"queued": True}
            if op != "act":
                return {"error": "unknown_operation"}
            if self.last and self.last[0] == digest:
                return self.last[1]
            if step != self.seq:
                return {"error": "stale_step"}
            obs = _observation(message["obs"], self.spec)
        except (TypeError, ValueError, OverflowError, KeyError, RecursionError):
            return {"error": "invalid_observation_or_context"}
        # A failed policy call can leave partial caches. Do not reuse this controller on error.
        output = self.ctl.act(obs, context=context).detach().cpu().numpy()
        if output.shape != (self.spec.nmv,) or not np.isfinite(output).all():
            raise RuntimeError("non-finite policy result")
        self.history[step] = {k: context[k] for k in ("request_id", "batch_id") if k in context}
        if len(self.history) > HISTORY:
            self.history.popitem(last=False)
        self.seq += 1
        result = {"episode": self.tap.episode, "step": step, "proposed": output.tolist()}
        self.last = (digest, result)
        return result


def serve(path, ctl, tap, publish, stopping):
    session = Session(ctl, tap)
    with _listener(path) as listener:
        path.chmod(0o600)
        last = 0
        while not stopping():
            now = time.monotonic()
            if now - last >= 0.25:
                publish(phase="running", episode=tap.episode, steps=session.seq, configured=bool(session.spec),
                        stats=tap.stats(), rejected=session.rejected, recorderError=ctl.flight_error)
                last = now
            try:
                conn, _ = listener.accept()
            except TimeoutError:
                continue
            with conn:
                conn.settimeout(2)
                try:
                    if wire.peer_uid(conn) != os.getuid():
                        continue
                    length, = wire.LENGTH.unpack(wire.read_exact(conn, wire.LENGTH.size))
                    if not 0 < length <= LIMIT:
                        session.rejected += 1
                        continue
                    raw = wire.read_exact(conn, length)
                except (OSError, EOFError):
                    continue
                try:
                    message = json.loads(raw.decode("utf-8"), object_pairs_hook=wire._unique)
                except (ValueError, RecursionError):
                    message = None
                result = session.handle(message)
                if "error" in result:
                    session.rejected += 1
                data = wire.dumps(result)
                try:
                    conn.sendall(wire.LENGTH.pack(len(data)) + data)
                except OSError:
                    pass  # A retry of the same step returns the cached result.
    # An operator may stop between two throttled status reports. Publish the final
    # counters even when no further packets are waiting on the socket.
    publish(episode=tap.episode, steps=session.seq, rejected=session.rejected,
            configured=bool(session.spec), recorderError=ctl.flight_error)
    return "stopped"
