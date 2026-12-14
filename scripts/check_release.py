"""在独立的本机工作台上验收发布包。只使用临时目录、回环地址和测试点位。"""
from __future__ import annotations

import argparse
from contextlib import contextmanager
import csv
import hashlib
import http.client
import importlib.util
import io
import json
import math
import os
from pathlib import Path
import re
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import time
import zipfile

HOST = "127.0.0.1"


def check(ok, message):
    if not ok:
        raise RuntimeError(message)


def wait(probe, message, seconds=10):
    deadline = time.monotonic() + seconds
    while time.monotonic() < deadline:
        if value := probe():
            return value
        time.sleep(0.03)
    raise TimeoutError(message)


def request(port, path, token, body=None, *, tls=None, revision=None, expected=200):
    conn = (http.client.HTTPSConnection(HOST, port, timeout=8, context=tls)
            if tls else http.client.HTTPConnection(HOST, port, timeout=8))
    headers = {"Authorization": f"Bearer {token}", "Content-Type": "application/json"}
    if not tls:
        headers.update({"Origin": f"http://{HOST}:{port}", "X-Scope-Action": "launcher"})
    if revision is not None:
        headers["X-Scope-Revision"] = revision
    try:
        conn.request("GET" if body is None else "POST", path,
                     None if body is None else json.dumps(body).encode(), headers)
        response = conn.getresponse()
        check(response.status == expected, f"{path} 返回 {response.status}，预期 {expected}")
        return json.loads(response.read()) if expected == 200 else None
    finally:
        conn.close()


@contextmanager
def workbench(cli, root, models):
    log = root / "console.log"
    with log.open("wb") as output:
        proc = subprocess.Popen([*cli, "launch", "--port", "0", "--allow-config",
                                 "--state", root, "--models", models, "--reserve-mib", "256"],
                                cwd=root, stdin=subprocess.DEVNULL, stdout=output, stderr=output)
        try:
            def started():
                check(proc.poll() is None, "工作台未启动，请检查依赖和可用空间")
                return re.search(rb"http://127\.0\.0\.1:(\d+)/", log.read_bytes())

            port = int(wait(started, "等待工作台启动超时", 30)[1])
            token = (root / "token").read_text().strip()
            monitor = (root / "monitor.token").read_text().strip()

            def api(name="runs", body=None, *, readonly=False, **kwargs):
                return request(port, "/api/" + name, monitor if readonly else token, body, **kwargs)

            yield api
        finally:
            if proc.poll() is None:
                proc.terminate()
                try:
                    proc.wait(timeout=15)
                except subprocess.TimeoutExpired:
                    proc.kill()
                    proc.wait()


def configure(api, transport, infer, control):
    with socket.socket() as sock:
        sock.bind((HOST, 0))
        port = sock.getsockname()[1]
    profile = dict(
        v=1, site="acceptance", unit="loopback", environment="field", prefix="check/isolated/v1",
        broker=dict(host=HOST, port=port, tls=True), managed=True, transport=transport,
        delivery="gated" if control else "observe", origin="live" if control else "replay",
        period_ms=1500, max_age_ms=1350,
        command_ttl_ms=1200, ack_timeout_ms=1450,
        cv=[dict(id="T", unit="°C", role="track", min=0, max=100, scale=10, priority=1)],
        mv=[dict(id=k, unit="%", min=0, max=100, slew=3) for k in ("A", "B")],
        pairing=[[1, 1]], gain_sign=[1, -1],
    )
    state = api()["launcher"]
    start = dict(mode="acquire")
    if infer:
        check(len(state["models"]) == 1, "未发现验收权重")
        start = dict(mode="infer", model=state["models"][0]["id"], weights="policy", device="cpu")
    body = dict(profile=profile, start=start, keep=False)
    revision = state["revision"]
    plan = api("launcher/site/plan", body, revision=revision)
    check("credential" not in plan, "预览不应包含接入凭据")
    applied = api("launcher/site/apply", body, revision=revision)
    site = applied["site"]
    check(site == plan["site"] and site["broker"] == profile["broker"] and "launchError" not in applied,
          "预览与实际接口不一致或启动失败")
    api("launcher/site/apply", body, revision=revision, expected=409)
    api("launcher/contract", readonly=True, expected=403)
    docs = api("launcher/contract")
    key = applied["credential"]
    secret = key["password"] if transport == "mqtt" else key["token"]
    check(secret not in json.dumps([docs, api(), api(readonly=True)]), "接入凭据出现在工作台响应中")

    def online():
        job = api()["launcher"]["job"]
        check(job["phase"] != "failed", "接口启动失败，请检查模型、推理依赖、OpenSSL 或 Mosquitto")
        return job["phase"] == "running" and job.get("mqtt", {}).get("online")

    wait(online, "等待接口启动超时", 90)
    return site, key, docs, ssl.create_default_context(cadata=docs["certificate"]["pem"])


