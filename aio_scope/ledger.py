"""Join the recorded interface events by session, sequence, request and command, in bounded space."""
from __future__ import annotations

from collections import Counter, deque
import csv
import json

from .acquired import _cell, provenance
from .site import require


_COMMON = (
    "seq", "request_id", "sample_ms", "received_ms", "mode", "permit", "inputs_valid",
    "decision_ms", "command_id", "issued_ms", "expires_ms", "puback_ms", "response_sent_ms", "ack_ms", "ack_received_ms",
    "inference_ms", "ack_latency_ms", "outcome", "reason", "next_sample_ms",
)
_POINTS = ("unit", "measured", "move", "suggested", "requested", "published", "accepted", "next_measured")
_PENDING = ("intent", "published")


def decisions(folder, profile):
    """A following measurement is useful context, never proof that a command was executed."""
    session = profile["session"]
    points = profile["mv"]
    outcomes = Counter()
    scope = provenance(profile)
    fields = [*_COMMON, *(r["id"] + "." + col for r in points for col in _POINTS), *scope]
    name = "http.jsonl" if profile.get("transport") == "http" else "mqtt.jsonl"
    with (folder / name).open("rb") as src, (folder / "decisions.csv").open(
            "x", encoding="utf-8-sig", newline="") as dst:
        writer = csv.DictWriter(dst, fieldnames=fields)
        writer.writeheader()
        rows = deque()
        pending = current = None

        def flush(final=False):
            while rows and (final or rows[0] is not current and rows[0] is not pending):
                row = rows.popleft()
                if row["outcome"] in _PENDING:
                    row["outcome"] += "_unconfirmed"
                outcomes[row["outcome"]] += 1
                writer.writerow({k: _cell(v) for k, v in row.items()})

        for raw in src:
            entry = json.loads(raw)
            event, data, at = entry["event"], entry["data"], entry["at_ms"]
            if event == "observation":
                if current is not None:
                    at_sample = data["ts_ms"]
                    gap = at_sample - current["sample_ms"]
                    if profile["period_ms"] * 0.5 <= gap <= profile["period_ms"] * 1.5:
                        current["next_sample_ms"] = at_sample
                        for k, pt in data["mv"].items():
                            current[k + ".next_measured"] = pt["value"]
                lag = max(0, at - data["ts_ms"])
                valid = all(p["quality"] == "good" and p["age_ms"] + lag <= profile["max_age_ms"]
                            for p in data["cv"].values())
                current = dict(seq=data["seq"], request_id=data["request_id"], sample_ms=data["ts_ms"],
                               received_ms=at, mode=data["mode"], permit=data["permit"], inputs_valid=valid,
                               outcome="observation_only", **scope)
                for k, pt in data["mv"].items():
                    current[k + ".measured"] = pt["value"]
                    current[k + ".unit"] = pt["unit"]
                rows.append(current)
                flush()
                # At most one command may be in flight, with a deadline of one sample period.
                require(len(rows) <= 8, "指令缺少结束事件，请检查原始日志")
            elif event in ("decision", "intent"):
                require(current and data["session"] == session and data["seq"] == current["seq"]
                        and data["request_id"] == current["request_id"], "决策与观测不匹配")
                if event == "decision":
                    current.update(decision_ms=data["ts_ms"], outcome="suggested", inference_ms=entry.get("elapsed_ms"))
                    for k, pt in data["setpoints"].items():
                        current[k + ".suggested"] = pt["value"]
                        current[k + ".move"] = data["move"][k]
                else:
                    require(not pending and data["command_id"] == f"{session}-{data['seq']}", "指令序号异常")
                    pending = current
                    pending.update(command_id=data["command_id"], issued_ms=data["issued_at_ms"],
                                   expires_ms=data["expires_at_ms"], outcome="intent")
                    for k, pt in data["setpoints"].items():
                        pending[k + ".requested"] = pt["value"]
            elif event == "inference_failed":
                require(current and data["seq"] == current["seq"], "推理异常序号不匹配")
                current["outcome"] = event
            elif event in ("puback", "response_sent", "ack", "ack_timeout", "cancelled", "publish_failed"):
                require(pending and pending["command_id"] == data["command_id"], "指令反馈不匹配")
                if event in ("puback", "response_sent"):
                    pending.update({event + "_ms": at}, outcome="published")
                    for r in points:
                        k = r["id"]
                        pending[k + ".published"] = pending[k + ".requested"]
                    continue
                if event == "ack":
                    require(data["session"] == session and data["seq"] == pending["seq"]
                            and data["request_id"] == pending["request_id"] and pending["outcome"] == "published",
                            "回执与指令关联字段不匹配")
                    pending.update(ack_ms=data["ts_ms"], ack_received_ms=at, outcome=data["status"],
                                   ack_latency_ms=entry.get("elapsed_ms"), reason=data.get("reason"))
                    if data["status"] == "applied":
                        for r in points:
                            k = r["id"]
                            value = data["setpoints"][k]["value"]
                            pending[k + ".accepted"] = value
                            if abs((pending[k + ".published"] - value) / r["slew"]) >= 1e-5:
                                pending["outcome"] = "applied_mismatch"
                else:
                    pending.update(outcome=event, reason=data.get("code"))
                pending = None
                flush()
        flush(final=True)
    return dict(outcomes)
