"""Inference components from AIOGym2. See LICENSE."""
from __future__ import annotations
from dataclasses import dataclass
from typing import Any, Mapping, Optional
import torch
import torch.nn.functional as F
from aio.dense_apc import _to_tensor
from aio.m2_net import encode_public_obs_m2
from hflash.protocol.obs import Obs

def public_step_cost(
    obs: Mapping[str, Any],
    act_pub: torch.Tensor,
    *,
    zone_weight: float = 10.0,
    move_weight: float = 0.04,
) -> torch.Tensor:
    """Compute unit- & offset-invariant industrial control cost strictly from public `Obs` + `act_pub`.

    Requires ZERO Oracle, ZERO simulator state, and ZERO privileged plant knowledge:
      - Tracked CVs: smooth Huber tracking error `|y - tgt| / tol` weighted by `cv_priority`.
      - Zone CVs: `zone_weight` soft linear + quadratic penalty on zone violation outside `[lo, hi]`.
      - MVs: mild `move_weight * mean(act_pub^2)` actuator smoothness penalty.
    Returns `(B,)` float32 tensor (or scalar tensor if unbatched).
    """
    ref = obs["cv_value"]
    dev = ref.device if isinstance(ref, torch.Tensor) else act_pub.device
    g = lambda k: _to_tensor(obs[k], dev, torch.float32)  # noqa: E731

    y = g("cv_value")
    tgt = g("cv_target")
    lo = g("cv_lo")
    hi = g("cv_hi")
    band = g("cv_band").clamp_min(1e-12)
    tol = (_to_tensor(obs["cv_tol"], dev, torch.float32) if "cv_tol" in obs else band).clamp_min(1e-12)
    cm = g("cv_mask")
    is_trk = g("cv_is_tracked")
    is_zon = g("cv_is_zone")
    known = (g("cv_known") > 0.5).float()
    prio = g("cv_priority").clamp_min(0.0)
    mm = g("mv_mask")
    act = act_pub.to(device=dev, dtype=torch.float32)

    unbatched = y.ndim == 1
    if unbatched:
        y, tgt, lo, hi, tol = y[None], tgt[None], lo[None], hi[None], tol[None]
        cm, is_trk, is_zon, known, prio, mm = cm[None], is_trk[None], is_zon[None], known[None], prio[None], mm[None]
        act = act[None] if act.ndim == 1 else act

    w_trk = cm * is_trk * known * prio
    w_zon = cm * is_zon * known * prio
    e_trk = ((y - tgt) / tol).clamp(-100.0, 100.0)
    c_trk = (F.smooth_l1_loss(e_trk, torch.zeros_like(e_trk), beta=0.25, reduction="none") * w_trk).sum(dim=-1)

    v_lo = F.relu(lo - y) / tol
    v_hi = F.relu(y - hi) / tol
    v_tot = (v_lo + v_hi).clamp(0.0, 100.0)
    c_zon = (float(zone_weight) * (v_tot + 0.5 * v_tot.square()) * w_zon).sum(dim=-1)

    cv_den = (w_trk + w_zon).sum(dim=-1).clamp_min(1.0)
    c_mv = float(move_weight) * (act.square() * mm).sum(dim=-1) / mm.sum(dim=-1).clamp_min(1.0)
    cost = (c_trk + c_zon) / cv_den + c_mv
    return cost[0] if unbatched else cost

