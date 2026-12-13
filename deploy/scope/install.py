"""Ubuntu installer. The inference process, its unit, and the journal are never edited."""
from __future__ import annotations

import fcntl
import grp
import hashlib
import json
import os
import pwd
import re
import stat
import subprocess
import sys
import tempfile
from pathlib import Path

BASE = Path("/opt/aio-scope")
CURRENT = BASE / "current"
STATE = BASE / "install.json"
CLI = Path("/usr/local/bin/aio-scope")
SYSTEM = Path("/etc/systemd/system")
CONF = Path("/etc/aio-flight")
ENV = CONF / "receiver.env"
ACCOUNT = "aio-flight"
HOME = Path("/var/lib/aio-flight")
LEGACY = "aio-flight.service"
TARGET = "aio-scope.target"
COLLECT = "aio-scope-collect.service"
VIEW = "aio-scope-view.service"
UNITS = (TARGET, COLLECT, VIEW)
FILES = (*UNITS, "aio-scope.pyz", "ready.py", "install.sh", "install.py")
SOURCE = Path(__file__).resolve().parent


def require(condition, message):
    if not condition:
        raise ValueError(message)


def systemctl(*args, check=True):
    return subprocess.run(["systemctl", *args], check=check).returncode == 0


def owned(path):
    return not path.is_symlink() and path.stat().st_uid == 0 and not path.stat().st_mode & 0o022


def sync_dir(path):
    fd = os.open(path, os.O_DIRECTORY | os.O_RDONLY)
    try:
        os.fsync(fd)
    finally:
        os.close(fd)


def write(path, body, mode=0o644):
    """Atomic replacement in a root-owned directory."""
    # A killed process must not leave anonymous files inside the managed tree.
    directory = BASE.parent if path == STATE else path.parent
    with tempfile.NamedTemporaryFile(dir=directory, delete=False) as tmp:
        try:
            tmp.write(body)
            tmp.flush()
            os.fchmod(tmp.fileno(), mode)
            os.fsync(tmp.fileno())
            os.replace(tmp.name, path)
            sync_dir(path.parent)
        finally:
            Path(tmp.name).unlink(missing_ok=True)


def identity(sender):
    """Retain the original recorder UID/GID and quotas across upgrades."""
    try:
        user = pwd.getpwnam(ACCOUNT)
    except KeyError:
        try:
            grp.getgrnam(ACCOUNT)
        except KeyError:
            pass
        else:
            raise ValueError("Existing aio-flight group has no recorder account")
        for path in (CONF, HOME, Path("/run/aio-flight"), SYSTEM / LEGACY):
            require(not os.path.lexists(path), f"Unrecognized installation at {path}")
        subprocess.run(["useradd", "--system", "--user-group", "--home-dir", str(HOME),
                        "--no-create-home", "--shell", "/usr/sbin/nologin", ACCOUNT], check=True)
        user = pwd.getpwnam(ACCOUNT)
    require(user.pw_uid not in (0, sender) and user.pw_gid != 0 and user.pw_dir == str(HOME)
            and user.pw_shell == "/usr/sbin/nologin" and user.pw_gid == grp.getgrnam(ACCOUNT).gr_gid,
            "Unexpected aio-flight identity. The inference and recorder accounts must be separate.")
    for path, mode in ((HOME, 0o700), (Path("/run/aio-flight"), 0o750), (Path("/run/aio-scope"), 0o700)):
        if os.path.lexists(path):
            info = path.lstat()
            require(stat.S_ISDIR(info.st_mode) and info.st_uid == user.pw_uid and info.st_gid == user.pw_gid
                    and stat.S_IMODE(info.st_mode) == mode,
                    f"Expected {ACCOUNT}:{ACCOUNT} and mode {mode:04o} at {path}")
    if os.path.lexists(CONF):
        require(owned(CONF) and CONF.is_dir(), f"Unsafe path {CONF}")
    else:
        CONF.mkdir(mode=0o755)
    if os.path.lexists(ENV):
        require(owned(ENV) and ENV.is_file(), f"Unsafe path {ENV}")
        config = {}
        for line in ENV.read_text().splitlines():
            line = line.strip()
            if line and not line.startswith("#"):
                key, _, value = line.partition("=")
                require(key in ("SENDER_UID", "MAX_MIB", "RESERVE_MIB") and value.isdecimal()
                        and key not in config and int(value) > 0, f"Check values in {ENV}")
                config[key] = int(value)
        require(len(config) == 3 and config["SENDER_UID"] == sender,
                f"Sender UID or quotas do not match {ENV}. No change made.")
    else:
        write(ENV, f"SENDER_UID={sender}\nMAX_MIB=32768\nRESERVE_MIB=2048\n".encode(), 0o600)
    dropin = CONF / "inference.conf"
    if os.path.lexists(dropin):
        require(owned(dropin) and dropin.is_file(), f"Unsafe path {dropin}")
    else:
        write(dropin, ("[Service]\nSupplementaryGroups=aio-flight\n"
                       "Environment=AIO_FLIGHT_SOCKET=/run/aio-flight/feed.sock\n"
                       f"Environment=AIO_FLIGHT_UID={user.pw_uid}\n").encode())


