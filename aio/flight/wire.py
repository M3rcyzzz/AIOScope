"""Versioned, length-delimited records. No executable serialization or remote commands."""

from __future__ import annotations

import base64
import hashlib
import json
import math
import re
import socket
import struct
import sys
from typing import Any

VERSION = 1
MAX_FRAME = 8 * 1024 * 1024
MAX_META = 128 * 1024
ACK, REJECT, BUSY = b"+", b"-", b"!"
LENGTH = struct.Struct("!I")
FORMATS = {
    "|b1": "?",
    "|i1": "b",
    "|u1": "B",
    "<i2": "h",
    "<i4": "i",
    "<i8": "q",
    "<u2": "H",
    "<u4": "I",
    "<u8": "Q",
    "<f2": "e",
    "<f4": "f",
    "<f8": "d",
    "bf16": "H",
}
KINDS = ("decision", "error", "sent", "applied", "end")
MODES = ("auto", "manual", "shadow", "fallback", "unknown")
CV = (
    "cv_value",
    "cv_prev",
    "cv_target",
    "cv_prev_target",
    "cv_lo",
    "cv_hi",
    "cv_band",
    "cv_tol",
    "cv_mask",
    "cv_is_tracked",
    "cv_is_zone",
    "cv_is_dv",
    "cv_known",
    "cv_age",
    "cv_priority",
)
MV = ("mv_pos", "mv_prev_pos", "mv_lo", "mv_hi", "mv_slew", "mv_mask", "gain_sign")
OBS = CV + MV + ("pairing", "dt")
FEATURES = ("x_cv", "x_mv", "x_pair", "x_cm", "x_mm", "x_sign")
M2 = "aio_m2_omniplan"
M3 = "aio_m3_omnifound"
NAMES = {M2: "AIO M.2 · OmniPlan", M3: "AIO M.3 · OmniFound"}
OUTPUTS = ("mu", "log_std", "dy_hat", "surprise")


def outputs(runtime):
    return ("mu", "log_std", "h_cv", "h_mv") if runtime.get("arch") == M2 else OUTPUTS

CONTEXT = ("request_id", "sample_ns", "mode", "actor", "phase", "batch_id", "quality", "reason", "command_id")
SPEC = (
    "ncv",
    "nmv",
    "dt",
    "row_names",
    "mv_names",
    "units",
    "paired",
    "permuted",
    "row_perm",
    "mv_perm",
    "cv_units",
    "mv_units",
)
HEADER = (
    "v",
    "kind",
    "stream",
    "episode",
    "step",
    "ts",
    "mono",
    "elapsed",
    "dropped",
    "model",
    "context",
    "error",
    "spec",
    "runtime",
    "arrays",
)


def dumps(obj: Any) -> bytes:
    return json.dumps(obj, ensure_ascii=False, separators=(",", ":"), sort_keys=True, allow_nan=False).encode(
        "utf-8"
    )


def check(test: bool, message: str) -> None:
    if not test:
        raise ValueError(message)


def peer_uid(sock: socket.socket) -> int:
    if sys.platform.startswith("linux"):
        creds = struct.Struct("3i")
        return creds.unpack(sock.getsockopt(socket.SOL_SOCKET, socket.SO_PEERCRED, creds.size))[1]
    if hasattr(sock, "getpeereid"):
        return sock.getpeereid()[0]
    if sys.platform == "darwin":
        # LOCAL_PEERCRED returns xucred on stream sockets (XNU <sys/ucred.h>).
        return struct.unpack_from("=II", sock.getsockopt(0, 1, 128))[1]
    raise OSError("peer credentials unavailable on this platform")


def read_exact(sock: socket.socket, n: int) -> bytes:
    buf = bytearray(n)
    view = memoryview(buf)
    while view:
        used = sock.recv_into(view)
        if not used:
            raise EOFError
        view = view[used:]
    return bytes(buf)


def digest(body: bytes) -> str:
    return hashlib.sha256(body).hexdigest()


def _integer(value: Any, minimum: int = 0) -> bool:
    return type(value) is int and minimum <= value < 2**63 - 1


def _string(s: Any, limit: int = 192) -> bool:
    return isinstance(s, str) and len(s) <= limit and (not s or s.isprintable())


def validate_context(c: dict) -> None:
    check(isinstance(c, dict) and c.keys() <= set(CONTEXT), "unknown context key")
    for k, v in c.items():
        check(_integer(v, 1) if k == "sample_ns" else _string(v), f"invalid {k}")
    check(c.get("mode", "unknown") in MODES, "invalid mode")
    check(c.get("actor", "unknown") in ("m2", "m3", "operator", "pid", "other", "unknown"), "invalid actor")
    check(c.get("quality", "unknown") in ("good", "bad", "stale", "unknown"), "invalid quality")


