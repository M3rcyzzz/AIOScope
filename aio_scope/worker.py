"""One owned AIO model per process. stdin is the supervisor's start/stop lease."""
from __future__ import annotations

import hashlib
import json
import os
import select
import sys
import time
import zipfile
from pathlib import Path


class LaunchError(Exception):
    """A short actionable message, safe for the local operator."""


def publish(**fields):
    try:
        print(json.dumps(fields, ensure_ascii=True, allow_nan=False), flush=True)
    except BrokenPipeError:
        # A disconnected launcher also closes stdin. Let Flight drain before exit.
        pass


def stopping(timeout=0):
    return bool(select.select([0], [], [], max(0, timeout))[0])


def _bounds(cfg):
    limits = {"d": 1024, "n_layers": 32, "n_heads": 64, "d_pair": 256, "n_plan_iters": 32,
              "window": 4096, "max_lag": 4096}
    for key, cap in limits.items():
        value = cfg.get(key, 1)
        if type(value) is not int or not (0 if key == "n_plan_iters" else 1) <= value <= cap:
            raise LaunchError(f"不支持此模型的 {key} 配置，请核对 M2 或 M3 结构")
    for key, width in (("lags", 1), ("lag_bins", 2)):
        values = cfg.get(key)
        if values is None:
            continue
        if not 0 < len(values) <= 512:
            raise LaunchError("滞后配置超出范围")
        for val in values:
            row = (val,) if width == 1 else val
            if (len(row) != width or not all(type(x) is int and 0 < x <= 4096 for x in row)
                    or row[0] > row[-1]):
                raise LaunchError("滞后区间无效")


def _checkpoint(config):
    from aio.flight.training import check_torch_version, load_policy

    try:
        check_torch_version()
    except ValueError as exc:
        raise LaunchError(str(exc)) from None
    with os.fdopen(config["file"], "rb") as stream:
        initial = os.fstat(stream.fileno())
        digest = hashlib.sha256()
        while chunk := stream.read(1024**2):
            digest.update(chunk)
        if config.get("expected") is not None and digest.hexdigest() != config["expected"]:
            raise LaunchError("已固定的权重摘要发生变化，拒绝自动启动")
        stream.seek(0)
        if not zipfile.is_zipfile(stream):
            raise LaunchError("文件不是受支持的 M2 或 M3 权重包，请核对 checkpoint 格式")
        with zipfile.ZipFile(stream) as archive:
            entries = archive.infolist()
            if (len(entries) > 100000 or sum(x.file_size for x in entries) > 8 * 1024**3
                    or not any(x.filename.endswith("/data.pkl") for x in entries)):
                raise LaunchError("权重包内容或大小不受支持")
        stream.seek(0)
        publish(stage="weights", sha256=digest.hexdigest())
        try:
            net, demo = load_policy(stream, config["weights"], check_config=_bounds, include_demo_flag=True)
        except (KeyError, ValueError, TypeError, RuntimeError, AssertionError, IndexError) as exc:
            if str(exc) == "missing policy_ema":
                raise LaunchError("此文件没有 EMA 权重，请改用主权重") from None
            raise LaunchError("无法匹配 M2 或 M3 权重与网络结构，请核对架构、配置和权重格式") from exc
        final = os.fstat(stream.fileno())
        if (initial.st_mtime_ns, initial.st_ctime_ns) != (final.st_mtime_ns, final.st_ctime_ns):
            raise LaunchError("权重在加载期间发生变化，请刷新后重选")
    if not all(x.isfinite().all().item() for x in net.state_dict().values() if x.is_floating_point()):
        raise LaunchError("模型中存在非有限值，请更换权重")
    return net, digest.hexdigest(), demo


def _profile(config):
    from . import site

    try:
        profile = site.read_profile(Path(config["profile"]))
        identity = site.station_profile(profile)["id"]
    except ValueError as exc:
        raise LaunchError(str(exc)) from None
    if identity != config["site"]:
        raise LaunchError("现场接口配置已变化，请刷新并重新确认")
    return profile


def _station(config, profile, ctl=None, tap=None):
    from .mqtt_service import Station
    from . import managed
    try:
        if profile.get("managed"):
            managed.identity(profile, config["state"])
        if profile.get("transport") == "http":
            from .http_service import HttpStation
            station = HttpStation(config, profile, ctl, tap, publish)
            result = station.run()
        else:
            station = Station(config, profile, ctl, tap, publish)
            if profile.get("managed"):
                with managed.broker(profile, config["state"]) as (owner, connection):
                    station.owner, station.connection_info = owner, connection
                    result = station.run()
            else:
                result = station.run()
    except OSError as exc:
        raise LaunchError("接口启动或读写失败，请检查监听地址、端口、证书和存储空间") from exc
    except RuntimeError as exc:
        if str(exc) == "managed_broker_stopped":
            raise LaunchError("托管的 MQTT 服务已退出，已停止推理") from exc
        raise
    except ValueError as exc:
        raise LaunchError("接口启动失败，请核对配置、证书与本机依赖") from exc
    if station.storage_failed:
        raise LaunchError("无法完整写入接口日志，已停止服务。请检查磁盘余量、日志配额和目录权限。")
    if station.taken_over:
        raise LaunchError("同一装置由另一个 MQTT 客户端接管，已停止本次服务")
    return result


