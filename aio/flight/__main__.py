"""Command line for AIO Flight."""

from __future__ import annotations

import argparse
import contextlib
import json
import math
import os
import sqlite3
import sys
import time
from pathlib import Path

from .store import Reader


def status(db, limit, check, max_idle, stream=None, applied_grace=None):
    health = db.heartbeat()
    now = time.time_ns()
    call = db.last_call(stream)
    idle = round((now - call["received"]) / 1e9, 3) if call else None
    age = round((now - call["ts"]) / 1e9, 3) if call else None
    issues = []
    if health:
        health["age_s"] = round((now - health["ts"]) / 1e9, 2)
        health["live"] = health["running"] and 0 <= health["age_s"] <= 6
        if not health["live"]:
            issues.append("no_heartbeat")
        if health["blocked"]:
            issues.append("storage_paused")
        if health["free"] <= health["reserve"] or health["used"] >= health["limit"] * 0.9:
            issues.append("low_space")
        if health["denied"] or health["rejected"]:
            issues.append("rejected_client_or_frame")
    elif check:
        issues.append("no_heartbeat")
    if max_idle is not None and (idle is None or not 0 <= idle <= max_idle):
        issues.append("no_recent_inference")
    elif max_idle is not None and not 0 <= age <= max_idle:
        issues.append("stale_or_skewed_inference")
    if call and db.by_id[call["episode"]]["missing"] > db.origin(call["episode"]):
        issues.append("incomplete_latest_session")
    if call and call["kind"] == "error":
        issues.append("last_inference_failed")
    if call is None and (stream is not None or applied_grace is not None):
        issues.append("no_matching_calls")
    sessions = db.sessions if stream is None else [s for s in db.sessions if s["stream"] == stream]
    result = {
        "receiver": health,
        "records": db.head,
        "stream": stream,
        "last_call": dict(call) if call else None,
        "last_call_age_s": age,
        "last_received_age_s": idle,
        "issues": issues,
        "sessions": sessions[:limit],
    }
    if call and applied_grace is not None:
        coverage = db.applied_coverage(call["episode"], now, applied_grace)
        result["applied"] = coverage
        if coverage["overdue"]:
            issues.append("missing_applied")
        if coverage["window_saturated"]:
            issues.append("applied_window_saturated")
    if check:
        result["ok"] = not issues
    return result


