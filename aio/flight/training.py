"""Offline replay and training exports from verified records."""

from __future__ import annotations

import dataclasses
import json
import math
import os
import pickle
import re
import tempfile
from collections import Counter
from pathlib import Path

import numpy as np
import torch

from . import wire
from .client import fingerprint
from .pack import file_hash


def tensor(t):
    dtype, shape, _ = t
    a = np.frombuffer(wire.binary(t), dtype="<u2" if dtype == "bf16" else dtype).copy().reshape(shape)
    x = torch.from_numpy(a)
    return x.view(torch.bfloat16) if dtype == "bf16" else x


def check_torch_version():
    version = re.match(r"(\d+)\.(\d+)", torch.__version__)
    wire.check(version and tuple(map(int, version.groups())) >= (2, 6),
               "请在当前模型环境升级 PyTorch 至已修补版本（至少 2.6）")


def load_policy(checkpoint, weights="policy", *, check_config=None, include_demo_flag=False, mmap=False):
    from aio.m2_net import AIOM2Net, _clean_state_dict_m2
    from aio.m3_net import AIOM3Net

    # Do not use load_aio_m3_policy's unrestricted pickle loader on lab inputs.
    check_torch_version()
    try:
        ck = torch.load(checkpoint, map_location="cpu", weights_only=True, mmap=mmap)
    except (pickle.UnpicklingError, EOFError) as exc:
        raise ValueError("checkpoint is not a supported weights-only archive") from exc
    wire.check(isinstance(ck, dict) and ck.get("arch") in (wire.M2, wire.M3), "not an M2 or M3 checkpoint")
    wire.check(weights in ("policy", "policy_ema") and weights in ck, f"missing {weights}")
    cfg = dict(ck["policy_cfg"])
    if check_config is not None:
        check_config(cfg)
    if cfg.get("lags") is not None:
        cfg["lags"] = tuple(cfg["lags"])
    if cfg.get("lag_bins") is not None:
        cfg["lag_bins"] = tuple(tuple(r) for r in cfg["lag_bins"])
    net = (AIOM2Net if ck["arch"] == wire.M2 else AIOM3Net)(**cfg)
    net.load_state_dict(_clean_state_dict_m2(ck[weights]), strict=True)
    demo = isinstance(ck.get("meta"), dict) and ck["meta"].get("demo") is True
    return (net.eval(), demo) if include_demo_flag else net.eval()


@torch.no_grad()
def replay(db, episode, checkpoint, atol, device="cpu", weights=None):
    """Re-run causal AIO policy from step zero. Reject partial history, not just bad final actions."""
    wire.check(math.isfinite(atol) and atol >= 0, "invalid tolerance")
    wire.check(
        device == "cpu" or (device == "cuda" and torch.cuda.is_available()), "replay device unavailable"
    )
    db.verify()
    s = db.by_id[episode]
    wire.check(s["calls"] and not s["missing"] and not s["errors"], "need an unbroken history from reset")
    runtime = next(db.steps(episode))[0]["runtime"]
    launch = runtime.get("launch")
    threads = runtime.get("threads", 1 if launch else None)
    # Different reduction orders can diverge over a stateful rollout. Older Scope
    # workers also ran with exactly one intra-op thread. Never expand local limits
    # in response to an imported snapshot. Restore the caller's setting on exit.
    prior = torch.get_num_threads()
    try:
        if device == "cpu" and threads and threads < prior:
            torch.set_num_threads(threads)
        return _compare(db, episode, checkpoint, atol, device, weights, launch, s, threads)
    finally:
        if torch.get_num_threads() != prior:
            torch.set_num_threads(prior)


