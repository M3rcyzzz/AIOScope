"""Check a deployment and extract a verified M2 / M3 policy. Never connect or change a running service."""
from __future__ import annotations

import argparse
import json
import os
from pathlib import Path
import stat
import time

from aio.flight.pack import file_hash
from aio.flight.store import publication
from . import site
from .worker import LaunchError, _bounds


def _signature(path):
    st = path.lstat()
    site.require(stat.S_ISREG(st.st_mode) and st.st_size > 0, "请使用完整的本地权重文件")
    return st.st_dev, st.st_ino, st.st_size, st.st_mtime_ns, st.st_ctime_ns


def _model(path, branch):
    import torch
    from aio.flight.training import load_policy

    torch.set_num_threads(1)
    signature = _signature(path)
    try:
        net, demo = load_policy(path, branch, include_demo_flag=True, check_config=_bounds, mmap=True)
    except (ValueError, RuntimeError, KeyError, EOFError, IndexError, TypeError, LaunchError) as exc:
        if str(exc) == "missing policy_ema":
            raise ValueError("未找到 EMA 权重") from None
        raise ValueError("请检查 M2 / M3 checkpoint 格式、所选权重和 PyTorch 版本") from exc
    site.require(not demo, "现场发布拒绝带 demo 标记的模型")
    site.require(all(t.isfinite().all().item() for t in net.state_dict().values() if t.is_floating_point()),
                 "模型参数中存在非有限值")
    digest = file_hash(path)
    site.require(signature == _signature(path), "读取时文件已发生变化，请使用固定的发布快照")
    return net, digest


def export_model(args):
    from aio.flight.client import fingerprint
    import torch

    src, dest = args.checkpoint.expanduser(), args.out.expanduser()
    site.require(dest.suffix.lower() in (".pt", ".pth", ".ckpt"), "请使用 .pt、.pth 或 .ckpt 扩展名")
    net, source = _model(src, args.weights)
    identity = fingerprint(net)
    release = dict(architecture=net.architecture, source_sha256=source, source_weights=args.weights, model=identity)
    with publication(dest) as tmp:
        # Use the standard inference slot for the chosen branch. Strip optimizer, auxiliary heads and job metadata.
        torch.save({"arch": net.architecture, "policy_cfg": net.config(), "policy": net.state_dict(),
                    "meta": {"scope_release": release}}, tmp)
        del net
        restored, sha = _model(tmp, "policy")
        site.require(fingerprint(restored) == identity, "导出后模型指纹不一致")
        del restored
    return dict(ok=True, **release, weights="policy", sha256=sha, bytes=dest.stat().st_size)


def preflight(args):
    from paho.mqtt import client as mqtt
    from .field import Plant

    profile = site.read_profile(args.mqtt_config.expanduser())
    site.require(profile["environment"] == "field", "现场检查需要 field 配置")
    # Load trust anchors and credentials but never call connect/subscribe/publish.
    try:
        if profile.get("managed"):
            from . import managed
            if profile["transport"] == "http":
                import h11  # noqa: F401
            else:
                site.require(managed.capabilities()["mosquitto"], "托管 MQTT 环境不完整")
            state = args.state.expanduser() if args.state else args.mqtt_config.expanduser().parent
            managed.identity(profile, state)
            managed.ssl_context(profile, state)
        else:
            client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, protocol=mqtt.MQTTv5)
            site.credentials(client, profile["broker"])
    except (OSError, ValueError) as exc:
        raise ValueError("无法载入接口凭据或证书，请核对运行依赖、状态目录和权限") from exc
    summary = dict(ok=True, network_checked=False, transport=profile.get("transport", "mqtt"), site=profile["site"], unit=profile["unit"],
                   profile=site.public(profile)["id"], cv=len(profile["cv"]), mv=len(profile["mv"]),
                   period_ms=profile["period_ms"], model_checked=False)
    if args.checkpoint is not None:
        import torch
        from aio.flight.client import fingerprint
        from aio.controller import AIOController
        net, sha = _model(args.checkpoint.expanduser(), args.weights)
        identity = fingerprint(net)
        site.require(profile.get("model", identity) == identity, "模型指纹与站点配置不匹配")
        site.require(args.device != "cuda" or torch.cuda.is_available(), "CUDA 不可用")
        net.to(args.device)
        probe = AIOController(net, amp=False, flight=False)
        start = time.monotonic()
        Plant(profile).warmup(probe)
        summary.update(architecture=net.architecture, model_checked=True, model=identity, sha256=sha, weights=args.weights, device=args.device,
                       warmup_ms=round((time.monotonic() - start) * 1000, 3),
                       parameters=sum(p.numel() for p in net.parameters()))
    return summary


def main(argv):
    exporting = argv[0] == "export-model"
    p = argparse.ArgumentParser(prog="aio-scope " + argv[0], description="离线操作，不连接 Broker，不启动服务")
    p.add_argument("--checkpoint", type=Path, required=exporting, help="可信 M2 / M3 checkpoint 的本地路径")
    p.add_argument("--weights", choices=("policy", "policy_ema"), default="policy", help="选用权重，默认 policy")
    if exporting:
        p.add_argument("--out", type=Path, required=True, help="新的推理权重文件，不覆盖已有文件")
    else:
        p.add_argument("--state", type=Path, help="包含托管证书的工作目录，默认为配置所在目录")
        p.add_argument("--interface-config", "--mqtt-config", dest="mqtt_config", type=Path, required=True, help="权限 0600 的现场 JSON")
        p.add_argument("--device", choices=("cpu", "cuda"), default="cpu")
    args = p.parse_args(argv[1:])
    os.umask(0o077)
    result = export_model(args) if exporting else preflight(args)
    print(json.dumps(result, ensure_ascii=False, indent=2))
    return 0