@contextmanager
def https(site, key, docs, tls):
    routes = site["endpoints"]
    check(set(routes.values()) == set(docs["spec"]["paths"]), "OpenAPI 路径不匹配")
    port = site["broker"]["port"]
    request(port, routes["status"], "", tls=tls, expected=401)

    def call(name, data=None):
        return request(port, routes[name], key["token"], data, tls=tls)

    check(call("openapi.json") == docs["spec"], "发布的 OpenAPI 与下载内容不一致")
    yield call


@contextmanager
def mqtts(site, key, docs, tls):
    from paho.mqtt import client as mqtt

    topics = site["topics"]
    addresses = {x["address"] for x in docs["spec"]["channels"].values()}
    check(set(topics.values()) == addresses, "AsyncAPI 主题不匹配")
    client = mqtt.Client(mqtt.CallbackAPIVersion.VERSION2, protocol=mqtt.MQTTv5, reconnect_on_failure=False)
    client.username_pw_set(key["username"], key["password"])
    client.tls_set_context(tls)
    inbox = {}

    def connected(c, _, flags, reason, props):
        check(not reason.is_failure, "MQTT 登录失败")
        c.subscribe([(topics[t], 1) for t in ("status", "event", "decision", "command")])

    def received(c, _, msg):
        name = msg.topic.split("/")[-1]
        check(msg.qos == 1 and (name == "status" or not msg.retain), "MQTT QoS 或保留标记有误")
        check(name not in ("decision", "command") or name not in inbox, "收到重复输出")
        inbox[name] = json.loads(msg.payload)

    def call(name, data=None):
        if data is not None:
            inbox.clear()
            info = client.publish(topics[name], json.dumps(data), qos=1)
            check(info.rc == mqtt.MQTT_ERR_SUCCESS, "MQTT 发布失败")

        def poll():
            check(client.loop(timeout=0.08) == mqtt.MQTT_ERR_SUCCESS, "MQTT 连接中断")
            status = inbox.get("status")
            if not status:
                return False
            if name == "observation":
                return status["next_seq"] == data["seq"] + 1 and (not status["model"] or "decision" in inbox)
            if name == "control":
                return not status["armed"] and inbox.get("event", {}).get("code") == "remote_pause"
            return not status["pending"]

        wait(poll, "等待 MQTT 响应超时")
        return inbox["status"] if name == "status" else dict(inbox)

    client.on_connect, client.on_message = connected, received
    try:
        client.connect(HOST, site["broker"]["port"], 10)
        yield call
    finally:
        client.disconnect()