def _compare(db, episode, checkpoint, atol, device, weights, launch, s, threads):
    from aio.controller import AIOController
    from hflash.protocol.obs import PublicSpec

    if weights is None:
        weights = launch["weights"] if launch else "policy"
    net = load_policy(checkpoint, weights)
    wire.check(fingerprint(net) == s["model"], "policy weights/config do not match the recording")
    net.to(device)
    ctl = None
    worst = Counter()
    first = None
    compared = 0
    for f, _, _ in db.steps(episode):
        a, rt = f["arrays"], f["runtime"]
        wire.check(rt.get("launch") == launch, "launch metadata changed within a session")
        wire.check(not rt["training"], "recording requires eval mode to replay")
        if ctl is None:
            limit = rt["max_batch"]
            if limit is None:
                b, n, _, _ = wire.dimensions(f)
                limit = (16 if n >= 40 else (32 if n >= 20 else 64)) if rt["device"].startswith("cuda") else b
            ctl = AIOController(net, amp=rt["amp"], max_batch=limit, flight=False)
            if f["spec"]:
                ctl.reset(PublicSpec(**f["spec"]))
        obs = {k: tensor(a[k]).to(device) for k in wire.OBS if k in a}
        trace = {"chunks": []}
        got = {}
        if ctl._prev_act is not None:
            got["previous"] = ctl._prev_act
        got["proposed"] = ctl._act(obs, trace)
        got.update(zip(wire.FEATURES, trace["features"]))
        wire.check(rt.get("arch", wire.M3) == net.architecture, "model architecture changed")
        for i, k in enumerate(wire.outputs(rt)):
            got[k] = torch.cat([part[i] for part in trace["chunks"]])
        for i in range(net.n_plan_iters + 1):
            got[f"plan_{i}"] = torch.cat([part[4][i] for part in trace["chunks"]])
        wire.check(set(got) == a.keys() - set(wire.OBS), "replay channels changed")
        for k, actual in got.items():
            ref = tensor(a[k])
            wire.check(ref.shape == actual.shape, f"shape changed at step {f['step']} ({k})")
            diff = (actual.float().cpu() - ref.float()).abs()
            delta = diff.max().item()
            wire.check(math.isfinite(delta), f"non-finite replay at step {f['step']} ({k})")
            worst[k] = max(worst[k], delta)
            if delta > atol and first is None:
                at = int(diff.argmax())
                first = {
                    "step": f["step"],
                    "signal": k,
                    "delta": delta,
                    "index": [int(i) for i in np.unravel_index(at, tuple(diff.shape))],
                    "recorded": ref.flatten()[at].item(),
                    "replayed": actual.flatten()[at].item(),
                }
        compared += 1
    return {
        "ok": first is None,
        "episode": episode,
        "model": s["model"],
        "weights": weights,
        "compared": compared,
        "atol": atol,
        "recorded_device": rt["device"],
        "recorded_amp": rt["amp"],
        "replay_device": device,
        "recorded_threads": threads,
        "replay_threads": torch.get_num_threads(),
        "replay_amp": ctl.amp,
        "complete": bool(s["ended"]),
        "first_mismatch": first,
        "max_abs": dict(worst),
    }


def _part(batch, batched, lane):
    """One batch lane. Preserve channel order, don't flatten unrelated units into time."""
    part = {}
    for k, x in batch.items():
        if k == "dt":
            x = x.flatten()[lane if x.numel() > 1 else 0]
        elif batched or k in wire.FEATURES:
            x = x[lane]
        part[k] = x.to(dtype=torch.float32, copy=batched and batch["cv_value"].shape[0] > 1)
    return part


