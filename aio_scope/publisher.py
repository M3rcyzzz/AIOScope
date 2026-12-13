"""Copyable, standard-library-only AIO Scope publisher. One per serial model stream.

Pass the same CPU inputs and outputs used by the inference service. Device tensors
are skipped to avoid synchronizing the accelerator. Only the datagram send is
nonblocking. Selecting a sample, encoding JSON and reading CPU arrays cost time.
For deadline-sensitive loops call record() from an existing telemetry worker.
"""
from __future__ import annotations

import json
import math
import os
import socket
import sys
import time
import uuid


def _rank(value):
    if hasattr(value, "ndim"):
        return value.ndim
    if isinstance(value, (list, tuple)):
        return 1 + (_rank(value[0]) if value else 0)
    return 0


def _sample(value, index, rank=1):
    """Slice before materializing a list. Keep this module independent of NumPy and torch."""
    device = getattr(value, "device", "cpu")
    if getattr(device, "type", device) != "cpu" or hasattr(value, "__cuda_array_interface__"):
        raise ValueError("pass CPU observations and moves to Scope")
    ndim = _rank(value)
    if rank == 0 and ndim:
        # dt can be shared, (batch,) or (batch, 1).
        value = value[index if len(value) > 1 else 0]
        if ndim == 2:
            if len(value) != 1:
                raise ValueError("expected one dt per sample")
            value = value[0]
    elif ndim == rank + 1:
        value = value[index]
    return value.tolist() if hasattr(value, "tolist") else value


def _nullable(value):
    if value is None:
        return None
    x = float(value)
    return x if math.isfinite(x) else None


def _number(value):
    x = float(value)
    if not math.isfinite(x):
        raise ValueError("non-finite numeric field")
    return x


def _label(names, i, default=""):
    return str(names[i]) if i < len(names) and names[i] else default


def _probes(probes, cv, mv):
    """Copy precomputed results only. Never materialize device tensors here."""
    if not isinstance(probes, (list, tuple)) or len(probes) > 256:
        raise ValueError("expected at most 256 probes")
    tracked = {row["id"] for row in cv if row["role"] == "track"}
    seen, results = set(), []
    for probe in probes:
        cid, target, moves = probe["id"], probe["target"], probe["moves"]
        if cid not in tracked or not isinstance(moves, (list, tuple)) or len(moves) != len(mv):
            raise ValueError("expected a tracked CV and one move per visible MV")
        if type(target) not in (int, float) or any(type(x) not in (int, float) for x in moves):
            raise ValueError("probe values must be plain Python numbers")
        if (cid, target) in seen:
            raise ValueError("duplicate probe target")
        seen.add((cid, target))
        results.append({"id": cid, "target": _number(target), "moves": [_number(x) for x in moves]})
    return results


