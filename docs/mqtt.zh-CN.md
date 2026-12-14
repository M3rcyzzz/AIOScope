# AIO Scope HTTP / MQTT 接入端协议 v1

本文仅适用于单独选择的 HTTP 或 MQTT 接口，原有 v1 报文保持不变。默认的[中控 DCS · VFSDK](scope.zh-CN.md#vfsdk-离线配点)仅用于离线配点，不连接操作员站，也不要求操作员站发送以下报文。

从工作台「模型接口」复制或下载接入资料，核对接口指纹、模型指纹、采样周期、点名、单位和方向。也可单独复制或下载 HTTP 的 OpenAPI 3.1、MQTT 的 AsyncAPI 3 或当前点表 JSON。接入资料含公开配置 `profile`、接口规范 `spec`、示例 `examples` 和证书信息，私密凭据单独交付。本文的名称与数值都是占位示例，不能作为现场参数或真实执行报文。

## 先接收第一拍

1. 初始化时不授予执行许可。读取 `status`，确认 `online=true`、`profile` 为预期接口。推理时核对 `model`。纯采集时 `model=null`。读取新的 `session` 和 `next_seq`，不要沿用上一轮的指令。
2. 一拍发送一份完整 `observation`。先用 `mode="shadow"` 和 `permit=false`，按真实采样时钟上传目标、实测值、质量和单位。核对状态的 `next_seq` 已递增。仅采集时不返回模型建议。
3. 经现场验收并允许执行后，接入端才上报 `mode="auto"`、`permit=true`。接口须允许下发（`delivery="gated"`）。操作员关闭本地影子模式后，还需在采样新鲜、测量有效、记录正常时单独授权。授权只对后续有效观测生效。
4. 接入端只处理当前会话内有效的 `command`。去重、检查期限、许可和本地约束后，回传实际执行结果。单次只允许一条在途指令。失联、结果不明、许可撤销、执行端拒绝、回执超时或不一致时，保持独立保护和现场接管。恢复通讯后重新核对状态。

「接入端仅观察」（`mode="shadow"`）与工作台的[影子模式开关](scope.zh-CN.md#从影子模式切换到下发)相互独立。新推理会话默认开启本地开关，无需更改报文。切换时保留原始 `mode`。只读接入（`delivery="observe"`）和历史回放锁定开关。收到非自动模式或撤销许可的有效观测后，Scope 暂停新指令。切回自动模式不会恢复授权。

## 选择通道

根路径由前缀、站点和装置组成。工作台新建默认前缀 `aio/v1`。例如站点 `example`、装置 `unit-01`，HTTP 为 `/aio/v1/example/unit-01`，MQTT 为 `aio/v1/example/unit-01`。旧外部 MQTT 文件未填写 `prefix` 时兼容 `aio/m3/v1`。始终以本次下载的接入资料为准。

| 后缀 | 接入端通过 HTTP | 接入端通过 MQTT | 含义 |
| --- | --- | --- | --- |
| `status` | GET | 订阅，保留 | 在线、会话、下一序号、是否授权、在途指令等 |
| `observation` | POST | 发布 | 本拍工程量 |
| `decision` | 读取观测响应内同名字段 | 订阅 | 建议和诊断，禁止直接执行 |
| `command` | 读取观测响应内同名字段 | 订阅 | 全部 MV 的工程量绝对设定值 |
| `ack` | POST | 发布 | 实际执行回执 |
| `control` | POST | 发布 | 仅允许远程暂停 |
| `event` | 看响应、状态和接口日志 | 订阅 | 拒绝、暂停、超时等事件 |
| `openapi.json` | GET | 无 | 当前装置接口定义 |

### HTTP / HTTPS

每个请求使用独立接入令牌 `Authorization: Bearer <token>`。POST 使用 `application/json` 和明确的 `Content-Length`。HTTP/1.1，一次连接处理一个请求。不要带 `Origin`、`Upgrade`、`Expect`、压缩或分块传输。接口供服务进程调用。接入资料中的 cURL 示例已填入本装置地址。下面仅演示如何检查状态，凭据由本机秘密管理工具注入。证书文件需先独立核对。

```sh
curl --fail-with-body --cacert scope.crt \
  -H "Authorization: Bearer $SCOPE_TOKEN" "$SCOPE_BASE/status"
```

`SCOPE_BASE` 包含协议、地址、端口和根路径，不带尾斜杠。GET status 返回状态对象。成功 POST 响应包含 `status`、`duplicate`，按实际情况附加 `decision` 和 `command`。没有 `command` 就没有可执行指令。客户端收到 HTTP 200 不构成执行回执。网络超时后先复查状态，不能假设模型没有推进。

| HTTP 状态 | 接入端处理 |
| --- | --- |
| 400 / 404 / 405 / 413 / 415 | 核对请求头、路径、方法、大小或媒体类型 |
| 401 | 核对接入令牌，管理工作台令牌不可用 |
| 409 | 会话、序号或指令关联冲突，先对齐状态 |
| 422 | 查看响应的 `error`，检查点表、时间、单位和质量 |
| 503 或连接中断 | 暂停执行，确认服务和会话后再恢复接入 |

### MQTT 5

接入端用同一客户端订阅输出和发布输入。QoS 1，Clean Start，Session Expiry 为 0。只有 `status` 使用 retain。先完成订阅再发观测，禁止 retained 输入和离线积压指令。状态在变更和正常运行时刷新，正常空闲刷新约 4 秒，在线状态消息过期时间 15 秒。执行端还需按自身工艺时限判定通讯中断，不能只依据保留状态。

- 托管模式使用工作台签发的 `dcs` 账号和独立密码，同一接口只允许一个接入客户端。不要再用同一账号开启第二个调试客户端。停服时托管 Broker 一起退出。
- 已有 Broker 模式由管理员按装置授予相反方向的逐主题权限。Scope 读入 `observation/ack/control` 三个独立主题，写出 `decision/command/status/event` 四个主题。现场账号只能执行表格中的操作。不要共用身份或使用通配权限。已有 Broker 的 ACL 和证书不会由 Scope 修改。
- Scope 与 Broker 重连建立新推理会话后，影子模式重新开启，授权清空。接入端自己重连时也应先读取新鲜状态，再决定如何继续。MQTT PUBACK 仅代表消息传输确认。MQTT 消息过期属性以秒计，执行端仍须严格检查毫秒级 `expires_at_ms`。

## 报文与点表

使用 UTF-8 JSON，大小上限 256 KiB，不允许重复键、非有限数或额外字段。时间是 Unix 毫秒整数。`session` 由 Scope 分配，`seq` 从 0 起，`request_id` 在本会话唯一。标识用 1 至 64 个英文字母、数字、点、下划线、短横线，以字母或数字开头。质量和单位区分大小写。

### 配置与每拍目标

- [点表和配置](scope.zh-CN.md#点表和时间)中，跟踪点用 `precision` 填单侧精度，区间和扰动点填上下限。省略 `scale` 或填 `null` 时分别取精度、上下限差的一半。`priority` 默认跟踪为 1、其他为 0。显式标度须为正。旧跟踪配置按 `tol` 或 `scale` 读取精度。解析后的 v1 接口仍使用 `scale`、`priority` 和可选的 `tol`，无需放进每拍观测。
- `pairing` 是按 `cv` 行、`mv` 列排列的 0/1 主配对矩阵，未指定填 0。`gain_sign` 按 MV 顺序填写，每个 MV 只有一个主配对方向，未知填 0。点名和单位必须按配置原样传输，无量纲用字符串 `"1"`。
- 每个 CV 每拍都要提供数值 `target`。跟踪点在同一点名下提供实测值 `value` 和本拍目标 `target`。区间和扰动点按约定填参考中点 `(min + max) / 2`。
- 跟踪点的推理 SP 默认跟随 `target`。操作员在工作台[临时调整 SP](scope.zh-CN.md#调整跟踪点的设定值)期间，接入端仍须逐拍上报原始目标。Scope 保留上报值，不向接入端写入 SP。覆盖和恢复跟随均从下一拍生效。

### 观测示例

在「模型接口 → 接入示例 → 观测输入」复制当前点表生成的 JSON。以下为两个 CV 和两个 MV 的结构示例。实际提交必须替换会话、序号、请求 ID、时间和所有点位值。

```json
{
  "v": 1, "session": "00000000000000000000000000000000",
  "seq": 0, "request_id": "reading-0", "ts_ms": 1,
  "mode": "shadow", "permit": false,
  "cv": {
    "LT101": {"value": 42.1, "unit": "%", "quality": "good", "target": 43, "age_ms": 20},
    "TT101": {"value": 50, "unit": "°C", "quality": "good", "target": 51, "age_ms": 10}
  },
  "mv": {
    "FV101": {"value": 37, "unit": "%", "quality": "good"},
    "FV102": {"value": 9, "unit": "m³/h", "quality": "good"}
  }
}
```

- `mode` 取 `auto`、`manual`、`shadow` 或 `fallback`。`permit` 是接入端本拍是否允许执行的布尔值，不需要额外的许可请求或主题。传 `false` 仍可获取建议，已启用的下发会暂停，恢复后需重新启用。历史回放仅限本机只读接入，必须上报 `mode="shadow"` 和 `permit=false`。
- CV 的 `quality` 取 `good`、`bad` 或 `stale`。异常时 `value` 可为 null。`target` 仍需有效数值。`age_ms` 是测量到采样时刻的年龄，另计传输耗时。异常或过期 CV 会标记为未知，不能授权下发。MV 必须提供量程内的最新实测工程值且质量良好。
- 相邻样本时间必须严格递增。小于半个周期会拒绝，大于 1.5 个周期会暂停下发。超过 `max_age_ms` 的观测会被拒绝，未来时间允许的最大偏差为 `min(250, floor(max_age_ms / 4))` 毫秒。
- 只重试完全相同的原请求。同一请求的重试不会推进模型或重发指令，最近一拍可再次返回建议。序号相同而内容不同会被拒绝。重试后按状态核对进度。

## 控制与执行确认

`decision.move` 是归一化建议。每个 MV 的绝对建议为 `clip(实测值 + clip(move, -1, 1) × slew, min, max)`。`slew` 表示每拍允许的最大工程量变化。`command.kind` 固定为 `absolute`。`command.setpoints` 包含所有 MV 的 `value` 和 `unit`。不得再次叠加、转成百分比或将建议直接作为指令。

接入端核对 `session`、`seq`、`request_id`、`command_id`，按 `command_id` 持久去重。每次执行前核对 `issued_at_ms ≤ 当前时间 < expires_at_ms`，有效期同时受指令 TTL 和下一拍采样边界限制。过期不得补发。任一 MV 不可接受时拒绝整组，禁止把部分执行上报为整组成功。

`ack` 回传同一组标识、`v=1`、执行时间 `ts_ms` 和以下两种结果之一。

- `status="applied"` 时带 `setpoints`，按原点名和单位回传全部实际应用值，不带 `reason`。不要直接复写收到的期望值。
- `status="rejected"` 时带简短 `reason`，不带 `setpoints`。拒绝原因最多 128 个可打印字符，勿写敏感信息。

回执执行时间必须在指令有效期内，且 Scope 要在回执时限内收到。传输确认、执行回执、实际回读和下一拍测量分开核对。已发出的指令不能由 Scope 撤回。`control` 只接受带 `v=1`、当前 `session`、`ts_ms` 和 `op="disarm"` 的暂停请求。不存在远程启用下发操作。

出现 `unexpected_step`、`conflicting_step` 或 `wrong_session` 时回到第一步。出现 `awaiting_ack`、`ack_timeout`、`response_unknown` 或 `applied_mismatch` 时，先查实际执行记录和现场状态，再决定是否恢复。通过会话包中的 `decisions.csv`、协议 JSONL 和 Flight 记录按请求 ID 复核。

协议参考 [MQTT 5.0](https://docs.oasis-open.org/mqtt/mqtt/v5.0/mqtt-v5.0.html)、[Mosquitto 配置](https://mosquitto.org/man/mosquitto-conf-5.html)、[OpenAPI](https://spec.openapis.org/oas/v3.1.2.html) 和 [AsyncAPI](https://www.asyncapi.com/docs/reference/specification/v3.0.0)。运行规则以本版 Scope 和所选装置的契约为准。
