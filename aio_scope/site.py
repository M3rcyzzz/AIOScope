"""Field contract and operator-owned MQTT or HTTP profile. No model or network imports."""
from __future__ import annotations

import hashlib
import ipaddress
import json
import math
import os
from pathlib import Path
import re
import ssl
import stat

from aio.flight import wire

ROOT = "aio/m3/v1"
INBOUND = ("observation", "ack", "control")
OUTBOUND = ("decision", "command", "status", "event")
MAX_PAYLOAD = 256 * 1024
MAX_PROFILE = 384 * 1024
NAME = re.compile(r"[A-Za-z0-9][A-Za-z0-9_.-]{0,63}")


def topics(site, unit, prefix=ROOT):
    root = f"{prefix}/{site}/{unit}"
    return {n: f"{root}/{n}" for n in INBOUND + OUTBOUND}


def require(ok, reason):
    if not ok:
        raise ValueError(reason)


def number(x):
    return type(x) in (float, int) and abs(x) <= 1e15 and math.isfinite(x)


def target_channel(profile, point, value):
    channel = next((r for r in profile["cv"] if r["id"] == point and r["role"] == "track"), None)
    if not channel:
        raise ValueError("只能调整跟踪 CV 的设定值")
    if value is not None and not (number(value) and channel["min"] <= value <= channel["max"]):
        raise ValueError(f"SP 范围 {channel['min']} 至 {channel['max']} {channel['unit']}")
    return channel


def text(x, size=64):
    return isinstance(x, str) and 0 < len(x) <= size and x.isprintable() and x.strip() == x


def keys(value, required, optional=()):
    return isinstance(value, dict) and set(required) <= value.keys() <= set(required) | set(optional)


def _invalid_constant(_):
    raise ValueError("invalid_number")


def decode(raw):
    try:
        data = json.loads(raw.decode("utf-8"), object_pairs_hook=wire._unique, parse_constant=_invalid_constant)
        # Reject unpaired surrogates, invalid UTF-8 and non-finite exponents.
        wire.dumps(data)
        return data
    except (ValueError, TypeError, RecursionError, OverflowError) as exc:
        raise ValueError("invalid_json") from exc


def _configured_cv(row):
    """Resolve operator inputs before computing a v1 identity. Never infer fields on replay."""
    require(isinstance(row, dict) and row.get("role") in ("track", "zone", "dv"),
            "CV 角色应为 track、zone 或 dv")
    cv = row.copy()
    tracking = cv["role"] == "track"
    cv.setdefault("priority", 1 if tracking else 0)
    if tracking:
        # A v1 row already carries its precision via tol or, if omitted, scale.
        precision = cv.pop("precision", cv.get("tol", cv.get("scale")))
        require(number(precision) and precision > 0, "跟踪点需要正的单侧精度 precision")
        require("tol" not in cv or cv["tol"] == precision, "跟踪点的 precision 和 tol 应相同")
        if cv.get("scale") is None:
            cv["scale"] = precision
        elif cv["scale"] != precision:
            cv.setdefault("tol", precision)
    else:
        require(cv.pop("precision", None) is None, "只有跟踪点可填写 precision")
        if cv.get("scale") is None:
            low, high = cv.get("min"), cv.get("max")
            require(number(low) and number(high) and low < high, "通道上下限无效")
            half = (high - low) / 2
            require(half > 0, "观察范围过小，无法计算标度")
            # Match the workbench's JSON representation for newly derived integer values.
            cv["scale"] = int(half) if half.is_integer() else half
    return cv


def configured_points(p):
    """Expand editable CV settings on a copy, leaving the operator's input intact."""
    require(isinstance(p["cv"], list) and 1 <= len(p["cv"]) <= 256, "请核对通道数量")
    return {**p, "cv": [_configured_cv(row) for row in p["cv"]]}


