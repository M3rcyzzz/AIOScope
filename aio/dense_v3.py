"""Inference components from AIOGym2. See LICENSE."""
from __future__ import annotations
import math
from dataclasses import dataclass
from typing import Optional
import torch
import torch.nn as nn
import torch.nn.functional as F
from aio.dense_apc import MAX_ROPE_POS, RMSNorm, _apply_rope, _build_rope_tables

DEFAULT_LAGS_V3: tuple[int, ...] = (1, 2, 4, 8, 12, 16, 24, 32, 48, 64, 96, 128)

LOG_STD_MIN: float = -4.0

LOG_STD_MAX: float = -1.20

class PairRefinerV3(nn.Module):
    """Mid-network pure neural outer-product update refining 2D `z_pair` from deep temporal tokens."""

    def __init__(self, d: int, d_pair: int) -> None:
        super().__init__()
        self.nc = RMSNorm(d)
        self.nm = RMSNorm(d)
        self.qc = nn.Linear(d, d_pair, bias=False)
        self.km = nn.Linear(d, d_pair, bias=False)
        self.delta = nn.Sequential(
            nn.Linear(4 * d_pair, d_pair),
            RMSNorm(d_pair),
            nn.SiLU(),
            nn.Linear(d_pair, d_pair),
        )
        self.gate = nn.Linear(4 * d_pair, d_pair)
        nn.init.normal_(self.delta[-1].weight, std=0.02)
        nn.init.zeros_(self.delta[-1].bias)
        nn.init.zeros_(self.gate.weight)
        nn.init.constant_(self.gate.bias, -2.0)

    def forward(
        self,
        h_cv: torch.Tensor,
        h_mv: torch.Tensor,
        z_pair: torch.Tensor,
        cm: torch.Tensor,
        mm: torch.Tensor,
    ) -> torch.Tensor:
        q = self.qc(self.nc(h_cv))  # (B, T, ncv, dp)
        k = self.km(self.nm(h_mv))  # (B, T, nmv, dp)
        ncv, nmv = q.shape[-2], k.shape[-2]
        qe = q.unsqueeze(-2).expand(*q.shape[:-1], nmv, q.shape[-1])
        ke = k.unsqueeze(-3).expand(*k.shape[:-2], ncv, nmv, k.shape[-1])
        feat = torch.cat((qe, ke, qe * ke, z_pair), dim=-1)
        upd = torch.sigmoid(self.gate(feat)) * self.delta(feat)
        pm = (cm[..., :, None] * mm[..., None, :])[..., None]
        return (z_pair + upd) * pm

