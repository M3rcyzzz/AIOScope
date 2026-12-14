"""Bounded engineering trends. Only the supervisor receives new samples, never browsers."""
from __future__ import annotations

from collections import deque
import http.client
import json
import os
import re
import stat


def query_health(state, port):
    """A local probe with no proxy, redirects, command-line secret or control permission."""
    path = state / "monitor.token"
    with os.fdopen(os.open(path, os.O_RDONLY | os.O_NOFOLLOW | os.O_NONBLOCK), "rb") as stream:
        info = os.fstat(stream.fileno())
        if (not stat.S_ISREG(info.st_mode) or info.st_uid != os.geteuid() or info.st_nlink != 1
                or stat.S_IMODE(info.st_mode) != 0o600 or info.st_size > 260):
            raise ValueError("请使用当前服务账号的 0600 只读监控令牌")
        key = stream.read(260).strip()
        if not re.fullmatch(rb"[a-zA-Z0-9._~+/=-]{32,256}", key):
            raise ValueError("监控令牌无效")
    http_conn = http.client.HTTPConnection("127.0.0.1", port, timeout=4)
    try:
        http_conn.request("GET", "/api/health", headers={"Authorization": b"Bearer " + key})
        resp = http_conn.getresponse()
        if resp.status != 200:
            raise ValueError(f"监控接口返回 HTTP {resp.status}，请检查端口和状态目录")
        data = json.loads(resp.read(8192))
        if not isinstance(data, dict) or data.get("v") != 1 or type(data.get("ready")) is not bool:
            raise ValueError("监控接口格式不匹配")
        return data
    except http.client.HTTPException as exc:
        raise ValueError("无法读取本机监控状态") from exc
    finally:
        http_conn.close()


class Trends:
    """Access with the launcher lock. One row per observation, updated on acknowledgements."""
    def __init__(self):
        self.rows = deque(maxlen=240)
        self.episode = None

    def update(self, episode, link, profile):
        if self.episode != episode:
            self.episode = episode
            self.rows.clear()
        last = link.get("last")
        if not last or not last.get("cv") or not last.get("current"):
            return
        seq = last["seq"]
        if self.rows and self.rows[-1][0] > seq:
            return
        if self.rows and self.rows[-1][0] == seq:
            if self.rows[-1][-1] == last["state"]:
                return
            self.rows.pop()
        cv = []
        for channel in profile["cv"]:
            pt = last["cv"][channel["id"]]
            cv.append((pt["value"] if pt["known"] else None, pt.get("effective_target", pt["target"]) if channel["role"] == "track" else None))
        mv = []
        for channel in profile["mv"]:
            key = channel["id"]
            positions = [last.get(source, {}).get(key, {}).get("value") for source in ("setpoints", "sent", "actual")]
            mv.append((last["current"][key], *positions))
        self.rows.append((seq, link["lastSample"], cv, mv, last["state"]))

    def series(self, episode, cv, mv):
        if self.episode != episode or not self.rows:
            return []
        if not (0 <= cv < len(self.rows[-1][2]) and 0 <= mv < len(self.rows[-1][3])):
            raise ValueError("未知通道")
        return [(seq, ts, *inputs[cv], *outputs[mv]) for seq, ts, inputs, outputs, _ in self.rows]


def readonly(job, site, lab):
    """Allowlist the live status. No model catalog, commands, revision, archive, paths or broker endpoint."""
    public = {key: job[key] for key in (
        "phase", "stage", "mode", "episode", "steps", "fingerprint", "device", "configured", "mqtt", "stats",
        "architecture", "complete", "weights", "parameters", "warmupMs",
    ) if key in job}
    if public.get("mqtt"):
        public["mqtt"] = {k: v for k, v in public["mqtt"].items() if k not in ("epoch", "targetVersion")}
    if job.get("model"):
        public["model"] = {"name": job["model"]["name"]}
    profile = None
    if site:
        profile = {k: site[k] for k in ("site", "unit", "environment", "cv", "mv", "period_ms", "max_age_ms")}
        profile.update({k: site[k] for k in ("transport", "origin", "delivery", "managed", "source_label") if k in site})
        profile["broker"] = {"tls": site["broker"]["tls"]}
    return {"monitor": True, "lab": lab, "site": profile, "job": public, "models": [], "missing": [],
            "siteEditable": False, "importLimit": 0}
