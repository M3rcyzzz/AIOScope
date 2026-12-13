"""Listeners owned by one Scope worker. No shell, system broker or firewall changes."""
from __future__ import annotations

from contextlib import contextmanager
import hashlib
import os
from pathlib import Path
import secrets
import shutil
import socket
import ssl
import subprocess
import sys
import tempfile
import time

from . import site


def capabilities():
    return {"mosquitto": bool(shutil.which("mosquitto") and shutil.which("mosquitto_passwd")
                              and os.geteuid() != 0),
            "openssl": bool(shutil.which("openssl"))}


def preflight(p):
    b = p["broker"]
    if not p.get("managed"):
        return
    if p["transport"] == "mqtt":
        site.require(capabilities()["mosquitto"], "请安装 mosquitto 和 mosquitto_passwd，并用非 root 账号启动 Scope")
    if b["tls"]:
        site.require(capabilities()["openssl"], "托管 TLS 需要安装 OpenSSL")
    try:
        with socket.socket(socket.AF_INET, socket.SOCK_STREAM) as s:
            s.setsockopt(socket.SOL_SOCKET, socket.SO_REUSEADDR, 1)
            s.bind((b["host"], b["port"]))
    except OSError as exc:
        raise ValueError("监听地址不属于本机或端口已占用，请更换地址或端口") from exc


def _private(path, content):
    with os.fdopen(os.open(path, os.O_WRONLY | os.O_CREAT | os.O_EXCL, 0o600), "w") as out:
        out.write(content)
        out.flush()
        os.fsync(out.fileno())


def _tool(cmd, error):
    try:
        return subprocess.run(cmd, check=True, capture_output=True, stdin=subprocess.DEVNULL, timeout=15).stdout
    except (OSError, subprocess.SubprocessError) as exc:
        raise ValueError(error) from exc


def _password(state, secret):
    # Never include a password in process arguments, stdout or broker configuration.
    with tempfile.TemporaryDirectory(prefix=".hash-", dir=state) as tmp:
        path = Path(tmp) / "input"
        _private(path, "client:" + secret + "\n")
        _tool(["mosquitto_passwd", "-H", "sha512-pbkdf2", "-U", str(path)], "无法生成 MQTT 凭据")
        row = path.read_text().rstrip()
        site.require(row.startswith("client:$7$") and secret not in row, "MQTT 密码格式不受支持")
        return row.split(":", 1)[1]


def issue(p, state):
    """Only this return value carries the original credential, once on the local admin channel."""
    secret = secrets.token_urlsafe(36)
    http = p["transport"] == "http"
    p["broker"]["verifier"] = hashlib.sha256(secret.encode()).hexdigest() if http else _password(state, secret)
    return dict(token=secret) if http else dict(username="dcs", password=secret)


def _tls_dir(p, state):
    return Path(state) / ("tls-" + p["broker"]["host"])


def identity(p, state, *, create=False):
    """Pinned, per-interface server identity. Never silently change a client's trust anchor."""
    if not p.get("managed") or not p["broker"]["tls"]:
        return None
    folder = _tls_dir(p, state)
    host = p["broker"]["host"]
    if create and not folder.exists():
        with tempfile.TemporaryDirectory(dir=state) as tmp:
            dest = Path(tmp) / "identity"
            dest.mkdir(mode=0o700)
            config = Path(tmp) / "cert.cnf"
            _private(config, f"""[req]
distinguished_name=subject
prompt=no
x509_extensions=ext
[subject]
CN={host}
[ext]
basicConstraints=critical,CA:FALSE
keyUsage=critical,digitalSignature,keyEncipherment
extendedKeyUsage=serverAuth
subjectAltName=IP:{host}
""")
            _tool(["openssl", "req", "-x509", "-newkey", "rsa:3072", "-nodes", "-sha256", "-days", "365",
                   "-config", str(config), "-keyout", str(dest / "server.key"), "-out", str(dest / "server.crt")],
                  "签发本机证书失败，请检查 OpenSSL 和状态目录")
            (dest / "server.key").chmod(0o600)
            (dest / "server.crt").chmod(0o600)
            dest.rename(folder)
    try:
        site.require(not folder.is_symlink(), "请检查证书目录")
        site._read(folder / "server.key", 65536)
        pem = site._read(folder / "server.crt", 65536).decode("ascii")
        der = ssl.PEM_cert_to_DER_cert(pem)
        dates = _tool(["openssl", "x509", "-in", str(folder / "server.crt"), "-noout", "-dates"],
                      "不能读取接口证书有效期")
        try:
            period = dict(line.split("=", 1) for line in dates.decode("ascii").splitlines())
            start = ssl.cert_time_to_seconds(period["notBefore"])
            end = ssl.cert_time_to_seconds(period["notAfter"])
        except (KeyError, ValueError, OverflowError) as exc:
            raise ValueError("不能读取接口证书有效期") from exc
        site.require(start <= time.time(), "证书尚未生效，请核对服务器时间")
        site.require(end > time.time(), "证书已失效，请在停机后更新证书")
        return dict(pem=pem, sha256=hashlib.sha256(der).hexdigest(), expires_ms=end * 1000)
    except (OSError, UnicodeError, ssl.SSLError) as exc:
        raise ValueError("无法读取接口证书，请检查权限或重新配置") from exc