def payload(source):
    content = {name: (source / name).read_bytes() for name in FILES}
    manifest = "".join(f"{hashlib.sha256(body).hexdigest()}  {name}\n"
                       for name, body in content.items()).encode()
    return hashlib.sha256(manifest).hexdigest()[:20], content, manifest


def verify_release(name):
    require(re.fullmatch("[0-9a-f]{20}", name), "Unrecognized Scope release")
    path = BASE / name
    require(owned(path) and path.is_dir() and all(
        owned(path / f) and (path / f).is_file() for f in (*FILES, "SHA256SUMS")
    ), f"Unsafe release at {path}")
    actual, _, manifest = payload(path)
    require(actual == name and (path / "SHA256SUMS").read_bytes() == manifest,
            f"Damaged release at {path}")


def release(base):
    """Stage complete releases before switching services or publishing the root."""
    name, content, manifest = payload(SOURCE)
    path = base / name
    if os.path.lexists(path):
        verify_release(name)
        return name
    with tempfile.TemporaryDirectory(dir=BASE.parent, prefix=".aio-scope-release-") as temp:
        stage = Path(temp)
        for f, body in content.items():
            write(stage / f, body, 0o755 if f in ("aio-scope.pyz", "install.sh") else 0o644)
        write(stage / "SHA256SUMS", manifest)
        stage.chmod(0o755)
        stage.rename(path)
        sync_dir(base)
    return name


def preflight():
    if not os.path.lexists(BASE):
        for path in (CLI, *(SYSTEM / name for name in UNITS), Path("/run/aio-scope")):
            require(not os.path.lexists(path), f"Existing path {path}. Nothing replaced.")
        return None
    require(owned(BASE) and STATE.is_file() and owned(STATE),
            f"Unrecognized installation at {BASE}. Preserve and move the old installation before continuing.")
    state = json.loads(STATE.read_bytes())
    # An interrupted activation can have either generation's files, or none
    # during the first migration. Never adopt an unrelated local unit or link.
    first = "pending" in state and state["pending"] is None
    versions = {state["current"]}
    if state.get("pending"):
        versions.add(state["pending"]["current"])
    for version in versions:
        verify_release(version)
    if not first or os.path.lexists(CURRENT):
        require(str(CURRENT.readlink()) in versions, "Unexpected Scope release link")
    if not first or os.path.lexists(CLI):
        require(CLI.readlink() == CURRENT / "aio-scope.pyz", "Unexpected Scope executable link")
    for name in UNITS:
        path = SYSTEM / name
        if first and not os.path.lexists(path):
            continue
        require(owned(path) and any(path.read_bytes() == (BASE / v / name).read_bytes() for v in versions),
                f"Local change to {path}. Preserve overrides in a systemd drop-in.")
    return state


def prepare(state, legacy):
    if state:
        return {"current": release(BASE), "previous": state["current"], "legacy": legacy}
    # Never expose an empty /opt/aio-scope. A pending marker and complete
    # release must exist before disabling the original Flight service.
    with tempfile.TemporaryDirectory(dir=BASE.parent, prefix=".aio-scope-install-") as temp:
        stage = Path(temp)
        change = {"current": release(stage), "previous": None, "legacy": legacy}
        write(stage / STATE.name, json.dumps(dict(change, pending=None)).encode(), 0o600)
        stage.chmod(0o755)
        stage.rename(BASE)
        sync_dir(BASE.parent)
        return change


def activate(state, *, migrate=False):
    link = BASE / "next"
    if link.is_symlink():
        link.unlink()
    link.symlink_to(state["current"])
    link.replace(CURRENT)
    sync_dir(BASE)
    if not CLI.is_symlink():
        CLI.parent.mkdir(parents=True, exist_ok=True)
        CLI.symlink_to(CURRENT / "aio-scope.pyz")
        sync_dir(CLI.parent)
    for name in UNITS:
        write(SYSTEM / name, (CURRENT / name).read_bytes())
    systemctl("daemon-reload")
    if migrate:
        systemctl("disable", "--now", LEGACY)
    systemctl("enable", "--now", TARGET)
    require(systemctl("is-active", "--quiet", COLLECT, check=False),
            f"Collector failed. Check journalctl -u {COLLECT}")
    write(STATE, json.dumps(state).encode(), 0o600)


def stop():
    systemctl("disable", "--now", TARGET)
    # A child may have been started separately while the target was stopped.
    systemctl("stop", VIEW, COLLECT)


