"""Opt-in local supervisor. The HTTP process never imports torch or deserializes a model."""
from __future__ import annotations

import contextlib
import hashlib
import importlib.util
import json
import os
import secrets
import shutil
import stat
import subprocess
import sys
import tempfile
import threading
import time
import zipfile
from pathlib import Path

from . import site, managed, contract, vfsdk
from .monitor import Trends, readonly
from .operations import Operations
from .store import encode

SUFFIXES = {".pt", ".pth", ".ckpt"}
MAX_IMPORT = 2 * 1024**3
MAX_MODELS = 256
FINISHED = ("finished", "failed", "stopped")


class Conflict(Exception):
    """The browser is no longer looking at the same process."""


def _valid_name(name):
    return (isinstance(name, str) and name.isprintable() and len(name.encode()) <= 200
            and not name.startswith(".") and name.strip() == name and "/" not in name and "\\" not in name
            and Path(name).suffix.lower() in SUFFIXES)


def _identify(path, info):
    # A replaced, edited or renamed checkpoint must be reselected, even in another tab.
    identity = [str(path), info.st_dev, info.st_ino, info.st_size, info.st_mtime_ns, info.st_ctime_ns]
    return hashlib.sha256(encode(identity)).hexdigest()


class Launcher:
    def __init__(self, args):
        self.state = args.state
        self.ops = Operations(self.state)
        self.trends = Trends()
        self.infer = self.state / "infer.sock"
        self.library = self.state / "models"
        self.library.mkdir(mode=0o700, exist_ok=True)
        if self.library.is_symlink() or not self.library.is_dir():
            raise ValueError("模型目录需要是真实目录")
        self.directory = args.models
        self.allow_import = args.allow_import
        self.reserve = args.reserve_mib * 1024**2
        self.limit = args.max_mib * 1024**2
        self.site_path = ((args.mqtt_config.expanduser().absolute() if args.mqtt_config else None)
                          or self.state / "mqtt.json")
        self.editable = not args.mqtt_config and (self.allow_import or args.allow_config)
        self.local_profile = bool(args.mqtt_config)
        self.profile = None
        self.profile_error = ""
        self.boot = self.state / "autostart.json"
        self.boot_error = ""
        self.automatic = False
        self.mqtt_missing = not (importlib.util.find_spec("paho") and importlib.util.find_spec("paho.mqtt"))
        self.capabilities = managed.capabilities()
        self.upload = threading.Lock()
        self.lock = threading.RLock()
        self.state_changed = threading.Condition(self.lock)
        self.setting_pending = False
        self.proc = None
        self.closed = False
        self.job = {"phase": "idle"}
        self.models = {}
        self.revision = secrets.token_hex(12)
        self.requirements = [m for m in ("torch", "numpy") if importlib.util.find_spec(m) is None]
        self.scan()

    def _read_profile(self):
        self.profile_error = ""
        self.profile = None
        self.scale_overrides = []
        if self.local_profile or self.site_path.exists():
            try:
                profile, configured = site.read_settings(self.site_path)
                self.profile = self._public(profile)
                # A legacy tracking row without precision may use scale as its only tolerance.
                self.scale_overrides = [r["id"] for r in configured if r.get("scale") is not None
                                        and (r["role"] != "track" or "precision" in r)]
            except ValueError as exc:
                self.profile_error = str(exc)

    def _public(self, profile):
        return site.station_profile(profile)

    def start_mqtt(self, name, device, weights):
        """Optional boot into observation mode. Command authority is never persisted."""
        if not self.profile or not self.local_profile:
            raise ValueError(self.profile_error or "请指定 --mqtt-config")
        key = next((k for k, (_, m) in self.models.items()
                    if m["source"] == "disk" and m["name"] == name), None)
        if not key:
            raise ValueError("--mqtt-model 应为 --models 目录中模型库可见的文件名")
        try:
            self.control(dict(action="load", revision=self.revision, model=key, mode=self.profile.get("transport", "mqtt"),
                              device=device, weights=weights, speed=1, start=True, site=self.profile["id"]))
        except Conflict as exc:
            raise ValueError(str(exc)) from None

    def _store(self, path, body):
        with tempfile.TemporaryDirectory(dir=self.state, prefix=".install-") as tmp:
            src = Path(tmp) / "new"
            with os.fdopen(os.open(src, os.O_CREAT | os.O_EXCL | os.O_WRONLY, 0o600), "wb") as f:
                f.write(body)
                f.flush()
                os.fsync(f.fileno())
            os.replace(src, path)
            self._sync()

    def _sync(self):
        fd = os.open(self.state, os.O_RDONLY | os.O_DIRECTORY)
        try:
            os.fsync(fd)
        finally:
            os.close(fd)

    def _forget(self):
        if self.automatic or self.boot_error:
            self.boot.unlink(missing_ok=True)
            self._sync()
            self.automatic = False
            self.boot_error = ""
            self.ops.record("autostart_off", self.job, self.profile)

    def _remember(self):
        job = self.job
        if (not self.editable or not self.profile or self.profile["environment"] != "field"
                or self.profile.get("origin") == "replay"
                or job.get("phase") != "running" or job.get("mode") not in ("mqtt", "http", "acquire")
                or not job.get("mqtt", {}).get("online")):
            raise Conflict("请先启动在线接口，确认连接后再设置自动启动")
        if self._public(site.read_profile(self.site_path)) != self.profile:
            raise Conflict("接口配置已变化，请重新核对后再设置")
        plan = dict(site=self.profile["id"], mode=job["mode"])
        if job["mode"] != "acquire":
            plan.update(model=job["model"]["id"], sha256=job["sha256"],
                        weights=job["weights"], device=job["device"])
        self._store(self.boot, encode(plan))
        self.boot_error = ""
        self.automatic = True
        self.ops.record("autostart_on", job, self.profile)

    def restore(self):
        """Only an explicit pin may reopen a listener. An invalid pin must leave the UI usable."""
        if not self.editable or not self.boot.exists():
            return
        try:
            plan = site.decode(site._read(self.boot, 4096))
            if (not self.profile or self.profile["environment"] != "field" or self.profile.get("origin") == "replay"
                    or not isinstance(plan, dict) or plan.get("site") != self.profile["id"]):
                raise Conflict()
            with self.lock:
                if plan.get("mode") == "acquire" and site.keys(plan, ("mode", "site")):
                    self.start_acquisition(plan["site"])
                elif (site.keys(plan, ("mode", "site", "model", "sha256", "weights", "device"))
                      and plan["mode"] in ("mqtt", "http") and site.text(plan["sha256"])):
                    expected = plan.pop("sha256")
                    self._load(dict(plan, action="load", revision=self.revision, speed=1, start=True),
                               expected=expected)
                else:
                    raise Conflict()
                self.automatic = True
                self.ops.record("autostart_restored", self.job, self.profile)
        except (OSError, Conflict, ValueError, TypeError):
            self.boot_error = "未自动启动。请核对接口配置和已固定的权重文件，再手动启动并重新设置。"
            self.ops.record("autostart_failed", self.job, self.profile)

    def handoff(self):
        with self.lock:
            if not self.profile:
                raise ValueError("尚未配置模型接口")
            return contract.handoff(self.profile, managed.identity(self.profile, self.state))

    def vfsdk_draft(self, payload=None, revision=None):
        """Read or replace only the offline draft. No change to the live profile or job revision."""
        if not self.editable:
            raise Conflict("工作台未启用接口配置权限。")
        path = self.state / "vfsdk-draft.json"
        if payload is not None:
            draft = vfsdk.parse(payload)
            encoded = encode(draft)
            site.require(len(encoded) <= vfsdk.MAX_DRAFT, "VFSDK 草稿不能超过 1 MiB")
        with self.lock:
            if self.closed:
                raise Conflict("工作台正在关闭")
            try:
                raw = site._read(path, vfsdk.MAX_DRAFT)
            except FileNotFoundError:
                raw = None
            current = hashlib.sha256(raw).hexdigest() if raw is not None else "new"
            if payload is not None:
                if revision != current:
                    raise Conflict("VFSDK 草稿已更新，请重新读取后再保存")
                self._store(path, encoded)
                return {"revision": hashlib.sha256(encoded).hexdigest(), "draft": draft}
        return {"revision": current, "draft": vfsdk.parse(raw) if raw is not None else None}

    def configure(self, payload, revision, *, preview=False, guided=False):
        """Plan, then atomically install an operator-owned profile. No host paths in uploads."""
        if not self.editable:
            raise Conflict("请在推理机上修改指定的接口配置")
        data = site.decode(payload)
        if guided:
            site.require(site.keys(data, ("profile",), ("keep", "start"))
                         and type(data.get("keep", False)) is bool, "请检查接口配置请求")
        else:
            data = {"profile": data}
        profile = data["profile"]
        site.require(isinstance(profile, dict) and isinstance(profile.get("broker"), dict), "接口地址格式有误")
        keep = data.get("keep", False)
        start = data.get("start")
        with self.lock:
            if self.closed or self.revision != revision or (self.proc and not preview):
                raise Conflict("服务状态已变化或正在运行。停止后再核对接口配置")
            broker = profile["broker"]
            if keep:
                previous = site.read_profile(self.site_path)
                site.require(all(previous.get(k, default) == profile.get(k, default) for k, default in (
                             ("transport", "mqtt"), ("managed", False), ("site", ""), ("unit", ""),
                             ("prefix", site.ROOT), ("origin", "live")))
                             and broker == site.public(previous)["broker"], "更换地址或站点后请重新设置认证")
                if not profile.get("managed"):
                    broker.update({k: previous["broker"][k] for k in ("username", "password")
                                   if k in previous["broker"]})
            profile = site.validate(profile, uploaded=True)
            public = self._public(profile)
            if not self.proc:
                managed.preflight(profile)
            if start is not None:
                if start != {"mode": "acquire"}:
                    site.require(site.keys(start, ("mode", "model", "device", "weights"))
                                 and start["mode"] == "infer" and isinstance(start["model"], str)
                                 and start["model"] in self.models and start["device"] in ("cpu", "cuda")
                                 and start["weights"] in ("policy", "policy_ema"), "请选择可用模型、设备和权重分支")
                    site.require(not self.requirements, "启动推理需要 PyTorch 和 NumPy")
            if preview:
                return {"site": public, "listening": bool(self.proc)}
            credential = None
            if profile.get("managed"):
                managed.identity(profile, self.state, create=True)
                if keep:
                    profile["broker"]["verifier"] = previous["broker"]["verifier"]
                else:
                    credential = managed.issue(profile, self.state)
            profile = site.validate(profile)
            # Persist the original requirements and the newly issued verifier atomically.
            # The worker and published interface always see the resolved numeric profile.
            encoded = encode({**profile, "cv": data["profile"]["cv"]})
            site.require(len(encoded) <= site.MAX_PROFILE, "接口配置超过大小限制")
            self._forget()
            self._store(self.site_path, encoded)
            self._read_profile()
            self.ops.record("profile_saved", {}, self.profile)
            self.revision = secrets.token_hex(12)
            result = {"site": public} if guided else {}
            if credential:
                result["credential"] = credential
            if start is not None:
                try:
                    if start["mode"] == "acquire":
                        self.start_acquisition(public["id"])
                    else:
                        self._load(dict(start, action="load", revision=self.revision, speed=1, start=True,
                                        mode=public.get("transport", "mqtt"), site=public["id"]))
                except (OSError, ValueError, Conflict):
                    # Return the one-time credential even if spawning the worker failed.
                    result["launchError"] = "配置已保存，启动失败。请检查模型或服务依赖后重试"
            return result

    def scan(self):
        models = {}
        for root, source in ((self.library, "import"), (self.directory, "disk")):
            if root is None:
                continue
            if not root.is_dir() or root.is_symlink():
                raise ValueError("找不到模型目录，请检查 --models")
            for p in root.iterdir():
                if not _valid_name(p.name):
                    continue
                try:
                    info = p.lstat()
                except FileNotFoundError:
                    continue
                if not stat.S_ISREG(info.st_mode):
                    continue
                key = _identify(p, info)
                models[key] = (p, {"id": key, "name": p.name, "size": info.st_size,
                                  "mtime": int(info.st_mtime), "source": source})
        ordered = sorted(models.items(), key=lambda item: (-item[1][1]["mtime"], item[1][1]["name"]))
        with self.lock:
            self.more = max(0, len(ordered) - MAX_MODELS)
            self.models = dict(ordered[:MAX_MODELS])
            if not self.proc:
                self._read_profile()

    def snapshot(self, *, monitor=False):
        with self.lock:
            if monitor:
                return readonly(self.job, self.profile, False)
            return {
                "revision": self.revision, "job": self.job.copy(),
                "automatic": self.automatic, "bootError": self.boot_error,
                "lab": False, "models": [x for _, x in self.models.values()],
                "more": self.more, "importLimit": MAX_IMPORT if self.allow_import else 0,
                "directory": str(self.directory or self.library), "socket": str(self.infer),
                "scaleOverrides": self.scale_overrides,
                "site": self.profile, "siteEditable": self.editable, "siteError": self.profile_error,
                "capabilities": self.capabilities, "mqttMissing": self.mqtt_missing,
                "missing": self.requirements, **self.ops.summary(),
            }

    def trend(self, episode, cv, mv):
        with self.lock:
            if self.job.get("episode") != episode or self.job["phase"] != "running":
                return []
            return self.trends.series(episode, cv, mv)

    def health(self, receiver):
        """Operational state for the inference host. Never expose credentials, paths or measurements."""
        with self.lock:
            job = self.job
            link = job.get("mqtt", {})
            stats = job.get("stats") or {}
            receiver = receiver or {}
            now = time.time_ns() // 1_000_000
            age = max(0, now - link["lastSample"]) if link.get("lastSample") else None
            fresh = (age is not None and self.profile and age <= self.profile["period_ms"] * 1.5)
            writer = bool(receiver.get("live") and not receiver.get("blocked"))
            running = job["phase"] == "running"
            recording = (writer and not job.get("recorderError") and not stats.get("dropped")
                         and not stats.get("last_error") and not stats.get("invalid_specs")
                         and not stats.get("invalid_contexts") and not self.ops.failed)
            mode = job.get("mode")
            reason = link.get("block") or link.get("reason")
            if mode in ("mqtt", "http", "acquire"):
                recording = recording and link.get("log") and link.get("block") not in (
                    "journal_unavailable", "recorder_failed", "recorder_busy")
                ready = running and link.get("online") and fresh and recording
                if running and not link.get("online"):
                    reason = link.get("reason") or "offline"
                elif running and age is not None and not fresh:
                    reason = "stale"
                elif ready and not link.get("block"):
                    reason = None
            else:
                ready = running and job.get("configured") and recording
            if running and not writer:
                reason = "recorder_unavailable"
            if self.ops.failed:
                reason = "operations_unavailable"
            return dict(v=1, ts_ms=now, phase=job["phase"], mode=mode, session=job.get("episode"),
                        site=(self.profile or {}).get("site"), unit=(self.profile or {}).get("unit"),
                        model=job.get("fingerprint"), ready=bool(ready), writer=writer,
                        input_valid=(link.get("last") or {}).get("good"), event=link.get("reason") or None,
                        timings=link.get("timings", {}),
                        interface_online=bool(running and link.get("online")),
                        transport=(self.profile or {}).get("transport", "mqtt") if link else None,
                        mqtt_online=bool(running and link.get("online") and self.profile.get("transport") != "http"), armed=bool(running and link.get("armed")),
                        last_sample_age_ms=age, reason=reason, samples=job.get("steps", 0),
                        published=link.get("published", 0), applied=link.get("applied", 0),
                        timeouts=link.get("timeouts", 0), rejected=link.get("rejected", 0),
                        pending=bool(link.get("pending")), dropped=stats.get("dropped", 0),
                        queued=stats.get("queued", 0), available_bytes=receiver.get("free"))

    def receive(self, name, reader, size):
        """Keep uploads inert. Publish one complete regular file without overwriting an existing one."""
        if not self.allow_import or not _valid_name(name):
            raise ValueError("请选择有可信来源的 M2 或 M3 权重文件（.pt、.pth、.ckpt）")
        if not 0 < size <= MAX_IMPORT:
            raise ValueError("权重为空或超过 2 GiB，请使用服务器模型目录")
        if not self.upload.acquire(blocking=False):
            raise Conflict("正在导入另一个文件")
        try:
            if shutil.disk_usage(self.library).free < self.reserve + size:
                raise ValueError("磁盘可用空间不足，请保留采集所需空间")
            dest = self.library / name
            with tempfile.NamedTemporaryFile(dir=self.library, prefix=".import-") as tmp:
                remaining = size
                while remaining:
                    chunk = reader.read(min(remaining, 1024**2))
                    if not chunk:
                        raise ValueError("文件传输中断")
                    tmp.write(chunk)
                    remaining -= len(chunk)
                tmp.flush()
                tmp.seek(0)
                if tmp.read(4) != b"PK\x03\x04" or not zipfile.is_zipfile(tmp):
                    raise ValueError("文件不是有效的 PyTorch 权重包，请核对文件格式")
                os.fsync(tmp.fileno())
                try:
                    os.link(tmp.name, dest)
                except FileExistsError:
                    raise Conflict("已存在同名模型，请改名后导入") from None
            self.scan()
            with self.lock:
                self.ops.record("model_imported", {}, None, model=name)
            return {"id": _identify(dest, dest.lstat())}
        finally:
            self.upload.release()

    def _setting(self, body):
        target = body["action"] == "target"
        fields = ("id", "value") if target else ("active",)
        if not site.keys(body, ("action", "revision", "site", "episode") + fields):
            raise ValueError("操作参数无效")
        state = self.job.get("mqtt", {})
        if (not self.profile or body["site"] != self.profile["id"] or not body["episode"]
                or body["episode"] != self.job.get("episode") or type(state.get("shadow")) is not bool):
            raise Conflict("接口或会话已变化")
        if target:
            point, value = body["id"], body["value"]
            site.target_channel(self.profile, point, value)
            if (self.profile.get("origin") == "replay" or not state["online"] or state["armed"]
                    or state["pending"] or state.get("targetPending")
                    or not state.get("last", {}).get("cv", {}).get(point, {}).get("known")
                    or state["block"] not in ("", "shadow_on", "observe_only", "no_permit")):
                raise Conflict("暂不能调整 SP，请核对会话、下发状态和测量质量")
            if value == state.get("targets", {}).get(point):
                return {"job": self.job.copy()}
            version = secrets.token_hex(12)
            message = b"T" + encode(dict(id=point, value=value, epoch=state["epoch"], version=version))
        else:
            active = body["active"]
            if type(active) is not bool:
                raise ValueError("影子模式参数无效")
            if not active:
                if self.profile.get("delivery", "gated") != "gated" or self.profile.get("origin") == "replay":
                    raise Conflict("只读接口或历史回放已锁定影子模式")
                if not state["online"] or state["armed"] or state["pending"]:
                    raise Conflict("接口离线、下发中或有指令在途")
            if state["shadow"] == active:
                return {"job": self.job.copy()}
            if not active and not self.ops.record("shadow_off_requested", self.job, self.profile):
                raise Conflict("操作记录不可用，保留影子模式")
            message = b"H" if active else b"U" + state["epoch"].encode()
        proc = self.proc
        proc.stdin.write(message + b"\n")
        proc.stdin.flush()
        # Retire stale confirmations immediately. The worker owns the authoritative state.
        self.revision = secrets.token_hex(12)
        self.state_changed.wait_for(
            lambda: self.proc is not proc or self.job.get("mqtt", {}).get("epoch") != state["epoch"],
            timeout=3,
        )
        current = self.job.get("mqtt", {})
        confirmed = current.get("targetVersion") == version if target else current.get("shadow") is active
        if (self.proc is not proc or self.job.get("episode") != body["episode"]
                or self.job["phase"] != "running" or not confirmed or current.get("armed")):
            raise Conflict("变更未确认，请核对运行状态")
        if target:
            self.ops.record("target_follow" if value is None else "target_local", self.job, self.profile,
                            point=point, target=value)
        return {"job": self.job.copy()}

    def control(self, body):
        if not isinstance(body, dict):
            raise ValueError("请求格式错误")
        action = body.get("action")
        if action == "refresh":
            self.scan()
            return {}
        with self.lock:
            if self.closed or body.get("revision") != self.revision:
                raise Conflict("状态已变化，请核对当前模型后重试")
            phase = self.job["phase"]
            if action == "load":
                if self.proc is not None:
                    raise Conflict("请先停止当前实例")
                self._forget()
                self._load(body)
            elif action == "autostart" and self.editable:
                if not site.keys(body, ("action", "revision", "active")) or type(body["active"]) is not bool:
                    raise ValueError("请选择自动启动状态")
                if body["active"]:
                    self._remember()
                else:
                    self._forget()
            elif action == "acquire" and self.proc is None:
                if set(body) != {"action", "revision", "site"}:
                    raise ValueError("只采集模式不接受模型或控制参数")
                self._forget()
                self.start_acquisition(body["site"])
            elif action == "start" and phase == "ready" and self.proc is not None:
                self.proc.stdin.write(b"S")
                self.proc.stdin.flush()
                self.job.update(phase="starting")
                self.ops.record("start_requested", self.job, self.profile)
            elif action == "stop" and self.proc is not None and phase != "stopping":
                self._stop()
                self._forget()
            elif action in ("shadow", "target") and self.proc and phase == "running" and self.job["mode"] in ("mqtt", "http"):
                if self.setting_pending:
                    raise Conflict("正在应用上一项操作")
                self.setting_pending = True
                try:
                    return self._setting(body)
                finally:
                    self.setting_pending = False
            elif action in ("enable", "pause") and self.proc and phase == "running" and self.job["mode"] in ("mqtt", "http"):
                state = self.job.get("mqtt", {})
                if action == "enable":
                    if self.profile.get("delivery") == "observe":
                        raise Conflict("接口仅允许观察")
                    if state.get("targets") and (not state.get("targetVersion")
                                                 or body.get("targetVersion") != state["targetVersion"]):
                        raise Conflict("请重新核对本地 SP")
                    if self.setting_pending or state.get("shadow") is not False:
                        raise Conflict("影子模式已锁定下发")
                    from .flight import _heartbeat
                    ready = self.health(_heartbeat(self.state / "flight.db"))["ready"]
                    if (not state.get("online") or state.get("armed") or state.get("pending") or state.get("block")
                            or not ready or body.get("site") != self.profile["id"]
                            or body.get("episode") != self.job["episode"]):
                        raise Conflict("当前条件不允许下发，请检查会话、采集状态和执行许可")
                    message = b"A" + state["epoch"].encode() + b"\n"
                    if not self.ops.record("enable_requested", self.job, self.profile):
                        raise Conflict("操作记录无法写入，已阻止启用下发")
                else:
                    message = b"D\n"
                self.proc.stdin.write(message)
                self.proc.stdin.flush()
                if action == "pause":
                    self.ops.record("pause_requested", self.job, self.profile)
            else:
                raise Conflict("当前状态不支持此操作，请刷新")
            self.revision = secrets.token_hex(12)
            return {"job": self.job.copy()}

    def _load(self, body, *, expected=None):
        if self.requirements:
            raise ValueError("启动器当前 Python 环境缺少 " + "、".join(self.requirements))
        mqtt = body.get("mode") in ("mqtt", "http")
        required = {"action", "revision", "model", "mode", "device", "weights", "speed", "start"}
        if set(body) != (required | {"site"} if mqtt else required):
            raise ValueError("启动配置不完整")
        key = body["model"]
        if (not isinstance(key, str) or body["mode"] not in ("mqtt", "http", "service")
                or body["device"] not in ("cpu", "cuda") or body["weights"] not in ("policy", "policy_ema")
                or type(body["speed"]) is not int or body["speed"] not in (1, 20, 100)
                or type(body["start"]) is not bool):
            raise ValueError("不支持此启动配置")
        if mqtt:
            if self.mqtt_missing:
                raise ValueError("当前 Python 环境缺少 paho-mqtt，请使用带 MQTT 的部署包")
            if (not self.profile or self.profile["id"] != body["site"]
                    or body["mode"] != self.profile.get("transport", "mqtt")):
                raise Conflict("请先配置模型接口并重新核对站点")
        options = {name: body[name] for name in ("mode", "device", "weights", "speed")}
        with contextlib.ExitStack() as stack:
            if key not in self.models:
                raise Conflict("请刷新并重新选择模型")
            path, model = self.models[key]
            try:
                fd = os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK)
            except OSError:
                raise Conflict("权重已移动或无法读取，请刷新模型目录") from None
            stack.callback(os.close, fd)
            info = os.fstat(fd)
            if not stat.S_ISREG(info.st_mode) or key != _identify(path, info):
                raise Conflict("权重文件已变化，请刷新后重选")
            fds = (fd,)
            config = dict(options, file=fds[0], name=model["name"],
                          state=str(self.state), start=body["start"], expected=expected)
            if mqtt:
                config.update(profile=str(self.site_path), site=body["site"], reserve=self.reserve, limit=self.limit)
            self._spawn(config, fds, dict(options, model=model))

    def start_acquisition(self, profile_id):
        if not self.profile or self.profile["id"] != profile_id:
            raise ValueError(self.profile_error or "请先配置现场接口并确认站点")
        if self.mqtt_missing:
            raise ValueError("采集需要 Paho MQTT，请使用工厂部署包或安装 mqtt 可选依赖")
        self._spawn(dict(mode="acquire", state=str(self.state), profile=str(self.site_path),
                         site=profile_id, reserve=self.reserve, limit=self.limit), (), {"mode": "acquire"})

    def _spawn(self, config, fds, options):
        archive = getattr(__loader__, "archive", None)
        entry = ["-I", str(Path(archive).resolve()), "_worker"] if archive else ["-m", "aio_scope.worker"]
        # Always launch a fixed module in this Python environment. No shell, path or PID from the browser.
        proc = subprocess.Popen([sys.executable, *entry], stdin=subprocess.PIPE, stdout=subprocess.PIPE,
                                pass_fds=fds, start_new_session=True,
                                env={**os.environ, "OMP_NUM_THREADS": "1", "OPENBLAS_NUM_THREADS": "1"})
        self.proc = proc
        self.job = dict(options, phase="loading", pid=proc.pid, created=time.time(), steps=0)
        self.ops.record("acquire_requested" if config["mode"] == "acquire" else "load_requested",
                        self.job, self.profile)
        threading.Thread(target=self._read, args=(proc,), name="scope-policy", daemon=True).start()
        proc.stdin.write(encode(config) + b"\n")
        proc.stdin.flush()

    def _read(self, proc):
        terminal = None
        try:
            with proc.stdout:
                for raw in proc.stdout:
                    try:
                        change = json.loads(raw)
                    except (ValueError, TypeError):
                        continue
                    if not isinstance(change, dict):
                        continue
                    with self.lock:
                        if proc is not self.proc:
                            return
                        old = self.job.get("mqtt", {})
                        current = change.get("mqtt")
                        if current and current["epoch"] != old.get("epoch"):
                            self.revision = secrets.token_hex(12)
                        phase = change.pop("phase", None)
                        before = self.job["phase"]
                        if phase in FINISHED:
                            terminal = phase
                        elif phase and self.job["phase"] not in ("stopping", phase):
                            self.job["phase"] = phase
                            self.revision = secrets.token_hex(12)
                        self.job.update(change)
                        if current and self.profile:
                            self.trends.update(self.job["episode"], current, self.profile)
                        if phase in ("ready", "running") and phase != before and before != "stopping":
                            self.ops.record(phase, self.job, self.profile)
                        if current:
                            if bool(current["online"]) != bool(old.get("online")):
                                self.ops.record("connected" if current["online"] else "disconnected",
                                                self.job, self.profile, reason=current.get("reason"))
                            if (current.get("shadow") is not None and old.get("shadow") is not None
                                    and current["shadow"] != old["shadow"]):
                                self.ops.record("shadow_on" if current["shadow"] else "shadow_off",
                                                self.job, self.profile)
                            if current["epoch"] != old.get("epoch"):
                                self.state_changed.notify_all()
                            if bool(current["armed"]) != bool(old.get("armed")):
                                self.ops.record("enabled" if current["armed"] else "paused", self.job, self.profile,
                                                reason=current.get("reason"))
        finally:
            rc = proc.wait()
            with self.lock:
                if proc is self.proc:
                    proc.stdin.close()
                    self.proc = None
                    self.state_changed.notify_all()
                    if rc != 0 or not terminal:
                        terminal = "failed"
                        self.job.setdefault("error", f"推理进程异常退出（{rc}），请核对内存与模型环境")
                    self.job.update(phase=terminal, ended=time.time())
                    self.ops.record(terminal, self.job, self.profile)
                    self.revision = secrets.token_hex(12)

    def _stop(self):
        proc = self.proc
        self.job.update(phase="stopping")
        # EOF also arrives on parent death. The worker drains Flight before exiting.
        proc.stdin.close()
        self.ops.record("stop_requested", self.job, self.profile)
        threading.Thread(target=self._reap, args=(proc,), name="scope-stop", daemon=True).start()

    @staticmethod
    def _reap(proc):
        try:
            proc.wait(timeout=15)
        except subprocess.TimeoutExpired:
            proc.terminate()
            try:
                proc.wait(timeout=3)
            except subprocess.TimeoutExpired:
                proc.kill()
                proc.wait()

    def close(self):
        with self.lock:
            self.closed = True
            proc = self.proc
            if proc and self.job["phase"] != "stopping":
                self._stop()
        if proc:
            proc.wait(timeout=21)
