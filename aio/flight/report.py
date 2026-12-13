"""Standalone, offline incident timeline. Never interpret recorded text as HTML."""

from __future__ import annotations

import math
import shutil
from collections import Counter, deque
from importlib.resources import files

from . import wire
from .store import publication

MAX_STEPS = 4096
MAX_REPORT = 32 << 20


def _finite(series):
    return [x if math.isfinite(x) else None for x in series]


def _delta(a, b):
    if a is None or b is None or len(a) != len(b):
        return None
    return [x - y if x is not None and y is not None else None for x, y in zip(a, b)]


def _changed(a, b):
    return [i for i, d in enumerate(_delta(a, b) or []) if d is not None and abs(d) > 1e-5]


def _sample(f, sent, applied, lane):
    ctx = f["context"]
    row = {
        "k": f["step"],
        "ms": f["elapsed"] / 1e6,
        "host": str(f["ts"]),
        "mono": str(f["mono"]),
        "mode": ctx.get("mode", "unknown"),
        "actor": ctx.get("actor", "unknown"),
        "quality": ctx.get("quality", "unknown"),
        "flags": {},
        "rid": ctx.get("request_id", ""),
        "phase": ctx.get("phase", ""),
        "batch": ctx.get("batch_id", ""),
        "when": str(ctx.get("sample_ns", f["ts"])),
        "source": "sample_ns" in ctx,
    }
    flags = row["flags"]
    if ctx.get("reason"):
        row["reason"] = ctx["reason"]
    if f["kind"] == "error":
        flags["推理异常"] = []
        row["error"] = f["error"]
        return row
    b, n, m, batched = wire.dimensions(f)
    wire.check(0 <= lane < b, f"lane {lane} out of range [0,{b})")
    a = f["arrays"]
    for key in wire.OBS + wire.OUTPUTS + wire.FEATURES + ("proposed", "previous"):
        if key not in a:
            continue
        part = lane if batched or key in wire.OUTPUTS + wire.FEATURES else None
        if key == "dt":
            part = lane if math.prod(a[key][1]) > 1 else None
        row[key] = _finite(wire.values(a[key], part))
    row["plans"] = [
        _finite(wire.values(a[k], lane))
        for k in sorted((k for k in a if k.startswith("plan_")), key=lambda k: int(k.split("_")[1]))
    ]
    for name, ack in (("sent", sent), ("applied", applied)):
        if ack:
            t = ack["arrays"]["action"]
            issue = wire.feedback_issue(f, ack)
            if not issue:
                row[name] = _finite(wire.values(t, lane if batched else None))
                row[name + "_context"] = {k: str(v) for k, v in ack["context"].items()}
                row[name + "_host"] = str(ack["ts"])
                row[name + "_after_ms"] = (ack["mono"] - f["mono"]) / 1e6
                if ack["context"].get("quality") in ("bad", "stale"):
                    flags["回执质量异常"] = []
                if ack["context"].get("mode") in ("manual", "shadow", "fallback"):
                    flags["手动操作" if ack["context"]["mode"] == "manual" else "非自动回执"] = []
            else:
                flags["反馈维度不符" if issue == "feedback_shape" else "回执标识不符"] = []
    for actor in (
        row["actor"],
        row.get("sent_context", {}).get("actor"),
        row.get("applied_context", {}).get("actor"),
    ):
        if actor in ("operator", "pid", "other"):
            flags[{"operator": "手动操作", "pid": "PID 操作", "other": "其他控制来源"}[actor]] = []
    if any(None in v for v in row.values() if isinstance(v, list)) or any(None in v for v in row["plans"]):
        flags["非有限值"] = []
    if row["quality"] in ("bad", "stale"):
        flags["质量异常"] = []
    if row["mode"] in ("manual", "fallback", "shadow"):
        flags[{"manual": "手动操作", "fallback": "服务回退", "shadow": "影子模式"}[row["mode"]]] = []
    for key, indices in (
        ("测量缺失", [i for i in range(n) if row["cv_mask"][i] and not row["cv_known"][i]]),
        (
            "测量未更新",
            [i for i in range(n) if row["cv_mask"][i] and row["cv_known"][i] and (row["cv_age"][i] or 0) > 0],
        ),
        (
            "区域越界",
            [
                i
                for i in range(n)
                if row["cv_mask"][i]
                and row["cv_known"][i]
                and row["cv_is_zone"][i]
                and all(row[k][i] is not None for k in ("cv_value", "cv_hi", "cv_lo"))
                and not row["cv_lo"][i] <= row["cv_value"][i] <= row["cv_hi"][i]
            ],
        ),
        ("服务调整", _changed(row["proposed"], row.get("sent"))),
        ("执行差异", _changed(row.get("sent", row["proposed"]), row.get("applied"))),
        ("动作饱和", [i for i in range(m) if row["mv_mask"][i] and abs(row["proposed"][i] or 0) >= 0.999]),
    ):
        if indices:
            flags[key] = indices
    if row["dt"][0] and row["ms"] > row["dt"][0] * 1000:
        flags["推理超周期"] = []
    if f["step"]:
        changed = [
            i
            for i in _changed(row["cv_target"], row["cv_prev_target"])
            if row["cv_mask"][i] and row["cv_is_tracked"][i]
        ]
        if changed:
            flags["设定变更"] = changed
    return row


