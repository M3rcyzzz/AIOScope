"""Local case file. No credentials, checkpoints, installer or executable Python."""

from __future__ import annotations

import hashlib
import json
import shutil
import tempfile
import zipfile
from pathlib import Path

from . import wire
from .report import report
from .store import publication


def file_hash(path):
    h = hashlib.sha256()
    with path.open("rb") as fd:
        for block in iter(lambda: fd.read(1 << 20), b""):
            h.update(block)
    return h.hexdigest()


def pack(db, episode, out, lane, first, last, focus=None, *, with_history=False):
    s = db.by_id[episode]
    start = first if first is not None else db.origin(episode)
    end = last if last is not None else s["expected"] - 1
    wire.check(0 <= start <= end < s["expected"], "outside the recorded step range")
    if with_history:
        wire.check(
            not db.origin(episode), "capture began after reset; omit --with-history for diagnosis only"
        )
        start = 0
    with publication(out) as tmp, tempfile.TemporaryDirectory(dir=tmp.parent) as folder:
        base = Path(folder)
        raw, page = base / "recording.flight", base / "report.html"
        # One high-water mark for late feedback, raw records and the rendered view.
        snapshot = db.export(raw, episode, start, end)
        if with_history:
            wire.check(
                snapshot["calls"] == end + 1 and not snapshot["errors"],
                "no continuous history; omit --with-history for diagnosis only",
            )
        view = report(db, episode, page, lane, first, last, focus=focus)
        del view["path"]
        meta = {
            "version": wire.VERSION,
            "episode": episode,
            "model": s["model"],
            "stream": s["stream"],
            "source": {"records": db.head, "chain": db.chain},
            "snapshot": snapshot,
            "selection": {
                "first": start,
                "last": end,
                "all_lanes": True,
                "from_reset": start == 0 and not snapshot["missing"],
                "has_end_marker": not snapshot["open"],
                "missing_in_window": end - start + 1 - snapshot["calls"],
            },
            "report": {**view, "lane": lane, "focus": focus},
        }
        manifest = base / "manifest.json"
        manifest.write_text(json.dumps(meta, ensure_ascii=False, indent=2) + "\n", encoding="utf-8")
        files = [raw, page, manifest]
        sums = base / "SHA256SUMS"
        sums.write_text("".join(f"{file_hash(p)}  {p.name}\n" for p in files), encoding="ascii")
        if shutil.disk_usage(base).free < db.reserve_for(base) + sum(p.stat().st_size for p in files) + (
            1 << 20
        ):
            raise OSError("insufficient space for archive; choose another volume")
        with zipfile.ZipFile(tmp, "x", compression=zipfile.ZIP_DEFLATED, compresslevel=3) as archive:
            for item in [*files, sums]:
                archive.write(item, item.name)
        with zipfile.ZipFile(tmp) as archive:
            wire.check(archive.testzip() is None, "archive failed CRC check")
    return {"path": str(out), "sha256": file_hash(out), **meta}
