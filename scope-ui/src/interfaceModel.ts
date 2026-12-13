import type { Profile } from "./Mqtt"

export type Kind = "http" | "managed" | "external"
export type Point = {
  type: "cv" | "mv"
  id: string
  unit: string
  min: string
  max: string
  scale: string
  priority: string
  slew: string
  role: "track" | "zone" | "dv"
  direction: string
}
export type Table = { cv: Point[]; mv: Point[]; pairs: number[][] }
export type Draft = Table & {
  kind: Kind
  host: string
  port: string
  tls: boolean
  username: string
  password: string
  site: string
  unit: string
  prefix: string
  model: string
  period: string
  age: string
  ttl: string
  timeout: string
  observe: boolean
  keep: boolean
  replay: boolean
  note: string
}
export type Setup = {
  profile: Profile
  certificate?: { pem: string; sha256: string; expires_ms?: number }
  spec: object
  examples: Record<string, unknown>
}
export type Reply = {
  site: Profile
  credential?: { username?: string; password?: string; token?: string }
  launchError?: string
}

export function emptyPoint(type: "cv" | "mv"): Point {
  return {
    type,
    id: "",
    unit: "",
    min: "",
    max: "",
    scale: "",
    priority: "1",
    slew: "",
    direction: "0",
    role: "track",
  }
}
export function timers(period: string) {
  const p = Number(period)
  return {
    period,
    age: p > 0 ? String(Math.floor(p * 0.8)) : "",
    ttl: p > 0 ? String(Math.floor(p * 0.6)) : "",
    timeout: p > 0 ? String(Math.floor(p * 0.9)) : "",
  }
}
export function initial(p?: Profile): Draft {
  const kind = p?.transport === "http" ? "http" : p?.managed ? "managed" : p ? "external" : "http"
  const b = p?.broker
  return {
    kind,
    host: b?.host ?? "127.0.0.1",
    port: String(b?.port ?? 8088),
    tls: b?.tls ?? false,
    site: p?.site ?? "",
    unit: p?.unit ?? "",
    prefix: p?.prefix ?? (p ? "aio/m3/v1" : "aio/v1"),
    model: p?.model ?? "",
    note: p?.source_label ?? "",
    username: "",
    password: "",
    keep: !!p,
    observe: !p || p.delivery === "observe",
    replay: p?.origin === "replay",
    ...(p
      ? {
          period: String(p.period_ms),
          age: String(p.max_age_ms),
          ttl: String(p.command_ttl_ms),
          timeout: String(p.ack_timeout_ms),
        }
      : timers("1000")),
    cv: p
      ? p.cv.map((r) => ({
          ...emptyPoint("cv"),
          id: r.id,
          unit: r.unit,
          role: r.role,
          min: String(r.min),
          max: String(r.max),
          scale: String(r.scale),
          priority: String(r.priority),
        }))
      : [emptyPoint("cv")],
    mv: p
      ? p.mv.map((r, i) => ({
          ...emptyPoint("mv"),
          id: r.id,
          unit: r.unit,
          min: String(r.min),
          max: String(r.max),
          slew: String(r.slew),
          direction: String(p.gain_sign[i]),
        }))
      : [emptyPoint("mv")],
    pairs: p ? p.pairing.map((r) => r.slice()) : [[0]],
  }
}
export function matches(d: Draft, p: Profile | undefined) {
  if (!p) return false
  const v = initial(p)
  return (["kind", "host", "port", "tls", "site", "unit", "prefix", "replay"] as const).every(
    (k) => d[k] === v[k],
  )
}

const name = /^[A-Za-z0-9][A-Za-z0-9_.-]{0,63}$/
const decimal = (s: string) =>
  s.trim() !== "" && /^-?(?:\d+\.?\d*|\.\d+)(?:[eE][-+]?\d+)?$/.test(s.trim()) && Math.abs(Number(s)) <= 1e15