def _reason(f, row, sent, applied):
    if f["runtime"]["training"]:
        return "not_eval"
    if f["context"].get("mode", "unknown") not in ("auto", "unknown"):
        return "not_auto"
    if f["context"].get("quality") in ("bad", "stale"):
        return "quality"
    for feedback in (sent, applied):
        if feedback:
            ctx = feedback["context"]
            if ctx.get("mode", "unknown") not in ("auto", "unknown"):
                return "not_auto"
            if ctx.get("quality") in ("bad", "stale"):
                return "feedback_quality"
            if issue := wire.feedback_issue(f, feedback):
                return issue
    if any(e and e["context"].get("actor", "unknown") not in ("m2", "m3", "unknown") for e in (f, sent, applied)):
        return "external_action"
    spec = f["spec"]
    if (
        spec.get("units") not in ("physical", "normalized")
        or (spec.get("ncv"), spec.get("nmv")) != wire.dimensions(f)[1:3]
    ):
        return "missing_or_wrong_spec"
    if not all(torch.isfinite(v).all() for v in row.values()):
        return "nonfinite"
    cm, mm = row["cv_mask"] > 0.5, row["mv_mask"] > 0.5
    if not cm.any() or not mm.any() or row["dt"] <= 0:
        return "mask_or_period"
    if (row["cv_known"][cm] < 0.5).any() or (row["cv_age"][cm] < 0).any():
        return "unknown_cv"
    if (
        (row["cv_band"][cm] <= 0).any()
        or (row.get("cv_tol", row["cv_band"])[cm] <= 0).any()
        or (row["mv_slew"][mm] <= 0).any()
        or (row["mv_hi"][mm] <= row["mv_lo"][mm]).any()
    ):
        return "invalid_scale"
    return None


STATIC = (
    "cv_mask",
    "cv_band",
    "cv_is_tracked",
    "cv_is_zone",
    "cv_is_dv",
    "mv_mask",
    "mv_slew",
    "mv_lo",
    "mv_hi",
    "pairing",
    "gain_sign",
    "dt",
)


def _boundary(prev, cur):
    f, x = prev
    g, y = cur
    if g["step"] != f["step"] + 1:
        return "gap"
    ctx, nxt = f["context"], g["context"]
    if (
        f["spec"] != g["spec"]
        or f["applied_actor"] != g["applied_actor"]
        or any(ctx.get(k) != nxt.get(k) for k in ("mode", "actor", "phase", "batch_id"))
    ):
        return "context"
    if any(not torch.equal(x[k], y[k]) for k in STATIC):
        return "configuration"
    dt = float(x["dt"])
    if ("sample_ns" in ctx) != ("sample_ns" in nxt):
        return "clock_source"
    if "sample_ns" in ctx:
        interval = (nxt["sample_ns"] - ctx["sample_ns"]) / 1e9
        if not 0.5 * dt <= interval <= 1.5 * dt:
            return "sample_interval"
    elif not 0 < (g["mono"] - f["mono"]) / 1e9 <= 1.5 * dt:
        return "host_interval"
    if not torch.allclose(x["mv_pos"], y["mv_prev_pos"], atol=1e-5, rtol=1e-5):
        return "mv_discontinuity"
    # Compare target-relative positions. Normalized frames use the current target
    # for both the current and the previous reading.
    if not torch.allclose(
        x["cv_value"] - x["cv_target"], y["cv_prev"] - y["cv_prev_target"], atol=1e-4, rtol=1e-5
    ):
        return "cv_discontinuity"
    return None


def _action(cur, follow, ack, source):
    _, x = cur
    if source == "applied":
        if ack is None:
            return None, "no_confirmation"
        u = ack
    else:
        if follow is None:
            return None, "no_contiguous_next_mv"
        # This is observed movement, never an acknowledgement or the proposed action.
        u = (follow[1]["mv_pos"] - x["mv_pos"]) / x["mv_slew"].clamp_min(1e-12)
    if not torch.isfinite(u).all() or (u.abs() > 1.00001).any() or (u[x["mv_mask"] < 0.5].abs() > 1e-6).any():
        return None, "invalid_action"
    return u.clamp(-1.0, 1.0), None


def _episode(samples):
    from aio.field_adapt import FieldTelemetryRecorder

    rec = FieldTelemetryRecorder(units=samples[0][0]["spec"]["units"])
    for f, row, label in samples:
        rec.record({k: row[k] for k in wire.OBS if k in row}, label)
    ep = rec.build_episode()

    # Labels can differ from proposals. The policy actually used its previous proposal, including at
    # chunk boundaries. Preserve exact service features instead of re-encoding from labels.
    def stack(k):
        return torch.stack([row[k] for _, row, _ in samples])[None]

    ep.cv_obs, ep.mv_obs, ep.pair = stack("x_cv"), stack("x_mv"), stack("x_pair")
    ep.cm, ep.mm = stack("x_cm"), stack("x_mm")
    if samples[0][0]["spec"]["units"] == "normalized":
        # Normalized frames re-center y at each *current* target. Undo shifts so a
        # setpoint change cannot masquerade as a process response in the TTT labels.
        shifts = stack("cv_target") - stack("cv_prev_target")
        ep.tgt_band = shifts.cumsum(dim=1) - shifts[:, :1]
    return ep


