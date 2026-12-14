# AIO Scope

在 Ubuntu 推理机上加载 AIO M2 / M3，接收工程量观测、生成控制建议，记录从采样到执行回执的全过程。操作员在浏览器中配置点表、模型和接入方式。现场接入端通过独立的 HTTP 或 MQTT 接口与 Scope 通信。Scope 不扫描现场设备，不安装 DCS 驱动。

**[下载部署包](https://github.com/M3rcyzzz/AIOScope/releases/latest)** · [Ubuntu 安装和回退](deploy/scope/README.md) · [部署前复测](docs/acceptance.zh-CN.md) · [工作台和数据导出](docs/scope.zh-CN.md) · [接入端协议](docs/mqtt.zh-CN.md) · [已有推理服务接入](docs/flight.zh-CN.md)

## 首次启动

下载同一版本的 `aio-scope-ubuntu.tar.gz` 和 `SHA256SUMS`。以专用普通账号在空目录执行。包里有工作台、HTTP 和 MQTT Python 客户端依赖、推理代码、部署工具和文档。权重、工厂点表、凭据、现场数据和执行端程序由现场单独管理。

```sh
sha256sum --strict --ignore-missing -c SHA256SUMS
tar -xzf aio-scope-ubuntu.tar.gz
cd aio-scope
sha256sum --strict -c SHA256SUMS
python3 -I aio-scope.pyz launch --allow-import
```

打开 [本机工作台](http://127.0.0.1:8765/)，从文件连接，选择启动提示中的 `token`。管理页面仅在本机开放，远程值守使用 SSH 端口转发。

1. **模型接口**。选择协议，填写站点、装置、监听地址和采样周期。可直接粘贴 Excel 点表，核对 CV、MV 顺序、单位、作用方向和限幅。
2. **校验并预览**。选择纯采集或导入可信模型。保存并启动后，托管服务才开始监听。保存一次性接入凭据，下载本装置的接入资料和证书，分开交付。
3. **现场运行**。先核对在线状态、最新观测和模型建议。每个 HTTP 或 MQTT 推理会话默认开启[影子模式](docs/scope.zh-CN.md#从影子模式切换到下发)。只读接入和历史回放会锁定开关。关闭开关后仍需现场许可和操作员单独授权。
4. **打包会话**。推理会话包含工程量、逐拍决策、原始接口日志、可校验的 Flight 快照、离线报告和训练筛选结果。仅采集阶段保存观测，不能证明动作由模型执行。

| 接入方式 | Scope 启动时做什么 | 给接入端的资料 |
| --- | --- | --- |
| HTTP / HTTPS | 按指定地址监听，直接响应每一拍请求 | 5 个路径、Bearer 凭据、OpenAPI、示例 |
| 托管 MQTT | 启动独立 Mosquitto，配置账号和逐主题权限 | Broker 地址、接入账号、收发清单、AsyncAPI |
| 已有 MQTT | 登录指定 MQTT 5 Broker，订阅输入并发布输出 | 主题、方向和报文。账号和 ACL 由 Broker 管理 |
| 本机推理服务 | 在私有 Unix 套接字等待已有应用调用 | `aio_scope.predict.AIOClient` |
| 旁路采集 | 从推理进程的 Flight SDK 接收记录 | 不增加现场网络接口 |

一个运行目录对应一个装置、一个有状态推理实例和一套活动接口。执行端只处理符合当前会话和有效期的 `command`。每条指令包含全部 MV 的工程量绝对设定值。`decision` 是建议。Scope 不代替现场的执行许可、联锁和独立保护。

## 环境

- 普通账号，Python 3.10+、SQLite。部署包内置 Paho MQTT 和 h11，纯采集和读报告无需 GPU 或模型依赖。
- 推理、精确复算、生成训练片段需要与设备匹配的 PyTorch 2.6+ 和 NumPy。用同一个解释器验证模型并运行服务。
- 托管 MQTT 需要本机 `mosquitto` 和 `mosquitto_passwd`。托管 TLS 需要 `openssl`。跨机使用 TLS，限制到指定网卡和接入端。
- 仅使用获得授权、已冻结的权重。上线前须在目标机核对点表、时间同步、实际时延、丢包与恢复、执行回执和现场独立保护。

## 从源码运行

```sh
python3 -m venv .venv
. .venv/bin/activate
python -m pip install .
python -m aio_scope launch --allow-config
```

推理环境可安装 `.[model]`，或按本机设备单独准备 PyTorch 和 NumPy。`--allow-config` 可编辑接口，配合 `--models` 指定只读模型目录。`--allow-import` 额外允许浏览器导入权重。

```sh
python3 scripts/build_scope.py --out build/scope
```

打包读取已构建的工作台和校验过的依赖，不联网。修改界面时按[开发说明](docs/scope.zh-CN.md#重新构建工作台)使用 Tier0 设计系统。推理组件来自 AIOGym2，遵守 [MIT 许可证](LICENSE)。第三方授权见 [依赖说明](deploy/scope/vendor/README.md) 和 [界面授权清单](aio_scope/static/licenses.txt)。
