# AIO Scope 在 Ubuntu 上的部署

按装置使用专用的普通账号、状态目录和端口。先约定谁能加载模型、谁能启用下发、谁负责接入端和现场保护。Scope 不修改 DCS、系统防火墙或已有 Broker。

| 需要完成的工作 | 从哪里开始 |
| --- | --- |
| 中控 DCS 操作员站 | 在「模型接口 → 中控 DCS · VFSDK」[离线配点](../../docs/scope.zh-CN.md#vfsdk-离线配点)。计划由 Scope 调用 VFSDK 连接操作员站，当前版本尚未集成 SDK，无法读写现场 |
| 已有 HTTP / MQTT 数据，模型还在训练 | 配置模型接口，选择仅采集。验证首拍、时间戳、单位、质量和历史导出 |
| 已有冻结的 M2 / M3 | 验证并导入权重，先在影子模式下核对模型建议和实际动作 |
| 工厂已有 MQTT 服务 | 使用已有 MQTT。按装置配置 TLS、独立账号和主题权限 |
| 另有进程已在推理 | 见 [Flight 接入手册](../../docs/flight.zh-CN.md)。保留原来的推理进程及其控制路径 |

## 准备运行环境

使用 Python 3.10+，确认本机有 SQLite。部署包自带浏览器资源、Paho MQTT 和 h11。纯采集、工程量 CSV 和离线查看无需模型环境。完整推理、复算和训练片段需要 NumPy 与 PyTorch 2.6+。使用与 CPU 或 GPU、驱动匹配的受信任发行版，隔离网环境提前准备依赖。以下示例中的 `python3` 始终指同一个解释器。

- 托管 HTTPS 或 MQTT TLS 使用 `openssl`。托管 MQTT 还需 `mosquitto` 和 `mosquitto_passwd`。用普通账号运行。检查是否另有系统 Broker 占用了拟用端口。
- 外部 MQTT 要求 Broker 支持 MQTT 5。使用现有 Broker 时无需本机 Mosquitto。
- 管理页面仅监听 `127.0.0.1`。现场端口与管理端口分开，指定实际网卡 IPv4 和独立端口。跨机接入必须使用 TLS。按厂内网络策略只放行指定接入端。两端同步时钟，按采样周期实测传输、计算与回执的总时延。

将同版本 tar.gz 和摘要文件放在空目录，先核对可信发布来源，再检查文件。后续命令在解压出的 `aio-scope/` 中执行。

```sh
umask 077
sha256sum --strict --ignore-missing -c SHA256SUMS
tar -xzf aio-scope-ubuntu.tar.gz
cd aio-scope
sha256sum --strict -c SHA256SUMS
python3 -I aio-scope.pyz --help
python3 -I -c 'import sqlite3, ssl'
```

## 启动和交接

```sh
state="$HOME/.local/state/aio-scope/factory"
models="$HOME/.local/share/aio-scope/models"
mkdir -p "$models"
python3 -I aio-scope.pyz launch --state "$state" --models "$models" --allow-config
```

在本机浏览器直接打开[工作台](http://127.0.0.1:8765/)，无需登录。`launch` 的 [`/monitor`](http://127.0.0.1:8765/monitor) 提供只读视图，不隔离管理权限。

远程访问可在操作员电脑执行 `ssh -NT -L 127.0.0.1:8765:127.0.0.1:8765 user@inference-host`，再打开同一地址。**同机其他账号和能访问 SSH 隧道的人都能操作管理页。** 请勿通过代理公开工作台或共享端口转发。

- `token` 和 `monitor.token` 保留给管理 API 脚本和健康检查使用，浏览器不使用这些文件。令牌文件权限 0600，状态目录 0700。现场 HTTP / MQTT 接入仍需独立认证。
- `--allow-config` 允许通过浏览器配置接口。需要从浏览器导入可信模型时改用 `--allow-import`。无这两个参数时工作台不能改接口。用 `--interface-config` 指定由主机管理的文件会锁定接口编辑。
- 进入「模型接口」，按[操作说明](../../docs/scope.zh-CN.md)填写点表和来源。校验不会启动对外服务。选择仅采集或加载模型，保存并启动后核对实际监听、会话和首拍。只保存时下次需手动启动。
- 托管模式首次签发的接入凭据只展示一次，使用凭据管理器保管。交给接入方的资料包含点名、量程、地址和公钥，按生产资料保管。经独立渠道核对 TLS 指纹。接入方按[协议手册](../../docs/mqtt.zh-CN.md)实施。
- 每次启动或重连建立新推理会话时，[影子模式](../../docs/scope.zh-CN.md#从影子模式切换到下发)默认开启。关闭开关后仍需现场许可和操作员单独授权。关闭网页不会停服或撤销授权。停机前先暂停下发，核对最后的回执和接管情况，再停止并卸载。

托管接口保存在 `$state/mqtt.json`，这个历史文件名也适用于 HTTP。只有外部 Broker 配置使用[主机模板](mqtt.example.json)和[权限示例](mqtt.acl.example)。替换示例域名、端口、点位和路径。模板默认锁定下发，执行权限由现场按需另行配置。

## 模型发布与预检

对来源可信且已完成写入的固定快照操作。不要把训练任务持续更新的文件作为运行时依赖。下例选择主权重，提取 EMA 时只把第一条命令改为 `--weights policy_ema`。导出后的部署文件统一使用 `policy`。保存输出的模型指纹和文件 SHA-256。导出文件不包含优化器或完整训练任务。

```sh
python3 -I aio-scope.pyz export-model \
  --checkpoint /srv/releases/selected.pt --weights policy \
  --out "$models/release.pt"
python3 -I aio-scope.pyz preflight --state "$state" \
  --interface-config "$state/mqtt.json" \
  --checkpoint "$models/release.pt" --device cpu
```

`preflight` 离线校验点表、凭据材料、可选的模型指纹与预热。它不连接 Broker，不验证网络或真实执行。主机管理外部 Broker 时将配置路径改为实际配置文件。指定 GPU 时须在目标机和同一 Python 环境重新验证。

## 作为用户服务运行

先停止前台实例。安装脚本只核对并写入当前账号的用户单元，保留上一版托管单元，不会自动重启。建议使用工作台管理方式，初次运行在线后由操作员在「模型接口」选择「设为自动启动」。该选项固定当前接口、模型文件、分支和设备，手动停止后取消。服务重启只恢复观察，配置或模型不匹配时检查页面提示。

```sh
python3 -I install-factory.py --state "$state" --models "$models" --allow-config
systemctl --user daemon-reload
systemctl --user enable --now aio-scope-factory.service
systemctl --user status aio-scope-factory.service --no-pager
python3 -I aio-scope.pyz health --state "$state"
```

也可由主机以固定命令管理自启动。以下示例替代上面的安装命令。只采集时把 `--interface-model release.pt` 换成 `--acquire`。主机指定的启动计划会在每次服务启动时执行，停机检修时同时停用该计划。

```sh
python3 -I install-factory.py --state "$state" --models "$models" \
  --interface-config /etc/aio-scope/interface.json --interface-model release.pt
```

已启用的用户服务更新单元后执行 `systemctl --user daemon-reload` 和 `systemctl --user restart aio-scope-factory.service`。无人登录时需由主机管理员确认用户服务驻留策略。用目标机的实际重启和断网恢复验证服务。常规巡检用 `health --check`，未就绪时退出码非零。`journalctl --user -u aio-scope-factory.service` 用于检查启动故障。

## 维护和回退

1. 停机前暂停下发、确认现场接管，导出完整会话和数据库快照。另行加密保管配置、证书目录、自动启动计划及原模型。不能依赖浏览器历史恢复密钥。
2. 新版本先用独立状态目录和未占用的本机端口验证。禁止两套实例同时争用同一装置的现场会话。用验证过的发布包执行安装命令和受控重启。
3. 回退上一版托管单元时执行下面的命令。回退只切换服务定义和其引用的程序，不还原已变化的数据、模型或凭据。单独核对本机配置与旧版兼容性。

```sh
systemctl --user stop aio-scope-factory.service
python3 -I install-factory.py --rollback
systemctl --user daemon-reload
systemctl --user start aio-scope-factory.service
python3 -I aio-scope.pyz health --state "$state"
```

托管 TLS 的私钥和证书在 `$state/tls-<IPv4>/`。同一目录和地址复用证书，更新密码不会重新签证。到期前安排停机，备份后将该目录整体移到受保护的独立位置。通过工作台重新保存接口生成新证书，重新交付并核对指纹，再恢复连接。故障时不关闭证书校验。

旁路采集的 `install.sh` 是另一种安装方式，需主机管理员权限。仅在已有推理服务使用 Flight 时按[接入手册](../../docs/flight.zh-CN.md)执行。勿将它与同端口的工作台同时启动。
