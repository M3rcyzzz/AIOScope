import { useRef, useState } from "react"
import { Cable, Check, FileUp, Network, RadioTower } from "lucide-react"
import { Button, Choice, Input, Panel } from "./ui"
import {
  baseAddress,
  checkLink,
  initial,
  isLocal,
  matches,
  timers,
  type Draft,
  type Kind,
} from "./interfaceModel"
import type { Profile } from "./Mqtt"
import type { Feed } from "./Handoff"

const types = [
  { kind: "http", title: "HTTP / HTTPS", icon: Cable, desc: "一次请求返回推理结果，适合按周期调用 API。" },
  {
    kind: "managed",
    title: "托管 MQTT",
    icon: RadioTower,
    desc: "Scope 启动独立 Broker，生成账号和收发主题。",
  },
  { kind: "external", title: "已有 MQTT", icon: Network, desc: "连接工厂现有 Broker，按约定前缀收发消息。" },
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
  const picker = useRef<HTMLInputElement>(null)
  const [error, fail] = useState("")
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
    note?: string,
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
        {invalid ? (
          <small className="bad">{String(d[key]) ? "请核对" + label : "请填写" + label}</small>
        ) : note ? (
          <small>{note}</small>
        ) : null}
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
  async function load(file: File) {
    try {
      if (file.size > 384 * 1024) throw new Error()
      const raw = JSON.parse(await file.text())
      const profile = raw.profile ?? raw
      if (
        profile.v !== 1 ||
        profile.environment !== "field" ||
        typeof profile.broker?.host !== "string" ||
        !Array.isArray(profile.cv) ||
        !Array.isArray(profile.mv) ||
        profile.cv.length > 256 ||
        profile.mv.length > 128 ||
        !Array.isArray(profile.gain_sign) ||
        !Array.isArray(profile.pairing)
      )
        throw new Error()
      if (["password_file", "cert_file", "ca_file", "key_file", "verifier"].some((k) => k in profile.broker))
        throw new Error()
      const draft = initial(profile as Profile)
      if (
        ![
          draft.prefix,
          draft.site,
          draft.unit,
          draft.host,
          draft.model,
          draft.note,
          ...[...draft.cv, ...draft.mv].flatMap((p) => [p.id, p.unit, p.role]),
        ].every((s) => typeof s === "string") ||
        typeof draft.tls !== "boolean" ||
        draft.pairs.some((row) => !Array.isArray(row) || row.some((n) => !Number.isFinite(n))) ||
        JSON.stringify(draft.pairs).length > 65536
      )
        throw new Error()
      patch({
        ...draft,
        keep: false,
        username: typeof profile.broker.username === "string" ? profile.broker.username : "",
        password: typeof profile.broker.password === "string" ? profile.broker.password : "",
      })
      fail("")
    } catch {
      fail("请导入 v1 接入资料或完整的现场 JSON 点表。含文件路径的配置只能在推理机上加载。")
    }
  }
  return (
    <>
      <Panel>
        <div className="row between wrap">
          <h2>连接方式</h2>
          <Button variant="outline" icon={<FileUp />} onClick={() => picker.current?.click()}>
            导入接口 JSON
          </Button>
          <input
            hidden
            ref={picker}
            type="file"
            accept=".json,application/json"
            aria-label="选择接口 JSON"
            onChange={(e) => {
              const f = e.target.files?.[0]
              e.target.value = ""
              if (f) void load(f)
            }}
          />
        </div>
        {error && (
          <p role="alert" className="bad">
            {error}
          </p>
        )}
        <div className="method-picker" aria-label="选择协议" role="group">
          {types.map(({ kind, title, icon: Icon, desc }) => (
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
              <small>{desc}</small>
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
          <small>
            {external
              ? "由 Scope 主动连接。现场 Broker 需支持 MQTT 5.0 并授予所需主题权限。"
              : isLocal(d.host)
                ? "仅本机能访问。跨机接入请填推理机面向执行端的网卡地址，Scope 将启用 TLS。"
                : "只监听指定地址。启动前请确认网络放行，Scope 不改系统防火墙。"}
            {d.tls && (external ? " 证书必须受本机信任。" : " 可下载服务公钥证书供执行端校验。")}
          </small>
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
        {!external && !d.keep && (
          <small>
            保存时生成独立的{d.kind === "http" ? "访问令牌" : "执行端密码"}
            ，只展示一次。管理令牌不能用于接入。
          </small>
        )}
      </Panel>
      <Panel>
        <div className="row between wrap">
          <h2>采样和控制</h2>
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
              options={["仅观察，锁定下发", "允许操作员手动启用"]}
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
        {d.replay && field("note", "数据来源说明（可选）", "记录来源、回放条件等，将写入会话信息")}
        <small>
          {d.replay
            ? "历史数据仅允许本机 shadow 报文，控制权限保持锁定。"
            : d.observe
              ? "接收观测并记录建议。即使执行端提供许可，也不会下发。"
              : "启动时仅观察。执行端提供许可、数据新鲜有效且采集正常时，操作员才能手动启用绝对设定值下发。"}
        </small>
        {advanced ? (
          <>
            <div className="form-grid">
              {field("age", "输入时效（ms）")}
              {field("ttl", "指令有效期（ms）")}
              {field("timeout", "回执时限（ms）")}
            </div>
            {field(
              "model",
              "限定模型指纹（可选）",
              "64 位小写 SHA-256",
              undefined,
              "text",
              "填写后仅允许对应模型权重启动。可从运行详情复制指纹。",
            )}
          </>
        ) : (
          <small>
            输入时效 {d.age || "—"} ms · 指令有效期 {d.ttl || "—"} ms · 回执时限 {d.timeout || "—"} ms
            {d.model && " · 已限定模型指纹"}
          </small>
        )}
      </Panel>
    </>
  )
}