def validate(p, *, uploaded=False):
    fields = ("v", "site", "unit", "environment", "broker", "period_ms", "max_age_ms",
              "command_ttl_ms", "ack_timeout_ms", "cv", "mv", "pairing", "gain_sign")
    require(keys(p, fields, ("model", "prefix", "delivery", "origin", "transport", "managed", "source_label")) and type(p["v"]) is int and p["v"] == 1,
            "需要完整的 v1 接口配置，请核对字段")
    for k in ("site", "unit"):
        require(text(p[k]) and NAME.fullmatch(p[k]), "站点和装置标识应使用英文、数字、点、横线或下划线")
    require(p["environment"] in ("bench", "field"), "请选择 bench 联调或 field 现场")
    if "model" in p:
        require(text(p["model"]) and re.fullmatch("[a-f0-9]{64}", p["model"]), "模型指纹格式错误")
    prefix = p.get("prefix", ROOT)
    require(text(prefix, 128) and all(NAME.fullmatch(part) for part in prefix.split("/")),
            "路径前缀请使用斜杠分隔的英文、数字、点、横线或下划线")
    require(p.get("delivery", "gated") in ("observe", "gated"), "请选择仅观察或允许手动启用控制")
    require(p.get("origin", "live") in ("live", "replay"), "无效的数据来源")
    require("source_label" not in p or (p.get("origin") == "replay" and text(p["source_label"], 120)),
            "回放来源说明最多 120 个可打印字符")
    b = p["broker"]
    transport = p.get("transport", "mqtt")
    require(transport in ("http", "mqtt") and type(p.get("managed", False)) is bool,
            "请选择 HTTP 或 MQTT")
    managed = p.get("managed", False)
    require(not managed or "transport" in p, "托管模式需要明确指定协议")
    require(transport != "http" or managed, "HTTP 监听需要由 Scope 托管")
    optional = ("username", "password") if uploaded else (
        "username", "password", "password_file", "ca_file", "cert_file", "key_file")
    if managed:
        optional = () if uploaded else ("verifier",)
    require(keys(b, ("host", "port", "tls"), optional), "地址或认证字段不符。证书和密码文件只能由推理机本地配置")
    host = b["host"]
    require(text(host, 253) and re.fullmatch(r"[A-Za-z0-9.:-]+", host)
            and type(b["port"]) is int and 1 <= b["port"] <= 65535 and type(b["tls"]) is bool,
            "请核对服务地址、端口和 TLS 设置")
    try:
        address = ipaddress.ip_address(host)
    except ValueError:
        address = None
    local = address is not None and address.is_loopback
    if managed:
        require(isinstance(address, ipaddress.IPv4Address) and not (address.is_unspecified or address.is_multicast
                or address.is_reserved), "请填写推理机绑定的具体 IPv4 地址，不能监听全部网卡")
        require(b["port"] >= 1024, "服务监听端口应在 1024 至 65535 之间")
        if not uploaded:
            pattern = r"[a-f0-9]{64}" if transport == "http" else r"\$7\$[0-9]{1,8}\$[A-Za-z0-9+/=]{10,128}\$[A-Za-z0-9+/=]{32,128}"
            require(text(b.get("verifier"), 256) and re.fullmatch(pattern, b["verifier"]),
                    "托管接口缺少有效凭据，请重新发布接口")
    else:
        require(address is not None or (":" not in host and all(
            re.fullmatch(r"[A-Za-z0-9](?:[A-Za-z0-9-]{0,61}[A-Za-z0-9])?", part)
            for part in host.split("."))), "请填写有效的 Broker 主机名或 IP")
    require(p.get("origin") != "replay" or (local and p.get("delivery") == "observe"),
            "历史回放只允许本机观察，不能下发")
    require(local or b["tls"], "非回环地址需要 TLS 和有效的服务器证书")
    require(p["environment"] != "bench" or local, "联调配置只允许回环地址")
    require(p["environment"] != "bench" or p["site"] == "bench", "联调专用站点名为 bench")
    require(p["environment"] != "field" or p["site"] != "bench", "现场与联调需使用不同的站点名")
    p = configured_points(p)
    if managed:
        return validate_channels(p)
    for name in ("password_file", "key_file", "cert_file", "ca_file"):
        if name in b:
            require(text(b[name], 1024) and Path(b[name]).is_absolute(), "证书及密码文件请使用本机绝对路径")
    require(("key_file" in b) == ("cert_file" in b)
            and (b["tls"] or not any(k in b for k in ("key_file", "cert_file", "ca_file"))),
            "请同时配置 TLS 客户端证书和私钥")
    require("password_file" not in b or "password" not in b, "请选择一种密码来源")
    auth = "password_file" in b or "password" in b
    require(("username" in b) == auth and (not auth or text(b["username"], 200))
            and ("password" not in b or text(b["password"], 1024)), "Broker 账号和密码需要配套提供")
    require(p["environment"] == "bench" or auth or "cert_file" in b, "现场连接需要账号认证或客户端证书")
    return validate_channels(p)


def validate_channels(p):
    """The same bounds apply when reopening a public acquisition on the analysis host."""
    require(all(type(p[k]) is int for k in ("period_ms", "max_age_ms", "command_ttl_ms", "ack_timeout_ms"))
            and 100 <= p["period_ms"] <= 3600000 and 1 <= p["max_age_ms"] <= p["period_ms"]
            and 1 <= p["command_ttl_ms"] <= p["period_ms"]
            and p["command_ttl_ms"] <= p["ack_timeout_ms"] <= p["period_ms"],
            "请检查采样周期、输入时效、指令有效期和回执时限，单位均为毫秒")
    return validate_points(p)