def feedback_issue(f, feedback):
    if feedback["arrays"]["action"][1] != f["arrays"]["proposed"][1]:
        return "feedback_shape"
    actual, expected = feedback["context"], f["context"]
    if any(k in actual and k in expected and actual[k] != expected[k] for k in ("request_id", "batch_id")):
        return "feedback_identity"
    return None


def _unique(pairs):
    obj = dict(pairs)
    check(len(obj) == len(pairs), "duplicate field")
    return obj


def validate_spec(spec):
    check(isinstance(spec, dict) and spec.keys() <= set(SPEC), "unknown spec fields")
    if spec:
        check(
            spec["units"] in ("physical", "normalized")
            and _integer(spec["ncv"], 1)
            and _integer(spec["nmv"], 1),
            "invalid spec",
        )
        check(
            type(spec["dt"]) in (float, int) and math.isfinite(spec["dt"]) and spec["dt"] > 0,
            "invalid sampling period",
        )
        for k in ("row_names", "mv_names", "cv_units", "mv_units"):
            seq = spec.get(k, [])
            check(isinstance(seq, list) and all(_string(x) for x in seq), "invalid channel label")
        for key, size in (("row_perm", "ncv"), ("mv_perm", "nmv")):
            perm = spec.get(key)
            if perm is not None:
                check(
                    isinstance(perm, list)
                    and len(perm) == spec[size]
                    and all(_integer(n) for n in perm)
                    and sorted(perm) == list(range(len(perm))),
                    "bad permutation",
                )
        check(all(type(spec[k]) is bool for k in ("paired", "permuted")), "bad spec flags")


def validate_launch(value):
    """Optional provenance of a Scope-owned policy. No paths or process arguments on the wire."""
    check(
        isinstance(value, dict)
        and value.keys() - {"mqtt", "http"} == {"mode", "weights", "sha256", "example", "speed"}
        and value["mode"] in ("simulation", "service", "mqtt", "http")
        and all((protocol in value) == (value["mode"] == protocol) for protocol in ("mqtt", "http"))
        and value["weights"] in ("policy", "policy_ema")
        and isinstance(value["sha256"], str)
        and re.fullmatch("[0-9a-f]{64}", value["sha256"])
        and type(value["example"]) is bool
        and (not value["example"] or value["weights"] == "policy")
        and type(value["speed"]) is int
        and value["speed"] in ((1, 20, 100) if value["mode"] == "simulation" else (0,)),
        "invalid launch metadata",
    )
    if value["mode"] in ("mqtt", "http"):
        p = value[value["mode"]]
        check(isinstance(p, dict) and p.keys() == {"site", "unit", "environment", "id"}
              and all(_string(p[k], 64) and re.fullmatch("[A-Za-z0-9][A-Za-z0-9_.-]*", p[k])
                      for k in ("site", "unit"))
              and p["environment"] in ("bench", "field")
              and (p["environment"] == "bench" or not value["example"])
              and _string(p["id"]) and re.fullmatch("[0-9a-f]{64}", p["id"]), "invalid interface metadata")


def _metadata(f):
    validate_spec(f["spec"])
    rt = f["runtime"]
    check(
        isinstance(rt, dict)
        and set(rt) - {"attached_after", "launch", "arch", "threads"}
        == {"config", "torch", "device", "amp", "max_batch", "training", "pid"},
        "unknown runtime fields",
    )
    check(_integer(rt.get("threads", 1), 1) and rt.get("threads", 1) <= 4096, "bad thread count")
    check(rt.get("arch", M3) in (M2, M3), "unknown policy architecture")
    if "launch" in rt:
        validate_launch(rt["launch"])
    check(
        _integer(rt.get("attached_after", 0)) and rt.get("attached_after", 0) <= f["step"], "bad attach step"
    )
    check(
        _string(rt["torch"])
        and _string(rt["device"])
        and _integer(rt["pid"], 1)
        and type(rt["amp"]) is bool
        and type(rt["training"]) is bool,
        "invalid runtime metadata",
    )
    check(rt["max_batch"] is None or _integer(rt["max_batch"]), "bad max_batch")
    cfg = rt["config"]
    positive = ("d", "n_layers", "n_heads", "d_pair", "window", "max_lag")
    check(
        isinstance(cfg, dict)
        and set(cfg) == {*positive, "n_plan_iters", "lags", "lag_bins"}
        and all(_integer(cfg[k], 1) for k in positive)
        and _integer(cfg["n_plan_iters"])
        and isinstance(cfg["lags"], list)
        and all(_integer(n) for n in cfg["lags"])
        and isinstance(cfg["lag_bins"], list)
        and all(isinstance(r, list) and len(r) == 2 and all(_integer(n) for n in r) for r in cfg["lag_bins"]),
        "bad policy config",
    )


