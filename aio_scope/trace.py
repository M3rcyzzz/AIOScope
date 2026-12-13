"""The shareable slice of one AIO call. No host paths, PID, secrets or other batch lanes."""
from __future__ import annotations

import math

from aio.flight import wire


def _context(event):
    # JSON in a browser cannot retain integer nanoseconds.
    return {k: str(v) for k, v in event["context"].items()}


def make_trace(decision, sent, applied, lane):
    batch, _, _, batched = wire.dimensions(decision)
    arrays = decision["arrays"]
    visible = [i for i, bit in enumerate(wire.values(arrays["mv_mask"], lane if batched else None)) if bit > .5]

    def vector(field, row=lane):
        values = wire.values(field, row)
        return [values[i] if math.isfinite(values[i]) else None for i in visible]

    def receipt(event):
        if event is None:
            return None
        issue = wire.feedback_issue(decision, event)
        return {
            "issue": issue, "context": _context(event),
            "after_ms": (event["mono"] - decision["mono"]) / 1e6,
            "moves": None if issue else vector(event["arrays"]["action"], lane if batched else None),
        }

    # The planner outputs mu in canonical coordinates, before the final gain,
    # tanh and direction transformation. Do not label these as sent commands.
    stages = decision["runtime"]["config"]["n_plan_iters"] + 1
    return {
        "step": decision["step"], "lane": lane, "batch": batch,
        "host_ns": str(decision["ts"]), "context": _context(decision),
        "device": decision["runtime"]["device"],
        **({"launch": decision["runtime"]["launch"]} if "launch" in decision["runtime"] else {}),
        "sent": receipt(sent), "applied": receipt(applied),
        "plans": [vector(arrays[f"plan_{i}"]) for i in range(stages)] if stages * len(visible) <= 1024 else [],
        "mu": vector(arrays["mu"]), "sign": vector(arrays["x_sign"]),
    }


def validate_trace(t, frame):
    """Check the compact trace on the same path as user-imported JSON."""
    def require(ok):
        if not ok:
            raise ValueError("invalid trace")

    def ns(value):
        require(isinstance(value, str) and 0 < len(value) <= 19 and value.isascii() and value.isdecimal())
        require(0 < int(value) < 2**63)

    def context(c):
        require(isinstance(c, dict) and all(isinstance(v, str) for v in c.values()))
        if "sample_ns" in c:
            ns(c["sample_ns"])
            c = dict(c, sample_ns=int(c["sample_ns"]))
        wire.validate_context(c)

    def number(x):
        return type(x) in (int, float) and math.isfinite(x)

    def vector(v):
        require(isinstance(v, list) and len(v) == len(frame["mv"]))
        require(all(x is None or number(x) for x in v))

    require(isinstance(t, dict) and t.keys() - {"launch"} == {
        "step", "lane", "batch", "host_ns", "context", "device", "plans", "mu", "sign", "sent", "applied",
    })
    if "launch" in t:
        wire.validate_launch(t["launch"])
    require(type(t["step"]) is int and t["step"] == frame["seq"] - 1)
    require(type(t["lane"]) is int and type(t["batch"]) is int and 0 <= t["lane"] < t["batch"] <= 65536)
    require(isinstance(t["device"], str) and len(t["device"]) <= 192 and t["device"].isprintable())
    ns(t["host_ns"])
    context(t["context"])
    vector(t["mu"])
    vector(t["sign"])
    require(isinstance(t["plans"], list) and len(t["plans"]) <= 96)
    for plan in t["plans"]:
        vector(plan)
    for ack in (t["sent"], t["applied"]):
        if ack is None:
            continue
        require(isinstance(ack, dict) and ack.keys() == {"issue", "moves", "context", "after_ms"})
        context(ack["context"])
        require(number(ack["after_ms"]))
        if ack["issue"] is not None:
            require(ack["issue"] in ("feedback_shape", "feedback_identity") and ack["moves"] is None)
        else:
            vector(ack["moves"])
            for field in ("request_id", "batch_id"):
                if field in t["context"] and field in ack["context"]:
                    require(t["context"][field] == ack["context"][field])
