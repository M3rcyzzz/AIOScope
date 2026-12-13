"""Export one managed AIO session. Runs outside both the HTTP and inference processes."""
from __future__ import annotations

import argparse
import contextlib
import importlib.util
import json
import os
from pathlib import Path
import re
import shutil
import stat
import sys
import tempfile
import time
import zipfile

from aio.flight import wire
from aio.flight.pack import file_hash
from aio.flight.report import report
from aio.flight.store import Reader, publication


WEB_LIMIT = 128 << 20


@contextlib.contextmanager
def journal(state, episode):
    if not re.fullmatch(r"[0-9a-f]{32}", episode):
        raise ValueError("无效的会话 ID")
    path = state / "mqtt" / (episode + ".jsonl")
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        st = os.fstat(f.fileno())
        if (not stat.S_ISREG(st.st_mode) or st.st_uid != os.geteuid() or st.st_nlink != 1
                or st.st_mode & 0o077 or path.parent.is_symlink()):
            raise PermissionError("不允许读取此日志")
        yield f, st.st_size


def _protocol(state, episode, base, source, model, web, reserve):
    """Freeze only complete lines. The protocol and the asynchronous Flight writer progress independently."""
    try:
        with journal(state, episode) as (src, size):
            if web and size > WEB_LIMIT:
                raise BufferError
            first = src.readline(min(size, 512 << 10))
            if not first.endswith(b"\n"):
                return {"state": "incomplete"}
            header = json.loads(first)
            profile = header.get("data", {})
            wire.check(header.get("event") == "profile" and profile.get("session") == episode
                       and profile.get("id") == source["id"] and profile.get("model") == model,
                       "接口日志与推理会话不匹配")
            if shutil.disk_usage(base).free < reserve + size * 3 + (32 << 20):
                raise OSError("打包空间不足")
            count = accepted = 0
            ended = False
            name = "http.jsonl" if profile.get("transport") == "http" else "mqtt.jsonl"
            with (base / name).open("xb") as dst:
                dst.write(first)
                while src.tell() < size:
                    line = src.readline(min(size - src.tell(), 512 << 10))
                    if not line.endswith(b"\n"):
                        break
                    event = json.loads(line)["event"]
                    count += event == "observation"
                    accepted += event in ("puback", "response_sent")
                    ended = event == "offline"
                    dst.write(line)
            return {"state": "closed" if ended else "snapshot", "transport": profile.get("transport", "mqtt"),
                    "origin": profile.get("origin", "live"), "observations": count, "published": accepted}
    except FileNotFoundError:
        return {"state": "missing"}


def _flight(state, episode, base, web):
    path = state / "flight.db"
    wire.check(stat.S_ISREG(path.lstat().st_mode), "请检查采集日志")
    raw = base / "recording.flight"
    with contextlib.closing(Reader(path, episode=episode)) as reader:
        started = time.time_ns()
        session = reader.by_id.get(episode)
        wire.check(session and session["calls"], "没有该会话的推理记录")
        reserve = reader.reserve_for(base)
        size = 0
        launch = None
        for frame, payload, _ in reader.scan(episode):
            size += len(payload)
            if web and size > WEB_LIMIT:
                raise BufferError
            if frame["kind"] == "decision":
                current = frame["runtime"].get("launch")
                wire.check(current and wire.dimensions(frame)[0] == 1 and (not launch or launch == current),
                           "仅支持启动器的单路会话")
                launch = current
        wire.check(launch is not None, "没有可导出的决策")
        if shutil.disk_usage(base).free < reserve + size * 2 + (64 << 20):
            raise OSError("打包空间不足")
        protocol = None
        if launch["mode"] in ("mqtt", "http"):
            protocol = _protocol(state, episode, base, launch[launch["mode"]], session["model"], web, reserve)
        proof = reader.export(raw, episode)
    name = "http.jsonl" if launch["mode"] == "http" else "mqtt.jsonl"
    if protocol and (base / name).is_file():
        from .acquired import observations
        from .ledger import decisions
        with (base / name).open("rb") as src:
            profile = json.loads(src.readline())["data"]
        observations(base, profile, capture=False)
        protocol["outcomes"] = decisions(base, profile)
    # Access only the private, verified snapshot from this point onward.
    from aio.flight.training import dataset
    with contextlib.closing(Reader(raw)) as snapshot:
        training = dataset(snapshot, episode, base / "training")
        view = report(snapshot, episode, base / "report.html")
        view.pop("path", None)
    return reserve, {
        "version": 1, "episode": episode, "snapshot_ns": str(started),
        "model": session["model"], "launch": launch, "snapshot": proof, "training": training,
        "report": view, "protocol": protocol,
    }


def _capture(state, episode, base, profile, web):
    from .acquired import observations
    from .flight import _heartbeat
    reserve = 0
    if state.stat().st_dev == base.stat().st_dev:
        reserve = (_heartbeat(state / "flight.db") or {}).get("reserve", 0)
    protocol = _protocol(state, episode, base, profile, None, web, reserve)
    name = "http.jsonl" if profile.get("transport") == "http" else "mqtt.jsonl"
    wire.check((base / name).is_file(), "缺少原始接口日志")
    missing = [name for name in ("torch", "numpy") if importlib.util.find_spec(name) is None]
    training = observations(base, profile, capture=not missing)
    if training is None:
        training = {"actions": "observed", "steps": 0, "ok": False, "counts": {name + "_missing": 1 for name in missing}}
    launch = {"mode": "acquire", profile.get("transport", "mqtt"): {k: profile[k] for k in ("site", "unit", "environment", "id")}}
    return reserve, {
        "version": 1, "episode": episode, "snapshot_ns": str(time.time_ns()), "launch": launch,
        "model": None, "training": training, "protocol": protocol,
    }


