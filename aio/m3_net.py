"""Inference components from AIOGym2. See LICENSE."""
from __future__ import annotations
from aio.controller import AIOController as AIOM3Controller
from dataclasses import dataclass
from typing import Any, Optional
import torch
import torch.nn as nn
from aio.dense_apc import RMSNorm, symlog
from aio.dense_v3 import DEFAULT_LAGS_V3, LOG_STD_MAX, LOG_STD_MIN, AxialPairMixV3, LayerCacheV3, NeuralMVGramV3, PairRefinerV3, SpatioTemporalBlockV3
from aio.m2_net import CF_M2, MF_M2, CascadedEMACache, CascadedMultiScaleMemoryM2, GaplessLagPairMemoryM2, GaplessPairCache, LatentMPCPlannerM2, NeuralPipelineMemoryM2, PipeRingCache, resolve_lag_bins

@dataclass
class SurpriseCacheM3:
    prev_hcv: torch.Tensor  # (B, ncv, d)
    prev_zp: torch.Tensor   # (B, ncv, nmv, d_pair)
    has_prev: bool

class CausalSurpriseModuleM3(nn.Module):
    """Pure-neural Layer-0 predictive-coding innovation / surprise loop (100% parallel in `T`, zero formulas).

    Strictly causal: at step `t`, uses ONLY `(h_cv0[t-1], z_pair0[t-1])` from history `<= t-1`
    plus current public realized MV move `du_slew_can[t]` (`mv_feat[..., 8]`) and causal in-flight
    MV history `m_bins_flat[t]` to predict expected 1-step public CV innovation `dy_hat_0[t]`,
    then injects `symlog(dy_obs_pub[t] - dy_hat_0[t])` directly into CV tokens ahead of the
    Transformer trunk. Bit-exact `forward_seq == forward_step (<1e-4)`.
    """

    def __init__(self, d: int, d_pair: int, d_pipe: int, max_dy: float = 6.0) -> None:
        super().__init__()
        self.d = int(d)
        self.d_pair = int(d_pair)
        self.d_pipe = int(d_pipe)
        self.max_dy = float(max_dy)

        self.h_norm = RMSNorm(self.d)
        self.z_norm = RMSNorm(self.d_pair)
        self.drift_mlp = nn.Sequential(nn.Linear(self.d, self.d // 4), nn.SiLU(), nn.Linear(self.d // 4, 1))
        self.edge_mlp = nn.Sequential(nn.Linear(self.d_pair, self.d_pair), nn.SiLU(), nn.Linear(self.d_pair, 1))
        self.pipe_w = nn.Linear(self.d_pair, self.d_pipe, bias=False)

        nn.init.normal_(self.drift_mlp[-1].weight, std=0.02)
        nn.init.zeros_(self.drift_mlp[-1].bias)
        nn.init.normal_(self.edge_mlp[-1].weight, std=0.04)
        nn.init.zeros_(self.edge_mlp[-1].bias)
        nn.init.normal_(self.pipe_w.weight, std=0.03)

        self.surp_out = nn.Sequential(
            nn.Linear(3, self.d // 2),
            RMSNorm(self.d // 2),
            nn.SiLU(),
            nn.Linear(self.d // 2, self.d),
        )
        nn.init.zeros_(self.surp_out[-1].weight)
        nn.init.zeros_(self.surp_out[-1].bias)

    def _predict_and_encode(
        self,
        h_cv_prev: torch.Tensor,
        z_pair_prev: torch.Tensor,
        m_bins_flat: torch.Tensor,
        du_slew_can: torch.Tensor,
        dy_obs_pub: torch.Tensor,
        cm: torch.Tensor,
        mm: torch.Tensor,
        has_prev_mask: torch.Tensor,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        # Shapes: (B, T, ncv, d), (B, T, ncv, nmv, d_pair), (B, T, nmv, d_pipe), ...
        dt = h_cv_prev.dtype
        pm = (cm[..., :, None] * mm[..., None, :]).float()
        drift = self.drift_mlp(self.h_norm(h_cv_prev))[..., 0].float()
        zn = self.z_norm(z_pair_prev)
        ew = self.edge_mlp(zn)[..., 0].float() * pm
        pw = self.pipe_w(zn).float() * pm[..., None]

        act_eff = torch.einsum("btij,btj->bti", ew, (du_slew_can * mm).float())
        pipe_eff = torch.einsum("btijd,btjd->bti", pw, m_bins_flat.float())
        raw = drift + act_eff + pipe_eff
        valid = cm.float() * has_prev_mask.float()
        dy_hat = self.max_dy * torch.tanh(raw / self.max_dy) * valid
        e_surp = symlog((dy_obs_pub.float() - dy_hat).clamp(-50.0, 50.0)) * valid
        surp_in = torch.stack((e_surp, e_surp.abs(), dy_hat), dim=-1).to(dt)
        delta_h = self.surp_out(surp_in) * valid.to(dt)[..., None]
        return delta_h, dy_hat, e_surp

    def forward_seq(
        self,
        h_cv0: torch.Tensor,
        z_pair0: torch.Tensor,
        m_bins_flat: torch.Tensor,
        du_slew_can: torch.Tensor,
        dy_obs_pub: torch.Tensor,
        cm: torch.Tensor,
        mm: torch.Tensor,
        *,
        state0: Optional[SurpriseCacheM3] = None,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, SurpriseCacheM3]:
        B, T, ncv, _ = h_cv0.shape
        dev, dt = h_cv0.device, h_cv0.dtype
        if state0 is not None and state0.has_prev:
            h_prev = torch.cat((state0.prev_hcv[:, None].to(device=dev, dtype=dt), h_cv0[:, :-1]), dim=1)
            z_prev = torch.cat((state0.prev_zp[:, None].to(device=dev, dtype=dt), z_pair0[:, :-1]), dim=1)
            has_prev = torch.ones(B, T, ncv, device=dev, dtype=torch.float32)
        else:
            h_prev = torch.cat((torch.zeros_like(h_cv0[:, :1]), h_cv0[:, :-1]), dim=1)
            z_prev = torch.cat((torch.zeros_like(z_pair0[:, :1]), z_pair0[:, :-1]), dim=1)
            has_prev = torch.ones(B, T, ncv, device=dev, dtype=torch.float32)
            has_prev[:, 0] = 0.0

        delta_h, dy_hat, e_surp = self._predict_and_encode(
            h_prev, z_prev, m_bins_flat, du_slew_can, dy_obs_pub, cm, mm, has_prev
        )
        end_cache = SurpriseCacheM3(
            prev_hcv=h_cv0[:, -1].detach(),
            prev_zp=z_pair0[:, -1].detach(),
            has_prev=True,
        )
        return delta_h, dy_hat, e_surp, end_cache

    def forward_step(
        self,
        h_cv0: torch.Tensor,
        z_pair0: torch.Tensor,
        m_bins_flat: torch.Tensor,
        du_slew_can: torch.Tensor,
        dy_obs_pub: torch.Tensor,
        cm: torch.Tensor,
        mm: torch.Tensor,
        state0: Optional[SurpriseCacheM3],
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, SurpriseCacheM3]:
        B, _, ncv, _ = h_cv0.shape
        dev, dt = h_cv0.device, h_cv0.dtype
        if state0 is not None and state0.has_prev:
            h_prev = state0.prev_hcv[:, None].to(device=dev, dtype=dt)
            z_prev = state0.prev_zp[:, None].to(device=dev, dtype=dt)
            has_prev = torch.ones(B, 1, ncv, device=dev, dtype=torch.float32)
        else:
            h_prev = torch.zeros_like(h_cv0)
            z_prev = torch.zeros_like(z_pair0)
            has_prev = torch.zeros(B, 1, ncv, device=dev, dtype=torch.float32)

        delta_h, dy_hat, e_surp = self._predict_and_encode(
            h_prev, z_prev, m_bins_flat, du_slew_can, dy_obs_pub, cm, mm, has_prev
        )
        next_cache = SurpriseCacheM3(
            prev_hcv=h_cv0[:, 0].detach(),
            prev_zp=z_pair0[:, 0].detach(),
            has_prev=True,
        )
        return delta_h, dy_hat, e_surp, next_cache

class DeployableWorldHeadM3(nn.Module):
    """Built-in pure-neural multi-horizon public dynamics predictor `[dy_{+1}, dy_{+4}, dy_{+16}]`.

    Pretrained across ALL synthetic & mechanistic plants on 100% public CV increments so on-site
    zero-Oracle Test-Time Training (`OnlineFieldLearner`) starts pre-calibrated at step 0!
    """

    HORIZONS: tuple[int, ...] = (1, 4, 16)

    def __init__(self, d: int, d_pair: int, max_delta: float = 8.0) -> None:
        super().__init__()
        self.d = int(d)
        self.d_pair = int(d_pair)
        self.n_h = len(self.HORIZONS)
        self.max_delta = float(max_delta)

        self.drift_mlp = nn.Sequential(nn.Linear(self.d, self.d // 2), nn.SiLU(), nn.Linear(self.d // 2, self.n_h))
        self.edge_sens = nn.Sequential(nn.Linear(self.d_pair, self.d_pair), nn.SiLU(), nn.Linear(self.d_pair, self.n_h))
        nn.init.normal_(self.drift_mlp[-1].weight, std=0.02)
        nn.init.zeros_(self.drift_mlp[-1].bias)
        nn.init.normal_(self.edge_sens[-1].weight, std=0.05)
        nn.init.zeros_(self.edge_sens[-1].bias)

    def forward(
        self,
        h_cv: torch.Tensor,
        z_pair: torch.Tensor,
        a_can: torch.Tensor,
        cm: torch.Tensor,
        mm: torch.Tensor,
    ) -> torch.Tensor:
        drift = self.drift_mlp(h_cv).float()
        pm = (cm[..., :, None] * mm[..., None, :]).float().unsqueeze(-1)
        sens = self.edge_sens(z_pair).float() * pm
        act_eff = torch.einsum("...ijk,...j->...ik", sens, (a_can * mm).float())
        raw = (drift + act_eff) * cm.float()[..., None]
        return self.max_delta * torch.tanh(raw / self.max_delta)

class ScaleAwareLatentMPCPlannerM3(LatentMPCPlannerM2):
    """Extends `LatentMPCPlannerM2` with public permutation-/unit-invariant plant-scale conditioning
    `[log1p(ncv)/4, log1p(nmv)/4, log((ncv+1)/(nmv+1))]` modulating plant-wide safety damping."""

    def __init__(self, d: int = 448, d_pair: int = 64, n_iters: int = 3) -> None:
        super().__init__(d=d, d_pair=d_pair, n_iters=n_iters)
        self.scale_gate = nn.Sequential(nn.Linear(3, 32), nn.SiLU(), nn.Linear(32, 1))
        nn.init.zeros_(self.scale_gate[-1].weight)
        nn.init.zeros_(self.scale_gate[-1].bias)

    def forward(
        self,
        h_cv: torch.Tensor,
        h_mv: torch.Tensor,
        z_pair: torch.Tensor,
        cv_mask: torch.Tensor,
        mv_mask: torch.Tensor,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, list[torch.Tensor]]:
        H = self.att_heads
        dh_p = self.d_pair // H
        pm = (cv_mask[..., :, None] * mv_mask[..., None, :])[..., None].to(z_pair.dtype)
        cm_ok = (cv_mask > 0.5)[..., :, None, None]

        mu = self.mu_init(h_mv)[..., 0] * mv_mask
        mus: list[torch.Tensor] = [mu]

        for r in range(self.n_iters):
            a_r = torch.tanh(mu) * mv_mask
            mv_n1 = self.mv_norm1[r](h_mv)
            mv_act = self.act_enc[r](torch.cat((mv_n1, a_r[..., None]), dim=-1)) * mv_mask[..., None]
            ew = torch.tanh(self.edge_fwd[r](z_pair)) * pm
            imp_cv = symlog(torch.einsum("...ijd,...jd->...id", ew.float(), mv_act.float())).to(h_cv.dtype)
            h_cv = h_cv + self.cv_fwd[r](torch.cat((self.cv_norm1[r](h_cv), imp_cv), dim=-1)) * cv_mask[..., None]

            cv_n2 = self.cv_norm2[r](h_cv)
            cv_v = self.cv_val[r](cv_n2) * cv_mask[..., None]
            e_c2m = self.att_e[r](z_pair) + self.att_c[r](cv_n2).unsqueeze(-2)
            w_c2m = torch.softmax(e_c2m.float().masked_fill(~cm_ok, -1e4), dim=-3).to(z_pair.dtype) * cv_mask[..., :, None, None]
            zp_w = (z_pair.reshape(*z_pair.shape[:-1], H, dh_p) * w_c2m.unsqueeze(-1)).reshape_as(z_pair)
            fb_mv = torch.einsum("...ijd,...id->...jd", zp_w, cv_v)

            alarm = self.alarm_proj[r](self._plant_pool(h_cv, cv_mask)).unsqueeze(-2).expand(*h_mv.shape[:-1], self.d_pair)
            mv_in = torch.cat((self.mv_norm2[r](h_mv), fb_mv, alarm, a_r[..., None]), dim=-1)
            h_mv = h_mv + self.mv_ref[r](mv_in) * mv_mask[..., None]
            mu = (mu + self.delta_mu[r](h_mv)[..., 0]) * mv_mask
            mus.append(mu)

        n_cv_act = cv_mask.sum(dim=-1, keepdim=True).clamp_min(1.0)
        n_mv_act = mv_mask.sum(dim=-1, keepdim=True).clamp_min(1.0)
        scale_feat = torch.cat(
            (
                torch.log1p(n_cv_act) / 4.0,
                torch.log1p(n_mv_act) / 4.0,
                torch.log((n_cv_act + 1.0) / (n_mv_act + 1.0)),
            ),
            dim=-1,
        ).to(h_cv.dtype)
        p_logit = self.plant_gate(self._plant_pool(h_cv, cv_mask)) + self.scale_gate(scale_feat)
        damp = 0.25 + 1.75 * torch.sigmoid(self.mu_gate(h_mv)[..., 0] + p_logit)
        mu_final = damp * (mu + 0.15 * torch.tanh(self.mu_fine(h_mv)[..., 0])) * mv_mask
        log_std = self.log_std_head(h_mv)[..., 0].clamp(LOG_STD_MIN, LOG_STD_MAX) * mv_mask + (-2.1) * (1.0 - mv_mask)
        return mu_final, log_std, h_cv, h_mv, mus

@dataclass
class PolicyStateM3:
    gru_h: torch.Tensor
    ms_ema: CascadedEMACache
    pair0: Optional[GaplessPairCache]
    pair_mid: Optional[GaplessPairCache]
    pipe: Optional[PipeRingCache]
    gram_ema: Optional[torch.Tensor]
    surprise: Optional[SurpriseCacheM3]
    layers: list[LayerCacheV3]
    step: int

class AIOM3Net(nn.Module):
    """AIO M.3 (`OmniFound`) standalone pure-neural Universal APC Foundation Model (zero formulas at deploy).

    Canonical named configurations (following `AIO M.<ver>.<params>.<feature>`):
      - `AIO M.3.32M.OmniFound`: `d=384, n_layers=8, n_heads=8, d_pair=48, n_plan_iters=3`
      - `AIO M.3.55M.OmniFound`: `d=448, n_layers=10, n_heads=8, d_pair=64, n_plan_iters=3`
    """

    def __init__(
        self,
        d: int = 448,
        n_layers: int = 10,
        n_heads: int = 8,
        d_pair: int = 64,
        n_plan_iters: int = 3,
        window: int = 256,
        lags: tuple[int, ...] = DEFAULT_LAGS_V3,
        lag_bins: Optional[tuple[tuple[int, int], ...]] = None,
        max_lag: Optional[int] = None,
    ) -> None:
        super().__init__()
        self.d = int(d)
        self.n_layers = int(n_layers)
        self.n_heads = int(n_heads)
        self.d_pair = int(d_pair)
        self.n_plan_iters = int(n_plan_iters)
        self.window = int(window)
        self.lags = tuple(int(x) for x in lags)
        eff_max_lag = int(max_lag) if max_lag is not None else max(self.lags)
        self.lag_bins = resolve_lag_bins(lag_bins, max_lag=eff_max_lag)
        self.max_lag = max(hi for _, hi in self.lag_bins)

        self.stage1 = max(1, self.n_layers // 3)
        self.stage2 = max(self.stage1 + 1, (2 * self.n_layers) // 3) if self.n_layers >= 4 else -1

        self.cv_enc = nn.Sequential(nn.Linear(CF_M2, d), nn.SiLU(), nn.Linear(d, d))
        self.mv_enc = nn.Sequential(nn.Linear(MF_M2, d), nn.SiLU(), nn.Linear(d, d))
        self.type_emb = nn.Parameter(torch.randn(2, d) * 0.02)

        self.gru_norm = RMSNorm(d)
        self.gru = nn.GRU(d, d, num_layers=2, batch_first=True)
        self.gru_out = nn.Linear(d, d, bias=False)
        nn.init.normal_(self.gru_out.weight, std=0.02)
        self.ms_mem = CascadedMultiScaleMemoryM2(d)

        self.pair_mem0 = GaplessLagPairMemoryM2(
            d=d, d_pair=d_pair, lag_bins=self.lag_bins, max_lag=self.max_lag, residual_mode=False, fast_gamma=0.88, slow_gamma=0.985
        )
        self.mv_gram = NeuralMVGramV3(d=d, d_gram=16, k_gram=8)
        self.pair_axial0 = AxialPairMixV3(d_pair=d_pair, d_gram=16)
        self.pipe_mem = NeuralPipelineMemoryM2(d=d, d_pair=d_pair, lag_bins=self.lag_bins, max_lag=self.max_lag, k_pipe=8)

        # Breakthrough #1: Deployable Layer-0 Causal Predictive-Coding Surprise Module (0 formulas!)
        self.surprise_mod = CausalSurpriseModuleM3(d=d, d_pair=d_pair, d_pipe=self.pipe_mem.d_pipe)

        self.pair_refiner0 = PairRefinerV3(d=d, d_pair=d_pair)
        self.pair_mem_mid = GaplessLagPairMemoryM2(
            d=d, d_pair=d_pair, lag_bins=self.lag_bins, max_lag=self.max_lag, residual_mode=True, fast_gamma=0.86, slow_gamma=0.975
        )
        self.pair_axial1 = AxialPairMixV3(d_pair=d_pair, d_gram=16)

        self.pair_refiner1 = PairRefinerV3(d=d, d_pair=d_pair) if self.stage2 > 0 else None
        self.pair_axial2 = AxialPairMixV3(d_pair=d_pair, d_gram=16) if self.stage2 > 0 else None

        self.blocks = nn.ModuleList(
            [SpatioTemporalBlockV3(d, n_heads, d_pair=d_pair, d_gram=16, window=window, lags=self.lags) for _ in range(self.n_layers)]
        )
        self.final_norm = RMSNorm(d)

        # Breakthrough #3: Scale-Aware Deployable Pure-Neural Latent MPC Planner
        self.planner = ScaleAwareLatentMPCPlannerM3(d=d, d_pair=d_pair, n_iters=self.n_plan_iters)

        # Breakthrough #2: Pre-Calibrated Deployable Multi-Horizon Public World Predictor (for step-0 field TTT!)
        self.world_pred = DeployableWorldHeadM3(d=d, d_pair=d_pair)

    @staticmethod
    def _build_pair_sym(pairing: torch.Tensor) -> torch.Tensor:
        lead = pairing.shape[:-2]
        ncv, nmv = pairing.shape[-2], pairing.shape[-1]
        N = ncv + nmv
        ps = pairing.new_zeros(*lead, N, N)
        ps[..., :ncv, ncv:] = pairing
        ps[..., ncv:, :ncv] = pairing.transpose(-1, -2)
        return ps

    def _embed(
        self,
        cv_feat: torch.Tensor,
        mv_feat: torch.Tensor,
        cv_mask: torch.Tensor,
        mv_mask: torch.Tensor,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor]:
        hc = (self.cv_enc(cv_feat) + self.type_emb[0]) * cv_mask[..., None]
        hm = (self.mv_enc(mv_feat) + self.type_emb[1]) * mv_mask[..., None]
        x = torch.cat((hc, hm), dim=-2)
        on = torch.cat((cv_mask, mv_mask), dim=-1)
        return x, on, hm

    def predict_public_world(
        self,
        h_cv: torch.Tensor,
        z_pair: torch.Tensor,
        a_can: torch.Tensor,
        cv_mask: torch.Tensor,
        mv_mask: torch.Tensor,
    ) -> torch.Tensor:
        """Predict `[dy_{+1}, dy_{+4}, dy_{+16}]` (band-normalized) from live neural representations."""
        return self.world_pred(h_cv, z_pair, a_can, cv_mask, mv_mask)

    @torch.no_grad()
    def warmup_prefix_state(
        self,
        cv_feat: torch.Tensor,
        mv_feat: torch.Tensor,
        pairing: torch.Tensor,
        cv_mask: torch.Tensor,
        mv_mask: torch.Tensor,
        *,
        gru_h0: Optional[torch.Tensor] = None,
        ms_ema0: Optional[CascadedEMACache] = None,
        pair0_state0: Optional[GaplessPairCache] = None,
        pipe_state0: Optional[PipeRingCache] = None,
        gram_ema0: Optional[torch.Tensor] = None,
        chunk_len: int = 128,
    ) -> tuple[torch.Tensor, CascadedEMACache, GaplessPairCache, PipeRingCache, torch.Tensor, SurpriseCacheM3]:
        """Exact O(T) Layer-0 prefix state warmup including bit-exact `SurpriseCacheM3` (zero Transformer FLOPs)."""
        B, T, ncv, _ = cv_feat.shape
        nmv = mv_feat.shape[2]
        N = ncv + nmv
        assert T > 0
        gh = gru_h0
        ms = ms_ema0
        p0 = pair0_state0
        pp = pipe_state0
        gr = gram_ema0
        step_c = max(1, int(chunk_len))
        last_x: Optional[torch.Tensor] = None
        last_zp: Optional[torch.Tensor] = None

        for s0 in range(0, T, step_c):
            s1 = min(s0 + step_c, T)
            Lc = s1 - s0
            is_last = s1 == T
            x, on, hm_raw = self._embed(
                cv_feat[:, s0:s1], mv_feat[:, s0:s1], cv_mask[:, s0:s1], mv_mask[:, s0:s1]
            )
            _, pp = self.pipe_mem.encode_bins_seq(hm_raw, mv_mask[:, s0:s1], pipe_state0=pp, need_bins=False)
            xg = self.gru_norm(x).transpose(1, 2).reshape(B * N, Lc, self.d)
            with torch.amp.autocast(device_type=x.device.type, enabled=False):
                g_out, gh = self.gru(xg.float(), gh.float() if gh is not None else None)
            g_out = g_out.to(x.dtype).reshape(B, N, Lc, self.d).transpose(1, 2)
            ms_delta, ms = self.ms_mem.forward_seq(x, on, state0=ms)
            assert ms_delta is not None
            x = x + (self.gru_out(g_out) + ms_delta) * on[..., None]

            z_p, d_cv, d_mv, p0 = self.pair_mem0.forward_seq(
                x[:, :, :ncv], x[:, :, ncv:], pairing[:, s0:s1], cv_mask[:, s0:s1], mv_mask[:, s0:s1],
                pair_state0=p0, need_output=is_last,
            )
            z_g, gr = self.mv_gram.forward_seq(x[:, :, ncv:], mv_mask[:, s0:s1], state0=gr, need_output=is_last)
            if is_last:
                assert z_p is not None and d_cv is not None and d_mv is not None and z_g is not None
                # Exact last-step Layer-0 post-axial representation for SurpriseCacheM3!
                zp_last = self.pair_axial0(z_p[:, -1:], cv_mask[:, -1:], mv_mask[:, -1:], z_gram=z_g[:, -1:])
                x_last = x[:, -1:] + torch.cat((d_cv[:, -1:], d_mv[:, -1:]), dim=2)
                last_x = x_last[:, 0, :ncv].detach()
                last_zp = zp_last[:, 0].detach()
            if x.device.type == "cuda":
                torch.cuda.synchronize(x.device)

        assert gh is not None and ms is not None and p0 is not None and pp is not None and gr is not None
        assert last_x is not None and last_zp is not None
        surp_end = SurpriseCacheM3(prev_hcv=last_x, prev_zp=last_zp, has_prev=True)
        return gh, ms, p0, pp, gr, surp_end

    def forward_seq(
        self,
        cv_feat: torch.Tensor,
        mv_feat: torch.Tensor,
        pairing: torch.Tensor,
        cv_mask: torch.Tensor,
        mv_mask: torch.Tensor,
        *,
        gru_h0: Optional[torch.Tensor] = None,
        ms_ema0: Optional[CascadedEMACache] = None,
        pair0_state0: Optional[GaplessPairCache] = None,
        pair_mid_state0: Optional[GaplessPairCache] = None,
        pipe_state0: Optional[PipeRingCache] = None,
        gram_ema0: Optional[torch.Tensor] = None,
        surprise_state0: Optional[SurpriseCacheM3] = None,
        t_offset: int = 0,
        grad_ckpt: bool = False,
        sync_layers: bool = False,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, list[torch.Tensor], torch.Tensor]:
        """Full parallel sequence forward -> `(mu, log_std, h_cv, h_mv, z_pair, mus_iter, dy_hat_0)`."""
        B, T, ncv, _ = cv_feat.shape
        nmv = mv_feat.shape[2]
        N = ncv + nmv
        x, on, hm_raw = self._embed(cv_feat, mv_feat, cv_mask, mv_mask)

        m_bins_flat, _ = self.pipe_mem.encode_bins_seq(hm_raw, mv_mask, pipe_state0=pipe_state0, need_bins=True)
        assert m_bins_flat is not None

        xg = self.gru_norm(x).transpose(1, 2).reshape(B * N, T, self.d)
        with torch.amp.autocast(device_type=x.device.type, enabled=False):
            g_out, _ = self.gru(xg.float(), gru_h0.float() if gru_h0 is not None else None)
        g_out = g_out.to(x.dtype).reshape(B, N, T, self.d).transpose(1, 2)
        ms_delta, _ = self.ms_mem.forward_seq(x, on, state0=ms_ema0)
        assert ms_delta is not None
        x = x + (self.gru_out(g_out) + ms_delta) * on[..., None]

        z_pair, d_cv, d_mv, _ = self.pair_mem0.forward_seq(
            x[:, :, :ncv], x[:, :, ncv:], pairing, cv_mask, mv_mask, pair_state0=pair0_state0
        )
        assert z_pair is not None and d_cv is not None and d_mv is not None
        z_gram, _ = self.mv_gram.forward_seq(x[:, :, ncv:], mv_mask, state0=gram_ema0)
        z_pair = self.pair_axial0(z_pair, cv_mask, mv_mask, z_gram=z_gram)
        x = x + torch.cat((d_cv, d_mv), dim=2)

        # Breakthrough #1: Causal Layer-0 Predictive-Surprise injection (100% parallel over T!)
        du_slew_can = mv_feat[..., 8]
        dy_obs_pub = cv_feat[..., 1]
        d_surp, dy_hat_0, _, _ = self.surprise_mod.forward_seq(
            x[:, :, :ncv], z_pair, m_bins_flat, du_slew_can, dy_obs_pub, cv_mask, mv_mask, state0=surprise_state0
        )
        x = torch.cat((x[:, :, :ncv] + d_surp, x[:, :, ncv:]), dim=2)

        pair_sym = self._build_pair_sym(pairing)
        use_ckpt = bool(grad_ckpt) and torch.is_grad_enabled()
        for li, blk in enumerate(self.blocks):
            if li == self.stage1:
                z_pair = self.pair_refiner0(x[:, :, :ncv], x[:, :, ncv:], z_pair, cv_mask, mv_mask)
                if use_ckpt and pair_mid_state0 is None:
                    z_pair = torch.utils.checkpoint.checkpoint(
                        lambda hc_, hm_, zp_, cm_, mm_: self.pair_mem_mid.forward_seq(hc_, hm_, zp_, cm_, mm_)[0],
                        x[:, :, :ncv], x[:, :, ncv:], z_pair, cv_mask, mv_mask, use_reentrant=False,
                    )
                else:
                    z_pair_m, _, _, _ = self.pair_mem_mid.forward_seq(
                        x[:, :, :ncv], x[:, :, ncv:], z_pair, cv_mask, mv_mask, pair_state0=pair_mid_state0
                    )
                    assert z_pair_m is not None
                    z_pair = z_pair_m
                z_pair = self.pair_axial1(z_pair, cv_mask, mv_mask, z_gram=z_gram)
                if use_ckpt:
                    d_pipe = torch.utils.checkpoint.checkpoint(
                        lambda zp_, mb_, cm_, mm_: self.pipe_mem.inject_cv(zp_, mb_, cm_, mm_),
                        z_pair, m_bins_flat, cv_mask, mv_mask, use_reentrant=False,
                    )
                else:
                    d_pipe = self.pipe_mem.inject_cv(z_pair, m_bins_flat, cv_mask, mv_mask)
                x = torch.cat((x[:, :, :ncv] + d_pipe, x[:, :, ncv:]), dim=2)

            if li == self.stage2 and self.pair_refiner1 is not None and self.pair_axial2 is not None:
                z_pair = self.pair_refiner1(x[:, :, :ncv], x[:, :, ncv:], z_pair, cv_mask, mv_mask)
                z_pair = self.pair_axial2(z_pair, cv_mask, mv_mask, z_gram=z_gram)
                if use_ckpt:
                    d_pipe2 = torch.utils.checkpoint.checkpoint(
                        lambda zp_, mb_, cm_, mm_: self.pipe_mem.inject_cv(zp_, mb_, cm_, mm_),
                        z_pair, m_bins_flat, cv_mask, mv_mask, use_reentrant=False,
                    )
                else:
                    d_pipe2 = self.pipe_mem.inject_cv(z_pair, m_bins_flat, cv_mask, mv_mask)
                x = torch.cat((x[:, :, :ncv] + d_pipe2, x[:, :, ncv:]), dim=2)

            if use_ckpt:
                x = torch.utils.checkpoint.checkpoint(
                    lambda x_, on_, ps_, zp_, zg_, b_=blk: b_.forward_seq(x_, on_, ps_, zp_, ncv, z_gram=zg_, t_offset=t_offset),
                    x, on, pair_sym, z_pair, z_gram, use_reentrant=False,
                )
            else:
                x = blk.forward_seq(x, on, pair_sym, z_pair, ncv, z_gram=z_gram, t_offset=t_offset)
            if sync_layers and x.device.type == "cuda" and (li % 2 == 1):
                torch.cuda.synchronize(x.device)
                if x.requires_grad:
                    x.register_hook(lambda g: (torch.cuda.synchronize(g.device), g)[1])

        x = self.final_norm(x) * on[..., None]
        mu, log_std, h_cv, h_mv, mus = self.planner(x[:, :, :ncv], x[:, :, ncv:], z_pair, cv_mask, mv_mask)
        return mu, log_std, h_cv, h_mv, z_pair, mus, dy_hat_0

    def forward_step(
        self,
        cv_feat: torch.Tensor,
        mv_feat: torch.Tensor,
        pairing: torch.Tensor,
        cv_mask: torch.Tensor,
        mv_mask: torch.Tensor,
        state: Optional[PolicyStateM3] = None,
        *,
        _trace: list | None = None,
    ) -> tuple[torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, torch.Tensor, PolicyStateM3]:
        """Exact O(W) single-step forward -> `(mu, log_std, h_cv, h_mv, z_pair, new_state)`."""
        B, ncv, _ = cv_feat.shape
        nmv = mv_feat.shape[1]
        N = ncv + nmv
        x, on, hm_raw = self._embed(cv_feat[:, None], mv_feat[:, None], cv_mask[:, None], mv_mask[:, None])

        if state is None:
            gru_h0 = x.new_zeros(2, B * N, self.d, dtype=torch.float32)
            ms0: Optional[CascadedEMACache] = None
            p0_c: Optional[GaplessPairCache] = None
            pmid_c: Optional[GaplessPairCache] = None
            pipe_c: Optional[PipeRingCache] = None
            gram0: Optional[torch.Tensor] = None
            surp0: Optional[SurpriseCacheM3] = None
            layer_caches: list[Optional[LayerCacheV3]] = [None] * self.n_layers
            step = 0
        else:
            gru_h0 = state.gru_h
            ms0 = state.ms_ema
            p0_c = state.pair0
            pmid_c = state.pair_mid
            pipe_c = state.pipe
            gram0 = state.gram_ema
            surp0 = state.surprise
            layer_caches = list(state.layers)
            step = state.step

        m_bins_flat, pipe_next = self.pipe_mem.encode_bins_step(hm_raw, mv_mask[:, None], pipe_c)

        xg = self.gru_norm(x).reshape(B * N, 1, self.d)
        with torch.amp.autocast(device_type=x.device.type, enabled=False):
            g_out, gru_hn = self.gru(xg.float(), gru_h0.float())
        g_out = g_out.to(x.dtype).reshape(B, 1, N, self.d)
        ms_delta, ms_next = self.ms_mem.forward_step(x, on, ms0)
        x = x + (self.gru_out(g_out) + ms_delta) * on[..., None]

        z_pair, d_cv, d_mv, p0_next = self.pair_mem0.forward_step(
            x[:, :, :ncv], x[:, :, ncv:], pairing[:, None], cv_mask[:, None], mv_mask[:, None], p0_c
        )
        assert d_cv is not None and d_mv is not None
        z_gram, gram_next = self.mv_gram.forward_step(x[:, :, ncv:], mv_mask[:, None], gram0)
        z_pair = self.pair_axial0(z_pair, cv_mask[:, None], mv_mask[:, None], z_gram=z_gram)
        x = x + torch.cat((d_cv, d_mv), dim=2)

        du_slew_can = mv_feat[:, None, :, 8]
        dy_obs_pub = cv_feat[:, None, :, 1]
        d_surp, dy_hat, surprise, surp_next = self.surprise_mod.forward_step(
            x[:, :, :ncv], z_pair, m_bins_flat, du_slew_can, dy_obs_pub, cv_mask[:, None], mv_mask[:, None], surp0
        )
        x = torch.cat((x[:, :, :ncv] + d_surp, x[:, :, ncv:]), dim=2)

        pair_sym = self._build_pair_sym(pairing[:, None])
        new_caches: list[LayerCacheV3] = []
        pmid_next: Optional[GaplessPairCache] = pmid_c
        for li, (blk, lc) in enumerate(zip(self.blocks, layer_caches)):
            if li == self.stage1:
                z_pair = self.pair_refiner0(x[:, :, :ncv], x[:, :, ncv:], z_pair, cv_mask[:, None], mv_mask[:, None])
                z_pair, _, _, pmid_next = self.pair_mem_mid.forward_step(
                    x[:, :, :ncv], x[:, :, ncv:], z_pair, cv_mask[:, None], mv_mask[:, None], pmid_c
                )
                z_pair = self.pair_axial1(z_pair, cv_mask[:, None], mv_mask[:, None], z_gram=z_gram)
                d_pipe = self.pipe_mem.inject_cv(z_pair, m_bins_flat, cv_mask[:, None], mv_mask[:, None])
                x = torch.cat((x[:, :, :ncv] + d_pipe, x[:, :, ncv:]), dim=2)
            if li == self.stage2 and self.pair_refiner1 is not None and self.pair_axial2 is not None:
                z_pair = self.pair_refiner1(x[:, :, :ncv], x[:, :, ncv:], z_pair, cv_mask[:, None], mv_mask[:, None])
                z_pair = self.pair_axial2(z_pair, cv_mask[:, None], mv_mask[:, None], z_gram=z_gram)
                d_pipe2 = self.pipe_mem.inject_cv(z_pair, m_bins_flat, cv_mask[:, None], mv_mask[:, None])
                x = torch.cat((x[:, :, :ncv] + d_pipe2, x[:, :, ncv:]), dim=2)
            x, nlc = blk.forward_step(x, on, pair_sym, z_pair, ncv, lc, step, z_gram=z_gram)
            new_caches.append(nlc)

        x = self.final_norm(x) * on[..., None]
        mu, log_std, h_cv, h_mv, stages = self.planner(x[:, 0, :ncv], x[:, 0, ncv:], z_pair[:, 0], cv_mask, mv_mask)
        if _trace is not None:
            _trace.append((mu, log_std, dy_hat[:, 0], surprise[:, 0], stages))
        return (
            mu,
            log_std,
            h_cv,
            h_mv,
            z_pair[:, 0],
            PolicyStateM3(
                gru_h=gru_hn,
                ms_ema=ms_next,
                pair0=p0_next,
                pair_mid=pmid_next,
                pipe=pipe_next,
                gram_ema=gram_next,
                surprise=surp_next,
                layers=new_caches,
                step=step + 1,
            ),
        )

    architecture = "aio_m3_omnifound"

    def config(self) -> dict[str, Any]:
        return {
            "d": self.d,
            "n_layers": self.n_layers,
            "n_heads": self.n_heads,
            "d_pair": self.d_pair,
            "n_plan_iters": self.n_plan_iters,
            "window": self.window,
            "lags": list(self.lags),
            "lag_bins": [list(b) for b in self.lag_bins],
            "max_lag": self.max_lag,
        }
