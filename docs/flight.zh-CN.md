# AIO Scope · M2 / M3 采集与复算

AIO Flight SDK 记录每次控制器调用的输入、推理过程和建议。Scope 的 `collect` 进程把记录写入本机数据库，`view` 进程只读展示。两者可以分别启停。工作台无需再次调用在线模型，采集器也不连接 DCS。

Scope 自己托管模型时按[工作台说明](scope.zh-CN.md)加载 M2 或 M3。启动器在第一拍之前绑定采集器。使用 [HTTP 或 MQTT](mqtt.zh-CN.md) 时，Scope 记录传输结果和执行端回执。传输确认与实际执行分开记录，原始工程量和回执保存在同一会话的协议日志中。

**先确认推理进程有没有记录出口。** 已加载本版控制器的进程可以在两次调用之间挂接，无需重置模型。旧进程如果没有出口，需要在正常发布时引入本版控制器。未接入前的调用、服务未收到的测点和执行回执无法补录。需要从头复算时，应在会话开始前启用采集，另行保留匹配的权重。

Ubuntu 安装、升级、令牌和 SSH 转发见 [AIO Scope 部署与使用](scope.zh-CN.md)。下文的 `aio-scope` 是安装后的命令，在仓库根目录可用 `python -m aio_scope`，拿到独立包可用 `python3 -I aio-scope.pyz`。独立包中的采集、只读查看和诊断快照可用 Python 3.10+ 运行。推理复算和生成训练片段需另装模型依赖。复算与导出训练集需要 PyTorch 和 NumPy。

| 任务 | 命令 |
| --- | --- |
| 检查是否在收数 | `sudo -u aio-flight aio-scope status --max-idle 60` |
| 检查指定装置及执行回执 | `sudo -u aio-flight aio-scope status --stream unit-01 --max-idle 60 --applied-grace 30` |
| 按请求带走前后各 60 步 | `sudo -u aio-flight aio-scope pack --request REQ_ID --out /var/lib/aio-flight/case.zip` |
| 导出当前库的完整快照 | `sudo -u aio-flight aio-scope export --out /var/lib/aio-flight/site.flight` |
| 在分析机逐拍查看快照 | `python3 -I aio-scope.pyz open site.flight` |
| 用对应权重复算一次会话 | `python3 -I aio-scope.pyz replay --db site.flight --checkpoint policy.pt --episode ID` |
| 生成训练片段 | `python3 -I aio-scope.pyz dataset --db site.flight --out train` |

表中的秒数按实际推理周期和回执时延调整。会话 ID 可以写唯一前缀。未指定会话或请求时，`pack`、`report` 和 `replay` 选最近一次收到推理调用的会话，`export` 和 `dataset` 选全部会话。多台装置共机时优先指定 `--episode`。快照、诊断包、报告和训练目录均不覆盖同名产物。

## 1. 核对一段现场记录

用原服务的请求号核对同一拍的输入、模型建议、服务发送和执行回执。只有原服务提供的字段才有对应证据。界面从第 1 拍计数，原始 `step` 从 0 开始。如果服务由 Scope 管理，可在「现场运行」打包会话，或用完整会话 ID 在主机执行以下命令。

```sh
state="$HOME/.local/state/aio-scope/factory"
python3 -I aio-scope.pyz bundle --state "$state" --episode FULL_SESSION_ID --out session.zip
```

解压后先校验 SHA256SUMS，核对 manifest.json 的输入拍数、推理拍数、筛选统计和记录状态。推理会话的 recording.flight 可用 `verify` 检查缺口，用 `replay` 加载对应发布权重复算。只采集时没有推理快照和执行回执，MQTT 工程量在 mqtt.jsonl 与 observations.csv。完整交接在停止会话、处理在途消息后进行。在线采集和分析使用不同的进程。

已有推理进程使用下文的接入方式。启用前的历史不会补录。

## 2. 确认采集和查看权限

同账号联调用 `aio-scope run`，按终端提示把 `AIO_FLIGHT_SOCKET` 和 `AIO_FLIGHT_UID` 传给推理进程。默认工作目录是 `~/.local/state/aio-scope`。退出会同时停止该次启动的采集和查看进程。已有采集器时，在有权读取记录的账号下用 `aio-scope view --db /路径/flight.db --port 0` 单独启动查看器。一个数据库只允许一个写入进程。