class _Lane:
    """One lookahead for observed movement, plus a bounded tail to avoid short final shards."""

    def __init__(self, source, counts, min_steps, max_steps):
        self.source, self.counts = source, counts
        self.lo, self.hi = min_steps, max_steps
        self.pending, self.segment = None, []

    def push(self, nxt, ack=None):
        if self.pending is not None:
            cur, previous_ack = self.pending
            cut = _boundary(cur, nxt) if nxt else "end"
            action, reason = _action(cur, None if cut else nxt, previous_ack, self.source)
            if cut and cut != "end":
                self.counts["boundary_" + cut] += 1
            if reason:
                self.counts[reason] += 1
            else:
                self.segment.append((*cur, action))
            if len(self.segment) >= self.hi + self.lo:
                yield self.segment[: self.hi]
                del self.segment[: self.hi]
            if cut or reason:
                n = len(self.segment)
                if n > self.hi:
                    k = n - self.lo if n >= 2 * self.lo else self.hi
                    yield self.segment[:k]
                    del self.segment[:k]
                if self.segment:
                    yield self.segment
                    self.segment = []
        self.pending = (nxt, ack) if nxt else None


def _simulated(f):
    launch = f["runtime"].get("launch", {})
    return (launch.get("mode") == "simulation" or launch.get(launch.get("mode"), {}).get("environment") == "bench"
            or f["context"].get("phase") in ("scope.hflash", "scope.mqtt.bench", "scope.http.bench", "scope.mqtt.replay", "scope.http.replay"))