@dataclass
class FieldEpisode:
    """Single closed-loop site trajectory recorded strictly from public `Obs` + `act_pub`."""

    cv_obs: torch.Tensor       # (B, T, ncv, CF_M2)
    mv_obs: torch.Tensor       # (B, T, nmv, MF_M2)
    pair: torch.Tensor         # (B, T, ncv, nmv)
    cm: torch.Tensor           # (B, T, ncv)
    mm: torch.Tensor           # (B, T, nmv)
    a_can: torch.Tensor        # (B, T, nmv) executed action in canonical direct-acting frame
    y_band: torch.Tensor       # (B, T, ncv) observed (y - tgt) / band
    tgt_band: torch.Tensor     # (B, T, ncv) observed tgt / band (for exact offset-invariant delta y!)
    lo_rel_b: torch.Tensor     # (B, T, ncv) (lo - tgt) / band
    hi_rel_b: torch.Tensor     # (B, T, ncv) (hi - tgt) / band
    band_over_tol: torch.Tensor  # (B, T, ncv) band / tol
    is_trk: torch.Tensor       # (B, T, ncv)
    is_zon: torch.Tensor       # (B, T, ncv)
    known: torch.Tensor        # (B, T, ncv)
    prio: torch.Tensor         # (B, T, ncv)
    step_cost: torch.Tensor    # (B, T)

class FieldTelemetryRecorder:
    """Records live closed-loop trajectories strictly from public `Obs` + executed `act_pub`."""

    def __init__(self, units=None) -> None:
        self.units = units
        self._steps: list[dict[str, torch.Tensor]] = []
        self._prev_act: Optional[torch.Tensor] = None

    def reset(self) -> None:
        self._steps.clear()
        self._prev_act = None

    @torch.no_grad()
    def record(self, obs: Obs, act_pub: torch.Tensor) -> float:
        cpu = torch.device("cpu")
        cv_f, mv_f, pair, cm, mm, s_sign = encode_public_obs_m2(obs, self._prev_act, device=cpu, dtype=torch.float32, units=self.units)
        act_t = act_pub.detach().to(device=cpu, dtype=torch.float32)
        unbatched = cv_f.ndim == 2
        if unbatched:
            cv_f, mv_f, pair, cm, mm, s_sign = cv_f[None], mv_f[None], pair[None], cm[None], mm[None], s_sign[None]
            act_t = act_t[None] if act_t.ndim == 1 else act_t

        a_can = (act_t * s_sign * mm).clamp(-1.0, 1.0)
        g = lambda k: _to_tensor(obs[k], cpu, torch.float32)  # noqa: E731
        y = g("cv_value")
        tgt = g("cv_target")
        lo = g("cv_lo")
        hi = g("cv_hi")
        band = g("cv_band").clamp_min(1e-12)
        tol = (_to_tensor(obs["cv_tol"], cpu, torch.float32) if "cv_tol" in obs else band).clamp_min(1e-12)
        is_trk = g("cv_is_tracked")
        is_zon = g("cv_is_zone")
        known = (g("cv_known") > 0.5).float()
        prio = g("cv_priority").clamp_min(0.0)
        if unbatched:
            y, tgt, lo, hi, band, tol = y[None], tgt[None], lo[None], hi[None], band[None], tol[None]
            is_trk, is_zon, known, prio = is_trk[None], is_zon[None], known[None], prio[None]

        cost = public_step_cost(obs, act_t[0] if unbatched else act_t)
        cost_b = cost.reshape(1) if unbatched else cost.reshape(-1)
        self._steps.append(
            {
                "cv_obs": cv_f,
                "mv_obs": mv_f,
                "pair": pair,
                "cm": cm,
                "mm": mm,
                "a_can": a_can,
                "y_band": (y - tgt) / band,
                "tgt_band": tgt / band,
                "lo_rel_b": (lo - tgt) / band,
                "hi_rel_b": (hi - tgt) / band,
                "band_over_tol": (band / tol).clamp(1.0, 200.0),
                "is_trk": is_trk,
                "is_zon": is_zon,
                "known": known,
                "prio": prio,
                "step_cost": cost_b.to(cpu),
            }
        )
        self._prev_act = act_t[0] if unbatched else act_t
        return float(cost_b.mean().item())

    def build_episode(self) -> FieldEpisode:
        if not self._steps:
            raise ValueError("FieldTelemetryRecorder has no recorded steps")
        keys = self._steps[0].keys()
        stacked = {k: torch.stack([s[k] for s in self._steps], dim=1) for k in keys}
        return FieldEpisode(**stacked)