def remove_release(name):
    if name:
        require(re.fullmatch("[0-9a-f]{20}", name) and owned(BASE / name), "Unexpected release path")
        path = BASE / name
        for item in (*FILES, "SHA256SUMS"):
            (path / item).unlink(missing_ok=True)
        path.rmdir()


def uninstall(state, restore=False):
    # A stopped upgrade can leave a complete staged release before the pending
    # marker is written. Only remove verified releases, never unrelated files.
    releases = []
    for path in BASE.iterdir():
        if re.fullmatch("[0-9a-f]{20}", path.name):
            verify_release(path.name)
            releases.append(path.name)
    if all((SYSTEM / name).exists() for name in UNITS):
        stop()
    for name in UNITS:
        (SYSTEM / name).unlink(missing_ok=True)
    CLI.unlink(missing_ok=True)
    CURRENT.unlink(missing_ok=True)
    (BASE / "next").unlink(missing_ok=True)
    systemctl("daemon-reload")
    if restore and state["legacy"]:
        if state["legacy"]["enabled"]:
            systemctl("enable", LEGACY)
        if state["legacy"]["active"]:
            systemctl("start", LEGACY)
    for name in releases:
        remove_release(name)
    STATE.unlink()
    BASE.rmdir()
    print(f"Scope removed. Kept {HOME}, {CONF} and the {ACCOUNT} account.")


def restore(state, change):
    if not state:
        uninstall(change, restore=True)
        return
    stop()
    activate(state)
    if change["current"] != state["previous"]:
        remove_release(change["current"])


def main(arg):
    state = preflight()
    pending = state if state and "pending" in state else None
    if pending:
        state = pending.pop("pending")
    if arg in ("rollback", "uninstall"):
        require(state or pending, "No managed Scope installation")
        if arg == "uninstall":
            uninstall(pending or state)
            return
        if pending:
            restore(state, pending)
            return
        if not state["previous"]:
            uninstall(state, restore=True)
            return
        verify_release(state["previous"])
        change = dict(state, current=state["previous"], previous=state["current"])
    else:
        user = pwd.getpwnam(arg)
        require(user.pw_uid > 0 and user.pw_name != ACCOUNT, "Use a dedicated non-root inference account")
        for command in ("collect", "view"):
            subprocess.run([sys.executable, "-I", str(SOURCE / "aio-scope.pyz"), command, "--help"],
                           check=True, stdout=subprocess.DEVNULL)
        identity(user.pw_uid)
        legacy = state["legacy"] if state else None
        if not state and not pending and (SYSTEM / LEGACY).is_file():
            require(owned(SYSTEM / LEGACY) and Path("/opt/aio-flight/aio-flight.pyz").is_file(),
                    "Unrecognized legacy receiver")
            legacy = {"active": systemctl("is-active", "--quiet", LEGACY, check=False),
                      "enabled": systemctl("is-enabled", "--quiet", LEGACY, check=False)}
        if pending:
            require(payload(SOURCE)[0] == pending["current"],
                    "Incomplete activation. Re-run the same kit or use ./install.sh rollback")
            change = pending
        else:
            change = prepare(state, legacy)
        if state and change["current"] == state["current"]:
            systemctl("enable", "--now", TARGET)
            systemctl("start", COLLECT, VIEW)
            print("AIO Scope already installed")
            return
    if state:
        write(STATE, json.dumps(dict(change, pending=state)).encode(), 0o600)
    try:
        if state:
            stop()
        activate(change, migrate=not state and change["legacy"])
    except (ValueError, OSError, subprocess.CalledProcessError, KeyboardInterrupt):
        restore(state, change)
        raise
    if state and state["previous"] not in (change["current"], change["previous"]):
        remove_release(state["previous"])
    require(systemctl("is-active", "--quiet", VIEW, check=False),
            f"Recording is active. Viewer failed. Check journalctl -u {VIEW}")
    print("AIO Scope ready. Default URL http://127.0.0.1:8765/   Private token file /run/aio-scope/token")
    print(f"Inference drop-in {CONF}/inference.conf was NOT activated.")


if __name__ == "__main__":
    os.umask(0o022)
    if len(sys.argv) != 2 or os.geteuid() != 0:
        sys.exit("Usage: sudo ./install.sh INFERENCE_USER | rollback | uninstall")
    if sys.version_info < (3, 10) or not Path("/run/systemd/system").is_dir():
        sys.exit("Ubuntu with systemd and Python 3.10+ required")
    try:
        with open("/run/aio-scope-install.lock", "a") as lock:
            fcntl.flock(lock, fcntl.LOCK_EX | fcntl.LOCK_NB)
            main(sys.argv[1])
    except (OSError, ValueError, KeyError, subprocess.CalledProcessError) as exc:
        sys.exit(f"AIO Scope: {exc}")