def binary(t: list) -> bytes:
    check(isinstance(t, list) and len(t) == 3, "invalid tensor envelope")
    dtype, shape, data = t
    check(
        dtype in FORMATS
        and isinstance(shape, list)
        and len(shape) <= 4
        and all(_integer(n, 1) and n <= 65536 for n in shape),
        "invalid array",
    )
    size = math.prod(shape) * struct.calcsize("<" + FORMATS[dtype])
    check(size <= MAX_FRAME and isinstance(data, str) and len(data) == 4 * ((size + 2) // 3), "bad length")
    raw = base64.b64decode(data, validate=True)
    check(len(raw) == size, "invalid bytes")
    return raw


def values(t: list, lane: int | None = None) -> list:
    """Read flat values or a batch lane without importing torch or numpy."""
    dtype, shape, _ = t
    raw = binary(t)
    if lane is not None and shape:
        n = len(raw) // shape[0]
        check(0 <= lane < shape[0], "lane out of range")
        raw = raw[lane * n : (lane + 1) * n]
    vals = [x for (x,) in struct.iter_unpack("<" + FORMATS[dtype], raw)]
    if dtype == "bf16":
        return [struct.unpack("<f", struct.pack("<I", x << 16))[0] for x in vals]
    return vals


def dimensions(f: dict) -> tuple[int, int, int, bool]:
    a = f["arrays"]
    cv, mv = a["cv_value"][1], a["mv_pos"][1]
    check(len(cv) in (1, 2) and len(cv) == len(mv) and cv[:-1] == mv[:-1], "invalid observation shape")
    return (cv[0] if len(cv) == 2 else 1), cv[-1], mv[-1], len(cv) == 2


def _validate_shapes(f: dict) -> None:
    a = f["arrays"]
    b, n, m, batched = dimensions(f)
    cv = [b, n] if batched else [n]
    mv = [b, m] if batched else [m]
    expected = {k: cv for k in CV}
    expected.update({k: mv for k in MV})
    expected.update(
        pairing=cv + [m],
        x_cv=[b, n, 24],
        x_mv=[b, m, 12],
        x_pair=[b, n, m],
        x_cm=[b, n],
        x_mm=[b, m],
        x_sign=[b, m],
        proposed=mv,
        mu=[b, m],
        log_std=[b, m],
    )
    if f["runtime"].get("arch") == M2:
        width = f["runtime"]["config"]["d"]
        expected.update(h_cv=[b, n, width], h_mv=[b, m, width])
    else:
        expected.update(surprise=[b, n], dy_hat=[b, n])
    if "cv_tol" not in a:
        del expected["cv_tol"]  # M3 uses cv_band when omitted
    if "previous" in a:
        expected["previous"] = mv
    check(a["dt"][1] in ([], [1], [b], [b, 1]), "invalid dt")
    for k, shape in expected.items():
        check(a[k][1] == shape, f"unexpected {k} shape")
    stages = f["runtime"]["config"]["n_plan_iters"] + 1
    check(stages <= 96 and len(a) == len(expected) + 1 + stages, "unexpected signal count")
    for i in range(stages):
        check(a[f"plan_{i}"][1] == [b, m], "invalid plan stage")


def decode(body: bytes) -> dict:
    check(0 < len(body) <= MAX_FRAME, "record size")
    f = json.loads(body.decode("utf-8"), object_pairs_hook=_unique)
    check(
        isinstance(f, dict) and set(f) == set(HEADER) and type(f["v"]) is int and f["v"] == VERSION,
        "schema mismatch",
    )
    check(f["kind"] in KINDS and _string(f["stream"], 96) and f["stream"], "invalid stream")
    check(re.fullmatch("[0-9a-f]{32}", f["episode"]) and re.fullmatch("[0-9a-f]{64}", f["model"]), "bad id")
    check(all(_integer(f[k]) for k in ("step", "ts", "mono", "elapsed", "dropped")), "bad clock/counter")
    check(_string(f["error"]), "bad error")
    _metadata(f)
    validate_context(f["context"])
    a = f["arrays"]
    check(isinstance(a, dict) and len(a) <= 128, "invalid array table")
    check(len(dumps({k: v for k, v in f.items() if k != "arrays"})) <= MAX_META, "metadata too large")
    for t in a.values():
        binary(t)
    if f["kind"] == "decision":
        _validate_shapes(f)
    elif f["kind"] in ("sent", "applied"):
        check(set(a) == {"action"} and len(a["action"][1]) in (1, 2), "feedback shape")
    elif f["kind"] == "end":
        check(not a, "end payload")
    else:
        check(a.keys() <= set(OBS) | {"previous"} and f["error"], "invalid error record")
    return f
