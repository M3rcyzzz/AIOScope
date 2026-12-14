import { tr } from "./i18n"
import { useState } from "react"
import { Cable, Check, Network, RadioTower } from "lucide-react"
import { AntTag, Button, Choice, Input, Panel } from "./ui"
import { baseAddress, checkLink, isLocal, matches, timers, type Draft, type Kind } from "./interfaceModel"
import { InterfaceJson } from "./InterfaceJson"
import type { Feed } from "./Handoff"

const types = () =>
  [
    { kind: "http", title: "HTTP / HTTPS", icon: Cable },
    { kind: "managed", title: tr("托管 MQTT", "Managed MQTT"), icon: RadioTower },
    { kind: "external", title: tr("已有 MQTT", "Existing MQTT"), icon: Network },
  ] as const

export function ConnectionForm({
  d,
  feed,
  patch,
  checked,
}: {
  d: Draft
  feed: Feed
  patch: (data: Partial<Draft>) => void
  checked: boolean
}) {
  const state = feed.info!.launcher!
  const [advanced, set] = useState(false)
  const external = d.kind === "external"
  const locked = !isLocal(d.host)
  const same = matches(d, state.site)
  const problem = checked ? checkLink(d) : ""
  function field(
    key: keyof Draft,
    label: string,
    placeholder = "",
    update?: (s: string) => Partial<Draft>,
    type = "text",
  ) {
    const value = String(d[key])
    const invalid =
      !!problem &&
      ((["site", "unit"].includes(key) && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(value)) ||
        (key === "prefix" &&
          (value.length > 128 ||
            value.split("/").some((s) => !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(s)))) ||
        (key === "host" &&
          (!value ||
            (!external &&
              (!/^\d+\.\d+\.\d+\.\d+$/.test(value) ||
                value === "0.0.0.0" ||
                value.split(".").some((n) => +n > 255))))) ||
        (key === "port" && (!/^\d+$/.test(value) || +value > 65535 || +value < (external ? 1 : 1024))) ||
        (["password", "username"].includes(key) && external && !d.keep && !value) ||
        (["period", "age", "ttl", "timeout"].includes(key) && (!/^\d+$/.test(value) || +value <= 0)) ||
        (key === "period" && (+value < 100 || +value > 3600000)) ||
        ((key === "age" || key === "timeout") && +value > +d.period) ||
        (key === "ttl" && +value > +d.timeout) ||
        (key === "model" && !!value && !/^[a-f0-9]{64}$/.test(value)))
    return (
      <label className="form-field">
        <span>{label}</span>
        <Input
          type={type}
          value={value}
          aria-label={label}
          aria-invalid={invalid || undefined}
          placeholder={placeholder}
          autoComplete={type === "password" ? "new-password" : "off"}
          spellCheck={false}
          inputMode={["port", "period", "age", "ttl", "timeout"].includes(key) ? "numeric" : "text"}
          onChange={(e) => patch(update ? update(e.target.value) : { [key]: e.target.value })}
        />
        {invalid && (
          <small className="bad">
            {value ? tr(`请核对${label}`, `Check ${label}`) : tr(`请填写${label}`, `Enter ${label}`)}
          </small>
        )}
      </label>
    )
  }
  function choose(kind: Kind) {
    if (kind === d.kind) return
    patch({
      kind,
      host: kind === "external" ? "" : "127.0.0.1",
      port: kind === "external" ? "8883" : kind === "managed" ? "1883" : "8088",
      tls: kind === "external",
      username: "",
      password: "",
      keep: false,
    })
  }
  return (
    <>
      <Panel>
        <div className="row between wrap">
          <h2>{tr("连接方式", "Connection")}</h2>
          <InterfaceJson draft={d} apply={patch} />
        </div>
        <div className="method-picker" aria-label={tr("选择协议", "Select protocol")} role="group">
          {types().map(({ kind, title, icon: Icon }) => (
            <Button
              key={kind}
              className="method"
              variant="outline"
              aria-pressed={kind === d.kind}
              aria-label={title}
              onClick={() => choose(kind)}
            >
              <span className="row">
                <Icon />
                <b>{title}</b>
                {kind === d.kind && <Check />}
              </span>
            </Button>
          ))}
        </div>
        {d.kind === "managed" && state.capabilities?.mosquitto === false && (
          <p className="warn">
            {tr(
              "本机需要安装 mosquitto 和 mosquitto_passwd，使用非 root 账号运行 Scope。",
              "Install mosquitto and mosquitto_passwd on this host. Run Scope as a non-root user.",
            )}
          </p>
        )}
        <div className="form-grid">
          {field("site", tr("站点标识", "Site ID"), tr("如 plant01", "e.g. plant01"))}
          {field("unit", tr("装置标识", "Unit ID"), tr("如 unit01", "e.g. unit01"))}
          {field(
            "prefix",
            d.kind === "http" ? tr("路径前缀", "Path prefix") : tr("主题前缀", "Topic prefix"),
            "aio/v1",
          )}
          {field(
            "host",
            external ? tr("Broker 地址", "Broker address") : tr("监听 IPv4", "Listen IPv4 address"),
            external ? tr("主机名或 IP", "Hostname or IP address") : "127.0.0.1",
            (host) => ({ host, tls: !isLocal(host) || d.tls }),
          )}
          {field("port", tr("端口", "Port"))}
          <label className="form-field">
            <span>{tr("传输加密", "Encryption")}</span>
            <Choice
              label={tr("传输加密", "Encryption")}
              disabled={locked}
              options={[tr("本机明文", "Local plaintext"), "TLS"]}
              index={d.tls ? 1 : 0}
              onChange={(i) => patch({ tls: !!i })}
            />
          </label>
        </div>
        <div className="connection-preview">
          <code>
            {baseAddress(d)}
            {d.kind === "http"
              ? "/" + d.prefix + "/" + (d.site || "{site}") + "/" + (d.unit || "{unit}") + "/status"
              : " · " + d.prefix + "/" + (d.site || "{site}") + "/" + (d.unit || "{unit}") + "/status"}
          </code>
        </div>
        <div className="form-grid">
          {same && (
            <label className="form-field">
              <span>{tr("接入凭据", "Credentials")}</span>
              <Choice
                label={tr("接入凭据", "Credentials")}
                options={[
                  tr("沿用当前凭据", "Keep current credentials"),
                  external
                    ? tr("改用新账号", "Use new account")
                    : tr("重新签发，旧凭据失效", "Replace and revoke old credentials"),
                ]}
                index={d.keep ? 0 : 1}
                onChange={(i) => patch({ keep: !i, password: "", username: "" })}
              />
            </label>
          )}
          {!d.keep && external && (
            <>
              {field("username", tr("Scope 连接账号", "Scope username"))}
              {field("password", tr("Broker 密码", "Broker password"), "", undefined, "password")}
            </>
          )}
        </div>
      </Panel>
      <Panel>
        <div className="row between wrap">
          <div className="row wrap">
            <h2>{tr("采样和控制", "Sampling and control")}</h2>
            {(d.replay || d.observe) && (
              <AntTag theme="default">{tr("影子模式锁定", "Shadow mode locked")}</AntTag>
            )}
          </div>
          <Button variant="ghost" onClick={() => set(!advanced)} aria-expanded={advanced}>
            {advanced ? tr("收起高级配置", "Hide advanced settings") : tr("高级配置", "Advanced settings")}
          </Button>
        </div>
        <div className="form-grid">
          {field("period", tr("采样周期（ms）", "Sample interval (ms)"), "1000", timers)}
          <label className="form-field">
            <span>{tr("控制权限", "Control access")}</span>
            <Choice
              label={tr("控制权限", "Control access")}
              disabled={d.replay}
              options={[tr("只读接入", "Read-only"), tr("允许下发", "Allow commands")]}
              index={d.observe ? 0 : 1}
              onChange={(v) => patch({ observe: !v })}
            />
          </label>
          <label className="form-field">
            <span>{tr("数据来源", "Data source")}</span>
            <Choice
              label={tr("数据来源", "Data source")}
              options={[tr("在线接入", "Live"), tr("本机历史回放", "Local replay")]}
              index={d.replay ? 1 : 0}
              onChange={(i) => patch({ replay: !!i, observe: true })}
            />
          </label>
        </div>
        {d.replay &&
          field(
            "note",
            tr("数据来源说明（可选）", "Source note (optional)"),
            tr("回放来源或条件", "Replay source or conditions"),
          )}
        {advanced ? (
          <>
            <div className="form-grid">
              {field("age", tr("输入时效（ms）", "Max input age (ms)"))}
              {field("ttl", tr("指令有效期（ms）", "Command lifetime (ms)"))}
              {field("timeout", tr("回执时限（ms）", "ACK timeout (ms)"))}
            </div>
            {field(
              "model",
              tr("限定模型指纹（可选）", "Require model fingerprint (optional)"),
              tr("64 位小写 SHA-256", "64 lowercase SHA-256 digits"),
            )}
          </>
        ) : (
          <div className="row context wrap">
            <span>
              {tr("输入时效", "Max input age")} {d.age || "—"} ms
            </span>
            <span>
              {tr("指令有效期", "Command lifetime")} {d.ttl || "—"} ms
            </span>
            <span>
              {tr("回执时限", "ACK timeout")} {d.timeout || "—"} ms
            </span>
            {d.model && <span>{tr("已限定模型指纹", "Model fingerprint required")}</span>}
          </div>
        )}
      </Panel>
    </>
  )
}
