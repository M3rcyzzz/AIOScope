"""Prepare raw, model-free engineering data. Movement labels are never execution receipts."""
from __future__ import annotations

from collections import Counter
import csv
import dataclasses
import json

from aio.flight import wire
from aio.flight.pack import file_hash
from .field import Plant, envelope
from .site import NAME, require


def provenance(profile):
    """Keep stand-alone CSV files attributable even after separation from the ZIP."""
    return dict(session=profile["session"], transport=profile.get("transport", "mqtt"),
                origin=profile.get("origin", "live"), environment=profile.get("environment", "field"),
                profile_id=profile["id"])


def observations(folder, profile, *, capture):
    """Write every accepted sample to CSV. Only model-free sessions derive movement labels."""
    cols = [(group, r["id"], k) for group, fields in (
        ("cv", ("value", "unit", "target", "quality", "age_ms")),
        ("mv", ("value", "unit", "quality")),
    ) for r in profile[group] for k in fields]
    require(all(NAME.fullmatch(name) for _, name, _ in cols), "invalid channel name")
    labels = Movement(folder, profile) if capture else None
    scope = provenance(profile)
    count = 0
    name = "http.jsonl" if profile.get("transport") == "http" else "mqtt.jsonl"
    with (folder / name).open("rb") as src, (folder / "observations.csv").open(
            "x", encoding="utf-8-sig", newline="") as dst:
        out = csv.writer(dst)
        out.writerow(["seq", "request_id", "ts_ms", "mode", "permit", *[".".join(c) for c in cols], *scope])
        for line in src:
            event = json.loads(line)
            if event["event"] != "observation":
                continue
            m = event["data"]
            envelope(m, profile["session"])
            require(m["seq"] == count and NAME.fullmatch(m["request_id"]), "invalid sample sequence")
            count += 1
            out.writerow([m["seq"], m["request_id"], m["ts_ms"], m["mode"], m["permit"],
                          *[_cell(m[group][name][k]) for group, name, k in cols], *map(_cell, scope.values())])
            if labels is not None:
                labels.push(m, event["at_ms"])
    return labels.finish() if labels else None


def _cell(value):
    # Preserve exact units in JSONL, escape potential spreadsheet formulas in a display CSV.
    if isinstance(value, str) and value.startswith(("=", "+", "-", "@", "\t", "\r", "\n")):
        return "'" + value
    return value


class Movement:
    """Use only adjacent, valid measured positions at the declared sampling interval."""
    def __init__(self, folder, profile):
        self.plant = Plant(profile)
        self.dest = folder / "observed"
        self.dest.mkdir(mode=0o700)
        self.source = provenance(profile)
        self.session = profile["session"]
        self.transport = "http" if profile.get("transport") == "http" else "mqtt"
        self.period = profile["period_ms"]
        self.previous = None
        self.samples, self.shards = [], []
        self.counts = Counter()

    def push(self, m, received):
        import numpy as np

        sample = self.plant.sample(m, m["ts_ms"])
        valid = (self.source["origin"] == "live" and self.source["environment"] == "field"
                 and sample.good and received - sample.oldest_ms <= self.plant.p["max_age_ms"]
                 and m["mode"] == "auto")
        if not valid:
            self.break_run("mode_or_quality")
            return
        if self.previous is not None:
            prev, x, obs = self.previous
            delta = (np.asarray(sample.u) - x.u) / self.plant.slew
            if not self.period * 0.5 <= m["ts_ms"] - prev["ts_ms"] <= self.period * 1.5:
                self.break_run("interval")
            elif not np.isfinite(delta).all() or np.max(np.abs(delta)) > 1.00001:
                self.break_run("movement_exceeds_slew")
            else:
                self.samples.append((prev["seq"], prev["ts_ms"], obs, np.clip(delta, -1, 1)))
                if len(self.samples) >= 529:
                    self.emit(512)
        current = self.plant.observation(sample, self.previous[1] if self.previous else None)
        self.previous = (m, sample, current)

    def break_run(self, why):
        self.counts[why] += 1
        while self.samples:
            self.emit(min(512, len(self.samples) - 17) if len(self.samples) > 512 else len(self.samples))
        self.previous = None

    def emit(self, length):
        block, self.samples = self.samples[:length], self.samples[length:]
        if len(block) < 17:
            self.counts["short_segment"] += len(block)
            return
        import numpy as np
        import torch
        from aio.field_adapt import FieldTelemetryRecorder
        recorder = FieldTelemetryRecorder(units="physical")
        for _, _, obs, step in block:
            recorder.record(obs, torch.as_tensor(step, dtype=torch.float32))
        episode = recorder.build_episode()
        arrays = {f.name: getattr(episode, f.name).numpy() for f in dataclasses.fields(episode)}
        require(all(np.isfinite(a).all() for a in arrays.values()), "nonfinite movement labels")
        path = self.dest / f"{self.session}-0-{block[0][0]}.npz"
        np.savez_compressed(path, **arrays)
        self.shards.append(dict(file=path.name, sha256=file_hash(path), episode=self.session,
                                first=block[0][0], last=block[-1][0], steps=len(block), lane=0,
                                units="physical", mode="auto", phase=f"scope.{self.transport}.acquire",
                                start_ns=block[0][1] * 1_000_000, end_ns=block[-1][1] * 1_000_000))

    def finish(self):
        self.break_run("no_contiguous_next_mv")
        summary = dict(ok=bool(self.shards), actions="observed", segments=len(self.shards),
                       steps=sum(s["steps"] for s in self.shards), counts=dict(self.counts))
        content = dict(version=wire.VERSION, source={**self.source, self.transport+"_sha256": file_hash(self.dest.parent / (self.transport+".jsonl"))},
                       summary=summary, shards=self.shards)
        (self.dest / "manifest.json").write_bytes(wire.dumps(content))
        return summary
