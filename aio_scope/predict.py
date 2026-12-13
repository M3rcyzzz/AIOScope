"""Synchronous client for a private Scope AIO service. No transport to field equipment."""
from __future__ import annotations

import dataclasses
import json
import os
import socket

from aio.flight import wire


def _value(value):
    if hasattr(value, "detach"):
        value = value.detach().cpu()
    return value.tolist() if hasattr(value, "tolist") else value


class AIOClient:
    """One caller per service. Keep this client across calls to preserve sequence checks."""

    def __init__(self, path, *, timeout=10):
        self.path = os.fspath(path)
        self.timeout = timeout
        self.episode = None
        self.step = 0
        self.ticket = None

    def _request(self, **message):
        data = wire.dumps(message)
        if len(data) > 2 * 1024**2:
            raise ValueError("request too large")
        with socket.socket(socket.AF_UNIX, socket.SOCK_STREAM) as sock:
            sock.settimeout(self.timeout)
            sock.connect(self.path)
            if wire.peer_uid(sock) != os.getuid():
                raise PermissionError("wrong service owner")
            sock.sendall(wire.LENGTH.pack(len(data)) + data)
            n, = wire.LENGTH.unpack(wire.read_exact(sock, wire.LENGTH.size))
            if not 0 < n <= 65536:
                raise ValueError("invalid response length")
            value = json.loads(wire.read_exact(sock, n))
        if "error" in value:
            raise RuntimeError(value["error"])
        return value

    def status(self):
        return self._request(op="status")

    def reset(self, spec, *, replace=False):
        status = self.status()
        if status["configured"] and self.episode != status["episode"] and not replace:
            raise RuntimeError("another session is active")
        result = self._request(op="reset", episode=status["episode"], step=status["next"],
                               spec=dataclasses.asdict(spec) if dataclasses.is_dataclass(spec) else spec)
        self.episode, self.step, self.ticket = result["episode"], 0, None
        return self.episode

    def act(self, obs, *, context=None):
        if self.episode is None:
            raise RuntimeError("call reset(spec) first")
        result = self._request(op="act", episode=self.episode, step=self.step,
                               obs={k: _value(v) for k, v in obs.items()}, context=context or {})
        if (result["episode"], result["step"]) != (self.episode, self.step):
            raise RuntimeError("unexpected response identity")
        self.ticket = (self.episode, self.step)
        self.step += 1
        return result["proposed"]

    def feedback(self, ticket, *, sent=None, applied=None, **context):
        """Only pass explicit service evidence. A queued event is not yet durable."""
        if ticket is None or (sent is None and applied is None):
            raise ValueError("expected ticket and feedback")
        episode, step = ticket
        for op, action in (("sent", sent), ("applied", applied)):
            if action is not None:
                self._request(op=op, episode=episode, step=step, action=_value(action), context=context)


# Backward-compatible alias for existing integrations.
M3Client = AIOClient