def validate_points(p):
    """Check a resolved model point table independently of the transport."""
    cv, mv = p["cv"], p["mv"]
    require(isinstance(cv, list) and isinstance(mv, list) and 1 <= len(cv) <= 256
            and 1 <= len(mv) <= 128 and len(cv) * len(mv) <= 8192, "请核对通道数量")
    names = set()
    for group, channels in (("cv", cv), ("mv", mv)):
        for row in channels:
            base = ("id", "unit", "min", "max")
            extras = ("role", "scale", "priority") if group == "cv" else ("slew",)
            optional = ("tol",) if group == "cv" else ()
            require(keys(row, base + extras, optional) and text(row["id"]) and NAME.fullmatch(row["id"])
                    and row["id"] not in names and text(row["unit"], 32),
                    "请检查通道标识、单位与字段，标识应唯一")
            names.add(row["id"])
            require(number(row["min"]) and number(row["max"]) and row["min"] < row["max"],
                    "通道上下限无效")
            if group == "cv":
                require(row["role"] in ("track", "zone", "dv") and number(row["scale"]) and row["scale"] > 0
                        and number(row["priority"]) and row["priority"] >= 0, "CV 角色、标度或优先级无效")
                if "tol" in row:
                    require(number(row["tol"]) and row["tol"] > 0, "CV 容差应为正数")
            else:
                require(number(row["slew"]) and 0 < row["slew"] <= row["max"] - row["min"],
                        "MV 每拍最大变化量应大于零且不超过量程")
    require(isinstance(p["gain_sign"], list) and len(p["gain_sign"]) == len(mv)
            and all(number(x) and x in (-1, 0, 1) for x in p["gain_sign"]), "MV 作用方向无效")
    require(isinstance(p["pairing"], list) and len(p["pairing"]) == len(cv)
            and all(isinstance(r, list) and len(r) == len(mv) and all(number(v) and v in (0, 1) for v in r)
                    for r in p["pairing"]), "配对矩阵需要按 CV 行、MV 列提供 0 或 1")
    return p


def _read(path, limit):
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as f:
        st = os.fstat(f.fileno())
        require(stat.S_ISREG(st.st_mode) and st.st_uid in (0, os.geteuid()) and not st.st_mode & 0o077
                and st.st_nlink == 1 and st.st_size <= limit, "接口配置、私钥和密码文件应由当前账号或 root 持有，权限 0600")
        data = f.read(limit + 1)
        require(len(data) <= limit, "接口配置或凭据过大")
        return data


def read_settings(path):
    """Keep entered CV settings separate from the resolved v1 data used by workers."""
    try:
        source = decode(_read(path, MAX_PROFILE))
        return validate(source), source["cv"]
    except OSError as exc:
        raise ValueError("无法读取接口配置，请检查路径和权限") from exc


def read_profile(path):
    profile, _ = read_settings(path)
    return profile


def station_profile(p):
    """Apply launcher restrictions to a validated profile again in the worker."""
    if p["environment"] == "bench":
        require(p["site"] == "bench" and p.get("managed") is True
                and p["broker"]["host"] == "127.0.0.1" and p["broker"]["tls"] is True
                and p.get("origin", "live") == "live",
                "本机联调仅支持 Scope 托管的 127.0.0.1 TLS 在线接口")
    else:
        require(p["environment"] == "field", "请选择有效的接口环境")
    return public(p)


def public(p):
    """Return a positive list. Never include user names, password hashes, certificates or local paths."""
    b = p["broker"]
    info = {k: p[k] for k in (
        "v", "site", "unit", "environment", "period_ms", "max_age_ms", "command_ttl_ms",
        "ack_timeout_ms", "cv", "mv", "pairing", "gain_sign", "model", "transport", "managed",
        "origin", "delivery", "prefix", "source_label") if k in p}
    info["broker"] = {k: b[k] for k in ("host", "port", "tls")}
    if p.get("transport") == "http":
        base = "/" + "/".join((p.get("prefix", ROOT), p["site"], p["unit"]))
        info["endpoints"] = {k: f"{base}/{k}" for k in ("status", *INBOUND, "openapi.json")}
    else:
        info["topics"] = topics(p["site"], p["unit"], p.get("prefix", ROOT))
    info["id"] = hashlib.sha256(wire.dumps(info)).hexdigest()
    return info


def credentials(client, b):
    if b["tls"]:
        ctx = ssl.create_default_context(cafile=b.get("ca_file"))
        ctx.minimum_version = ssl.TLSVersion.TLSv1_2
        if "cert_file" in b:
            _read(b["key_file"], 65536)
            ctx.load_cert_chain(b["cert_file"], b["key_file"], password=lambda: "")
        client.tls_set_context(ctx)
    if "username" in b:
        password = b.get("password")
        if "password_file" in b:
            password = _read(b["password_file"], 1024).decode().rstrip("\r\n")
        require(text(password, 1024), "无效的 MQTT 凭据")
        client.username_pw_set(b["username"], password)