export function isLocal(host: string) {
  return /^127\.\d+\.\d+\.\d+$/.test(host) || host === "::1"
}
export function checkLink(d: Draft) {
  if (!name.test(d.site) || !name.test(d.unit))
    return "请填写站点和装置标识。以字母或数字开头，可含横线、下划线和点。"
  if (!d.prefix.split("/").every((s) => name.test(s)) || d.prefix.length > 128)
    return "请检查路径前缀。不要使用开头、结尾斜杠或通配符。"
  if (!d.host) return d.kind === "external" ? "请填写 Broker 主机名或 IP" : "请填写推理机上要监听的 IPv4 地址"
  if (
    d.kind !== "external" &&
    (!/^\d+\.\d+\.\d+\.\d+$/.test(d.host) ||
      d.host === "0.0.0.0" ||
      d.host.split(".").some((n) => Number(n) > 255))
  )
    return "请指定推理机上具体的 IPv4 地址，不能监听所有网卡。"
  if (!/^\d+$/.test(d.port) || Number(d.port) > 65535 || Number(d.port) < (d.kind === "external" ? 1 : 1024))
    return "请核对端口。托管服务可使用 1024 至 65535。"
  if (!d.tls && !isLocal(d.host)) return "跨机接入需要 TLS"
  if (!d.keep && d.kind === "external" && (!d.username || !d.password))
    return "请填写 Scope 登录现有 Broker 的用户名和密码"
  if (
    ![d.period, d.age, d.ttl, d.timeout].every((s) => /^\d+$/.test(s) && Number(s) > 0) ||
    +d.period < 100 ||
    +d.period > 3600000
  )
    return "采样周期应为 100 至 3600000 毫秒，各时限需为正整数。"
  if (+d.age > +d.period || +d.ttl > +d.timeout || +d.timeout > +d.period)
    return "输入时效、回执时限不能大于采样周期，指令有效期不能大于回执时限。"
  if (d.model && !/^[a-f0-9]{64}$/.test(d.model)) return "请填写完整的 64 位小写模型指纹，或留空"
  return ""
}

export function checkTable(t: Table) {
  const names = new Set<string>()
  if (
    !t.cv.length ||
    !t.mv.length ||
    t.cv.length > 256 ||
    t.mv.length > 128 ||
    t.cv.length * t.mv.length > 8192
  )
    return "需要 1–256 个 CV、1–128 个 MV，配对矩阵最多 8192 项"
  for (const group of ["cv", "mv"] as const) {
    for (const [i, row] of t[group].entries()) {
      const label = group.toUpperCase() + " 第 " + (i + 1) + " 行"
      if (!name.test(row.id)) return label + "需要有效点名。以英文字母或数字开头，最长 64 个字符。"
      if (names.has(row.id)) return label + "与其他通道重名，请检查 " + row.id
      names.add(row.id)
      if (!row.unit.trim() || row.unit !== row.unit.trim() || row.unit.length > 32)
        return label + "需要工程单位，无量纲请填 1"
      if (!decimal(row.min) || !decimal(row.max) || +row.max <= +row.min)
        return label + "需要上下限，上限须大于下限"
      if (
        group === "cv" &&
        (!decimal(row.scale) ||
          +row.scale <= 0 ||
          !decimal(row.priority) ||
          +row.priority < 0 ||
          !["track", "zone", "dv"].includes(row.role))
      )
        return label + "需要正标度、非负优先级和有效角色"
      if (
        group === "mv" &&
        (!decimal(row.slew) ||
          +row.slew <= 0 ||
          +row.slew > +row.max - +row.min ||
          !["-1", "0", "1"].includes(row.direction))
      )
        return label + "需要有效方向和每拍变化上限，变化量必须大于零且不超过量程"
    }
  }
  if (
    t.pairs.length !== t.cv.length ||
    !t.pairs.every((row) => row.length === t.mv.length && row.every((x) => x === 0 || x === 1))
  )
    return "请核对 CV 与 MV 的配对关系"
  return ""
}
export function payload(d: Draft) {
  const broker = {
    host: d.host,
    port: +d.port,
    tls: d.tls,
    ...(d.kind === "external" && !d.keep ? { username: d.username, password: d.password } : {}),
  }
  const channel = (r: Point) => ({ id: r.id, unit: r.unit, min: +r.min, max: +r.max })
  return {
    v: 1,
    environment: "field",
    site: d.site,
    unit: d.unit,
    prefix: d.prefix,
    broker,
    transport: d.kind === "http" ? "http" : "mqtt",
    managed: d.kind !== "external",
    delivery: d.observe ? "observe" : "gated",
    origin: d.replay ? "replay" : "live",
    ...(d.replay && d.note.trim() ? { source_label: d.note.trim() } : {}),
    ...(d.model ? { model: d.model } : {}),
    period_ms: +d.period,
    max_age_ms: +d.age,
    command_ttl_ms: +d.ttl,
    ack_timeout_ms: +d.timeout,
    cv: d.cv.map((r) => ({ ...channel(r), role: r.role, scale: +r.scale, priority: +r.priority })),
    mv: d.mv.map((r) => ({ ...channel(r), slew: +r.slew })),
    pairing: d.pairs,
    gain_sign: d.mv.map((r) => +r.direction),
  }
}