class NeuralMVGramV3(nn.Module):
    """Pure-neural multi-timescale causal `MV x MV` co-movement memory (`z_gram`).

    Tracks which MVs move together in closed loop (`20x20` on 48x20 -> tiny O(nmv^2) cost)
    so downstream pure-neural `AxialPairMixV3` and `SpatioTemporalBlockV3` can de-correlate
    simultaneous multi-MV excitation on large MIMO plants without any hardcoded RLS/Gram formulas.
    `forward_seq` (exact chunked bmm) and `forward_step` (O(1) EMA) match to <1e-4.
    """

    def __init__(self, d: int = 320, d_gram: int = 16, k_gram: int = 8) -> None:
        super().__init__()
        self.d = int(d)
        self.d_gram = int(d_gram)
        self.k_gram = int(k_gram)
        self.c_ema = 2 * self.k_gram

        self.norm = RMSNorm(self.d)
        self.u_proj = nn.Linear(self.d, self.k_gram, bias=False)
        init_logits = torch.empty(self.c_ema, dtype=torch.float32)
        init_logits[: self.k_gram] = math.log(0.90 / 0.10)
        init_logits[self.k_gram :] = math.log(0.990 / 0.010)
        self.decay_logits = nn.Parameter(init_logits)

        self.out_proj = nn.Sequential(
            nn.Linear(self.c_ema, self.d_gram),
            RMSNorm(self.d_gram),
            nn.SiLU(),
            nn.Linear(self.d_gram, self.d_gram),
        )
        nn.init.normal_(self.out_proj[-1].weight, std=0.02)
        nn.init.zeros_(self.out_proj[-1].bias)

    def _gammas(self) -> torch.Tensor:
        return torch.sigmoid(self.decay_logits.float()).clamp(0.50, 0.998)

    def forward_seq(
        self,
        h_mv: torch.Tensor,
        mm: torch.Tensor,
        *,
        state0: Optional[torch.Tensor] = None,
        ema_block: int = 128,
        need_output: bool = True,
    ) -> tuple[Optional[torch.Tensor], torch.Tensor]:
        B, T, nmv, _ = h_mv.shape
        dev, dt = h_mv.device, h_mv.dtype
        C = self.c_ema

        u = torch.tanh(self.u_proj(self.norm(h_mv))) * mm[..., None]  # (B, T, nmv, k_gram)
        mm_pair = (mm[..., :, None] * mm[..., None, :]).float()
        phi = (u.unsqueeze(-2) * u.unsqueeze(-3)).float() * mm_pair[..., None]

        if state0 is None:
            e_carry = torch.zeros(B, nmv, nmv, C, device=dev, dtype=torch.float32)
        else:
            e_carry = state0.to(device=dev, dtype=torch.float32)

        gam = self._gammas()
        one_m_g = 1.0 - gam
        N_g = B * nmv * nmv
        e_chunks: list[torch.Tensor] = []
        e_c = e_carry.reshape(N_g, C).transpose(0, 1).contiguous()
        with torch.amp.autocast(device_type=dev.type, enabled=False):
            for s0 in range(0, T, ema_block):
                s1 = min(s0 + ema_block, T)
                Lc = s1 - s0
                u_s = phi[:, s0:s1]
                u_2 = torch.cat((u_s, u_s), dim=-1)
                u_mat = u_2.permute(4, 0, 2, 3, 1).reshape(C, N_g, Lc)
                ar = torch.arange(Lc, device=dev, dtype=torch.long)
                diff = ar[:, None] - ar[None, :]
                causal = diff >= 0
                d_cl = diff.clamp_min(0).float()
                M = (gam[:, None, None] ** d_cl[None, :, :]) * one_m_g[:, None, None]
                M = M.masked_fill(~causal[None, :, :], 0.0)
                P_car = gam[:, None] ** (ar.float() + 1.0)[None, :]
                e_mat = torch.bmm(u_mat, M.transpose(1, 2)) + e_c.unsqueeze(-1) * P_car.unsqueeze(1)
                e_c = e_mat[:, :, -1]
                if need_output:
                    e_chunks.append(e_mat.reshape(C, B, nmv, nmv, Lc).permute(1, 4, 2, 3, 0))

        e_final = e_c.transpose(0, 1).reshape(B, nmv, nmv, C).detach()
        if not need_output:
            return None, e_final
        e_seq = torch.cat(e_chunks, dim=1)
        z_gram = self.out_proj(e_seq.to(dt)) * mm_pair.to(dt)[..., None]
        return z_gram, e_final

    def forward_step(
        self,
        h_mv: torch.Tensor,
        mm: torch.Tensor,
        state: Optional[torch.Tensor],
    ) -> tuple[torch.Tensor, torch.Tensor]:
        B, _, nmv, _ = h_mv.shape
        dev, dt = h_mv.device, h_mv.dtype
        if state is None:
            ema = torch.zeros(B, nmv, nmv, self.c_ema, device=dev, dtype=torch.float32)
        else:
            ema = state.to(device=dev, dtype=torch.float32)
        u = torch.tanh(self.u_proj(self.norm(h_mv[:, 0]))) * mm[:, 0, :, None]
        mm_pair = (mm[:, 0, :, None] * mm[:, 0, None, :]).float()
        phi = (u.unsqueeze(-2) * u.unsqueeze(-3)).float() * mm_pair[..., None]
        gam = self._gammas()
        u_step = torch.cat((phi, phi), dim=-1)
        ema_next = gam * ema + (1.0 - gam) * u_step
        z_gram = (self.out_proj(ema_next.to(dt)) * mm_pair.to(dt)[..., None]).unsqueeze(1)
        return z_gram, ema_next

