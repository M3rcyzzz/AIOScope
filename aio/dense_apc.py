"""Inference components from AIOGym2. See LICENSE."""
from __future__ import annotations
from typing import Any
import numpy as np
import torch
import torch.nn as nn

MAX_ROPE_POS: int = 4096

def symlog(x: torch.Tensor) -> torch.Tensor:
    return torch.sign(x) * torch.log1p(x.abs())

def _to_tensor(val: Any, device: torch.device, dtype: torch.dtype) -> torch.Tensor:
    if isinstance(val, torch.Tensor):
        return val.to(device=device, dtype=dtype)
    return torch.as_tensor(np.asarray(val), device=device, dtype=dtype)

class RMSNorm(nn.Module):
    def __init__(self, d: int, eps: float = 1e-6) -> None:
        super().__init__()
        self.weight = nn.Parameter(torch.ones(d))
        self.eps = eps

    def forward(self, x: torch.Tensor) -> torch.Tensor:
        xf = x.float()
        y = xf * torch.rsqrt(xf.square().mean(dim=-1, keepdim=True) + self.eps)
        return (y * self.weight.float()).to(x.dtype)

def _build_rope_tables(dh: int, max_pos: int = MAX_ROPE_POS) -> tuple[torch.Tensor, torch.Tensor]:
    half = dh // 2
    inv = 1.0 / (10000.0 ** (torch.arange(0, half, dtype=torch.float32) / half))
    pos = torch.arange(0, max_pos, dtype=torch.float32)
    ang = pos.unsqueeze(-1) * inv.unsqueeze(0)
    return ang.cos(), ang.sin()

def _apply_rope(x: torch.Tensor, cos: torch.Tensor, sin: torch.Tensor) -> torch.Tensor:
    half = x.shape[-1] // 2
    x1, x2 = x[..., :half], x[..., half:]
    while cos.ndim < x1.ndim:
        cos = cos.unsqueeze(0)
        sin = sin.unsqueeze(0)
    return torch.cat((x1 * cos - x2 * sin, x2 * cos + x1 * sin), dim=-1)
