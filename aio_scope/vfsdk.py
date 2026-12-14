"""Offline VFSDK point mapping only. Addresses are opaque strings, never opened or executed."""
from __future__ import annotations

from . import site

# Allow full-length Unicode addresses for every point and setpoint.
MAX_DRAFT = 1024 * 1024


def parse(payload):
    draft = site.decode(payload)
    fields = ("v", "source", "period_ms", "cv", "mv", "pairing", "gain_sign", "bindings")
    site.require(site.keys(draft, fields) and type(draft["v"]) is int and draft["v"] == 1
                 and draft["source"] == "vfsdk", "请核对 VFSDK 草稿版本、来源和字段")
    site.require(type(draft["period_ms"]) is int and 100 <= draft["period_ms"] <= 3600000,
                 "采样周期应为 100 至 3600000 的整数，单位为毫秒")
    # Validate the same effective model inputs as online profiles, but persist the editable fields.
    site.validate_points(site.configured_points(draft))
    channels = {r["id"]: r["role"] for r in draft["cv"]}
    channels.update({r["id"]: "mv" for r in draft["mv"]})
    bindings = draft["bindings"]
    site.require(isinstance(bindings, list) and len(bindings) == len(channels),
                 "每个 CV 和 MV 都需要一条 VFSDK 映射")
    inputs, outputs = set(), set()
    for row in bindings:
        # A draft may omit unknown addresses. An explicitly provided address must be usable.
        site.require(site.keys(row, ("id",), ("read", "sp", "write"))
                     and isinstance(row["id"], str) and row["id"] in channels,
                     "请核对 VFSDK 映射字段和点名，点名不能重复")
        role = channels.pop(row["id"])
        site.require("sp" not in row or role == "track", "只有跟踪 CV 可以填写 SP 读取地址")
        site.require("write" not in row or role == "mv", "只有 MV 可以填写写入地址")
        for key in ("read", "sp", "write"):
            if key not in row:
                continue
            address = row[key].strip() if isinstance(row[key], str) else None
            site.require(site.text(address, 256),
                         "VFSDK 地址应为 1 至 256 个可打印字符")
            row[key] = address
            if key == "write":
                site.require(address not in outputs, "多个 MV 不能共用同一个写入地址")
                outputs.add(address)
            else:
                inputs.add(address)
    site.require(outputs.isdisjoint(inputs), "写入地址不能与读取地址或 SP 地址相同")
    return draft
