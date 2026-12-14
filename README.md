# AIO Scope

在 Ubuntu 推理机上加载 AIO M2 / M3，通过 HTTP 或 MQTT 接入现场数据，查看决策并导出训练记录。

Run AIO M2 / M3 on Ubuntu. Connect over HTTP or MQTT, inspect decisions and export recorded sessions. Switch between English and Chinese in the sidebar.

**[下载 · Download](https://github.com/M3rcyzzz/AIOScope/releases/latest)** · [Ubuntu](deploy/scope/README.md) · [工作台](docs/scope.zh-CN.md) · [HTTP / MQTT](docs/mqtt.zh-CN.md) · [部署验收](docs/acceptance.zh-CN.md) · [Flight SDK](docs/flight.zh-CN.md)

## 启动 · Quick start

下载同一版本的 `aio-scope-ubuntu.tar.gz` 和 `SHA256SUMS`。使用普通账号和 Python 3.10+。

Download both files from the same release. Run as a non-root user with Python 3.10+.

```sh
sha256sum --strict --ignore-missing -c SHA256SUMS
tar -xzf aio-scope-ubuntu.tar.gz
cd aio-scope
sha256sum --strict -c SHA256SUMS
python3 -I aio-scope.pyz launch --allow-import
```

打开[本机工作台](http://127.0.0.1:8765/)，在「模型接口」配点，在「现场运行」加载可信权重。推理需要 PyTorch 2.6+ 和 NumPy。工作台免登录，仅限可信主机，勿共享端口。

Open the [local workbench](http://127.0.0.1:8765/). Configure tags in **Model interface** and load trusted weights in **Operations**. Inference requires PyTorch 2.6+ and NumPy. The workbench has no login. Keep its port private.

[MIT](LICENSE) · [Python dependencies](deploy/scope/vendor/README.md) · [UI licenses](aio_scope/static/licenses.txt)
