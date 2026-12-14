# 工作台与运行记录

## 现场运行

工作台、登录页、离线报告和导出的回放片段统一使用 Tier0 浅色样式，不受系统外观或旧版主题偏好影响。之前导出的独立 HTML 保留原有样式，可用新版从原始记录重新导出。

一个运行目录管理一套活动装置配置。网页可以关闭，推理、采集和已授权的下发会继续运行。看到「状态未知」时先核对服务状态和现场执行端。用「暂停下发」撤销操作许可，确认在途指令结果后再停服。

1. **打开工作台**。首次运行使用 `python3 -I aio-scope.pyz launch --allow-import`。只需配置接口时用 `--allow-config --models /srv/models`。在本机打开 [工作台](http://127.0.0.1:8765/)，选择 `token` 文件。远程操作通过 SSH 转发管理端口，按岗位保管令牌。`monitor.token` 只能值守。
2. **配置模型接口**。选择 HTTP、托管 MQTT 或已有 MQTT。站点、装置和前缀共同决定接入地址。托管模式指定本机一张网卡，默认回环地址只供本机连接。已有 MQTT 填写 Broker 而非推理机的地址。确认数据来源、控制权限、周期和时限。
3. **填写点表**。少量通道可逐行填写，大点表用「从 Excel 粘贴或导入」。确认点名、工程单位、上下限、CV 到 MV 的配对及作用方向。预览检查草稿，不改变当前运行。还可以导入之前下载的接口 JSON，重新填写私有凭据。
4. **校验并预览**。没有权重也能选择仅采集。需要推理时从模型目录选择或导入已冻结的权重，选择分支与设备。检查接口清单、点表顺序和收发方向，再保存并启动。更新正在使用的配置之前先停止实例。更换地址、协议或重签凭据后，要把新资料交付接入方。
5. **交接**。托管接口仅展示一次接入密钥。分别保存密钥和「接入资料」，有 TLS 时核对证书指纹和有效期。发送给接入方的报文结构和错误处理见[协议手册](mqtt.zh-CN.md)。仅保存配置不会监听端口。
6. **核对首拍**。检查测量时间、质量、目标和 MV 实测位置，确认时钟与单位。对比已接收、记录确认、丢失、延迟、在途指令和回执。运行趋势保留最近 240 拍。诊断时可从决策追踪进入对应请求，查看模型输入、中间规划和最终动作。
7. **恢复计划**。在工作台可编辑的在线接口中选择「设为自动启动」。服务重启会验证接口和模型，另起会话且不会恢复下发权限。手动停止会取消这项计划。历史回放不支持恢复计划。通过主机命令指定的固定计划应在主机上管理。

## 点表和时间

Excel 首行使用下列表头。支持逗号分隔或制表符分隔，`paired_mv` 中多个 MV 以 `|` 分隔。数值仅用于说明格式。导入只更改草稿。

```csv
type,id,unit,min,max,role,scale,priority,slew,direction,paired_mv
CV,LT101,%,5,95,track,2,1,,,FV101
CV,TT101,°C,20,80,track,1,1,,,FV101|FV102
MV,FV101,%,10,90,,,,2,1,
MV,FV102,m³/h,0,20,,,,0.5,-1,
```

| 字段 | 填写方法 |
| --- | --- |
| `id`、`unit` | 点名跨 CV 和 MV 唯一，名称和工程单位必须与报文完全一致 |
| `min`、`max` | CV 给定工艺区间，MV 给定绝对设定值上下限 |
| `role` | `track` 跟踪目标，`zone` 区间控制，`dv` 可测扰动 |
| `scale`、`priority` | 按工艺填写正的误差标度和非负优先级 |
| `slew` | MV 每拍允许的最大工程量变化，必须为正且不大于量程 |
| `direction` | 正作用 1、反作用 -1、未知 0 |
| `paired_mv` | CV 关联的 MV。JSON 中 `pairing` 按 CV 行、MV 列排列。`gain_sign` 按 MV 顺序排列 |

支持 1–256 个 CV、1–128 个 MV，二者乘积不超过 8192。实际可用容量取决于模型、硬件和周期，应按真实点数预热、压测。在高级配置中可限定模型指纹，防止加载不匹配的模型。模型指纹和文件 SHA-256 用途不同。前者识别配置与网络参数，后者识别整个文件。

采样周期为 100–3600000 毫秒。输入时效和指令有效期不大于一个周期，回执时限不能短于指令有效期或长于采样周期。时间过紧会触发拒绝或暂停。先核实时钟同步、传输时延、推理耗时和接入端回执，禁止仅为消除提示而放宽时限。

## 初始权限和故障处理

- 新建接口默认锁定为「仅观察」。允许手动启用时仍需观测中包含有效自动模式和现场许可。操作员核对后手动授权，随后新拍才可下发。仅观察和仅采集模式都不会发指令。
- 「等待首拍」表示接口已就绪，尚未收到有效观测。「采样中断」表示最近观测已过期。检查接入端会话、序号、时间、质量和主题方向。历史回放结束后保留最后一拍，等待后续回放输入。
- 「已连接」只表示通讯可用。确认收到 `command`、执行端回执、下一拍实际响应是三个不同事实。网络或记录异常后，先复核现场状态和最后一条指令，再决定是否重新授权。
- 修改已有接口先停服。编辑页可保留匹配的凭据或重新签发，后者将使旧密钥失效。浏览器中失去发布结果时先查询当前状态，避免重复提交。两个操作员同时改配置时，旧版本不能覆盖新版本。
- 推理机续用同一个 `--state`。私有目录保存 `flight.db`、协议日志、操作历史、凭据、接口和模型库。默认 `--max-mib 32768` 分别约束 Flight 与接口日志，`--reserve-mib 2048` 保留磁盘空间。模型、数据库附属文件和临时导出另占空间。优先使用本地文件系统，按实际写入速率安排归档和容量告警。不要在运行中挪走数据库或修改日志。

## 导出、校验和训练

「打包会话」保存当前一致性范围内的推理记录和完整日志行。在线打包时两个记录源可能有短暂进度差，末尾也可能仍有在途回执。正式归档在停服且确认写入后再打包。打开 `manifest.json` 检查会话、来源、记录完整性、拒绝原因和筛选结果，切勿仅按文件是否存在判断能否训练。

| 文件 | 用途 |
| --- | --- |
| `http.jsonl` 或 `mqtt.jsonl` | 本次接口配置的可交付字段、接收的工程量、建议、意图、传输结果、回执和事件。无效输入保留原因、长度及摘要，不保存任意错误载荷 |
| `observations.csv` | 逐拍原始工程量、质量与采样时刻 |
| `decisions.csv` | 推理会话的建议、绝对设定值、实际应用、时延、下一拍和结果 |
| `recording.flight`、`report.html` | 推理原始快照和自包含离线报告。报告显示选定窗口，最多 4096 拍且数据上限 32 MiB，完整记录以快照为准 |
| `training/` | 推理训练候选。检查 `manifest.json` 中的筛选原因和数据来源。仅建议、没有有效执行确认或回执与指令不一致的记录不会成为本接口的确认执行样本 |
| `observed/` | 仅采集时可从连续有效观测中整理相邻 MV 的实测变化。缺少模型依赖时先保留 JSONL 和 CSV。实测变化不能证明是由模型执行 |

两份 CSV 末尾都保留会话、协议、来源、环境和接口指纹。只在来源为 live 且环境为 field 的会话中核对现场样本。长会话超过浏览器导出限制时，在主机或分析机上打包。命令使用完整的 32 位会话 ID，将 `EPISODE` 换成实际值，输出选用未占用路径。

```sh
state="$HOME/.local/state/aio-scope/factory"
python3 -I aio-scope.pyz health --state "$state" --check
python3 -I aio-scope.pyz bundle --state "$state" --episode EPISODE --out session.zip
python3 -I aio-scope.pyz sync --db "$state/flight.db" --out archive.flight
python3 -I aio-scope.pyz verify --db archive.flight
```

解压推理包后可在分析机复算。使用与采集时匹配的发布权重、分支、依赖、计算设备和精度。记录了 CPU 线程数时复算会限制线程数。`--atol 0` 表示要求逐项一致，跨设备结果可能有浮点差异。

```sh
python3 -I aio-scope.pyz verify --db recording.flight
python3 -I aio-scope.pyz replay --db recording.flight --checkpoint release.pt --atol 0
python3 -I aio-scope.pyz dataset --db recording.flight --actions applied --out confirmed
```

仅采集会话可在装有依赖的分析机执行 `python3 -I aio-scope.pyz bundle --journal mqtt.jsonl --out observed.zip`。HTTP 改用 `http.jsonl`。不要把回放、联调、仅观察和真实执行混合作为训练标签。详细数据结构、缺口和复算条件见 [Flight 手册](flight.zh-CN.md)。

## 本机应用调用

选择「本机推理服务」，加载模型后从同一用户下的应用调用工作台显示的 `infer.sock`。一套实例使用一个持续存在的客户端。`spec` 和 `obs` 分别来自应用现有的 `PublicSpec` 和模型观测。每拍只调用一次。执行结果尚不确定时不要自动重试有状态推理。

```python
from aio_scope.predict import AIOClient

client = AIOClient(socket_path)
episode = client.reset(spec)
proposal = client.act(obs, context={"request_id": request_id})
ticket = client.ticket
```

已有发送证据时用 `client.feedback(ticket, sent=sent_move)`，收到实际执行证据后用 `client.feedback(ticket, applied=actual_move)`。这里的动作沿用模型归一化单位。对现场 HTTP / MQTT 使用工程量绝对值。若另一进程已负责推理，仅需接入 SDK，可由管理员在校验过的解压目录中执行 `sudo ./install.sh INFERENCE_USER` 安装独立旁路采集器。按[部署和权限说明](flight.zh-CN.md)接入。该安装器提供 `rollback` 和 `uninstall`，不自动操作原推理进程。

## 重新构建工作台

预编译工作台随应用发布，运行时无需联网。UI 源码使用 [Tier0 Design System](https://github.com/FREEZONEX/Tier0-Design-System) 的设计令牌、字体和组件。使用 Node.js 22.12+ 与 npm，在仓库根目录执行。设计系统可以放在相邻目录，或用 `TIER0_DESIGN_ROOT` 指向已有副本。

```sh
git clone https://github.com/FREEZONEX/Tier0-Design-System.git ../Tier0-Design-System
git -C ../Tier0-Design-System checkout --detach 09f8569cba62b2ab60440cd4a266f8d90dc29bb2
cd scope-ui
npm ci
npm run build
cd ..
python3 scripts/build_scope.py --out build/scope
```

开发时先启动本机工作台，再在 `scope-ui` 执行 `AIO_SCOPE_API_PORT=8765 npm run dev -- --host 127.0.0.1`。Vite 仅用于本机开发。发布时使用独立包内置的静态资源。不要把任何站点凭据、真实点表、模型权重、令牌文件、运行数据、会话包或截图放入源码树。
