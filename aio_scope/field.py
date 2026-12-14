"""Version 1 of the engineering-unit contract between AIO and an execution service."""
from __future__ import annotations

from dataclasses import dataclass
from pathlib import Path
import os
import shutil
import time

from aio.flight import wire
from .site import NAME, keys, number, require, text


def millis():
    return time.time_ns() // 1_000_000


def stamp(value, now, max_age):
    require(type(value) is int and 0 < value <= now + min(250, max_age // 4), "invalid_time")
    require(now - value <= max_age, "expired")


def envelope(msg, episode):
    require(isinstance(msg, dict) and type(msg.get("v")) is int and msg.get("v") == 1, "version")
    require(msg.get("session") == episode, "wrong_session")


def identity(msg):
    require(type(msg["seq"]) is int and 0 <= msg["seq"] < 2**53, "invalid_seq")
    require(text(msg["request_id"]) and NAME.fullmatch(msg["request_id"]), "invalid_request_id")


def points(rows, values):
    return {r["id"]: {"value": float(v), "unit": r["unit"]} for r, v in zip(rows, values, strict=True)}


def _point(values, row, fields):
    p = values[row["id"]]
    require(keys(p, fields) and p["unit"] == row["unit"], "invalid_point_or_unit")
    return p


@dataclass
class Sample:
    y: list
    target: list
    u: list
    known: list
    ages: list
    good: bool
    oldest_ms: int


class PointTable:
    """Validate engineering samples independently of the NumPy and PyTorch runtimes."""
    def __init__(self, profile):
        self.p = profile
        self.cv, self.mv = profile["cv"], profile["mv"]
        self.cv_names = tuple(r["id"] for r in self.cv)
        self.mv_names = tuple(r["id"] for r in self.mv)

    def sample(self, m, now):
        require(keys(m, ("v", "session", "seq", "request_id", "ts_ms", "mode", "permit", "cv", "mv")),
                "observation_fields")
        identity(m)
        stamp(m["ts_ms"], now, self.p["max_age_ms"])
        require(m["mode"] in ("auto", "manual", "shadow", "fallback") and type(m["permit"]) is bool,
                "invalid_mode_or_permit")
        require(isinstance(m["cv"], dict) and m["cv"].keys() == set(self.cv_names)
                and isinstance(m["mv"], dict) and m["mv"].keys() == set(self.mv_names), "point_set")
        y, sp, known, ages, u = [], [], [], [], []
        for r in self.cv:
            p = _point(m["cv"], r, ("value", "unit", "quality", "target", "age_ms"))
            require(p["quality"] in ("good", "bad", "stale") and type(p["age_ms"]) is int
                    and 0 <= p["age_ms"] <= 86400000, "cv_quality")
            require(number(p["target"]), "cv_target")
            require(number(p["value"]) or (p["quality"] != "good" and p["value"] is None), "cv_value")
            valid = (p["quality"] == "good"
                     and p["age_ms"] + max(0, now - m["ts_ms"]) <= self.p["max_age_ms"])
            y.append(p["value"] if valid else 0.0)
            sp.append(p["target"])
            known.append(valid)
            ages.append(p["age_ms"] / self.p["period_ms"])
        for r in self.mv:
            p = _point(m["mv"], r, ("value", "unit", "quality"))
            require(p["quality"] == "good" and number(p["value"]), "mv_quality")
            require(r["min"] <= p["value"] <= r["max"], "mv_range")
            u.append(p["value"])
        oldest_ms = m["ts_ms"] - max(p["age_ms"] for p in m["cv"].values())
        return Sample(y, sp, u, known, ages, all(known), oldest_ms)


class Plant(PointTable):
    """Encode the validated point table in the AIO policy order."""
    def __init__(self, profile):
        import numpy as np
        from hflash.protocol.obs import PublicSpec

        super().__init__(profile)
        cv, mv = self.cv, self.mv
        self.spec = PublicSpec(
            ncv=len(cv), nmv=len(mv), dt=profile["period_ms"] / 1000, units="physical",
            row_names=self.cv_names, mv_names=self.mv_names,
            cv_units=tuple(r["unit"] for r in cv), mv_units=tuple(r["unit"] for r in mv),
        )
        self.slew = np.array([r["slew"] for r in mv], dtype=np.float64)
        self.low = np.array([r["min"] for r in mv], dtype=np.float64)
        self.high = np.array([r["max"] for r in mv], dtype=np.float64)
        self.fixed = dict(
            lo=[r["min"] for r in cv], hi=[r["max"] for r in cv],
            scale=[r["scale"] for r in cv], cv_priority=[r["priority"] for r in cv],
            # Old profiles used one value for both features. Keep their observations unchanged.
            tol=[r.get("tol", r["scale"]) for r in cv],
            cv_mask=np.ones(len(cv)), mv_mask=np.ones(len(mv)),
            cv_is_tracked=[r["role"] == "track" for r in cv],
            cv_is_zone=[r["role"] == "zone" for r in cv], cv_is_dv=[r["role"] == "dv" for r in cv],
            u_lo=self.low, u_hi=self.high, slew=self.slew, pairing=profile["pairing"],
            gain_sign=profile["gain_sign"], dt=self.spec.dt, units="physical",
        )

    def observation(self, cur, prev):
        import numpy as np
        from hflash.protocol.obs import build_obs

        prev = prev or cur
        # On the first sample and when a signal recovers, don't invent a jump from zero.
        prior = [x if k else y for x, y, k in zip(prev.y, cur.y, prev.known)]
        return build_obs(y=np.array(cur.y, dtype=np.float64), prev_y=prior, target=cur.target,
                         prev_target=prev.target, cv_known=cur.known, cv_age=cur.ages,
                         u=cur.u, prev_u=prev.u, **self.fixed)

    def warmup(self, controller):
        """Exercise the configured channel dimensions without a broker, state history or publication."""
        y = [(r["min"] + r["max"]) / 2 for r in self.cv]
        u = ((self.low + self.high) / 2).tolist()
        sample = Sample(y, y, u, [True] * len(y), [0] * len(y), True, 0)
        controller.reset(self.spec)
        move = controller.act(self.observation(sample, None))
        self.propose(u, move.detach().cpu().numpy())

    def propose(self, u, move):
        import numpy as np

        require(move.shape == self.slew.shape and np.isfinite(move).all(), "invalid_policy_action")
        bounded = np.clip(move.astype(np.float64), -1, 1)
        absolute = np.clip(np.asarray(u) + bounded * self.slew, self.low, self.high)
        require(np.isfinite(absolute).all(), "invalid_setpoint")
        return points(self.mv, absolute), (absolute - u) / self.slew

    def applied(self, m, ref):
        import numpy as np

        sp = m["setpoints"]
        require(isinstance(sp, dict) and sp.keys() == set(self.spec.mv_names), "ack_point_set")
        values = [_point(sp, r, ("value", "unit"))["value"] for r in self.mv]
        require(all(number(v) and r["min"] <= v <= r["max"] for r, v in zip(self.mv, values)), "ack_range")
        return (np.asarray(values, dtype=np.float64) - ref) / self.slew


class Audit:
    """Local protocol trace, including inhibited actions. One 0600 file per session."""
    def __init__(self, root: Path, episode, reserve, limit, profile):
        from .server import _private_dir

        folder = root / "mqtt"
        _private_dir(folder)
        self.reserve = reserve
        self.remaining = limit - sum(f.lstat().st_size for f in folder.glob("*.jsonl"))
        self.path = folder / (episode + ".jsonl")
        self.fp = os.fdopen(os.open(self.path, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb")
        self.last_check = 0
        self.failed = False
        self.written = 0
        try:
            if not self.write("profile", profile, durable=True):
                raise OSError("audit_not_writable")
            fd = os.open(folder, os.O_RDONLY | os.O_DIRECTORY)
            try:
                os.fsync(fd)
            finally:
                os.close(fd)
        except OSError:
            self.close()
            if self.written == 0:
                self.path.unlink(missing_ok=True)
            raise

    def write(self, kind, payload, *, durable=False, received_ms=None, elapsed_ms=None):
        if self.failed:
            return False
        try:
            record = {"at_ms": millis() if received_ms is None else received_ms, "event": kind, "data": payload}
            if elapsed_ms is not None:
                record["elapsed_ms"] = elapsed_ms
            line = wire.dumps(record) + b"\n"
            now = time.monotonic()
            if durable or now - self.last_check >= 1:
                if shutil.disk_usage(self.path.parent).free < self.reserve + len(line):
                    raise OSError("reserve")
                self.last_check = now
            if self.remaining < len(line):
                raise OSError("audit_limit")
            self.fp.write(line)
            self.fp.flush()
            if durable:
                os.fsync(self.fp.fileno())
            self.remaining -= len(line)
            self.written += len(line)
        except OSError:
            self.failed = True
        return not self.failed

    def close(self):
        try:
            self.fp.close()
        except OSError:
            self.failed = True