class AxialPairMixV3(nn.Module):
    """Size-invariant pure-neural Pairformer axial row/column + MV-Gram edge mixer.

    Lets edge `(i, j)` exchange context with all other MVs driving CV `i` (row competition),
    all other CVs affected by MV `j` (column cross-coupling), and co-moving MV partners `l`
    weighted by `z_gram[j, l]` via multi-head attention pooling and zero-init residual MLPs,
    preserving exact warm-start identity at step 0 while decoupling strong MIMO interactions.
    """

    def __init__(self, d_pair: int, d_gram: int = 16) -> None:
        super().__init__()
        self.d_pair = int(d_pair)
        self.d_gram = int(d_gram)
        self.att_heads = 4 if (self.d_pair % 4 == 0) else 1
        self.norm = RMSNorm(self.d_pair)
        self.row_val = nn.Linear(self.d_pair, self.d_pair, bias=False)
        self.col_val = nn.Linear(self.d_pair, self.d_pair, bias=False)
        self.row_att = nn.Linear(self.d_pair, self.att_heads, bias=False)
        self.col_att = nn.Linear(self.d_pair, self.att_heads, bias=False)
        nn.init.normal_(self.row_att.weight, std=0.02)
        nn.init.normal_(self.col_att.weight, std=0.02)
        self.mlp_in = nn.Linear(5 * self.d_pair, 2 * self.d_pair)
        self.mlp_out = nn.Linear(2 * self.d_pair, self.d_pair)
        nn.init.zeros_(self.mlp_out.weight)
        nn.init.zeros_(self.mlp_out.bias)

        # Pure-neural MV-Gram de-correlation branch (zero-init output -> exact identity at warm-start!)
        self.gram_att = nn.Linear(self.d_gram, self.att_heads, bias=False)
        self.gram_val = nn.Linear(self.d_pair, self.d_pair, bias=False)
        nn.init.normal_(self.gram_att.weight, std=0.05)
        self.gram_in = nn.Linear(3 * self.d_pair, 2 * self.d_pair)
        self.gram_out = nn.Linear(2 * self.d_pair, self.d_pair)
        nn.init.zeros_(self.gram_out.weight)
        nn.init.zeros_(self.gram_out.bias)

    def forward(
        self,
        z_pair: torch.Tensor,
        cm: torch.Tensor,
        mm: torch.Tensor,
        z_gram: Optional[torch.Tensor] = None,
    ) -> torch.Tensor:
        # z_pair: (..., ncv, nmv, dp); cm: (..., ncv); mm: (..., nmv); z_gram: (..., nmv, nmv, dg)
        ncv, nmv, dp = z_pair.shape[-3], z_pair.shape[-2], z_pair.shape[-1]
        H = self.att_heads
        dh_p = dp // H
        pm = (cm[..., :, None] * mm[..., None, :])[..., None]
        zn = self.norm(z_pair) * pm

        # Row context across MVs for each CV i
        mm_ok = (mm > 0.5)[..., None, :, None]
        e_row = self.row_att(zn)
        w_row = torch.softmax(e_row.float().masked_fill(~mm_ok, -1e4), dim=-2).to(zn.dtype) * mm[..., None, :, None]
        v_row = self.row_val(zn).reshape(*zn.shape[:-1], H, dh_p)
        ctx_row = (v_row * w_row.unsqueeze(-1)).sum(dim=-3).reshape(*zn.shape[:-2], dp)
        ctx_row_e = ctx_row.unsqueeze(-2).expand(*zn.shape[:-2], nmv, dp)

        # Column context across CVs for each MV j
        cm_ok = (cm > 0.5)[..., :, None, None]
        e_col = self.col_att(zn)
        w_col = torch.softmax(e_col.float().masked_fill(~cm_ok, -1e4), dim=-3).to(zn.dtype) * cm[..., :, None, None]
        v_col = self.col_val(zn).reshape(*zn.shape[:-1], H, dh_p)
        ctx_col = (v_col * w_col.unsqueeze(-1)).sum(dim=-4).reshape(*zn.shape[:-3], nmv, dp)
        ctx_col_e = ctx_col.unsqueeze(-3).expand(*zn.shape[:-3], ncv, nmv, dp)

        feat = torch.cat((zn, ctx_row_e, ctx_col_e, zn * ctx_row_e, zn * ctx_col_e), dim=-1)
        upd = self.mlp_out(F.silu(self.mlp_in(feat)))

        if z_gram is not None:
            e_g = self.gram_att(z_gram)  # (..., nmv_j, nmv_l, H)
            w_g = torch.softmax(e_g.float().masked_fill(~mm_ok, -1e4), dim=-2).to(zn.dtype) * mm[..., None, :, None]
            v_g = self.gram_val(zn).reshape(*zn.shape[:-1], H, dh_p)  # (..., ncv, nmv_l, H, dh_p)
            ctx_g = torch.einsum("...ilhd,...jlh->...ijhd", v_g, w_g).reshape(*zn.shape[:-1], dp)
            upd = upd + self.gram_out(F.silu(self.gram_in(torch.cat((zn, ctx_g, zn * ctx_g), dim=-1))))
        return (z_pair + upd) * pm

@dataclass
class LayerCacheV3:
    k_ring: torch.Tensor      # (B*N, H, W, dh)
    v_ring: torch.Tensor      # (B*N, H, W, dh)
    k_lag_ring: torch.Tensor  # (B, H, W_lag, N, dh)
    v_lag_ring: torch.Tensor  # (B, H, W_lag, N, dh)
    ptr: int
    filled: int
    lag_ptr: int = 0

