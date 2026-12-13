"""Shared M2 and M3 serving adapter."""
from __future__ import annotations
import os
import time
from typing import TYPE_CHECKING, Any, Literal, Mapping, Optional

import torch

from hflash.protocol.obs import PublicSpec, Obs

if TYPE_CHECKING:
    from aio.flight.client import Flight

class AIOController:
    """Shared, stateful inference path for M2 OmniPlan and M3 OmniFound."""

    def __init__(
        self,
        net: torch.nn.Module,
        device: Optional[torch.device] = None,
        amp: bool = True,
        *,
        max_batch: Optional[int] = None,
        sync_every: int = 16,
        flight: Flight | Literal[False] | None = None,
    ) -> None:
        self.net = net
        self.device = device if device is not None else next(net.parameters()).device
        self.amp = bool(amp) and self.device.type == "cuda"
        self.max_batch = max_batch
        self.sync_every = max(0, int(sync_every))
        self._state: Optional[Any] = None
        self._states: list[Optional[Any]] = []
        self._prev_act: Optional[torch.Tensor] = None
        self._step_cnt: int = 0
        self._units: Optional[str] = None
        self.flight: Flight | None = None
        self.flight_error: str | None = None
        if flight is not False and (flight is not None or os.environ.get("AIO_FLIGHT_SOCKET")):
            try:
                from aio.flight.client import bind

                self.flight = bind(self, flight)
            except Exception as exc:  # noqa: BLE001 - telemetry cannot prevent startup
                self.flight_error = type(exc).__name__

    def attach_flight(self, flight: Flight, spec: PublicSpec) -> None:
        """Explicit service-side attach between calls. Keep all policy caches and the step counter."""
        if self.flight is not None:
            raise ValueError("detach the current recorder before attaching another")
        self.flight = flight.bind(self, spec)
        self.flight_error = None

    def detach_flight(self) -> Flight | None:
        """Return the old tap so the service can drain it outside the control loop."""
        tap, self.flight = self.flight, None
        return tap

    def reset(self, spec: PublicSpec) -> None:
        self._state = None
        self._states = []
        self._prev_act = None
        self._step_cnt = 0
        self._units = getattr(spec, "units", None)
        if self.flight is not None:
            try:
                self.flight.reset(spec)
            except Exception as exc:  # noqa: BLE001 - never join two episodes after a failed reset
                self.flight_error = type(exc).__name__
                self.flight = None

    @torch.no_grad()
    def act(self, obs: Obs, *, context: Mapping[str, Any] | None = None) -> torch.Tensor:
        """Context goes only to the optional recorder, never to the policy."""
        if self.flight is None:
            return self._act(obs)
        start = time.time_ns(), time.monotonic_ns()
        trace = {"previous": self._prev_act, "chunks": []}
        result, error = None, ""
        try:
            result = self._act(obs, trace)
            return result
        except Exception as exc:
            error = type(exc).__name__
            raise
        finally:
            try:
                self.flight.capture(start, obs, trace, result, context, error=error)
            except Exception as exc:  # noqa: BLE001 - preserve both model result and model errors
                self.flight_error = type(exc).__name__

    def _act(self, obs: Obs, trace: dict | None = None) -> torch.Tensor:
        ref = obs["cv_value"]
        out_dev = ref.device if isinstance(ref, torch.Tensor) else self.device
        from aio.m2_net import encode_public_obs_m2

        cv_f, mv_f, pair, cm, mm, s_sign = encode_public_obs_m2(
            obs, self._prev_act, device=self.device, dtype=torch.float32, units=self._units
        )
        unbatched = cv_f.ndim == 2
        if unbatched:
            cv_f, mv_f, pair, cm, mm, s_sign = cv_f[None], mv_f[None], pair[None], cm[None], mm[None], s_sign[None]
        kwargs = {}
        if trace is not None:
            trace["features"] = (cv_f, mv_f, pair, cm, mm, s_sign)
            kwargs["_trace"] = trace["chunks"]
        B, ncv = int(cv_f.shape[0]), int(cv_f.shape[1])
        if self.max_batch is not None:
            eff_max_b = max(1, int(self.max_batch))
        elif self.device.type == "cuda":
            eff_max_b = 16 if ncv >= 40 else (32 if ncv >= 20 else 64)
        else:
            eff_max_b = B

        with torch.amp.autocast(device_type=self.device.type, dtype=torch.bfloat16, enabled=self.amp):
            if B <= eff_max_b:
                mu, _, _, _, _, self._state = self.net.forward_step(cv_f, mv_f, pair, cm, mm, self._state, **kwargs)
            else:
                n_chunks = (B + eff_max_b - 1) // eff_max_b
                if len(self._states) != n_chunks:
                    self._states = [None] * n_chunks
                mus = []
                for ci in range(n_chunks):
                    b0 = ci * eff_max_b
                    b1 = min(b0 + eff_max_b, B)
                    mu_c, _, _, _, _, st_c = self.net.forward_step(
                        cv_f[b0:b1], mv_f[b0:b1], pair[b0:b1], cm[b0:b1], mm[b0:b1], self._states[ci], **kwargs
                    )
                    self._states[ci] = st_c
                    mus.append(mu_c)
                mu = torch.cat(mus, dim=0)

        self._step_cnt += 1
        if self.device.type == "cuda" and self.sync_every > 0 and (self._step_cnt % self.sync_every == 0):
            torch.cuda.synchronize(self.device)
        a_can = torch.tanh(mu.float()) * mm
        a_pub = a_can * s_sign
        res = a_pub[0] if unbatched else a_pub
        # An adapter is free to convert or clamp its return value in place.
        self._prev_act = res.detach().clone()
        return res.to(out_dev) if res.device != out_dev else res