def exercise(api, call, site, infer, control):
    def now():
        return time.time_ns() // 1_000_000

    status = call("status")
    episode = status["session"]
    check(status["online"] and status["environment"] == site["environment"] and status["profile"] == site["id"]
          and bool(status["model"]) == infer and not status["armed"] and status["next_seq"] == 0,
          "启动状态有误")
    outputs = []
    for seq in range(3):
        if seq:
            time.sleep(1)
        sample = dict(v=1, session=episode, request_id=f"sample-{seq}", seq=seq, ts_ms=now(),
                      mode="auto" if control else "shadow", permit=control,
                      cv={"T": dict(value=30 + seq, unit="°C", target=35, quality="good", age_ms=0)},
                      mv={k: dict(value=v, unit="%", quality="good") for k, v in (("A", 20), ("B", 60))})
        out = call("observation", sample)
        check(out["status"]["next_seq"] == seq + 1 and ("decision" in out) == infer,
              "观测确认或模型输出与运行模式不符")
        if infer:
            decision = out["decision"]
            points = decision["setpoints"]
            check(decision["seq"] == seq and decision["session"] == episode
                  and decision["request_id"] == sample["request_id"] and set(points) == {"A", "B"},
                  "建议与输入不匹配")
            for name, point in points.items():
                expected = sample["mv"][name]["value"] + 3 * max(-1, min(1, decision["move"][name]))
                check(point["unit"] == "%" and math.isclose(point["value"], expected), "工程量换算错误")
            outputs.append(points)
        check(("command" in out) == (control and seq == 1), "意外下发或未收到预期指令")
        if site["transport"] == "http":
            retry = call("observation", sample)
            check(retry["duplicate"] and retry["status"]["next_seq"] == seq + 1 and "command" not in retry,
                  "重复观测推进了模型或重复下发")
        if control and seq == 0:
            state = api()["launcher"]
            target = dict(site=site["id"], episode=episode)
            check(state["job"]["mqtt"]["shadow"], "新会话未默认开启影子模式")
            api("launcher", dict(action="enable", revision=state["revision"], **target), expected=409)
            api("launcher", dict(action="shadow", active=False, revision=state["revision"], **target))
            state = api()["launcher"]
            link = state["job"]["mqtt"]
            check(not link["shadow"] and not link["armed"], "退出影子模式后应等待独立授权")
            api("launcher", dict(action="enable", revision=state["revision"], **target))
            wait(lambda: api()["launcher"]["job"]["mqtt"]["armed"], "联调实例未进入允许下发状态")
        if control and seq == 1:
            cmd = out["command"]
            check(cmd["kind"] == "absolute" and cmd["setpoints"] == points
                  and cmd["issued_at_ms"] <= now() < cmd["expires_at_ms"]
                  and all(cmd[k] == sample[k] for k in ("v", "seq", "session", "request_id")),
                  "指令类型、数值、标识或有效期有误")
            # This loopback peer only returns a test acknowledgement. No device I/O.
            ack = {k: cmd[k] for k in ("v", "session", "seq", "request_id", "command_id", "setpoints")}
            ack.update(ts_ms=now(), status="applied")
            check(not call("ack", ack)["status"]["pending"], "回执未确认")
            stop = dict(v=1, session=episode, ts_ms=now(), op="disarm")
            check(not call("control", stop)["status"]["armed"], "暂停未生效")
    return episode, outputs


def verify_archive(cli, root, episode, transport, secret, infer, control):
    path = root / "session.zip"
    result = subprocess.run([*cli, "bundle", "--state", root, "--episode", episode, "--out", path],
                            cwd=root, capture_output=True, timeout=120)
    check(result.returncode == 0, "会话打包失败，请检查运行依赖和可用空间")
    with zipfile.ZipFile(path) as archive:
        protected = [secret.encode(), *((root / k).read_bytes().strip() for k in ("token", "monitor.token"))]
        manifest = json.loads(archive.read("manifest.json"))
        indexed = set()
        for line in archive.read("SHA256SUMS").decode().splitlines():
            digest, name = line.split("  ", 1)
            content = archive.read(name)
            check(hashlib.sha256(content).hexdigest() == digest, "会话文件摘要不匹配")
            check(not any(k in content for k in protected), "会话中出现访问凭据")
            indexed.add(name)
        check(indexed == set(archive.namelist()) - {"SHA256SUMS"}, "会话摘要清单不完整")
        stats = manifest["protocol"]
        check(stats["state"] == "closed" and stats["observations"] == 3 and stats["transport"] == transport
              and stats["published"] == int(control) and manifest["episode"] == episode, "归档计数不一致")
        journal = archive.read(transport + ".jsonl").splitlines()
        check(json.loads(journal[0])["data"]["site"] == "acceptance", "缺少联调标记")
        for name in (["observations", "decisions"] if infer else ["observations"]):
            rows = csv.DictReader(io.StringIO(archive.read(name + ".csv").decode("utf-8-sig")))
            check([r["seq"] for r in rows] == ["0", "1", "2"], "CSV 序号错误")
        if infer:
            check(manifest["snapshot"]["calls"] == 3 and manifest["report"]["missing"] == 0 and
                  {"report.html", "recording.flight"} <= indexed and
                  stats["outcomes"].get("applied", 0) == int(control), "推理快照或执行回执不完整")
            training = manifest["training"]
            check(training["steps"] == 0 and training["counts"].get("short_segment", 0) == int(control),
                  "孤立的测试回执不应生成训练片段")