class SpatioTemporalBlockV3(nn.Module):
    """Size-invariant pure-neural block:
      1. Causal Temporal Attention (w=256, RoPE, QK-Norm)
      2. Multi-Lag Cross-Channel Attention (12 lags 1..128) with learned Log-N temperature
      3. Pair-Guided Spatial Attention with learned Log-N temperature + Pairformer value injection
      4. SwiGLU FFN
    """

    def __init__(
        self,
        d: int,
        n_heads: int,
        d_pair: int = 32,
        d_gram: int = 16,
        window: int = 256,
        lags: tuple[int, ...] = DEFAULT_LAGS_V3,
    ) -> None:
        super().__init__()
        assert d % n_heads == 0
        self.d = d
        self.h = n_heads
        self.dh = d // n_heads
        self.d_pair = d_pair
        self.d_gram = int(d_gram)
        self.window = window
        self.lags = tuple(lags)

        # 1. Temporal attention
        self.n_t = RMSNorm(d)
        self.qkv_t = nn.Linear(d, 3 * d, bias=False)
        self.qn_t = RMSNorm(self.dh)
        self.kn_t = RMSNorm(self.dh)
        self.out_t = nn.Linear(d, d, bias=False)

        # 2. Multi-lag cross-channel attention (12 dense lags + learned Log-N scaling)
        self.n_l = RMSNorm(d)
        self.q_l = nn.Linear(d, d, bias=False)
        self.kv_l = nn.Linear(d, 2 * d, bias=False)
        self.qn_l = RMSNorm(self.dh)
        self.kn_l = RMSNorm(self.dh)
        self.lag_bias = nn.Parameter(torch.zeros(n_heads, len(self.lags)))
        self.lag_pair_bias = nn.Parameter(torch.zeros(n_heads, len(self.lags)))
        self.z_lag_bias = nn.Linear(d_pair, n_heads * len(self.lags), bias=False)
        nn.init.zeros_(self.z_lag_bias.weight)
        self.log_n_scale_l = nn.Parameter(torch.full((n_heads,), 0.15))
        self.out_l = nn.Linear(d, d, bias=False)

        # 3. Spatial attention (learned Log-N scaling + z_pair bias + Pairformer cross-value injection)
        self.n_s = RMSNorm(d)
        self.qkv_s = nn.Linear(d, 3 * d, bias=False)
        self.qn_s = RMSNorm(self.dh)
        self.kn_s = RMSNorm(self.dh)
        self.pair_bias = nn.Parameter(torch.zeros(n_heads))
        self.log_n_scale_s = nn.Parameter(torch.full((n_heads,), 0.15))
        self.z_edge_bias = nn.Linear(d_pair, n_heads, bias=False)
        nn.init.normal_(self.z_edge_bias.weight, std=0.02)
        # Pure-neural 2-hop MV<->MV & CV<->CV shared-neighbor spatial attention bias
        # (asymmetric normal_ q x zero_ k -> exact 0.0 at warm-start with non-zero step-1 grad!)
        self.z_mv_q = nn.Linear(d_pair, n_heads, bias=False)
        self.z_mv_k = nn.Linear(d_pair, n_heads, bias=False)
        self.z_cv_q = nn.Linear(d_pair, n_heads, bias=False)
        self.z_cv_k = nn.Linear(d_pair, n_heads, bias=False)
        nn.init.normal_(self.z_mv_q.weight, std=0.05)
        nn.init.zeros_(self.z_mv_k.weight)
        nn.init.normal_(self.z_cv_q.weight, std=0.05)
        nn.init.zeros_(self.z_cv_k.weight)
        self.z_gram_bias = nn.Linear(self.d_gram, n_heads, bias=False)
        nn.init.zeros_(self.z_gram_bias.weight)
        self.out_s = nn.Linear(d, d, bias=False)

        # Pair-gated CV<->MV residual value injection with size-invariant edge-attentive pooling
        self.pv_att_heads = 4 if (d_pair % 4 == 0) else 1
        self.pv_cv_in = nn.Linear(d, d_pair, bias=False)
        self.pv_mv_in = nn.Linear(d, d_pair, bias=False)
        self.pv_edge_w = nn.Linear(d_pair, d_pair, bias=False)
        self.pv_att_c2m_e = nn.Linear(d_pair, self.pv_att_heads, bias=False)
        self.pv_att_c2m_cv = nn.Linear(d, self.pv_att_heads, bias=False)
        self.pv_att_m2c_e = nn.Linear(d_pair, self.pv_att_heads, bias=False)
        self.pv_att_m2c_mv = nn.Linear(d, self.pv_att_heads, bias=False)
        nn.init.zeros_(self.pv_att_c2m_e.weight)
        nn.init.zeros_(self.pv_att_c2m_cv.weight)
        nn.init.zeros_(self.pv_att_m2c_e.weight)
        nn.init.zeros_(self.pv_att_m2c_mv.weight)
        self.pv_cv_out = nn.Linear(d_pair, d, bias=False)
        self.pv_mv_out = nn.Linear(d_pair, d, bias=False)
        nn.init.normal_(self.pv_cv_out.weight, std=0.02 / math.sqrt(6.0))
        nn.init.normal_(self.pv_mv_out.weight, std=0.02 / math.sqrt(6.0))

        # 4. SwiGLU FFN
        self.n_f = RMSNorm(d)
        ff = int(round(d * 8 / 3 / 32) * 32)
        self.w12 = nn.Linear(d, 2 * ff, bias=False)
        self.w3 = nn.Linear(ff, d, bias=False)

        for lin in (self.out_t, self.out_l, self.out_s, self.w3):
            nn.init.normal_(lin.weight, std=0.02 / math.sqrt(8.0))

        cos_t, sin_t = _build_rope_tables(self.dh, MAX_ROPE_POS)
        self.register_buffer("_rope_cos", cos_t, persistent=False)
        self.register_buffer("_rope_sin", sin_t, persistent=False)
        self.register_buffer("_lag_t", torch.tensor(self.lags, dtype=torch.long), persistent=False)

    def _log_n_mult(self, on: torch.Tensor, alpha: torch.Tensor, dtype: torch.dtype) -> torch.Tensor:
        # on: (B, T, N) -> returns (B * T, h, 1, 1)
        n_act = on.float().sum(dim=-1).clamp_min(2.0)  # (B, T)
        log_r = torch.log(n_act / 16.0).reshape(-1, 1, 1, 1)  # (BT, 1, 1, 1)
        return (1.0 + alpha.float()[None, :, None, None] * log_r).clamp(0.5, 2.5).to(dtype)

    def _spatial_and_ffn(
        self,
        x: torch.Tensor,
        on: torch.Tensor,
        pair_sym: torch.Tensor,
        z_pair: torch.Tensor,
        ncv: int,
        z_gram: Optional[torch.Tensor] = None,
    ) -> torch.Tensor:
        B, T, N, d = x.shape
        h, dh = self.h, self.dh
        bt = B * T
        xn = self.n_s(x)
        q, k, v = self.qkv_s(xn).reshape(bt, N, 3, h, dh).permute(2, 0, 3, 1, 4).unbind(0)
        q, k = self.qn_s(q), self.kn_s(k)
        q = q * self._log_n_mult(on, self.log_n_scale_s, q.dtype)

        on_k = (on.reshape(bt, N) > 0.5)[:, None, None, :]
        bias = pair_sym.reshape(bt, 1, N, N).to(q.dtype) * self.pair_bias.to(q.dtype)[None, :, None, None]

        cm = on[:, :, :ncv]
        mm = on[:, :, ncv:]
        nmv = N - ncv
        z_bt = z_pair.reshape(bt, ncv, nmv, self.d_pair)
        pm_bt = (cm[..., :, None] * mm[..., None, :]).reshape(bt, ncv, nmv, 1).to(q.dtype)
        zb = self.z_edge_bias(z_bt).to(q.dtype).permute(0, 3, 1, 2)
        bias = bias.clone()
        bias[:, :, :ncv, ncv:] = bias[:, :, :ncv, ncv:] + zb
        bias[:, :, ncv:, :ncv] = bias[:, :, ncv:, :ncv] + zb.transpose(-1, -2)

        # 2-hop MV<->MV and CV<->CV shared-neighbor coupling bias (size-invariant via sqrt(active))
        n_cv_s = cm.float().sum(dim=-1).clamp_min(1.0).sqrt().reshape(bt, 1, 1, 1).to(q.dtype)
        n_mv_s = mm.float().sum(dim=-1).clamp_min(1.0).sqrt().reshape(bt, 1, 1, 1).to(q.dtype)
        zmq = self.z_mv_q(z_bt).to(q.dtype) * pm_bt
        zmk = self.z_mv_k(z_bt).to(q.dtype) * pm_bt
        b_mm_r = torch.einsum("bikh,bilh->bhkl", zmq, zmk) / n_cv_s
        b_mm = 4.0 * torch.tanh(0.125 * (b_mm_r + b_mm_r.transpose(-1, -2)))
        zcq = self.z_cv_q(z_bt).to(q.dtype) * pm_bt
        zck = self.z_cv_k(z_bt).to(q.dtype) * pm_bt
        b_cc_r = torch.einsum("bikh,bjkh->bhij", zcq, zck) / n_mv_s
        b_cc = 4.0 * torch.tanh(0.125 * (b_cc_r + b_cc_r.transpose(-1, -2)))
        bias[:, :, :ncv, :ncv] = bias[:, :, :ncv, :ncv] + b_cc
        bias[:, :, ncv:, ncv:] = bias[:, :, ncv:, ncv:] + b_mm
        if z_gram is not None:
            mm_p = (mm[..., :, None] * mm[..., None, :]).reshape(bt, 1, nmv, nmv).to(q.dtype)
            zg_b = self.z_gram_bias(z_gram.reshape(bt, nmv, nmv, self.d_gram)).to(q.dtype).permute(0, 3, 1, 2) * mm_p
            bias[:, :, ncv:, ncv:] = bias[:, :, ncv:, ncv:] + zg_b
        bias = bias.masked_fill(~on_k, -1e4)

        y = F.scaled_dot_product_attention(q, k, v, attn_mask=bias)
        y = y.transpose(1, 2).reshape(B, T, N, d)

        # Pairformer-style pair-gated cross-channel value injection with size-invariant edge attention
        Hp = self.pv_att_heads
        dh_p = self.d_pair // Hp
        xn_cv = xn[:, :, :ncv]
        xn_mv = xn[:, :, ncv:]
        cv_v = self.pv_cv_in(xn_cv) * cm[..., None]
        mv_v = self.pv_mv_in(xn_mv) * mm[..., None]
        ew = torch.tanh(self.pv_edge_w(z_pair)) * (cm[..., :, None] * mm[..., None, :])[..., None]
        ew_h = ew.reshape(B, T, ncv, N - ncv, Hp, dh_p)
        e_c2m = self.pv_att_c2m_e(z_pair) + self.pv_att_c2m_cv(xn_cv).unsqueeze(-2)
        w_c2m = torch.softmax(e_c2m.float().masked_fill(~(cm > 0.5)[..., :, None, None], -1e4), dim=-3).to(ew.dtype) * cm[..., :, None, None]
        e_m2c = self.pv_att_m2c_e(z_pair) + self.pv_att_m2c_mv(xn_mv).unsqueeze(-3)
        w_m2c = torch.softmax(e_m2c.float().masked_fill(~(mm > 0.5)[..., None, :, None], -1e4), dim=-2).to(ew.dtype) * mm[..., None, :, None]
        d_mv = self.pv_mv_out(torch.einsum("btijd,btid->btjd", (ew_h * w_c2m.unsqueeze(-1)).reshape_as(ew), cv_v)) * mm[..., None]
        d_cv = self.pv_cv_out(torch.einsum("btijd,btjd->btid", (ew_h * w_m2c.unsqueeze(-1)).reshape_as(ew), mv_v)) * cm[..., None]

        x = x + (self.out_s(y) + torch.cat((d_cv, d_mv), dim=2)) * on[..., None]

        u, g = self.w12(self.n_f(x)).chunk(2, dim=-1)
        x = x + self.w3(F.silu(g) * u) * on[..., None]
        return x

    def forward_seq(
        self,
        x: torch.Tensor,
        on: torch.Tensor,
        pair_sym: torch.Tensor,
        z_pair: torch.Tensor,
        ncv: int,
        *,
        z_gram: Optional[torch.Tensor] = None,
        t_offset: int = 0,
    ) -> torch.Tensor:
        B, T, N, d = x.shape
        h, dh = self.h, self.dh

        # 1. Temporal attention
        xt = self.n_t(x).transpose(1, 2).reshape(B * N, T, d)
        q, k, v = self.qkv_t(xt).reshape(B * N, T, 3, h, dh).permute(2, 0, 3, 1, 4).unbind(0)
        q, k = self.qn_t(q), self.kn_t(k)
        cos = self._rope_cos[t_offset : t_offset + T].to(q.dtype)
        sin = self._rope_sin[t_offset : t_offset + T].to(q.dtype)
        q, k = _apply_rope(q, cos, sin), _apply_rope(k, cos, sin)

        if T <= self.window:
            yt = F.scaled_dot_product_attention(q, k, v, is_causal=True)
        else:
            ti = torch.arange(T, device=x.device)
            diff = ti[:, None] - ti[None, :]
            cmask = (diff >= 0) & (diff < self.window)
            cbias = torch.zeros((T, T), device=x.device, dtype=q.dtype).masked_fill(~cmask, -1e4)
            yt = F.scaled_dot_product_attention(q, k, v, attn_mask=cbias)
        yt = yt.transpose(1, 2).reshape(B, N, T, d).transpose(1, 2)
        x = x + self.out_t(yt) * on[..., None]

        # 2. Multi-lag cross-channel attention with Log-N scaling
        xl = self.n_l(x)
        ql = self.qn_l(self.q_l(xl).reshape(B, T, N, h, dh)).permute(0, 1, 3, 2, 4)
        kl, vl = self.kv_l(xl).reshape(B, T, N, 2, h, dh).permute(3, 0, 1, 4, 2, 5).unbind(0)
        kl = self.kn_l(kl)

        L = len(self.lags)
        max_lag = self.lags[-1]
        kl_pad = F.pad(kl, (0, 0, 0, 0, 0, 0, max_lag, 0))
        vl_pad = F.pad(vl, (0, 0, 0, 0, 0, 0, max_lag, 0))
        on_pad = F.pad(on, (0, 0, max_lag, 0))

        t_idx = torch.arange(T, device=x.device)[:, None] + max_lag - self._lag_t[None, :]
        kl_g = kl_pad[:, t_idx].permute(0, 1, 3, 2, 4, 5).reshape(B * T, h, L * N, dh)
        vl_g = vl_pad[:, t_idx].permute(0, 1, 3, 2, 4, 5).reshape(B * T, h, L * N, dh)
        on_g = (on_pad[:, t_idx] > 0.5).reshape(B * T, 1, 1, L * N)

        ql_bt = ql.reshape(B * T, h, N, dh) * self._log_n_mult(on, self.log_n_scale_l, ql.dtype)
        dt_q = ql_bt.dtype
        lb = self.lag_bias.to(dt_q)[None, :, None, :, None]
        pb = pair_sym.to(dt_q).reshape(B * T, 1, N, 1, N) * self.lag_pair_bias.to(dt_q)[None, :, None, :, None]
        abias_5d = lb + pb
        zlb = self.z_lag_bias(z_pair).to(dt_q).reshape(B * T, ncv, N - ncv, h, L).permute(0, 3, 1, 4, 2)
        abias_5d[:, :, :ncv, :, ncv:] = abias_5d[:, :, :ncv, :, ncv:] + zlb
        abias_5d[:, :, ncv:, :, :ncv] = abias_5d[:, :, ncv:, :, :ncv] + zlb.permute(0, 1, 4, 3, 2)
        abias = abias_5d.reshape(B * T, h, N, L * N)
        has_any = on_g.any(dim=-1, keepdim=True)
        safe_mask = on_g | (~has_any)
        abias = abias.masked_fill(~safe_mask, -1e4)
        yl = F.scaled_dot_product_attention(ql_bt, kl_g, vl_g, attn_mask=abias)
        yl = yl.transpose(1, 2).reshape(B, T, N, d)
        yl = yl * has_any.reshape(B, T, 1, 1).to(yl.dtype)
        x = x + self.out_l(yl) * on[..., None]

        return self._spatial_and_ffn(x, on, pair_sym, z_pair, ncv, z_gram=z_gram)

    def forward_step(
        self,
        x: torch.Tensor,
        on: torch.Tensor,
        pair_sym: torch.Tensor,
        z_pair: torch.Tensor,
        ncv: int,
        cache: Optional[LayerCacheV3],
        step: int,
        z_gram: Optional[torch.Tensor] = None,
    ) -> tuple[torch.Tensor, LayerCacheV3]:
        B, _, N, d = x.shape
        h, dh, W = self.h, self.dh, self.window
        W_lag = self.lags[-1] + 1

        # 1. Temporal attention with ring KV cache
        xt = self.n_t(x).reshape(B * N, 1, d)
        q, k, v = self.qkv_t(xt).reshape(B * N, 1, 3, h, dh).permute(2, 0, 3, 1, 4).unbind(0)
        q, k = self.qn_t(q), self.kn_t(k)

        if cache is None:
            cache = LayerCacheV3(
                k_ring=torch.zeros(B * N, h, W, dh, device=x.device, dtype=q.dtype),
                v_ring=torch.zeros(B * N, h, W, dh, device=x.device, dtype=q.dtype),
                k_lag_ring=torch.zeros(B, h, W_lag, N, dh, device=x.device, dtype=q.dtype),
                v_lag_ring=torch.zeros(B, h, W_lag, N, dh, device=x.device, dtype=q.dtype),
                ptr=0,
                filled=0,
                lag_ptr=0,
            )
        s_clamped = step if step < MAX_ROPE_POS else (step % MAX_ROPE_POS)
        cos = self._rope_cos[s_clamped : s_clamped + 1].to(q.dtype)
        sin = self._rope_sin[s_clamped : s_clamped + 1].to(q.dtype)
        q, k = _apply_rope(q, cos, sin), _apply_rope(k, cos, sin)

        ptr = cache.ptr
        cache.k_ring[:, :, ptr] = k[:, :, 0]
        cache.v_ring[:, :, ptr] = v[:, :, 0]
        # Temporal ring has capacity W while multi-lag ring has capacity W_lag = max(lags) + 1.
        # Keep `filled` counting up to max(W, W_lag) so short-window configs (`W <= max(lags)`)
        # still expose all valid lags (`lag < filled`) while temporal attention uses `filled < W`.
        filled = min(cache.filled + 1, max(W, W_lag))

        if filled < W:
            k_att = cache.k_ring[:, :, :filled]
            v_att = cache.v_ring[:, :, :filled]
        else:
            k_att = cache.k_ring
            v_att = cache.v_ring
        yt = F.scaled_dot_product_attention(q, k_att, v_att)
        yt = yt.transpose(1, 2).reshape(B, N, 1, d).transpose(1, 2)
        x = x + self.out_t(yt) * on[..., None]

        # 2. Multi-lag cross-channel attention with Log-N scaling
        xl = self.n_l(x)
        ql = self.qn_l(self.q_l(xl).reshape(B, 1, N, h, dh)).permute(0, 1, 3, 2, 4)[:, 0]
        ql = ql * self._log_n_mult(on, self.log_n_scale_l, ql.dtype)
        kl, vl = self.kv_l(xl).reshape(B, 1, N, 2, h, dh).permute(3, 0, 1, 4, 2, 5).unbind(0)
        kl = self.kn_l(kl)[:, 0]
        vl = vl[:, 0]

        L = len(self.lags)
        lptr = cache.lag_ptr
        if filled > self.lags[0]:
            idx_t = (lptr - self._lag_t) % W_lag
            ok_t = self._lag_t < filled
            kl_g = cache.k_lag_ring.index_select(2, idx_t).reshape(B, h, L * N, dh)
            vl_g = cache.v_lag_ring.index_select(2, idx_t).reshape(B, h, L * N, dh)
            on_l = on[:, 0] > 0.5  # (B, N)
            valid_g = (ok_t[None, :, None] & on_l[:, None, :]).reshape(B, 1, 1, L * N)
            has_any = valid_g.any(dim=-1, keepdim=True)
            safe_g = valid_g | (~has_any)
            dt_q = ql.dtype
            lb = self.lag_bias.to(dt_q)[None, :, None, :, None].expand(B, h, N, L, N)
            pb = pair_sym[:, 0, None, :, None, :].to(dt_q) * self.lag_pair_bias.to(dt_q)[None, :, None, :, None]
            abias_5d = lb + pb
            zlb = self.z_lag_bias(z_pair[:, 0]).to(dt_q).reshape(B, ncv, N - ncv, h, L).permute(0, 3, 1, 4, 2)
            abias_5d[:, :, :ncv, :, ncv:] = abias_5d[:, :, :ncv, :, ncv:] + zlb
            abias_5d[:, :, ncv:, :, :ncv] = abias_5d[:, :, ncv:, :, :ncv] + zlb.permute(0, 1, 4, 3, 2)
            abias = abias_5d.reshape(B, h, N, L * N).masked_fill(~safe_g, -1e4)
            yl = F.scaled_dot_product_attention(ql, kl_g, vl_g, attn_mask=abias)
            yl = yl.transpose(1, 2).reshape(B, 1, N, d)
            yl = yl * has_any.reshape(B, 1, 1, 1).to(yl.dtype)
            x = x + self.out_l(yl) * on[..., None]

        cache.k_lag_ring[:, :, lptr] = kl
        cache.v_lag_ring[:, :, lptr] = vl
        cache.ptr = (ptr + 1) % W
        cache.lag_ptr = (lptr + 1) % W_lag
        cache.filled = filled

        x = self._spatial_and_ffn(x, on, pair_sym, z_pair, ncv, z_gram=z_gram)
        return x, cache
