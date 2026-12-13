"""The endpoint directory and both machine-readable contracts share the worker's point table."""
from __future__ import annotations

from copy import deepcopy
import json
from importlib.resources import files

from . import site


def _object(properties, required=None):
    return dict(type="object", properties=properties, additionalProperties=False,
                required=list(properties) if required is None else required)


def _ref(name):
    return {"$ref": "#/components/schemas/" + name}


def _schemas(p):
    raw = files("aio_scope").joinpath("messages.schema.json").read_text("utf-8")
    schemas = json.loads(raw.replace("#/$defs/", "#/components/schemas/"))["$defs"]

    def channel(kind, row):
        item = deepcopy(schemas[kind])
        item["properties"]["unit"] = {"const": row["unit"]}
        if kind != "cv":
            item["properties"]["value"] = dict(type="number", minimum=row["min"], maximum=row["max"])
        return item

    obs = schemas["observation"]["properties"]
    for name in ("mv", "cv"):
        obs[name] = _object({r["id"]: channel(name, r) for r in p[name]})
    schemas["setpoints"] = _object({r["id"]: channel("point", r) for r in p["mv"]})
    schemas["decision"]["properties"]["move"] = _object({r["id"]: _ref("num") for r in p["mv"]})
    schemas["command"]["description"] = "各 MV 的工程量绝对设定值。按 command_id 去重，过期或无权限禁止执行。"
    schemas["decision"]["description"] = "模型建议，仅供观察。move 为归一化动作，setpoints 为限幅后的建议值。"
    if p.get("origin") == "replay":
        obs["mode"] = {"const": "shadow"}
        obs["permit"] = {"const": False}
    return schemas


def address(p):
    b = p["broker"]
    host = b["host"]
    if ":" in host:
        host = f"[{host}]"
    return f"{host}:{b['port']}"


def _info(p):
    return {"title": f"AIO Scope · {p['site']} / {p['unit']}", "version": "1.0.0",
            "description": f"周期 {p['period_ms']} ms。先读取 status 获取 session 和 next_seq。"
                           "只按 command 执行，decision 仅为建议。observations 使用 Unix 毫秒。"
                           "同一 session 内重试须完整复用原报文，重试不补发控制指令。"}


def openapi(p):
    paths = {}
    schemas = _schemas(p)
    schemas["receipt"] = _object(dict(status=_ref("status"), decision=_ref("decision"),
                                      command=_ref("command"), duplicate=dict(type="boolean")),
                                 ["status", "duplicate"])
    schemas["error"] = _object(dict(error=dict(type="string")))
    for key, path in p["endpoints"].items():
        read = key in ("status", "openapi.json")
        success = (_ref("status") if key == "status" else
                   {"type": "object"} if key == "openapi.json" else _ref("receipt"))
        op = dict(operationId=key.replace(".", "_"), responses={
            "200": {"description": "OK", "content": {"application/json": {"schema": success}}},
            "default": {"description": "请求未获接受，检查 error。重试前先确认 status。",
                        "content": {"application/json": {"schema": _ref("error")}}}})
        if not read:
            op.update(requestBody={"required": True, "content": {"application/json": {"schema": _ref(key)}}})
        paths[path] = {"get" if read else "post": op}
    scheme = "https" if p["broker"]["tls"] else "http"
    return dict(openapi="3.1.2", info=_info(p), paths=paths,
                servers=[{"url": f"{scheme}://{address(p)}"}], security=[{"bearer": []}],
                components=dict(schemas=schemas, securitySchemes={"bearer": dict(type="http", scheme="bearer")}))


def asyncapi(p):
    channels, ops = {}, {}
    for key, topic in p["topics"].items():
        channels[key] = dict(address=topic, messages={key: {"payload": _ref(key)}})
        ops[key] = dict(action="receive" if key in site.INBOUND else "send",
                        channel={"$ref": "#/channels/" + key},
                        bindings={"mqtt": dict(qos=1, retain=key == "status", bindingVersion="0.2.0")})
    server = dict(host=address(p), protocol="mqtts" if p["broker"]["tls"] else "mqtt", protocolVersion="5.0")
    if p.get("managed"):
        server["security"] = [{"$ref": "#/components/securitySchemes/account"}]
    return dict(asyncapi="3.0.0", info=_info(p), servers={"field": server},
                defaultContentType="application/json", channels=channels, operations=ops,
                components=dict(schemas=_schemas(p), securitySchemes={"account": {"type": "userPassword"}}))


def examples(p):
    def midpoint(row):
        return round((row["max"] + row["min"]) / 2, 9)

    meta = dict(v=1, session="<status.session>", seq=0, request_id="sample-0001", ts_ms="<Unix ms>")
    obs = dict(meta, mode="shadow", permit=False,
               cv={r["id"]: dict(value=midpoint(r), target=midpoint(r), unit=r["unit"], quality="good", age_ms=0)
                   for r in p["cv"]},
               mv={r["id"]: dict(value=midpoint(r), unit=r["unit"], quality="good") for r in p["mv"]})
    return {"observation": obs, "control": dict(v=1, session=meta["session"], ts_ms=meta["ts_ms"], op="disarm"),
            "ack": dict(meta, seq="<command.seq>", request_id="<command.request_id>",
                        command_id="<command.command_id>", ts_ms="<执行时 Unix ms>", status="applied",
                        setpoints={r["id"]: dict(value="<执行回读值>", unit=r["unit"]) for r in p["mv"]})}


def handoff(p, certificate):
    """p is always a site.public view. No local paths or credentials included."""
    return dict(profile=p, certificate=certificate,
                spec=openapi(p) if p.get("transport") == "http" else asyncapi(p), examples=examples(p))
