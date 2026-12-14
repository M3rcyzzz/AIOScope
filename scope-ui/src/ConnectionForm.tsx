import { useState } from "react"
import { Cable, Check, Network, RadioTower } from "lucide-react"
import { AntTag, Button, Choice, Input, Panel } from "./ui"
import { baseAddress, checkLink, isLocal, matches, timers, type Draft, type Kind } from "./interfaceModel"
import { InterfaceJson } from "./InterfaceJson"
import type { Feed } from "./Handoff"

const types = [
  { kind: "http", title: "HTTP / HTTPS", icon: Cable },
  { kind: "managed", title: "托管 MQTT", icon: RadioTower },
  { kind: "external", title: "已有 MQTT", icon: Network },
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
    const invalid =
      !!problem &&
      ((["site", "unit"].includes(key) && !/^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/.test(String(d[key]))) ||
        (key === "prefix" && problem.includes("前缀")) ||
        (key === "host" && problem.includes("地址")) ||
        (key === "port" && problem.includes("端口")) ||
        (["password", "username"].includes(key) && external && !d.keep && !d[key]) ||
        (key === "period" && problem.includes("采样周期")) ||
        (key === "model" && problem.includes("指纹")))
    return (
      <label className="form-field">
        <span>{label}</span>
        <Input
          type={type}
          value={String(d[key])}
          aria-label={label}
          aria-invalid={invalid || undefined}
          placeholder={placeholder}
          autoComplete={type === "password" ? "new-password" : "off"}
          spellCheck={false}
          inputMode={["port", "period", "age", "ttl", "timeout"].includes(key) ? "numeric" : "text"}
          onChange={(e) => patch(update ? update(e.target.value) : { [key]: e.target.value })}
        />
        {invalid && <small className="bad">{String(d[key]) ? "请核对" + label : "请填写" + label}</small>}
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
          <h2>连接方式</h2>
          <InterfaceJson draft={d} apply={patch} />
        </div>
        <div className="method-picker" aria-label="选择协议" role="group">
          {types.map(({ kind, title, icon: Icon }) => (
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
          <p className="warn">本机需要安装 mosquitto 和 mosquitto_passwd，使用非 root 账号运行 Scope。</p>
        )}
        <div className="form-grid">
          {field("site", "站点标识", "如 plant01")}
          {field("unit", "装置标识", "如 unit01")}
          {field("prefix", d.kind === "http" ? "路径前缀" : "主题前缀", "aio/v1")}
          {field(
            "host",
            external ? "Broker 地址" : "监听 IPv4",
            external ? "主机名或 IP" : "127.0.0.1",
            (host) => ({ host, tls: !isLocal(host) || d.tls }),
          )}
          {field("port", "端口")}
          <label className="form-field">
            <span>传输加密</span>
            <Choice
              label="传输加密"
              disabled={locked}
              options={["本机明文", "TLS"]}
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
              <span>接入凭据</span>
              <Choice
                label="接入凭据"
                options={["沿用当前凭据", external ? "改用新账号" : "重新签发，旧凭据失效"]}
                index={d.keep ? 0 : 1}
                onChange={(i) => patch({ keep: !i, password: "", username: "" })}
              />
            </label>
          )}
          {!d.keep && external && (
            <>
              {field("username", "Scope 连接账号")}
              {field("password", "Broker 密码", "", undefined, "password")}
            </>
          )}
        </div>
      </Panel>
      <Panel>
        <div className="row between wrap">
          <div className="row wrap">
            <h2>采样和控制</h2>
            {(d.replay || d.observe) && <AntTag theme="default">影子模式锁定</AntTag>}
          </div>
          <Button variant="ghost" onClick={() => set(!advanced)} aria-expanded={advanced}>
            {advanced ? "收起高级配置" : "高级配置"}
          </Button>
        </div>
        <div className="form-grid">
          {field("period", "采样周期（ms）", "1000", timers)}
          <label className="form-field">
            <span>控制权限</span>
            <Choice
              label="控制权限"
              disabled={d.replay}
              options={["只读接入", "允许下发"]}
              index={d.observe ? 0 : 1}
              onChange={(v) => patch({ observe: !v })}
            />
          </label>
          <label className="form-field">
            <span>数据来源</span>
            <Choice
              label="数据来源"
              options={["在线接入", "本机历史回放"]}
              index={d.replay ? 1 : 0}
              onChange={(i) => patch({ replay: !!i, observe: true })}
            />
          </label>
        </div>
        {d.replay && field("note", "数据来源说明（可选）", "回放来源或条件")}
        {advanced ? (
          <>
            <div className="form-grid">
              {field("age", "输入时效（ms）")}
              {field("ttl", "指令有效期（ms）")}
              {field("timeout", "回执时限（ms）")}
            </div>
            {field("model", "限定模型指纹（可选）", "64 位小写 SHA-256")}
          </>
        ) : (
          <div className="row context wrap">
            <span>输入时效 {d.age || "—"} ms</span>
            <span>指令有效期 {d.ttl || "—"} ms</span>
            <span>回执时限 {d.timeout || "—"} ms</span>
            {d.model && <span>已限定模型指纹</span>}
          </div>
        )}
      </Panel>
    </>
  )
}