class Publisher:
    """Send one-way telemetry to a local socket. Recreate after a model/session reset.

    Labels and engineering units follow the public input slot order, including
    masked slots. Supply the matching PublicSpec when selecting a batch member.
    """

    def __init__(self, instance, model, version="", *, path=None, cv_names=(), mv_names=(),
                 cv_units=(), mv_units=(), period=None):
        self.instance = str(instance)
        self.model = str(model)
        self.version = str(version)
        self.path = os.fspath(path or os.environ.get("AIO_SCOPE_SOCKET") or "/run/aio-scope/feed.sock")
        self.cv_names, self.mv_names = tuple(cv_names), tuple(mv_names)
        self.cv_units, self.mv_units = tuple(cv_units), tuple(mv_units)
        self.period = period
        self.run = uuid.uuid4().hex
        self.seq = 0
        self.dropped = 0
        self.last_error = None
        self._socket = None
        self._closed = False

    def frame(self, obs, move, latency_ms, *, spec=None, index=0, probes=None) -> dict:
        """Build a frame without I/O. Raises on invalid input and advances the sequence.

        For AIO1 pass the keyword arguments to encode() and its controller's
        padded move. For act() pass the public Obs, returned move and PublicSpec.
        The wire field tol is a scale for AIO1 tracked rows, not an alarm limit.
        For public observations it uses cv_tol, falling back to cv_band.
        """
        self.seq += 1
        ts = time.time()
        public = spec is not None
        units = spec.units if public else "physical"
        if units not in ("normalized", "physical"):
            raise ValueError("invalid units")
        raw_y = obs["cv_value" if public else "values"]
        if index < 0 or (index and _rank(raw_y) != 2):
            raise IndexError("invalid sample index")
        y = _sample(raw_y, index)
        u = _sample(obs["mv_pos" if public else "command"], index)
        a = _sample(move, index)
        n, m = len(y), len(u)
        if public and (n, m) != (spec.ncv, spec.nmv):
            raise ValueError("PublicSpec dimensions do not match the selected sample")
        dt = _number(_sample(obs["dt"], index, 0))
        period = dt if self.period is None else _number(self.period)
        latency = _number(latency_ms)
        if dt <= 0 or period <= 0 or latency < 0:
            raise ValueError("invalid timing")

        def column(key, legacy, size, default=None):
            data = _sample(obs.get(key if public else legacy), index)
            if data is None:
                return [default] * size
            if not isinstance(data, (list, tuple)):
                return [data] * size
            if not public and len(data) == 1:
                return [data[0]] * size
            if len(data) != size:
                raise ValueError("wrong channel count for " + (key if public else legacy))
            return data

        cm = _sample(obs["cv_mask"], index) if public else [1] * n
        mm = _sample(obs["mv_mask"], index) if public else [1] * m
        known = column("cv_known", "known", n, 0 if public else 1)
        trk = column("cv_is_tracked", "tracking", n, 0)
        zone = _sample(obs["cv_is_zone"], index) if public else None
        dv = column("cv_is_dv", "dv", n, 0)
        target = column("cv_target", "target", n)
        lower = column("cv_lo", "lower", n)
        upper = column("cv_hi", "upper", n)
        tol = column("cv_tol" if "cv_tol" in obs else "cv_band", "scale", n)
        age = column("cv_age", "age", n, 0)
        priority = column("cv_priority", "weight", n, 1)
        low = column("mv_lo", "u_low", m)
        high = column("mv_hi", "u_high", m)
        slew = column("mv_slew", "slew", m)
        pairing = _sample(obs["pairing"], index, 2 if public else 1)
        cv_names = self.cv_names or getattr(spec, "row_names", ())
        mv_names = self.mv_names or getattr(spec, "mv_names", ())
        cv_units = self.cv_units or getattr(spec, "cv_units", ())
        mv_units = self.mv_units or getattr(spec, "mv_units", ())
        cv, mv = [], []
        ids = {}
        for i in range(n):
            if _number(cm[i]) <= 0.5:
                continue
            cid = ids[i] = f"CV{i + 1:02d}"
            if _number(dv[i]) > 0.5:
                role = "dv"
            elif _number(trk[i]) > 0.5:
                role = "track"
            elif not public or _number(zone[i]) > 0.5:
                role = "zone"
            else:
                raise ValueError("active CV without a role")
            # AIO1 scale normalizes tracking error. It can be a half-range on other rows.
            band = _nullable(tol[i]) if public or role == "track" else None
            cv.append({
                "id": cid, "name": _label(cv_names, i, cid),
                "unit": _label(cv_units, i) if units == "physical" else "",
                "role": role, "value": _nullable(y[i]) if _number(known[i]) > 0.5 else None,
                "target": _number(target[i]), "lo": _nullable(lower[i]), "hi": _nullable(upper[i]),
                "tol": band, "age": _number(float(age[i]) * (dt if units == "normalized" else 1)),
                "priority": _number(priority[i]),
            })
        for j in range(m):
            if _number(mm[j]) <= 0.5:
                continue
            mid = f"MV{j + 1:02d}"
            if public:
                pairs = [cid for i, cid in ids.items() if abs(_number(pairing[i][j])) > 0.5]
            else:
                pairs = [ids[pairing[j]]] if j < len(pairing) else []
            mv.append({
                "id": mid, "name": _label(mv_names, j, mid),
                "unit": _label(mv_units, j) if units == "physical" else "",
                "value": _number(u[j]), "lo": _number(low[j]), "hi": _number(high[j]),
                "slew": _number(slew[j]), "move": _number(a[j]), "pairs": pairs,
            })
        frame = {
            "v": 1, "run": self.run, "seq": self.seq, "ts": ts,
            "instance": self.instance, "model": self.model, "version": self.version,
            "dt": dt, "period": period, "latency_ms": latency, "units": units,
            "cv": cv, "mv": mv,
        }
        if probes is not None:
            frame["probes"] = _probes(probes, cv, mv)
        return frame

    def record(self, obs, move, latency_ms, *, spec=None, index=0, probes=None) -> bool:
        """Return True when the datagram was queued locally. No acknowledgement is requested.

        Use record(..., probes=[{"id": "CV01", "target": 12.9, "moves": [0.2, -0.1]}])
        only for same-step results computed separately from an isolated copy of
        the pre-step state. Never run extra steps on the active controller.
        Supply plain Python numbers in visible MV order, excluding masked slots.
        """
        if self._closed:
            return False
        try:
            frame = self.frame(obs, move, latency_ms, spec=spec, index=index, probes=probes)
            payload = json.dumps(frame, ensure_ascii=False, allow_nan=False, separators=(",", ":")).encode()
            if len(payload) > 65536:
                raise ValueError("frame too large")
            if self._socket is None:
                sock = socket.socket(socket.AF_UNIX, socket.SOCK_DGRAM)
                sock.setblocking(False)
                if sys.platform == "darwin":
                    sock.setsockopt(socket.SOL_SOCKET, socket.SO_SNDBUF, 65536)
                self._socket = sock
            self._socket.sendto(payload, self.path)
            self.last_error = None
            return True
        except Exception as exc:
            # A missing, busy or restarted sidecar must never interrupt inference.
            self.dropped += 1
            self.last_error = type(exc).__name__ + ": " + str(exc)
            return False

    def act(self, controller, obs, spec, *, index=0):
        """Time the host call without forcing GPU synchronization."""
        start = time.perf_counter_ns()
        move = controller.act(obs)
        self.record(obs, move, (time.perf_counter_ns() - start) / 1e6, spec=spec, index=index)
        return move

    def step(self, controller, packet, inputs):
        """Time AIO1 step(packet). Pass the raw encode() keyword arguments as inputs."""
        start = time.perf_counter_ns()
        move = controller.step(packet)
        self.record(inputs, move, (time.perf_counter_ns() - start) / 1e6)
        return move

    def close(self):
        self._closed = True
        if self._socket is not None:
            self._socket.close()
            self._socket = None