def ssl_context(p, state):
    if not p["broker"]["tls"]:
        return None
    folder = _tls_dir(p, state)
    ctx = ssl.SSLContext(ssl.PROTOCOL_TLS_SERVER)
    ctx.minimum_version = ssl.TLSVersion.TLSv1_2
    ctx.load_cert_chain(folder / "server.crt", folder / "server.key", password=lambda: "")
    return ctx


# The wrapper owns the child on Linux and macOS. EOF on the worker's pipe (even
# after SIGKILL) closes the listener. Never act on a PID read from user storage.
_WATCH = """
import select, subprocess, sys
with subprocess.Popen(sys.argv[1:], stdin=subprocess.DEVNULL) as broker:
    try:
        while broker.poll() is None:
            if select.select([0], [], [], .2)[0]:
                break
    finally:
        if broker.poll() is None:
            broker.terminate()
            try:
                broker.wait(2)
            except subprocess.TimeoutExpired:
                broker.kill()
"""


@contextmanager
def broker(p, state):
    """Run an ephemeral, authenticated MQTT 5 service with exact direction-specific ACLs."""
    preflight(p)
    b = p["broker"]
    names = site.public(p)["topics"]
    secret = secrets.token_urlsafe(36)
    verifier = _password(state, secret)
    with tempfile.TemporaryDirectory(prefix=".broker-", dir=state) as tmp:
        wd = Path(tmp)
        _private(wd / "accounts", f"scope:{verifier}\ndcs:{b['verifier']}\n")
        rules = []
        for user, inbound, outbound in (("scope", "read", "write"), ("dcs", "write", "read")):
            rules.append("user " + user)
            for key, name in names.items():
                if key == "command" and p.get("delivery") == "observe":
                    continue
                rules.append(f"topic {inbound if key in site.INBOUND else outbound} {name}")
        _private(wd / "rules", "\n".join(rules) + "\n")
        config = f"""listener {b['port']} {b['host']}
allow_anonymous false
password_file accounts
acl_file rules
use_username_as_clientid true
persistence false
max_connections 8
max_packet_size {site.MAX_PAYLOAD + 1024}
max_inflight_messages 16
max_queued_messages 32
"""
        connection = {k: b[k] for k in ("host", "port", "tls")}
        connection.update(username="scope", password=secret)
        if b["tls"]:
            folder = _tls_dir(p, state)
            (wd / "server.crt").symlink_to((folder / "server.crt").resolve())
            (wd / "server.key").symlink_to((folder / "server.key").resolve())
            config += "certfile server.crt\nkeyfile server.key\ntls_version tlsv1.2\n"
            connection["ca_file"] = str(folder / "server.crt")
        _private(wd / "listener.conf", config)
        with subprocess.Popen([sys.executable, "-I", "-c", _WATCH, shutil.which("mosquitto"), "-c",
                               "listener.conf"], cwd=tmp, stdin=subprocess.PIPE, stdout=subprocess.DEVNULL,
                              stderr=subprocess.DEVNULL) as owner:
            try:
                end = time.monotonic() + 4
                while owner.poll() is None and time.monotonic() < end:
                    try:
                        with socket.create_connection((b["host"], b["port"]), timeout=.25):
                            break
                    except OSError:
                        time.sleep(.05)
                else:
                    raise ValueError("MQTT 监听失败，请检查端口、证书和 Mosquitto 安装")
                yield owner, connection
            finally:
                owner.stdin.close()
                owner.wait(timeout=5)