def _acquire(config):
    return _station(config, _profile(config))


def _run(config):
    import torch
    from aio.flight.client import Flight, fingerprint
    from aio.controller import AIOController
    from .field import Plant

    torch.set_num_threads(1)
    if config["device"] == "cuda" and not torch.cuda.is_available():
        raise LaunchError("此环境无法使用 CUDA，请检查显卡与 PyTorch 或选择 CPU")
    publish(stage="verify")
    net, sha256, demo = _checkpoint(config)
    if demo:
        raise LaunchError("现场运行拒绝示例模型，请使用正式发布的 M2 或 M3 权重")
    identity = fingerprint(net)
    profile = None
    if config["mode"] in ("mqtt", "http"):
        profile = _profile(config)
        if profile.get("transport", "mqtt") != config["mode"]:
            raise LaunchError("接口协议已变化")
        if profile.get("model", identity) != identity:
            raise LaunchError("当前模型指纹与站点配置不匹配，请核对权重和分支")
    publish(stage="warmup", architecture=net.architecture, fingerprint=identity, parameters=sum(p.numel() for p in net.parameters()),
            layers=net.n_layers, width=net.d, torch=str(torch.__version__))
    net.to(config["device"])
    # Warm up with an isolated controller: neither policy memory nor Flight events cross this boundary.
    started = time.monotonic()
    probe = AIOController(net, amp=False, flight=False)
    # A socket client supplies its own PublicSpec on reset. Only check one channel until then.
    warmup_profile = profile or dict(
        period_ms=1000, pairing=[[1]], gain_sign=[1],
        cv=[dict(id="CV", unit="1", role="track", min=0, max=1, scale=1, priority=1)],
        mv=[dict(id="MV", unit="1", min=0, max=1, slew=1)],
    )
    try:
        Plant(warmup_profile).warmup(probe)
    except (RuntimeError, ValueError, IndexError) as exc:
        raise LaunchError("模型预热未通过，请核对权重、点表维度和设备资源") from exc
    del probe
    publish(stage="loaded", warmupMs=round((time.monotonic() - started) * 1000, 2))
    if not config["start"]:
        publish(phase="ready")
        if os.read(0, 1) != b"S":
            return "stopped"
    if stopping():
        return "stopped"

    state = Path(config["state"])
    label = "本机推理 · " + config["name"][:80]
    if profile:
        group = config["mode"].upper() + (" 本机联调" if profile["environment"] == "bench" else " 现场")
        if profile.get("origin") == "replay":
            group = "历史回放"
        label = f"{group} · {profile['site']}/{profile['unit']} · {config['name']}"[:96]
    tap = Flight(label, str(state / "feed.sock"))
    try:
        ctl = AIOController(net, flight=tap, amp=False)
        if ctl.flight_error or tap.model != identity:
            raise LaunchError("无法绑定采集器或模型指纹不匹配")
        tap.runtime["launch"] = {
            "mode": config["mode"], "weights": config["weights"], "sha256": sha256,
            "example": False, "speed": 0,
        }
        if profile:
            tap.runtime["launch"][config["mode"]] = dict(site=profile["site"], unit=profile["unit"],
                                                  environment=profile["environment"], id=config["site"])
            return _station(config, profile, ctl, tap)
        from .inference import serve
        return serve(state / "infer.sock", ctl, tap, publish, stopping)
    finally:
        complete = tap.close(timeout=8)
        publish(stats=tap.stats(), complete=complete)


def main():
    try:
        config = json.loads(sys.stdin.buffer.readline(8192))
        phase = _acquire(config) if config["mode"] == "acquire" else _run(config)
    except LaunchError as exc:
        publish(phase="failed", error=str(exc))
    except ImportError as exc:
        publish(phase="failed", error=f"无法导入 {exc.name or '模型依赖'}，请检查启动器使用的 Python 环境")
    except Exception as exc:
        publish(phase="failed", error=f"模型进程遇到 {type(exc).__name__}，请检查权重、设备和本机服务配置")
    else:
        publish(phase=phase)


if __name__ == "__main__":
    main()