def _slices(db, ep, first, source, counts, min_steps, max_steps):
    b, n, m, batched = wire.dimensions(first)
    launch = first["runtime"].get("launch")
    simulated = _simulated(first)
    # Decode once per call for ordinary batches. Limit retained history on large units.
    step_bytes = 4096 + 4 * (48 * n + 24 * m + 2 * n * m)
    width = max(1, (96 << 20) // ((min_steps + max_steps) * step_bytes))
    keys = wire.OBS + wire.FEATURES + ("proposed",)
    for start in range(0, b, width):
        lanes = {i: _Lane(source, counts, min_steps, max_steps) for i in range(start, min(start + width, b))}
        for f, sent, applied in db.steps(ep):
            good = f["kind"] == "decision"
            if good:
                wire.check(f["runtime"].get("launch") == launch and _simulated(f) == simulated,
                           "同一会话内的启动配置或仿真来源发生变化，请在切换前复位")
                wire.check(
                    wire.dimensions(f) == (b, n, m, batched),
                    "batch layout changed within a session; reset on layout changes",
                )
                batch = {k: tensor(f["arrays"][k]) for k in keys if k in f["arrays"]}
                confirmed = tensor(applied["arrays"]["action"]).float() if applied else None
                meta = {k: f[k] for k in ("stream", "model", "spec", "step", "context", "mono", "ts")}
                meta["applied_actor"] = applied["context"].get("actor", "unknown") if applied else "unknown"
            for lane, segment in lanes.items():
                cur, ack = None, None
                reason = "inference_error"
                if good:
                    row = _part(batch, batched, lane)
                    reason = _reason(f, row, sent, applied)
                    if not reason:
                        cur = (meta, row)
                        if confirmed is not None:
                            ack = confirmed[lane].clone() if batched else confirmed
                if reason:
                    counts[reason] += 1
                for samples in segment.push(cur, ack):
                    yield lane, samples
        for lane, segment in lanes.items():
            for samples in segment.push(None):
                yield lane, samples


def dataset(db, prefix, dest, source="applied", min_steps=17, max_steps=512):
    """Create a private, atomic directory of pickle-free FieldEpisode shards."""
    wire.check(source in ("applied", "observed") and 2 <= min_steps <= max_steps, "invalid dataset options")
    if dest.exists():
        raise FileExistsError(dest)
    proof = db.verify()
    sessions = [db.resolve(prefix)] if prefix else list(db.by_id)
    counts, shards = Counter(), []
    simulation = None
    dest.parent.mkdir(mode=0o700, parents=True, exist_ok=True)
    with tempfile.TemporaryDirectory(dir=dest.parent) as tmp:
        folder = Path(tmp) / "dataset"
        folder.mkdir(mode=0o700)
        for ep in sessions:
            first = next((f for f, _, _ in db.steps(ep) if f["kind"] == "decision"), None)
            if first is None:
                counts["inference_error"] += db.by_id[ep]["errors"]
                continue
            # Do not silently concatenate an exercise with other sources. Legacy
            # recordings do not carry a provenance tag and remain unclassified.
            sample = _simulated(first)
            wire.check(simulation is None or simulation == sample,
                       "同时包含仿真、回放或联调数据和其他来源，请使用 --episode 分别导出")
            simulation = sample
            for lane, samples in _slices(db, ep, first, source, counts, min_steps, max_steps):
                if len(samples) < min_steps:
                    counts["short_segment"] += len(samples)
                    continue
                x = _episode(samples)
                start, end = samples[0][0], samples[-1][0]
                p = folder / f"{ep}-{lane}-{start['step']}.npz"
                arrays = {field.name: getattr(x, field.name).numpy() for field in dataclasses.fields(x)}
                wire.check(all(np.isfinite(a).all() for a in arrays.values()), "nonfinite training features")
                np.savez_compressed(p, **arrays)
                shards.append(
                    {
                        "file": p.name,
                        "sha256": file_hash(p),
                        "episode": ep,
                        "lane": lane,
                        "stream": start["stream"],
                        "model": start["model"],
                        **({"launch": first["runtime"]["launch"]} if "launch" in first["runtime"] else {}),
                        "units": start["spec"]["units"],
                        "first": start["step"],
                        "last": end["step"],
                        "steps": len(samples),
                        "mode": start["context"].get("mode", "unknown"),
                        "applied_actor": start["applied_actor"],
                        "phase": start["context"].get("phase"),
                        "batch_id": start["context"].get("batch_id"),
                        "start_ns": start["context"].get("sample_ns", start["ts"]),
                        "end_ns": end["context"].get("sample_ns", end["ts"]),
                        "clock": "sample_ns" if "sample_ns" in start["context"] else "host",
                    }
                )
        summary = {
            "ok": bool(shards),
            "actions": source,
            "segments": len(shards),
            "steps": sum(s["steps"] for s in shards),
            "counts": dict(counts),
        }
        if shards:
            manifest = {"version": wire.VERSION, "source": proof, "summary": summary, "shards": shards}
            (folder / "manifest.json").write_bytes(wire.dumps(manifest))
            os.rename(folder, dest)
        return summary


def episodes(folder, *, allow_observed=False):
    """Iterate checked FieldEpisode objects without loading the entire corpus."""
    from aio.field_adapt import FieldEpisode

    root = Path(folder)
    manifest = json.loads((root / "manifest.json").read_bytes())
    wire.check(manifest["version"] == wire.VERSION, "unsupported dataset version")
    source = manifest["summary"]["actions"]
    wire.check(
        source == "applied" or (source == "observed" and allow_observed),
        "observed movements require allow_observed=True",
    )
    fields = {f.name for f in dataclasses.fields(FieldEpisode)}
    for info in manifest["shards"]:
        path = root / info["file"]
        wire.check(
            path.name == info["file"] and not path.is_symlink() and file_hash(path) == info["sha256"],
            "invalid shard or checksum",
        )
        with np.load(path, allow_pickle=False) as data:
            wire.check(set(data.files) == fields, "unexpected episode keys")
            yield FieldEpisode(**{k: torch.from_numpy(data[k]) for k in fields})