export function baseAddress(d: Draft) {
  const scheme = d.kind === "http" ? "http" : "mqtt"
  const host = d.host.includes(":") ? "[" + d.host + "]" : d.host
  return scheme + (d.tls ? "s" : "") + "://" + (host || "…") + ":" + (d.port || "…")
}
export const csvColumns = [
  "type",
  "id",
  "unit",
  "min",
  "max",
  "role",
  "scale",
  "priority",
  "slew",
  "direction",
  "paired_mv",
]
export function tableText(t?: Table) {
  const rows = t
    ? [...t.cv, ...t.mv].map((r, i) => {
        const isCV = r.type === "cv"
        return [
          r.type.toUpperCase(),
          r.id,
          r.unit,
          r.min,
          r.max,
          isCV ? r.role : "",
          isCV ? r.scale : "",
          isCV ? r.priority : "",
          isCV ? "" : r.slew,
          isCV ? "" : r.direction,
          isCV
            ? t.mv
                .filter((_, j) => t.pairs[i][j])
                .map((m) => m.id)
                .join("|")
            : "",
        ]
      })
    : []
  return (
    [csvColumns, ...rows]
      .map((row) =>
        row
          .map((x) => {
            if (/^[=+@\t\r]/.test(x) || (/^[-]/.test(x) && !decimal(x)))
              throw new Error("字段可能被表格软件当作公式，请使用 JSON 点表")
            return /[,"\r\n]/.test(x) ? '"' + x.replaceAll('"', '""') + '"' : x
          })
          .join(","),
      )
      .join("\r\n") + "\r\n"
  )
}

function splitLine(line: string, delim: string) {
  const parts: string[] = []
  let col = "",
    quoted = false
  for (let i = 0; i < line.length; i++) {
    const ch = line[i]
    if (ch === '"') {
      if (quoted && line[i + 1] === '"') {
        i++
        col += '"'
      } else quoted = !quoted
    } else if (ch === delim && !quoted) {
      parts.push(col.trim())
      col = ""
    } else col += ch
  }
  if (quoted) throw new Error("CSV 引号未闭合")
  return [...parts, col.trim()]
}
export function parseTable(text: string): Table {
  if (text.length > 524288) throw new Error("点表最多 512 KiB")
  const lines = text
    .replace(/^\uFEFF/, "")
    .split(/\r?\n/)
    .filter((x) => x.trim())
  if (lines.length < 3 || lines.length > 385) throw new Error("请带表头粘贴，且至少包含一个 CV 和一个 MV")
  const delim = lines[0].includes("\t") ? "\t" : ","
  const headers = splitLine(lines.shift()!, delim).map((x) => x.toLowerCase())
  if (!csvColumns.every((x) => headers.includes(x)) || headers.length !== csvColumns.length)
    throw new Error("表头不匹配，请下载点表模板")
  const cv: Point[] = [],
    mv: Point[] = [],
    links: string[][] = []
  lines.forEach((line, index) => {
    const cols = splitLine(line, delim)
    if (cols.length !== headers.length) throw new Error("第 " + (index + 2) + " 行列数不匹配")
    const r = Object.fromEntries(headers.map((h, i) => [h, cols[i]]))
    const type = r.type.toLowerCase()
    if (type !== "cv" && type !== "mv") throw new Error("第 " + (index + 2) + " 行类型应为 CV 或 MV")
    if (type === "cv") {
      cv.push({
        ...emptyPoint(type),
        id: r.id,
        unit: r.unit,
        min: r.min,
        max: r.max,
        role: r.role as Point["role"],
        scale: r.scale,
        priority: r.priority,
      })
      links.push(r.paired_mv ? r.paired_mv.split("|").map((s) => s.trim()) : [])
    } else
      mv.push({
        ...emptyPoint(type),
        id: r.id,
        unit: r.unit,
        min: r.min,
        max: r.max,
        slew: r.slew,
        direction: r.direction,
      })
  })
  const pairs = links.map((names, i) => {
    for (const n of names)
      if (!mv.some((r) => r.id === n)) throw new Error(cv[i].id + " 关联的 MV 不存在，请检查 " + n)
    return mv.map((r) => Number(names.includes(r.id)))
  })
  const result = { cv, mv, pairs }
  const error = checkTable(result)
  if (error) throw new Error(error)
  return result
}