def bundle(state, episode, out, *, web=False):
    if not re.fullmatch(r"[0-9a-f]{32}", episode):
        raise ValueError("请指定完整会话 ID")
    profile = {}
    try:
        with journal(state, episode) as (src, size):
            line = src.readline(min(size, 512 << 10))
            if line.endswith(b"\n"):
                profile = json.loads(line).get("data", {})
    except FileNotFoundError:
        pass
    with publication(out) as tmp, tempfile.TemporaryDirectory(dir=tmp.parent) as folder:
        base = Path(folder)
        if profile.get("service") == "acquire":
            reserve, info = _capture(state, episode, base, profile, web)
        else:
            reserve, info = _flight(state, episode, base, web)
        (base / "manifest.json").write_text(json.dumps(info, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        paths = sorted(p for p in base.rglob("*") if p.is_file())
        hashes = base / "SHA256SUMS"
        hashes.write_text("".join(f"{file_hash(p)}  {p.relative_to(base)}\n" for p in paths), encoding="ascii")
        if shutil.disk_usage(base).free < reserve + sum(p.stat().st_size for p in paths) + (1 << 20):
            raise OSError("打包空间不足")
        with zipfile.ZipFile(tmp, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=3) as archive:
            for p in [*paths, hashes]:
                archive.write(p, p.relative_to(base))
        if web and tmp.stat().st_size > WEB_LIMIT:
            raise BufferError
        with zipfile.ZipFile(tmp) as archive:
            wire.check(archive.testzip() is None, "数据包校验失败")
    return info


def from_journal(path, dest):
    """Rebuild observed-only data on an analysis host. Do not load credentials or contact MQTT."""
    from . import site
    from .field import PointTable, envelope

    dest.parent.mkdir(parents=True, exist_ok=True, mode=0o700)
    with tempfile.TemporaryDirectory(dir=dest.parent) as root, os.fdopen(
            os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as src:
        source = os.fstat(src.fileno())
        wire.check(stat.S_ISREG(source.st_mode) and source.st_size > 0, "请提供已归档的接口日志文件")
        wire.check(shutil.disk_usage(root).free > source.st_size * 4 + (64 << 20), "分析机临时空间不足")
        state = Path(root)
        (state / "mqtt").mkdir(mode=0o700)
        first = src.readline(512 << 10)
        header = site.decode(first)
        profile = header["data"]
        wire.check(first.endswith(b"\n") and header["event"] == "profile"
                   and profile["service"] == "acquire" and profile["model"] is None,
                   "仅允许重新整理独立采集的接口日志")
        episode = profile["session"]
        wire.check(isinstance(episode, str) and re.fullmatch(r"[0-9a-f]{32}", episode)
                   and profile.get("transport", "mqtt") in ("mqtt", "http")
                   and profile.get("origin", "live") in ("live", "replay")
                   and profile.get("environment") in ("field", "bench")
                   and isinstance(profile.get("id"), str) and re.fullmatch(r"[0-9a-f]{64}", profile["id"])
                   and site.keys(profile["broker"], ("host", "port", "tls")), "采集会话无效")
        plant = PointTable(site.validate_channels(profile))
        with (state / "mqtt" / (episode + ".jsonl")).open("xb") as dst:
            dst.write(first)
            ended = False
            while line := src.readline(512 << 10):
                wire.check(not ended and line.endswith(b"\n"), "日志未完整写入或包含多个会话")
                row = site.decode(line)
                event = row["event"]
                wire.check(event in ("observation", "event", "invalid", "control", "offline")
                           and type(row["at_ms"]) is int, "独立采集记录类型不匹配")
                if event == "observation":
                    envelope(row["data"], episode)
                    plant.sample(row["data"], row["at_ms"])
                ended = event == "offline"
                dst.write(line)
        final = os.fstat(src.fileno())
        wire.check((source.st_size, source.st_mtime_ns) == (final.st_size, final.st_mtime_ns),
                   "读取期间日志发生变化，请使用固定的归档文件")
        return bundle(state, episode, dest)


def main(argv):
    parser = argparse.ArgumentParser(description="单次启动器会话的完整记录、接口日志、报告和已确认训练片段")
    inputs = parser.add_mutually_exclusive_group(required=True)
    inputs.add_argument("--state", type=Path, help="启动器工作目录")
    inputs.add_argument("--journal", type=Path, help="在分析机上重新整理独立采集的 JSONL 文件")
    parser.add_argument("--episode", help="使用 --state 时需提供完整会话 ID")
    parser.add_argument("--out", type=Path, required=True, help="新建 ZIP 路径")
    parser.add_argument("--web", action="store_true", help=argparse.SUPPRESS)
    args = parser.parse_args(argv)
    if (args.journal and (args.episode or args.web)) or (args.state and not args.episode):
        parser.error("请选择 --state 配合 --episode，或单独使用 --journal")
    if args.web and hasattr(os, "nice"):
        os.nice(10)
    os.umask(0o077)
    try:
        if args.journal:
            try:
                result = from_journal(args.journal.expanduser(), args.out.expanduser())
            except (KeyError, TypeError, IndexError, AttributeError, OverflowError) as exc:
                raise ValueError("无法解析独立采集日志，请核对来源和完整性") from exc
        else:
            result = bundle(args.state.expanduser(), args.episode, args.out.expanduser(), web=args.web)
    except BufferError:
        if not args.web:
            raise
        return 3
    json.dump(result, sys.stdout, ensure_ascii=False, indent=2)
    print()
    return 0
