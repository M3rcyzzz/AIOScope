"""Unified command line. Only the explicit launch command enables model control."""
from __future__ import annotations

import argparse
import contextlib
import json
import os
from pathlib import Path
import select
import sqlite3
import subprocess
import sys

DB = Path("/var/lib/aio-flight/flight.db")
STATE = Path.home() / ".local/state/aio-scope"
COMMANDS = {
    "collect": "只启动 Flight 采集器",
    "status": "检查采集心跳、容量及回执",
    "verify": "校验事件和摘要链",
    "export": "导出 .flight 快照",
    "sync": "增量归档",
    "pack": "按请求或会话打包原始记录、报告和校验清单",
    "report": "生成离线诊断报告",
    "dataset": "导出训练序列（需分析环境）",
    "replay": "从复位点复算决策（需分析环境和匹配权重）",
}


@contextlib.contextmanager
def local_collector(args):
    # Run the same entry point in a separate process, even when packaged as a zipapp.
    archive = getattr(__loader__, "archive", None)
    entry = ["-I", str(Path(archive).resolve())] if archive else ["-m", "aio_scope"]
    cmd = [sys.executable, *entry, "collect", "--db", str(args.db), "--socket", str(args.socket),
           "--max-mib", str(args.max_mib), "--reserve-mib", str(args.reserve_mib)]
    proc = subprocess.Popen(cmd, stdin=subprocess.DEVNULL, stdout=subprocess.PIPE, text=True,
                            env={**os.environ, "AIO_SCOPE_COLLECTOR_PARENT": str(os.getpid())})
    try:
        if not select.select([proc.stdout], [], [], 15)[0]:
            raise RuntimeError("等待采集器就绪超时")
        ready = proc.stdout.readline()
        if not ready or not json.loads(ready).get("ready"):
            raise RuntimeError("采集器未就绪，检查目录权限、空间和重复运行的服务")
        if args.command == "run":
            print(f"推理端设置 AIO_FLIGHT_SOCKET={args.socket}  AIO_FLIGHT_UID={os.getuid()}", flush=True)
        yield proc
    finally:
        if proc.poll() is None:
            proc.terminate()
        try:
            proc.wait(timeout=12)
        except subprocess.TimeoutExpired:
            proc.kill()
            proc.wait()
        proc.stdout.close()


@contextlib.contextmanager
def supervised_collector(args):
    """Require a good initial bind. Recover later writer exits independently of inference."""
    import threading
    import time
    from concurrent.futures import Future

    ready = Future()
    stop = threading.Event()

    def supervise():
        backoff = 0.5
        while not stop.is_set():
            started = time.monotonic()
            try:
                with local_collector(args) as proc:
                    if not ready.done():
                        ready.set_result(True)
                    while proc.poll() is None:
                        if stop.wait(0.25):
                            return
            except (ValueError, RuntimeError, OSError) as exc:
                if not ready.done():
                    ready.set_exception(exc)
                    return
            if time.monotonic() - started > 30:
                backoff = 0.5
            print(f"采集进程退出，{backoff:g} 秒后重试。推理进程保持运行。", file=sys.stderr, flush=True)
            stop.wait(backoff)
            backoff = min(30, backoff * 2)

    thread = threading.Thread(target=supervise, name="scope-collector", daemon=True)
    thread.start()
    try:
        ready.result(timeout=20)
        yield
    finally:
        stop.set()
        thread.join(timeout=30)


