"""Stage an AIO Scope user service under an unprivileged Ubuntu inference account."""
from __future__ import annotations

import argparse
import fcntl
import hashlib
import os
from pathlib import Path
import shutil
import subprocess
import sys
import tempfile

UNIT = "aio-scope-factory.service"
HEADER = "# Managed by AIO Scope install-factory.py v1\n"
SOURCE = Path(__file__).resolve().parent


def check(condition, message):
    if not condition:
        raise ValueError(message)


def write(path, body, mode=0o600):
    with tempfile.TemporaryDirectory(dir=path.parent) as tmp:
        staged = Path(tmp) / "new"
        with staged.open("xb") as f:
            f.write(body)
            f.flush()
            os.fchmod(f.fileno(), mode)
            os.fsync(f.fileno())
        os.replace(staged, path)
        fd = os.open(path.parent, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)


def quote(part):
    text = str(part)
    check(text.isprintable(), "启动参数包含控制字符")
    return '"' + text.replace("\\", "\\\\").replace('"', '\\"').replace("%", "%%").replace("$", "$$") + '"'


def managed(path):
    if not os.path.lexists(path):
        return None
    check(path.is_file() and not path.is_symlink() and path.stat().st_uid == os.geteuid(), "服务文件权限异常")
    body = path.read_bytes()
    check(body.startswith(HEADER.encode()), f"已有非 Scope 管理的服务文件 {path}")
    return body


def stage(args, root):
    py = Path(sys.executable).absolute()
    path = SOURCE / "aio-scope.pyz"
    check(path.is_file() and not path.is_symlink(), "缺少 aio-scope.pyz")
    app = path.read_bytes()
    digest = hashlib.sha256(app).hexdigest()
    check(f"{digest}  aio-scope.pyz" in (SOURCE / "SHA256SUMS").read_text().splitlines(), "应用校验失败")
    target = root / digest / "aio-scope.pyz"
    target.parent.mkdir(mode=0o700, exist_ok=True)
    check(not target.parent.is_symlink(), "版本目录不允许符号链接")
    if os.path.lexists(target):
        check(not target.is_symlink() and target.read_bytes() == app, "已安装版本与校验值不符")
    else:
        write(target, app, 0o500)
    entry = [str(py), "-I", str(target)]
    subprocess.run([*entry, "--help"], stdout=subprocess.DEVNULL, check=True)
    cmd = [*entry, "launch", "--port", args.port, "--state", args.state.expanduser().absolute(),
           "--max-mib", args.max_mib, "--reserve-mib", args.reserve_mib]
    if args.allow_import:
        cmd.append("--allow-import")
    elif args.allow_config:
        cmd.append("--allow-config")
    if args.models:
        directory = args.models.expanduser().absolute()
        check(directory.is_dir() and not directory.is_symlink(), "请指定真实的模型目录")
        cmd += ["--models", directory]
    if args.mqtt_config:
        profile = args.mqtt_config.expanduser().absolute()
        cmd += ["--mqtt-config", profile]
        verify = [*entry, "preflight", "--interface-config", profile, "--state", args.state.expanduser().absolute()]
        if args.mqtt_model:
            name = args.mqtt_model
            check(bool(args.models) and name == Path(name).name and not name.startswith(".")
                  and Path(name).suffix.lower() in (".pt", ".ckpt", ".pth"), "请指定 --models 中的权重文件名")
            verify += ["--checkpoint", directory / name, "--device", args.mqtt_device, "--weights", args.mqtt_weights]
            cmd += ["--mqtt-model", name, "--mqtt-weights", args.mqtt_weights, "--mqtt-device", args.mqtt_device]
        if args.acquire:
            cmd.append("--acquire")
        subprocess.run(verify, check=True)
    unit = HEADER + f"""[Unit]
Description=AIO Scope inference and data recording
After=network.target

[Service]
Type=exec
UMask=0077
ExecStart={" ".join(quote(item) for item in cmd)}
Restart=on-failure
RestartSec=10s
KillMode=mixed
TimeoutStopSec=45s
NoNewPrivileges=yes
LimitCORE=0

[Install]
WantedBy=default.target
"""
    return unit.encode()


def main():
    p = argparse.ArgumentParser(description="部署到当前推理账号的 systemd 用户服务，不自动启动或重启")
    p.add_argument("--state", type=Path, default=Path.home() / ".local/state/aio-scope/factory")
    p.add_argument("--models", type=Path)
    p.add_argument("--interface-config", "--mqtt-config", dest="mqtt_config", type=Path)
    p.add_argument("--allow-config", action="store_true")
    p.add_argument("--allow-import", action="store_true")
    modes = p.add_mutually_exclusive_group()
    modes.add_argument("--interface-model", "--mqtt-model", dest="mqtt_model")
    modes.add_argument("--acquire", action="store_true")
    modes.add_argument("--rollback", action="store_true")
    p.add_argument("--interface-device", "--mqtt-device", dest="mqtt_device", choices=["cpu", "cuda"], default="cpu")
    p.add_argument("--interface-weights", "--mqtt-weights", dest="mqtt_weights", choices=["policy", "policy_ema"], default="policy")
    p.add_argument("--port", type=int, default=8765)
    p.add_argument("--max-mib", type=int, default=32768)
    p.add_argument("--reserve-mib", type=int, default=2048)
    args = p.parse_args()
    check(sys.platform == "linux" and os.geteuid() != 0, "请在 Ubuntu 上以普通推理账号运行")
    check(1 <= args.port <= 65535 and args.max_mib > 0 and args.reserve_mib >= 0, "端口或存储配额有误")
    check(not (args.mqtt_model or args.acquire) or args.mqtt_config, "自动接入时请指定 --mqtt-config")
    check(shutil.which("systemctl"), "未找到 systemctl")
    os.umask(0o077)
    root = Path.home() / ".local/share/aio-scope"
    unit = Path(os.environ.get("XDG_CONFIG_HOME") or Path.home() / ".config") / "systemd/user" / UNIT
    root.mkdir(parents=True, mode=0o700, exist_ok=True)
    unit.parent.mkdir(parents=True, mode=0o700, exist_ok=True)
    previous = root / "previous.service"
    with (root / "install.lock").open("a") as lock:
        fcntl.flock(lock.fileno(), fcntl.LOCK_EX)
        old = managed(unit)
        if args.rollback:
            desired = managed(previous)
            check(old and desired, "没有可以回退的已安装版本")
        else:
            desired = stage(args, root)
        if old != desired:
            if old and not args.rollback:
                write(previous, old)
            write(unit, desired)
        print("已准备服务文件", unit)
        print("systemctl --user daemon-reload")
        print("systemctl --user restart " + UNIT if old else "systemctl --user enable --now " + UNIT)


if __name__ == "__main__":
    try:
        main()
    except (OSError, ValueError, subprocess.CalledProcessError) as error:
        sys.exit(f"安装未完成，{error}")