外部服务按[部署手册](scope.zh-CN.md)用 `install.sh` 安装旁路采集。安装程序保留独立采集账号 `aio-flight` 和下面的路径，不修改或重启推理服务。

| 路径 | 用途 |
| --- | --- |
| `/run/aio-flight/feed.sock` | 采集器的本机 Unix 流套接字，目录 0750，套接字 0660 |
| `/var/lib/aio-flight/flight.db` | 本机持久数据，目录 0700，文件 0600。运行时还有 WAL、共享内存、锁和心跳文件 |
| `/etc/aio-flight/receiver.env` | 允许发送的账号 UID `SENDER_UID`、容量上限 `MAX_MIB` 和预留空间 `RESERVE_MIB` |
| `/etc/aio-flight/inference.conf` | 推理服务可选的 systemd 配置片段，安装时不激活 |
| `/run/aio-scope/token` | 查看器的私有访问令牌，推理端无需读取 |

```bash
sudo systemctl status aio-scope-collect.service aio-scope-view.service --no-pager
sudo -u aio-flight aio-scope status --check
```

刚安装时，`status --check` 可以在还没有任何推理记录时通过。接入后再用 `--max-idle` 检查近几拍的调用。查看器只监听 `127.0.0.1:8765`，对记录目录只读，无法访问采集套接字。采集单元只允许 `AF_UNIX`，使用独立网络命名空间，禁用设备访问，限制内存和任务数。两边通过 [Linux 内核凭据](https://man7.org/linux/man-pages/man7/unix.7.html) 核对 UID，发送端在发出第一帧前检查接收者。同一 UID 的其他进程仍可能构造记录，应使用专用账号并保护主机。具体隔离措施见 [systemd 执行环境](https://www.freedesktop.org/software/systemd/man/latest/systemd.exec.html) 和 [资源控制](https://www.freedesktop.org/software/systemd/man/latest/systemd.resource-control.html)。

`watch` 用于轻量 Publisher 数据报，与 Flight 流套接字协议不同。已接入 Flight 的进程无需另开转发脚本或重复上报。

## 3. 在推理进程中接入 AIO Flight SDK

按原有发布流程比对本版控制器和 Flight SDK 的源码。离线包的 integration/ 提供控制器、网络、观测编码、SDK 和接口参考源文件。它们供应用集成，查看、报告和分析使用完整独立包。已有自定义控制器时不要直接覆盖线上文件。绕过控制器直接调用网络的进程不会自动进入记录路径。

### A. 随推理服务启动

服务已经调用 `ctl.reset(spec)` 并持续调用 `ctl.act(obs)` 时，可以用环境变量启用决策记录。把示例单元名换成真实名称，在下次发布时应用配置。先检查同名 drop-in，保留原配置。

```bash
unit=inference.service
sudo install -d -m 0755 "/etc/systemd/system/$unit.d"
sudo cp -n /etc/aio-flight/inference.conf "/etc/systemd/system/$unit.d/90-aio-flight.conf"
sudo systemctl daemon-reload
sudo systemctl cat "$unit"
```

该片段设置 `SupplementaryGroups=aio-flight`、`AIO_FLIGHT_SOCKET` 和 `AIO_FLIGHT_UID`，在**下次进程启动**时生效。为每个独立控制器指定不同的 `AIO_FLIGHT_STREAM`，取值为 1–96 个可打印字符，默认 `m3`。同进程多控制器可分别显式传入 `Flight`。

通过容器运行时，只向推理容器挂载套接字目录，校准宿主机的 UID/GID 映射，不挂载记录库。先在相同配置的测试实例验证读写权限。未设置 `AIO_FLIGHT_SOCKET` 且未显式传入记录器时默认关闭采集。`flight=False` 强制关闭。

启动时检查 `ctl.flight` 和 `ctl.flight_error`。若绑定失败，例如自定义网络的 `forward_step` 不接受 `_trace` 参数，控制器仍可运行，`ctl.flight` 为 `None`，错误类型保存在 `ctl.flight_error`。显式调用 `attach_flight` 时，绑定失败会抛出异常，接入方应在生命周期回调中处理。

### B. 在运行中的新版控制器上挂接

服务已有 Python 生命周期回调时，在两个请求之间调用以下代码。要求该进程已经能访问套接字。`spec` 是当前会话正在使用的 `PublicSpec`。绑定时会对实际参数和配置做一次 SHA-256 计算，GPU 模型需要读回参数，安排在非关键路径。

```python
import pwd
from aio.flight.client import Flight

uid = pwd.getpwnam("aio-flight").pw_uid
tap = Flight("unit-01", receiver_uid=uid)
ctl.attach_flight(tap, spec)
# 之后照常调用 ctl.act(obs)。挂接不会调用 reset。
```

以上示例使用 systemd 部署的账号和套接字。同账号联调时，导入 `os`，改用 `Flight("unit-01", path=os.environ["AIO_FLIGHT_SOCKET"])`，默认校验当前账号的 UID。中途挂接保留模型的记忆和步号，挂接前的步数记为 `before_attach`。

如果需要从头记录，先从 aio.controller 导入 AIOController，新建控制器时用 `AIOController(net.eval(), flight=tap)`，再正常 `ctl.reset(spec)`，与上面的挂接选一种。请在工作进程 fork 完成后创建控制器。每个串行控制器使用一个独立的 Flight。固定每个批内位置对应的装置，换通道、单位、排列或批内装置时按模型要求重新 reset。更换或原地更新权重、修改网络配置、切换训练模式时重新建立控制器和记录器。指纹是绑定时的快照，采集器不会每步扫描全部参数。

### C. 有服务回执时补全动作链

以下代码都是推理服务内的调用。保留该步的 `ticket`，异步回执可以延迟、倒序，甚至跨过下一次 reset。每种回执同一步只发一次。只提供服务**已经持有**的证据。下例中的变量来自现有请求和回执，缺少的上下文字段直接省略。

```python
proposal = ctl.act(obs, context={
    "request_id": request_id, "sample_ns": sample_time_ns,
    "mode": mode, "quality": quality, "phase": phase, "batch_id": batch_id,
})
tap = ctl.flight
ticket = tap.ticket if tap is not None else None

# 各自在原服务已有发送值或执行回执时调用。缺任一项就跳过相应调用。
if ticket is not None and sent_move is not None:
    tap.feedback(ticket, sent=sent_move, mode=mode)
if ticket is not None and confirmed_move is not None:
    tap.feedback(ticket, applied=confirmed_move, mode=mode, actor=confirmed_actor)
```

`proposed` 是模型建议，`sent` 是服务实际发出的指令，`applied` 是服务确认已执行的增量。三者必须采用同一公开 MV 顺序、相同批形状和单步限幅单位。绝对工程量要先用该步 `(确认后位置 - 动作前位置) / mv_slew` 换算。不要把采纳建议、成功写入、发送成功或下步位置变化当成执行回执。没有回执时照常记录。**不为补全标签去读 DCS。**

`context` 只允许表中字段，按一次完整请求记录。同一批各装置模式不同时应分开控制器。请求 ID 和原因用不含密钥、人员或客户信息的短码。

| 字段 | 约定 |
| --- | --- |
| `request_id`、`phase`、`batch_id`、`reason` | 最长 192 个可打印字符。分别为请求、工况阶段、批号和原因码 |
| `command_id` | 发送与回执共享的控制指令标识，最长 192 个可打印字符 |
| `sample_ns` | 样本 Unix 时间，正整数纳秒。缺省时保留主机墙钟和单调时钟 |
| `mode` | `auto`、`manual`、`shadow`、`fallback` 或 `unknown` |
| `actor` | `m2`、`m3`、`operator`、`pid`、`other` 或 `unknown`。仅填服务确知的来源，自动模式本身不能证明动作来自模型 |
| `quality` | `good`、`bad`、`stale` 或 `unknown` |

非法上下文被替换为 `quality=bad` 和 `reason=invalid_context`，决策仍可诊断。无效的通道定义会留空。监控 `ctl.flight_error` 与 `tap.stats()` 的 `invalid_contexts`、`invalid_specs`、`queued`、`retries`、`dropped`、`unconfirmed` 和 `last_error`。`feedback()` 返回真表示进入发送队列。在控制循环外检查 `flush()`、`acked` 和丢失计数，必要时按会话和步号核对库中实际记录。

退出服务或停止采集前，先收完已知的延迟回执，再在控制循环外排空。

```python
tap = ctl.detach_flight()
if tap is not None and not tap.close(timeout=5):
    print(tap.stats())  # 接入原服务的本地监控
```

单独停接收器时，模型仍继续运行并使用有限缓存。要彻底关闭采集开销，请在服务内脱离或下次发布时移除启用配置。

## 4. 定位请求和交接记录

先在工作台选会话，按请求 ID、批号、阶段或拍号查找。工作台最多列出 16 个会话，每个会话显示最近 1,200 拍。批内位置 `--lane` 从 0 开始，默认 0，启动时指定。要核对其他批内位置或较早的会话，可在分析机执行 `python3 -I aio-scope.pyz open site.flight --episode EPISODE --lane 1`，此例要求原批次至少有两个样本。

工作台按成功决策绘图，异常调用要结合 `status` 和诊断报告核对。缺少匹配的 `PublicSpec`、选定样本不存在、单拍展示数据超过 65,536 字节等情况可能导致某拍无法显示。界面的窗口和筛选不会删除原始记录。浏览器导出的 HTML、JSON 和 CSV 只保留展示内容，复算或制作训练集要保留 `.flight` 文件。

有权读取 Flight 库或快照时，可在「导出」中选「诊断包」。下载时从原始库取数，可能包含定格后新到的回执，不含浏览器标记。网页只允许单样本会话，选区跨度最多 240 步，原始事件合计不超过 16 MiB。批量推理、含推理异常的选区、更大窗口或需要复算历史时，用下文的 `pack` 命令。打开诊断包时先解压，交给 `open` 的文件是包内的 `recording.flight`。

### 从运行中的数据库导出

```bash
sudo -u aio-flight aio-scope status --max-idle 60 --limit 5
sudo -u aio-flight aio-scope verify

# 在运行中按请求 ID 打包，报告聚焦原请求
sudo -u aio-flight aio-scope pack --request REQ_ID --radius 100 --lane 0 \
  --out /var/lib/aio-flight/case.zip

# 或按会话、步号选择闭区间
sudo -u aio-flight aio-scope pack --episode EPISODE --first 100 --last 300 \
  --out /var/lib/aio-flight/by-step.zip

# 导出整个库，不要在运行时单独复制 .db
sudo -u aio-flight aio-scope export --out /var/lib/aio-flight/site.flight
```

导出的数据库和 ZIP 都含工艺数据。正式环境优先输出到权限 0700、归属 `aio-flight` 的独立归档盘。记录终端给出的整包 SHA-256，用获准的本地方式转交。包内只有以下四个文件，解压后执行 `sha256sum --strict -c SHA256SUMS`。

| 文件 | 内容 |
| --- | --- |
| `recording.flight` | 选定会话与时间窗内的记录，**包括整批所有装置**。按批内位置筛选只作用于报告 |
| `report.html` | 单文件离线时间线。可切换 CV、MV，筛事件，按左右键，缩放，查看单步特征与规划迭代值，导出选定曲线 CSV |
| `manifest.json` | 源库读取截止位置、摘要链、原始选区、报告选区、模型指纹和事件统计 |
| `SHA256SUMS` | 上述三个文件的 SHA-256 |

打开 `report.html` 后，在侧栏筛选并选择事件，图表会切到相关通道。相邻步上同类型、同通道的事件合并为一段。同一步可能有多种事件，「上个事件」和「下个事件」会逐项定位。用左右方向键逐条查看现有记录，切到「单步数据」检查全部通道或原始字段。「模型与通道」包含会话标识、模型指纹和通道定义。

「导出 CSV」只导出当前图中选择的 CV、MV 以及显示的原始步范围，时间列 `time_ns` 按整数文本写出，缺测留空。缩放「前后 20 步」按原始步号取范围，不跨缺口补齐样本。继续训练请使用 `dataset` 和原始记录。工作台、报告所需的字体和组件随包提供，离线打开时不连接推理服务。

**需要复算这一段决策时**，给 `pack` 加 `--with-history`。HTML 仍聚焦所选窗口，原始文件会额外包含从复位到窗口末步的所有批次数据。中途接入、缺步或曾经推理失败时会拒绝该选项，仍可去掉选项导出诊断窗口。权重始终单独保管。请先确认允许带走这段更长的历史。

一个 ID 命中多次时要指定 `--episode` 或改用步号，工具不会按时间猜测关联。打包和导出开始时固定已提交的记录上限，之后到达的延迟回执需要重新导出。报告和原始数据用同一截止位置。报告最多显示 4096 步，默认取尾段，并按约 32 MiB 的展示数据预算缩短。明确给出首尾的过大窗口会提示缩小范围。对长会话，优先整库 `export`，再根据需要生成报告。

在分析机单独生成报告可用 `python3 -I aio-scope.pyz report --db site.flight --episode EPISODE --lane 0 --out view.html`。若要从完整快照裁出一段原始记录，可用 `python3 -I aio-scope.pyz export --db site.flight --episode EPISODE --first 100 --last 300 --out window.flight`。`export` 按步号裁剪时必须指定会话。

### 判断有没有漏采

- `status` 读库得到的 `records` 为本次查询位置。`receiver` 每 2 秒更新，可能稍落后。`--check` 会检查心跳、磁盘保护、拒绝记录、最新一次推理是否失败和最近会话的缺口。`--max-idle N` 额外检查最近一次决策或异常的**接收时间和调用时间**，积压的旧数据不能掩盖当前停采。拒绝计数在接收器重启后重新累计。
- 多路共机时给每个独立控制器不同的 `AIO_FLIGHT_STREAM`，按名称逐个执行 `status --stream unit-01 --max-idle 60`。`--stream` 精确匹配，筛选最近调用和会话。单独使用 `--stream` 只筛选和列出问题。自动巡检须加 `--check`、`--max-idle` 或 `--applied-grace`，找不到该装置时才会返回非零状态。接收器健康、存储和总记录数仍是共用值。其他流的新决策、同一路的延迟回执均不会刷新本路的推理时间。监测方法参考 [Prometheus 的采集建议](https://prometheus.io/docs/practices/instrumentation/)。
- 仅当该路每次成功决策都应有执行回执时，加 `--applied-grace 30`。从决策被接收的时间起等 30 秒。最近会话中已收到、尚在等待、超时未收到分别显示为 `received`、`pending`、`overdue`，超时会返回非零状态并列出最早缺回执的步号。逆序补齐后自动恢复。按接收顺序倒查到 64 次已过等待期的决策或会话开头，最多检查 4096 次，超过扫描预算也会报警。此检查只核对同会话同步号的回执是否到达。整库缺发送和缺执行回执的决策数见 `verify` 的 `decisions_without_sent`、`decisions_without_applied`。训练资格由 `dataset` 另行判断。
- `verify` 对已保存记录检查类型、张量形状、内容摘要、顺序、索引和摘要链。成功表示这些记录自洽。`open` 是未收到结束标记的会话数，`missing` 是从复位到已知边界未记录的决策步数，包含 `before_attach` 和裁剪掉的前缀。`pack` 的 `selection.missing_in_window` 仅算窗口内缺步。在 `status` 的 `sessions` 里，`dropped` 是该发送器报告的累计丢失**事件**数的最大已知值，回执也可能丢失。`unmatched_feedback` 是找不到对应决策的回执数。未收到结尾时不能知道真实尾长。摘要链能发现意外损坏，无法抵御能重写库和清单的特权用户。
- `ms` 是主机观察到的控制器调用时长，不含记录快照和送达耗时。GPU 异步计算时不能直接当作内核执行时间。时间间隔优先用 `sample_ns`，无样本时间时用主机单调时钟。离线诊断报告按 UTC 显示，工作台按浏览器本地时区显示。
- 模型建议、发送值、确认执行值和下一步观测位移独立展示。位移按相邻两次 MV 位置差除以本步限幅，遇到步号、时间、位置历史或工况不连续会断开。执行差异只表示值不同，不推断根因。
- 报告展示 `surprise` 的内部编码值，测量缺失时曲线断开。未测、时间异常、质量异常、动作饱和、区域越界、服务调整、手动、回退、影子模式、推理异常和超周期等事件供人工排查。单一指标不能证明工艺或设备故障。

### 持续积累训练数据

长期运行时用 `sync` 向另一块本地盘上的**同一个归档**补数据。目标目录归采集账号所有，其他账号不可写。先让现场提供专用挂载点。下面的命令假设 `/mnt/records` 已挂载，目录只需创建一次。

```bash
sudo install -d -m 0700 -o aio-flight -g aio-flight /mnt/records/flight-data
sudo -u aio-flight aio-scope sync --out /mnt/records/flight-data/history.flight
sudo -u aio-flight aio-scope verify --db /mnt/records/flight-data/history.flight
```

第一次复制当前已提交的全部事件。以后重复第二条命令只追加新增事件，包括落在早期决策上的延迟回执。无变化时返回 `added=0`。归档可直接用于 `report`、`pack`、`dataset` 和 `replay`。每次开始先核对已归档的最后一个摘要与源库相同位置是否一致，拒绝把不同来源、较短的源或普通快照拼在一起。新一卷源库使用新的归档文件名。

归档以 128 条事件或约 4 MiB 为一批，使用 [SQLite 回滚日志与原子提交](https://www.sqlite.org/atomiccommit.html)。若传输意外停止，保留已有附属文件，在同一位置重跑 `sync`，从已提交的边界恢复。同步只校验新增部分和上次提交点，交接前仍要对归档执行全量 `verify`。停止写入后再拔盘，归档不会清理源库。

### 具体保存了什么

一次请求有一个 `(episode, step)`，step 从复位后 0 开始，按控制器调用增加。每次 reset 更换会话 UUID。每类事件只接受一条，完全相同的重传幂等，冲突拒绝。`end.step` 是结束时的下一步编号。协议为 4 字节大端长度加版本化 JSON。张量保留小端 dtype、形状和原始二进制字节的 Base64，保留非有限值供排查。没有 pickle、RPC 或下控命令。

| 分层 | 数据 |
| --- | --- |
| 公开观测 | `hflash.protocol.obs.OBS_KEYS` 的全部 24 个字段，含上次读数和目标、掩码、年龄、上下限、配对矩阵、符号、单步限幅、采样周期。兼容未传 `cv_tol` 的调用 |
| 决策依据 | `previous`、`x_cv`、`x_mv`、`x_pair`、`x_cm`、`x_mm`、`x_sign`、`dy_hat`、`surprise`、每轮 `plan_i`、`mu`、`log_std` 及返回值 `proposed` |
| 运行环境 | 公开通道定义、名称和单位、配置与有效权重的联合 SHA-256、Torch 版本、设备、AMP、分批参数、PID、主机时间和单调时间、可选上下文 |
| 服务证据 | 可选的 `sent`、`applied`、对应上下文和接收时间。推理抛错时记录可采的公开输入与异常类型，原异常继续向调用方抛出 |

记录不包含原始网络报文、密钥、其他业务字段、权重、隐藏缓存或梯度。只收到归一化输入就保留归一化值，无法还原服务没有提供的工程量。在可导入 `aio.flight` 的 Python 环境中，用只依赖标准库的读取器追溯一条原始记录。

```python
from contextlib import closing
from aio.flight import wire
from aio.flight.store import Reader

with closing(Reader("site.flight")) as db:
    episode, step = db.locate("REQUEST_ID")
    decision, sent, applied = next(db.steps(episode, step, step))
    print(wire.values(decision["arrays"]["proposed"]))
```

## 5. 在分析机复算和生成训练集

`open` 只读取已有结果。`replay` 在独立进程里加载权重、从复位点重新推理。`dataset` 把符合条件的片段写成训练集，不训练模型。不要在推理机的在役模型上做训练。只打开可信的权重和数据。

将 `aio-scope.pyz` 和已校验的快照放到分析机。独立包包含复算和制作训练集所需的模型代码，无需 AIOGym2 仓库。选择已安装 PyTorch 和 NumPy 的 Python 环境，先确认 [隔离模式 `-I`](https://docs.python.org/3/using/cmdline.html#cmdoption-I) 下也能导入这两个包。复算还需要与记录匹配的权重文件。用实际会话 ID 或唯一前缀替换 `EPISODE`。

```bash
python3 -I aio-scope.pyz verify --db site.flight
python3 -I -c 'import torch, numpy'
python3 -I aio-scope.pyz replay --db site.flight --episode EPISODE --checkpoint policy.pt
python3 -I aio-scope.pyz dataset --db site.flight --episode EPISODE --out train
```

### 复算差异

`replay` 采用 [PyTorch 限制反序列化的权重读取](https://docs.pytorch.org/docs/stable/notes/serialization.html)，要求已更新安全补丁的 PyTorch 2.6 或更高版本，只接受匹配的 M2 或 M3 配置和权重。启动器会记录 `policy` 或 `policy_ema`，复算默认沿用当时的选择。旧记录默认用主权重，可用 `--weights policy_ema` 指定 EMA。网络配置和实际参数的指纹用于复算校验，文件 SHA-256 则用于区分不同封装的权重包。从复位点按原分批方式逐次计算，校验输入编码、上次建议、各规划阶段、预测和最终动作。中途挂接、截去开头、内部有缺口、有异常、训练模式或指纹不符都会拒绝精确复算。完整前缀尚未结束时可复算已收到的部分，`complete=false` 表示尚无结束标记。默认使用 CPU 和绝对误差 `1e-5`。`--device cuda` 可在有 CUDA 的分析机尝试原精度。跨硬件和精度可能出现差异，优先复原现场环境。`--atol 0` 检查数值完全相等。超过阈值会返回非零状态，保留第一个分歧的步、通道、索引、原值、复算值和各通道最大误差。

### 筛选训练片段

启动器的每个训练分段在 `manifest.json` 中保留 `launch`，含运行方式、权重分支和文件 SHA-256。MQTT 模式在 `launch.mqtt` 中保留站点、装置、环境和公开配置指纹，本机联调标记为 `phase=scope.mqtt.bench`，现场标记为 `phase=scope.mqtt.field`。训练导出拒绝把这类仿真与其他来源自动合并，请按 `--episode` 分别导出。同一条运行中切换来源需要先复位。旧记录缺少标记时无法据此认定为现场数据。

`dataset` 默认仅用 `applied`。训练特征沿用当时编码的上一条**建议**，标签使用确认执行动作的规范方向。运行模式未提供时保留 `unknown`，不能推断自动运行。优先在接入时给出明确模式。拒绝已知的非自动运行、人工或其他控制器的操作、坏质量、未知有效 CV、无效标度、非有限数值、回执维度或身份冲突。按会话、批内位置、步号、时间、工况、动作来源、配置和读数连续性切段，不跨缺口插值。默认保留 17–512 步的片段，可用 `--min-steps` 和 `--max-steps` 调整。输入或模式在一批内变化时，发送方应按真实边界复位。短片段、无回执等剔除计数随命令输出，零可用片段时返回非零状态。

独立采集的现场日志在没有模型的情况下也可整理。将已验证的会话包解压到分析机，用 `python3 -I aio-scope.pyz bundle --journal mqtt.jsonl --out movement.zip` 重建。连续且质量正常的自动工况按 `(u[t+1] - u[t]) / slew` 生成实测移动标签，过滤无效读数、断流和超限片段，保存到 `observed/`。`episodes("observed", allow_observed=True)` 才能读取这类片段。它们没有模型建议或服务回执，不可和已确认执行的标签混算。

推理会话没有执行回执时可以显式选择 `python3 -I aio-scope.pyz dataset --db site.flight --actions observed --out movement`。每段最后一步没有下一次观测，无法生成标签。它估计的是相邻已观测 MV 位移，会受到人工操作、底层控制回路、执行滞后等影响，不能替代已确认动作。读取时必须再次显式传入 `allow_observed=True`。两种来源应分开保存和评估。

以下 Python 示例在可以导入 `aio.flight` 和 `aio.field_adapt` 的训练环境中执行。

```python
from aio.flight.training import episodes

for ep in episodes("train"):
    print(ep.cv_obs.shape, ep.mv_obs.shape, ep.a_can.shape)
    # ep 是 aio.field_adapt.FieldEpisode，可供离线的 OnlineFieldLearner 使用
```

输出含 `manifest.json` 和分段 NPZ，每个文件带 SHA-256，读取时使用 [NumPy 禁用 pickle 的模式](https://numpy.org/doc/stable/reference/generated/numpy.load.html)。清单记录来源、模型和装置、会话、批内位置、首尾步号、模式、时间依据和剔除计数。划分训练集和验证集时先按装置、批号与完整会话分组，再分配片段，避免同一过程的相邻窗口泄漏。Flight 不会把任何候选权重写回服务。

## 6. 资源、故障和回退

1. 采集默认关闭。开启后，推理线程整理元数据、复制本次需要的张量并放入本进程有界队列。套接字收发和写盘不在推理线程上执行。CPU 原地复用输入不会改写已排队的记录。CUDA 使用当前流克隆与 [CUDA Event](https://docs.pytorch.org/docs/stable/generated/torch.cuda.Event.html)，后台线程等待完成，再转到主机、编码和发送。会消耗内存、显存与计算时间，不能据此假设满足现场实时预算。
2. 每个控制器的等待队列默认最多 256 条事件、32 MiB 原始数组，另有一条正在发送。显式创建 `Flight` 时可以通过 `capacity` 和 `budget`（字节）调整，实际内存还包括快照、编码缓冲和对象开销。每帧上限 8 MiB，含编码开销。每个接收器最多 32 个连接。短时断线指数退避并按序重试。队列满时淘汰最早尚未发送的事件，模型继续运行。信号过大、编码失败、被拒绝、进程被强杀或机器断电时可能丢失未确认数据。关闭前检查 `close()` 返回值。`flush()` 仅说明队列排空。
3. 接收器采用单写者、[SQLite WAL](https://www.sqlite.org/wal.html)、`synchronous=FULL`，提交成功后才回一个字节的确认。只用本地文件系统。请安装 Ubuntu 提供的 SQLite 修复更新。不要附加第二个写入进程、手工 checkpoint 或复制运行中的裸库。采集器正常退出时尝试切回回滚日志模式。遇到长时间读事务或异常停机，保留所有附属文件，重启采集器后再检查数据库和只读查看器。按会话导出会重新建立选区摘要链，整库快照应与读取时的源链一致。
4. 默认 32 GiB 上限、2 GiB 预留，包含活动 WAL 的空间检查。空间不足时暂停接受新记录并保留历史，不自动删旧数据。`status --check` 在接近上限、写入暂停、心跳过期等情况下返回非零，日志见 `journalctl -u aio-scope-collect.service`。按一次代表性采集的导出字节数除以覆盖时长估算日增量，导出的临时文件和成品需另留空间。导出与压缩会占用 CPU 和磁盘，优先在低负载时导出到另一块盘。
5. 扩容时可先确认存储空间，调整 `/etc/aio-flight/receiver.env`，执行 `sudo systemctl restart aio-scope-collect.service`。换卷前导出并校验，安排在会话边界，完整保留原目录及其附属文件。若不得不中途换卷，新库只包含后缀，无法从复位点复算。数据均为明文，限制目录访问，按现场要求选用加密卷和保留时限。记录不得提交到代码仓库。

**紧急停采**时执行 `sudo systemctl stop aio-scope-collect.service`，推理端不会等待采集器恢复。只需关闭工作台时，执行 `sudo systemctl stop aio-scope-view.service`，采集继续。要停用两者并取消开机启动，执行 `sudo systemctl disable --now aio-scope.target`。

要终止后台重试，在推理进程中脱离记录器，或移除本次新增的 `90-aio-flight.conf`，执行 `sudo systemctl daemon-reload`，在下次正常发布恢复原配置。回退推理代码请使用原发布物。Scope 的升级、回退与卸载见[部署手册](scope.zh-CN.md)。保留数据库、配置、账号与备份，先用对应版本的工具确认快照可读。