def _join(prev, row):
    if row["k"] != prev["k"] + 1:
        row["flags"]["记录缺口"] = []
        return
    if "error" in prev or "error" in row:
        return
    clock = "when" if row["source"] else "mono"
    gap = (int(row[clock]) - int(prev[clock])) / 1e9
    period = prev["dt"][0]
    if (
        row["source"] != prev["source"]
        or gap <= 0
        or not period
        or gap > 1.5 * period
        or (row["source"] and gap < 0.5 * period)
    ):
        row["flags"]["时间异常"] = []
        return
    if any(prev[k] != row[k] for k in ("mv_mask", "mv_lo", "mv_hi", "mv_slew", "dt", "batch", "phase")):
        row["flags"]["工况切换"] = []
        return
    if _changed(prev["mv_pos"], row["mv_prev_pos"]):
        row["flags"]["位置历史不连续"] = []
        return
    if any(r["quality"] in ("bad", "stale") for r in (row, prev)):
        return
    du = _delta(row["mv_pos"], prev["mv_pos"]) or []
    prev["observed"] = [d / s if d is not None and s and s > 0 else None for d, s in zip(du, prev["mv_slew"])]
    diff = _changed(prev.get("applied"), prev["observed"])
    if diff:
        prev["flags"]["回执与位移不符"] = diff


def report(db, episode, out, lane=0, first=None, last=None, *, focus=None):
    s = db.by_id[episode]
    keep_tail, keep_head = first is None, last is None
    if last is None:
        last = s["expected"] - 1 if first is None else min(s["expected"] - 1, first + MAX_STEPS - 1)
    first = max(db.origin(episode), last - MAX_STEPS + 1) if first is None else first
    wire.check(0 <= first <= last < s["expected"], "outside the recorded step range")
    wire.check(last - first + 1 <= MAX_STEPS, f"select at most {MAX_STEPS} steps")
    window, spec, rt, size = deque(), {}, {}, 0
    for event in db.steps(episode, first, last):
        f = event[0]
        if f["kind"] == "decision" and not rt:
            spec, rt = f["spec"], f["runtime"]
        row = _sample(*event, lane)
        if window:
            _join(window[-1][0], row)
        elif row["k"] > first:
            row["flags"]["记录缺口"] = []
        cost = len(wire.dumps(row))
        if keep_tail:
            while window and size + cost > MAX_REPORT:
                old, n = window.popleft()
                size -= n
                first = old["k"] + 1
        elif keep_head and window and size + cost > MAX_REPORT:
            last = window[-1][0]["k"]
            window[-1][0].pop("observed", None)
            window[-1][0]["flags"].pop("回执与位移不符", None)
            break
        size += cost
        wire.check(size <= MAX_REPORT, "report too large, narrow --first / --last")
        window.append((row, cost))
    rows = [item[0] for item in window]
    wire.check(rows, "no calls in selected range")
    flags = Counter(k for r in rows for k in r["flags"])
    data = {
        "session": s,
        "spec": spec,
        "runtime": rt,
        "lane": lane,
        "rows": rows,
        "first": first,
        "last": last,
        "chain": db.chain,
        "focus": focus,
    }
    # Use the same hashed, self-contained UI as the Scope workstation. The
    # inference SDK never imports the viewer or needs browser dependencies.
    from aio_scope.portable import portable_head

    template = files("aio.flight").joinpath("report.html").read_bytes()
    start, end = template.split(b"FRAME_DATA")
    start = start.replace(b"<!--AIO_SCOPE_HEAD-->", portable_head().encode())
    # Escape '<' before embedding JSON (e.g. a tag named '</script>').
    payload = wire.dumps(data).replace(b"<", b"\\u003c")
    with publication(out) as tmp:
        needed = db.reserve_for(tmp.parent) + len(start) + len(payload) + len(end)
        if shutil.disk_usage(tmp.parent).free <= needed:
            raise OSError("insufficient space for report; choose another volume")
        with tmp.open("wb") as stream:
            stream.writelines((start, payload, end))
    return {
        "path": str(out),
        "episode": episode,
        "first": first,
        "last": last,
        "calls": len(rows),
        "missing": last - first + 1 - len(rows),
        "events": flags,
    }