def cli(argv=None, *, prog="aio-flight"):
    p = argparse.ArgumentParser(prog=prog, description="AIO M3 本机推理记录与离线分析")
    sub = p.add_subparsers(dest="cmd", required=True)
    commands = {}
    for name, help_text in (
        ("serve", "启动本机接收器"),
        ("status", "查看健康与完整性"),
        ("verify", "校验记录、顺序和摘要链"),
        ("export", "导出可独立读取的快照"),
        ("sync", "增量同步至本机独立归档，重跑可续传"),
        ("report", "生成离线诊断报告"),
        ("pack", "打包原始记录、诊断报告与校验清单"),
        ("dataset", "导出 M3 训练序列"),
        ("replay", "使用本地 M3 权重从复位点复算"),
    ):
        cmd = commands[name] = sub.add_parser(name, help=help_text,
                                               prog="aio-scope collect" if prog == "aio-scope" and name == "serve" else f"{prog} {name}")
        cmd.add_argument("--db", type=Path, default=Path("/var/lib/aio-flight/flight.db"))
        if name in ("export", "dataset", "report", "pack", "replay"):
            cmd.add_argument("--episode", help="会话 ID 或唯一前缀")
        if name in ("export", "sync", "dataset", "report", "pack"):
            cmd.add_argument("--out", type=Path, required=True)
        if name in ("export", "report", "pack"):
            cmd.add_argument("--first", type=int)
            cmd.add_argument("--last", type=int)
        if name in ("report", "pack"):
            cmd.add_argument("--lane", type=int, default=0, help="报告显示的批内序号，原始包始终包含整批")
            cmd.add_argument("--request", help="按推理请求 ID 定位")
            cmd.add_argument("--radius", type=int, help="取请求前后各 N 步，默认 60")
    serve = commands["serve"]
    serve.add_argument("--socket", type=Path, default=Path("/run/aio-flight/feed.sock"))
    serve.add_argument("--sender-uid", type=int, default=os.getuid())
    serve.add_argument("--max-mib", type=int, default=32768)
    serve.add_argument("--reserve-mib", type=int, default=2048)
    commands["status"].add_argument("--limit", type=int, default=10)
    commands["status"].add_argument("--check", action="store_true", help="采集异常时返回非零状态")
    commands["status"].add_argument("--max-idle", type=float, help="最长允许无推理秒数，同时启用 --check")
    commands["status"].add_argument("--stream", help="限定装置名，精确匹配 AIO_FLIGHT_STREAM")
    commands["status"].add_argument(
        "--applied-grace", type=float, metavar="SECONDS", help="检查最近会话的执行回执，允许延迟的秒数"
    )
    commands["pack"].add_argument(
        "--with-history",
        action="store_true",
        help="额外携带从模型复位至所选窗口末步的原始记录，缺步或推理异常时拒绝",
    )
    commands["dataset"].add_argument("--actions", choices=("applied", "observed"), default="applied")
    commands["dataset"].add_argument("--min-steps", type=int, default=17)
    commands["dataset"].add_argument("--max-steps", type=int, default=512)
    commands["replay"].add_argument("--checkpoint", type=Path, required=True)
    commands["replay"].add_argument("--weights", choices=("policy", "policy_ema"),
                                    help="按记录选择主权重或 EMA，未记录时默认用主权重")
    commands["replay"].add_argument("--atol", type=float, default=1e-5)
    commands["replay"].add_argument("--device", choices=("cpu", "cuda"), default="cpu")
    a = p.parse_args(argv)
    if a.cmd == "serve":
        from .receiver import serve

        if a.max_mib < 1 or a.reserve_mib < 1:
            p.error("storage bounds must be positive")
        return serve(a.db, a.socket, a.sender_uid, a.max_mib << 20, a.reserve_mib << 20)
    with contextlib.closing(Reader(a.db)) as db:
        if a.cmd == "status":
            if a.limit < 0 or a.max_idle is not None and not (0 < a.max_idle < math.inf):
                p.error("invalid status limits")
            if a.applied_grace is not None and not 0 <= a.applied_grace < 2**63 / 1e9:
                p.error("invalid applied grace period")
            check = a.check or a.max_idle is not None or a.applied_grace is not None
            return status(db, a.limit, check, a.max_idle, a.stream, a.applied_grace)
        if a.cmd == "verify":
            return db.verify()
        if a.cmd == "sync":
            return db.sync(a.out)
        if a.cmd in ("report", "export", "pack") and (
            (a.first or 0) < 0 or a.last is not None and a.last < (a.first or 0)
        ):
            p.error("invalid step range")
        if a.cmd == "export":
            if not a.episode and (a.first is not None or a.last is not None):
                p.error("--episode is required for step ranges")
            return db.export(a.out, db.resolve(a.episode) if a.episode else None, a.first or 0, a.last)
        if a.cmd in ("report", "pack"):
            focus = None
            if a.request:
                if a.first is not None or a.last is not None:
                    p.error("choose --request or --first / --last")
                ep, focus = db.locate(a.request, a.episode)
                radius = a.radius if a.radius is not None else 60
                if radius < 0:
                    p.error("invalid radius")
                a.first = max(db.origin(ep), focus - radius)
                a.last = min(db.by_id[ep]["expected"] - 1, focus + radius)
            else:
                if a.radius is not None:
                    p.error("--radius requires --request")
                ep = db.resolve(a.episode)
            if a.cmd == "pack":
                from .pack import pack

                return pack(db, ep, a.out, a.lane, a.first, a.last, focus, with_history=a.with_history)
            from .report import report

            return report(db, ep, a.out, a.lane, a.first, a.last, focus=focus)
        if a.cmd == "dataset":
            from .training import dataset

            return dataset(db, a.episode, a.out, a.actions, a.min_steps, a.max_steps)
        if a.cmd == "replay":
            from .training import replay

            return replay(db, db.resolve(a.episode), a.checkpoint, a.atol, a.device, a.weights)


def main():
    try:
        result = cli()
        if result is not None:
            print(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False))
            if result.get("ok") is False:
                sys.exit(1)
    except (ValueError, ImportError, OSError, RuntimeError, BufferError, sqlite3.Error) as exc:
        sys.exit(f"aio-flight: {exc}")


if __name__ == "__main__":
    main()