def check_station_draft(api, site):
    """Saving an operator station draft during a live session must not change its transport."""
    path = "launcher/vfsdk"
    first = api(path)
    check(first == {"revision": "new", "draft": None}, "验收目录中已有操作员站草稿")
    api(path, readonly=True, expected=403)
    draft = {k: site[k] for k in ("v", "period_ms", "cv", "mv", "pairing", "gain_sign")}
    draft.update(source="vfsdk", bindings=[dict(id="T", read="test-temp", sp="test-sp"),
                                          dict(id="A", read="test-position", write="test-set"), dict(id="B")])
    active = api()["launcher"]
    saved = api(path, draft, revision=first["revision"])
    api(path, draft, revision=first["revision"], expected=409)
    check(api(path) == saved and saved["draft"] == draft, "操作员站离线草稿回读不一致")
    after = api()["launcher"]
    check(after["site"] == active["site"] and after["job"]["episode"] == active["job"]["episode"]
          and after["job"]["mqtt"]["online"], "操作员站草稿影响了活动接口")


def run(cli, folder, models, transport, infer, control):
    root = folder / transport
    root.mkdir()
    label = "HTTPS" if transport == "http" else "MQTT TLS"
    print(f"{label} · 正在启动独立工作台", flush=True)
    with workbench(cli, root, models) as api:
        site, key, docs, tls = configure(api, transport, infer, control)
        check_station_draft(api, site)
        peer = https if transport == "http" else mqtts
        with peer(site, key, docs, tls) as call:
            episode, values = exercise(api, call, site, infer, control)
        state = api()["launcher"]
        api("launcher", dict(action="stop", revision=state["revision"]))
        wait(lambda: api()["launcher"]["job"]["phase"] == "stopped", "等待停机超时", 30)
        with socket.socket() as sock:
            sock.settimeout(1)
            check(sock.connect_ex((HOST, site["broker"]["port"])) != 0, "停机后接口仍在监听")
        verify_archive(cli, root, episode, transport, key.get("password") or key["token"], infer, control)
    print(f"{label} · 3 拍观测，{len(values)} 拍建议，{int(control)} 条联调回执，停机与会话校验通过", flush=True)
    return values


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--app", required=True, type=Path, help="已核验的 aio-scope.pyz")
    parser.add_argument("--checkpoint", type=Path, help="可信部署权重，使用 CPU 和 policy。省略时验收纯采集")
    parser.add_argument("--check-ack", action="store_true", help="允许临时联调实例向本脚本发送一条测试指令")
    parser.add_argument("--transport", choices=("both", "http", "mqtt"), default="both", help="默认依次验收两种协议")
    args = parser.parse_args()
    if args.check_ack and not args.checkpoint:
        parser.error("--check-ack 需要 --checkpoint")
    if not args.app.is_file() or not zipfile.is_zipfile(args.app):
        parser.error("--app 请指定已核验的 aio-scope.pyz")
    if args.checkpoint and not args.checkpoint.is_file():
        parser.error("--checkpoint 请指定常规文件")
    if args.checkpoint:
        missing = [name for name in ("torch", "numpy") if importlib.util.find_spec(name) is None]
        check(not missing, "当前解释器缺少 " + "、".join(missing))
    if args.transport != "http":
        check(os.geteuid() != 0, "请用普通账号验收托管 MQTT")
        check(shutil.which("mosquitto") and shutil.which("mosquitto_passwd"),
              "请安装 mosquitto 和 mosquitto_passwd，或用 --transport http 只验收 HTTPS")
    check(shutil.which("openssl"), "请安装 OpenSSL")
    os.umask(0o077)
    os.environ.pop("SSLKEYLOGFILE", None)
    app = args.app.resolve(strict=True)
    cli = [sys.executable, "-I", str(app)]
    sys.path.insert(0, str(app))  # Use the same bundled Paho release as the worker.
    with tempfile.TemporaryDirectory(prefix="scope-check-") as tmp:
        folder = Path(tmp).resolve()
        models = folder / "models"
        models.mkdir()
        if args.checkpoint:
            shutil.copyfile(args.checkpoint, models / "release.pt")
        protocols = ["http", "mqtt"] if args.transport == "both" else [args.transport]
        results = [run(cli, folder, models, t, bool(args.checkpoint), args.check_ack) for t in protocols]
        if len(results) == 2 and args.checkpoint:
            check(results[0] == results[1], "两种协议的绝对建议值不一致")
            print("同一权重的 6 个工程量建议值全部一致")


if __name__ == "__main__":
    try:
        main()
    except (RuntimeError, OSError, subprocess.TimeoutExpired, http.client.HTTPException) as exc:
        raise SystemExit(f"验收未通过 · {exc}") from None
