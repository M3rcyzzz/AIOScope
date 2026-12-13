"""Build a deterministic offline AIO Scope distribution without local state or model files."""
from __future__ import annotations

import argparse
import gzip
import hashlib
import io
import tarfile
import zipfile
from pathlib import Path

ROOT = Path(__file__).resolve().parents[1]
PACKAGE = ROOT / "aio_scope"
FLIGHT = ROOT / "aio/flight"
STATIC = PACKAGE / "static"
DEPLOY = ROOT / "deploy/scope"
DEPENDENCIES = (
    ("paho_mqtt-2.2.0-py3-none-any.whl", "paho/", "3243630f7c2b05f71d1de8c6f59865eb04d3a59ae8c866e92377faed6753db4d"),
    ("h11-0.16.0-py3-none-any.whl", "h11/", "63cf8bbe7522de3bf65932fda1d9c2772064ffb3dae62d55932da54b31cb6c86"),
)


def read(path: Path) -> bytes:
    if path.is_symlink() or not path.is_file() or not path.resolve().is_relative_to(ROOT):
        raise ValueError(f"expected a regular source file: {path}")
    return path.read_bytes()


def runtime() -> dict[str, bytes]:
    """Only read verified, redistributable pure Python wheels."""
    result = {}
    for name, prefix, digest in DEPENDENCIES:
        wheel = read(DEPLOY / "vendor" / name)
        if hashlib.sha256(wheel).hexdigest() != digest:
            raise ValueError(f"{name} does not match its pinned SHA-256")
        with zipfile.ZipFile(io.BytesIO(wheel)) as z:
            for path in z.namelist():
                if (path.startswith(prefix) or ".dist-info/" in path) and not path.endswith("/"):
                    result[path] = z.read(path)
    return result


def application() -> bytes:
    paths = [*PACKAGE.glob("*.py"), *FLIGHT.glob("*.py"), FLIGHT / "report.html",
             PACKAGE / "messages.schema.json", ROOT / "LICENSE"]
    # The model worker and analysis commands are the only paths that load NumPy and PyTorch.
    paths.extend(ROOT / path for path in (
        "aio/controller.py", "aio/m3_net.py", "aio/m2_net.py", "aio/field_adapt.py", "aio/dense_apc.py", "aio/dense_v3.py",
        "hflash/protocol/obs.py",
    ))
    paths += [STATIC / name for name in ("index.html", "LICENSE.txt", "fonts.txt", "licenses.txt", "icon.svg")]
    paths += [p for p in (STATIC / "assets").iterdir()
              if not p.name.startswith(".") and p.suffix in (".woff", ".woff2", ".js", ".css")]
    files = {p.relative_to(ROOT).as_posix(): read(p) for p in paths}
    files.update(runtime())
    files["aio/__init__.py"] = b""  # Do not import a host installation on the recorder.
    packages = ["hflash", "hflash/protocol"]
    for package in packages:
        files[package + "/__init__.py"] = b""
    files["__main__.py"] = b"from aio_scope.__main__ import main\nraise SystemExit(main())\n"
    buf = io.BytesIO()
    buf.write(b"#!/usr/bin/python3 -I\n")
    with zipfile.ZipFile(buf, "w") as archive:
        for name, body in sorted(files.items()):
            info = zipfile.ZipInfo(name)
            info.create_system = 3
            archive.writestr(info, body, zipfile.ZIP_DEFLATED, compresslevel=9)
    return buf.getvalue()


def checksums(files: dict[str, bytes]) -> bytes:
    return "".join(f"{hashlib.sha256(body).hexdigest()}  {name}\n"
                   for name, body in sorted(files.items())).encode("ascii")


def kit(executable: bytes) -> bytes:
    files = {"aio-scope.pyz": executable, "LICENSE": read(ROOT / "LICENSE"),
             "publisher.py": read(PACKAGE / "publisher.py")}
    for n, data in runtime().items():
        if ".dist-info/licenses/" in n:
            dependency = "paho-mqtt" if n.startswith("paho_mqtt-") else "h11"
            files["licenses/" + dependency + "/" + n.split("/")[-1]] = data
    files["mqtt-v1.schema.json"] = read(PACKAGE / "messages.schema.json")
    files["messages.schema.json"] = files["mqtt-v1.schema.json"]
    for name in ("README.md", "mqtt.example.json", "mqtt.acl.example",
                 "install-factory.py", "aio-scope-mqtt.service.example", "aio-scope.target", "aio-scope-collect.service", "aio-scope-view.service",
                 "install.sh", "install.py", "ready.py"):
        files[name] = read(DEPLOY / name)
    files["README.md"] = files["README.md"].replace(b"](../../docs/", b"](docs/")
    for name in ("scope.zh-CN.md", "flight.zh-CN.md", "mqtt.zh-CN.md"):
        files["docs/" + name] = read(ROOT / "docs" / name)
    # These are reference sources for a normal inference release. The installer
    # never copies them into the running inference environment.
    for path in (ROOT / "aio/__init__.py", ROOT / "aio/controller.py", ROOT / "aio/m2_net.py",
                 ROOT / "aio/m3_net.py", ROOT / "aio/field_adapt.py", ROOT / "aio/dense_apc.py",
                 ROOT / "aio/dense_v3.py", ROOT / "hflash/__init__.py", ROOT / "hflash/protocol/__init__.py",
                 ROOT / "hflash/protocol/obs.py", *FLIGHT.glob("*.py"), FLIGHT / "report.html",
                 PACKAGE / "__init__.py", PACKAGE / "predict.py", PACKAGE / "site.py",
                 PACKAGE / "field.py", PACKAGE / "mqtt_service.py", PACKAGE / "http_service.py",
                 PACKAGE / "managed.py", PACKAGE / "contract.py", PACKAGE / "messages.schema.json"):
        files["integration/" + path.relative_to(ROOT).as_posix()] = read(path)
    files["SHA256SUMS"] = checksums(files)
    out = io.BytesIO()
    with gzip.GzipFile(filename="", mode="wb", fileobj=out, mtime=0) as stream:
        with tarfile.open(fileobj=stream, mode="w", format=tarfile.PAX_FORMAT) as tar:
            for name, body in sorted(files.items()):
                member = tarfile.TarInfo("aio-scope/" + name)
                member.mode = 0o755 if name in ("install.sh", "aio-scope.pyz") else 0o644
                member.size = len(body)
                tar.addfile(member, io.BytesIO(body))
    return out.getvalue()


def main():
    parser = argparse.ArgumentParser(description=__doc__)
    parser.add_argument("--out", type=Path)
    args = parser.parse_args()
    dest = args.out or ROOT / "build" / "scope"
    if not (STATIC / "index.html").is_file():
        parser.error("missing UI bundle (see docs/scope.zh-CN.md)")
    executable = application()
    bundle = kit(executable)
    if dest.name.endswith(".tar.gz"):
        dest.parent.mkdir(parents=True, exist_ok=True)
        with dest.open("xb") as archive:
            archive.write(bundle)
        print(hashlib.sha256(bundle).hexdigest(), dest)
        return
    dest.mkdir(exist_ok=True, parents=True)
    files = {"aio-scope.pyz": executable, "aio-scope-ubuntu.tar.gz": bundle}
    for name, body in files.items():
        (dest / name).write_bytes(body)
    (dest / "aio-scope.pyz").chmod(0o755)
    manifest = checksums(files)
    (dest / "SHA256SUMS").write_bytes(manifest)
    print(manifest.decode("ascii"), end="")


if __name__ == "__main__":
    main()