def parser():
    p = argparse.ArgumentParser(
        prog="aio-scope", description="AIO Scope · M2 / M3 现场运行、采集与复盘",
        epilog="现场工作台用 aio-scope launch，采集模式用 launch --interface-config 文件 --acquire。")
    sub = p.add_subparsers(title="命令", dest="command", required=True)
    for cmd, description in (
        ("launch", "现场工作台、HTTP / MQTT 采集和 AIO 推理服务"),
        ("run", "同账号联调，启动独立采集进程和工作台"),
        ("view", "只读跟随本机 Flight 库"),
        ("open", "只读打开 Flight 快照或 Scope JSON 片段"),
        ("watch", "轻量兼容模式，接收 Publisher 数据报"),
    ):
        s = sub.add_parser(cmd, help=description, description=description)
        s.add_argument("--port", type=int, default=8765, help="127.0.0.1 端口，0 自动选择")
        s.add_argument("--token-file", type=Path, help="私有目录下的令牌文件，缺省自动生成")
        if cmd in ("run", "view", "open"):
            s.add_argument("--episode", help="按会话 ID 或唯一前缀筛选")
            s.add_argument("--lane", type=int, default=0, help="批内样本序号，从 0 开始")
        if cmd in ("run", "launch"):
            s.add_argument("--state", type=Path, default=STATE if cmd == "run" else None,
                           help="私有工作目录，内含 flight.db、feed.sock、token")
            s.add_argument("--max-mib", type=int, default=32768)
            s.add_argument("--reserve-mib", type=int, default=2048)
            if cmd == "launch":
                s.add_argument("--allow-config", action="store_true", help="允许在本机工作台配置模型接口，不开放权重导入")
                s.add_argument("--acquire", action="store_true", help="启动时只采集工程量，无需加载权重")
                s.add_argument("--interface-config", "--mqtt-config", dest="mqtt_config", type=Path, help="本机负责管理的现场接口 JSON 文件，权限 0600")
                s.add_argument("--interface-model", "--mqtt-model", dest="mqtt_model", metavar="NAME", help="启动时加载 --models 中的指定文件并开放接口，仅观察")
                s.add_argument("--interface-device", "--mqtt-device", dest="mqtt_device", choices=("cpu", "cuda"), help="自启动模型设备，默认 cpu")
                s.add_argument("--interface-weights", "--mqtt-weights", dest="mqtt_weights", choices=("policy", "policy_ema"), help="自启动权重分支，默认 policy")
                s.add_argument("--models", type=Path, help="额外的受信任 M2 / M3 权重目录，只读扫描一级文件")
                s.add_argument("--allow-import", action="store_true", help="允许从浏览器导入可信权重和未由本机锁定的接口配置")
        elif cmd == "view":
            s.add_argument("--db", type=Path, default=DB)
        elif cmd == "open":
            s.add_argument("file", type=Path)
        elif cmd == "watch":
            s.add_argument("--socket", type=Path, default=Path("/run/aio-scope/feed.sock"))
            s.add_argument("--database", default=":memory:", help="独占轻量存储，不能指向 Flight 库")
    for name, desc in COMMANDS.items():
        sub.add_parser(name, help=desc)
    h = sub.add_parser("health", help="用本机只读令牌检查工作台、采集与推理状态")
    h.add_argument("--state", type=Path, default=STATE / "factory", help="现场运行目录")
    h.add_argument("--port", type=int, default=8765, help="工作台本机端口")
    h.add_argument("--check", action="store_true", help="接入未就绪时返回非零退出码")
    sub.add_parser("preflight", help="离线检查点表、凭据文件、权重和推理设备")
    sub.add_parser("export-model", help="从选定的 M2 / M3 训练文件导出独立的推理权重")
    sub.add_parser("bundle", help="从启动器导出整次会话与训练数据")
    return p


def main(argv=None):
    argv = list(sys.argv[1:] if argv is None else argv)
    if argv == ["_worker"]:
        from .worker import main as worker
        return worker()
    p = parser()
    try:
        if argv[:1] == ["bundle"]:
            from .bundle import main as bundle
            return bundle(argv[1:])
        if argv and argv[0] in ("preflight", "export-model"):
            from .commission import main as commission
            return commission(argv)
        if argv and argv[0] in (*COMMANDS, "serve"):
            from aio.flight.__main__ import cli
            if argv[0] == "collect":
                argv[0] = "serve"
            result = cli(argv, prog="aio-scope")
            if result is not None:
                print(json.dumps(result, ensure_ascii=False, indent=2, allow_nan=False))
                return int(result.get("ok") is False)
            return 0
        # Keep the documented v1 viewer flags working.
        if argv and argv[0].startswith("-") and argv[0] not in ("-h", "--help"):
            if "--replay" in argv:
                argv.remove("--replay")
                argv.insert(0, "open")
            else:
                argv.insert(0, "watch")
        if not argv:
            p.print_help()
            return 0
        args = p.parse_args(argv)
        if not 0 <= args.port <= 65535 or not 0 <= getattr(args, "lane", 0) < 65536:
            p.error("端口或批内序号超出范围")
        if args.command == "health":
            if not args.port:
                p.error("请指定工作台实际监听的端口")
            from .monitor import query_health
            result = query_health(args.state.expanduser(), args.port)
            print(json.dumps(result, ensure_ascii=False, indent=2))
            return int(args.check and not result["ready"])
        if args.command in ("run", "launch"):
            if args.max_mib <= 0 or args.reserve_mib < 0:
                p.error("请使用正数存储配额和非负的预留空间")
            if args.state is None:
                args.state = STATE / "factory"
            args.state = args.state.expanduser().resolve()
            args.socket = args.state / "feed.sock"
            args.db = args.state / "flight.db"
            args.token_file = args.token_file or args.state / "token"
            if args.command == "launch":
                args.lane, args.episode = 0, None
                if args.models is not None:
                    args.models = args.models.expanduser().absolute()
                if args.mqtt_model is not None and (not args.models or not args.mqtt_config):
                    p.error("--mqtt-model 需指定 --models 和 --mqtt-config")
                if args.mqtt_model is None and (args.mqtt_device or args.mqtt_weights):
                    p.error("--mqtt-device 和 --mqtt-weights 只用于 --mqtt-model 自启动")
                if args.acquire and (not args.mqtt_config or args.mqtt_model):
                    p.error("--acquire 需要 --mqtt-config，不能同时指定 --mqtt-model")
        if args.command == "open":
            if not args.file.is_file() or args.file.is_symlink():
                p.error("请使用普通的本地快照文件")
            with args.file.open("rb") as f:
                if f.read(16) == b"SQLite format 3\0":
                    args.db = args.file
                elif args.episode or args.lane:
                    p.error("JSON 仅有一个会话和一个样本")
        if args.command != "watch":
            args.token_file = args.token_file or STATE / "token"
        from .server import serve
        serve(args)
    except (ValueError, ImportError, OSError, RuntimeError, BufferError, sqlite3.Error) as exc:
        p.exit(1, f"AIO Scope 无法运行：{exc}\n")
    return 0
