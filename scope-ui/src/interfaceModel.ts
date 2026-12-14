import { tr } from "./i18n"
import type { Profile } from "./Mqtt"

export type Kind = "http" | "managed" | "external"
export type Point = {
  type: "cv" | "mv"
  id: string
  unit: string
  linkedUnit?: boolean
  unitConfirmed?: boolean
  min: string
  max: string
  precision: string
  modes?: Partial<Record<Role, Settings>>
  scale: string
  manualScale?: boolean
  explicitTol?: boolean
  tol: string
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
    precision: "",
    scale: "",
    priority: "",
    tol: "",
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
type ConfigCV = Omit<Profile["cv"][number], "scale" | "priority"> & {
  precision?: number
  scale?: number | null
  priority?: number
}
type ConfigProfile = Omit<Profile, "cv"> & { cv: ConfigCV[] }

export function initial(p?: ConfigProfile, overrides?: string[]): Draft {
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
      ? p.cv.map((r) =>
          readCV(
            {
              ...emptyPoint("cv"),
              id: r.id,
              unit: r.unit,
              role: r.role,
              manualScale: overrides ? overrides.includes(r.id) : "id" in p ? false : undefined,
              min: String(r.min),
              max: String(r.max),
              precision: String(r.precision ?? ""),
              scale: String(r.scale ?? ""),
              tol: r.tol === undefined ? "" : String(r.tol),
              priority: String(r.priority ?? ""),
            },
            r.precision === undefined,
          ),
        )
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
    return tr(
      "请填写站点和装置标识。以字母或数字开头，可含横线、下划线和点。",
      "Enter site and unit IDs. Start with a letter or number. Periods, hyphens and underscores are allowed.",
    )
  if (!d.prefix.split("/").every((s) => name.test(s)) || d.prefix.length > 128)
    return tr(
      "请检查路径前缀。不要使用开头、结尾斜杠或通配符。",
      "Check the prefix. Remove wildcards and leading or trailing slashes.",
    )
  if (!d.host)
    return d.kind === "external"
      ? tr("请填写 Broker 主机名或 IP", "Enter the broker host or IP")
      : tr("请填写推理机上要监听的 IPv4 地址", "Enter the inference host IPv4 address")
  if (
    d.kind !== "external" &&
    (!/^\d+\.\d+\.\d+\.\d+$/.test(d.host) ||
      d.host === "0.0.0.0" ||
      d.host.split(".").some((n) => Number(n) > 255))
  )
    return tr(
      "请指定推理机上具体的 IPv4 地址，不能监听所有网卡。",
      "Use a specific IPv4 address on the inference host.",
    )
  if (!/^\d+$/.test(d.port) || Number(d.port) > 65535 || Number(d.port) < (d.kind === "external" ? 1 : 1024))
    return tr(
      "请核对端口。托管服务可使用 1024 至 65535。",
      "Check the port. Managed services use ports 1024–65535.",
    )
  if (!d.tls && !isLocal(d.host)) return tr("跨机接入需要 TLS", "Remote connections require TLS")
  if (!d.keep && d.kind === "external" && (!d.username || !d.password))
    return tr("请填写 Scope 登录现有 Broker 的用户名和密码", "Enter the broker username and password")
  if (
    ![d.period, d.age, d.ttl, d.timeout].every((s) => /^\d+$/.test(s) && Number(s) > 0) ||
    +d.period < 100 ||
    +d.period > 3600000
  )
    return tr(
      "采样周期应为 100 至 3600000 毫秒，各时限需为正整数。",
      "Use a period of 100–3600000 ms and positive integer timeouts.",
    )
  if (+d.age > +d.period || +d.ttl > +d.timeout || +d.timeout > +d.period)
    return tr(
      "输入时效、回执时限不能大于采样周期，指令有效期不能大于回执时限。",
      "Sample age and ACK timeout must fit within a period. Command TTL cannot exceed ACK timeout.",
    )
  if (d.model && !/^[a-f0-9]{64}$/.test(d.model))
    return tr(
      "请填写完整的 64 位小写模型指纹，或留空",
      "Enter the 64-character lowercase model hash or leave blank",
    )
  return ""
}

// The UI holds process requirements. Only the boundary translates them into model inputs.
// A tracking precision is one side of ±precision, not the full width of the band.
export function autoScale(r: Pick<Point, "role" | "min" | "max" | "precision">) {
  if (r.role === "track") return decimal(r.precision) && +r.precision > 0 ? +r.precision : NaN
  return decimal(r.min) && decimal(r.max) && +r.max > +r.min ? (+r.max - +r.min) / 2 : NaN
}
function readCV(r: Point, legacy: boolean): Point {
  if (r.role === "track") {
    if (r.tol && (!decimal(r.tol) || (r.precision && +r.precision !== +r.tol)))
      throw new Error(tr("同一跟踪点的 precision 与 tol 不一致", "Tracking precision and tol must match"))
    r.precision = r.precision || r.tol || (legacy ? r.scale : "")
    r.explicitTol = !!r.tol
    r.tol = ""
  } else if (r.precision)
    throw new Error(tr("只有跟踪点需要填写 precision", "Only tracking points accept precision"))
  // Resolved v1 profiles always contain scale. Editable range rows only carry
  // it when explicitly set, even when it happens to equal the half span.
  const derived = r.role === "track" ? legacy : r.manualScale === false
  if (derived && !r.manualScale && r.scale && decimal(r.scale) && +r.scale === autoScale(r)) r.scale = ""
  r.manualScale = r.scale !== ""
  return r
}

type Role = Point["role"]
type Settings = Pick<
  Point,
  "explicitTol" | "manualScale" | "min" | "max" | "precision" | "scale" | "tol" | "priority"
>
export function setRole(r: Point, role: Role): Point {
  const { min, max, precision, scale, manualScale, explicitTol, tol, priority } = r
  const modes = {
    ...r.modes,
    [r.role]: { min, max, precision, scale, manualScale, explicitTol, tol, priority },
  }
  return {
    ...r,
    ...(modes[role] ?? {
      manualScale: false,
      explicitTol: false,
      min: "",
      max: "",
      precision: "",
      scale: "",
      tol: "",
      priority: "",
    }),
    modes,
    role,
  }
}
export const validPointName = (s: string) => name.test(s)
export const validUnit = (s: string) =>
  s.length > 0 && [...s].length <= 32 && s.trim() === s && !/[\p{C}\p{Z}]/u.test(s.replaceAll(" ", ""))

export function pointKey(kind: Point["type"], i: number, key: keyof Point) {
  return "point-" + kind + "-" + i + "-" + key
}
export const pointLabels = {
  get id() {
    return tr("点名", "Tag")
  },
  get unit() {
    return tr("单位", "Unit")
  },
  get min() {
    return tr("下限", "Lower limit")
  },
  get max() {
    return tr("上限", "Upper limit")
  },
  get precision() {
    return tr("期望控制精度", "Target accuracy")
  },
  get scale() {
    return tr("手动标度", "Manual scale")
  },
  get tol() {
    return tr("容差", "Tolerance")
  },
  get role() {
    return tr("角色", "Role")
  },
  get priority() {
    return tr("优先级", "Priority")
  },
  get slew() {
    return tr("每拍最大变化量", "Max change/step")
  },
  get direction() {
    return tr("作用方向", "Direction")
  },
} as const
export type PointField = keyof typeof pointLabels
export type Issue = { message: string; field?: string; reason: string }
export function tableIssues(t: Table, catalog?: Map<string, string>): Issue[] {
  const issues: Issue[] = []
  const names = new Map<string, string[]>()
  if (
    !t.cv.length ||
    !t.mv.length ||
    t.cv.length > 256 ||
    t.mv.length > 128 ||
    t.cv.length * t.mv.length > 8192
  ) {
    const message = tr(
      "需要 1–256 个 CV、1–128 个 MV，配对矩阵最多 8192 项",
      "Use 1–256 CVs, 1–128 MVs and at most 8192 pairing cells",
    )
    return [{ message, reason: message }]
  }
  for (const kind of ["cv", "mv"] as const) {
    t[kind].forEach((r, i) => {
      const point = kind.toUpperCase() + " " + (i + 1)
      if (!r.id) return
      const rows = names.get(r.id) ?? []
      rows.push(point)
      names.set(r.id, rows)
    })
  }
  for (const kind of ["cv", "mv"] as const) {
    t[kind].forEach((r, i) => {
      const point = kind.toUpperCase() + " " + (i + 1)
      const add = (key: PointField, reason: string) =>
        issues.push({
          field: pointKey(kind, i, key),
          reason,
          message: point + " · " + pointLabels[key] + "　" + reason,
        })
      const conflict = names.get(r.id)?.find((other) => other !== point)
      if (!r.id) add("id", tr("请填写点名", "Enter a tag"))
      else if (!validPointName(r.id))
        add(
          "id",
          tr(
            "以字母或数字开头，可用 . _ -，最多 64 位",
            "Start with a letter or digit. Up to 64 letters, digits or . _ -",
          ),
        )
      else if (conflict) add("id", tr("与 ", "Same tag as ") + conflict + tr(" 重名", ""))
      if (!r.unit) add("unit", tr("请填写单位", "Select a unit"))
      else if (!validUnit(r.unit))
        add(
          "unit",
          tr(
            "最多 32 个可打印字符，首尾不留空格",
            "Up to 32 printable characters. Remove leading and trailing spaces.",
          ),
        )
      else if (catalog?.has(r.id) && catalog.get(r.id) !== r.unit && !r.unitConfirmed)
        add("unit", tr("与导入点表不同，请确认", "Confirm the unit change"))
      const numeric = (key: "min" | "max" | "precision" | "scale" | "tol" | "priority" | "slew") => {
        if (decimal(r[key])) return true
        add(
          key,
          r[key].trim()
            ? tr("请输入有效数字", "Enter a valid number")
            : tr("请填写", "Required field · ") + pointLabels[key],
        )
        return false
      }
      const hasMin = numeric("min")
      const hasMax = numeric("max")
      const range = +r.max - +r.min
      if (hasMin && hasMax && range <= 0) add("max", tr("须大于下限", "Must exceed the lower limit"))
      if (kind === "cv") {
        if (r.role === "track" && numeric("precision") && +r.precision <= 0)
          add("precision", tr("请填写正数", "Enter a positive number"))
        if (r.role !== "track" && !r.scale && hasMin && hasMax && range > 0 && range / 2 === 0)
          add("max", tr("区间过小", "Range too narrow"))
        if ((r.manualScale || r.scale !== "") && numeric("scale") && +r.scale <= 0)
          add("scale", tr("须大于 0", "Must be positive"))
        if (!["track", "zone", "dv"].includes(r.role)) add("role", tr("请选择角色", "Select a role"))
        if (r.priority !== "" && numeric("priority") && +r.priority < 0)
          add("priority", tr("不能小于 0", "Cannot be negative"))
        if (r.tol !== "" && numeric("tol") && +r.tol <= 0) add("tol", tr("须大于 0", "Must be positive"))
      } else {
        if (numeric("slew")) {
          if (+r.slew <= 0) add("slew", tr("须大于 0", "Must be positive"))
          else if (hasMin && hasMax && range > 0 && +r.slew > range)
            add("slew", tr("不能超过上下限之差", "Cannot exceed the span"))
        }
        if (!["-1", "0", "1"].includes(r.direction))
          add("direction", tr("请选择作用方向", "Select a direction"))
      }
    })
  }
  if (
    t.pairs.length !== t.cv.length ||
    !t.pairs.every((row) => row.length === t.mv.length && row.every((x) => x === 0 || x === 1))
  ) {
    const message = tr("请核对 CV 与 MV 的配对关系", "Check CV and MV pairings")
    issues.push({ message, reason: message })
  }
  return issues
}
export function checkTable(t: Table) {
  return tableIssues(t)[0]?.message ?? ""
}
// Keep the automatic setting implicit in editable templates. The server resolves
// it once for the runtime profile, including archives and interface handoff.
function cvSettings(r: Point) {
  return {
    role: r.role,
    ...(r.role === "track" ? { precision: +r.precision } : {}),
    ...(r.priority !== "" ? { priority: +r.priority } : {}),
    ...(r.scale !== "" ? { scale: +r.scale } : {}),
    ...(r.role === "track" && r.explicitTol ? { tol: +r.precision } : r.tol !== "" ? { tol: +r.tol } : {}),
  }
}
export function channels(d: Table) {
  const channel = (r: Point) => ({ id: r.id, unit: r.unit, min: +r.min, max: +r.max })
  return {
    cv: d.cv.map((r) => ({ ...channel(r), ...cvSettings(r) })),
    mv: d.mv.map((r) => ({ ...channel(r), slew: +r.slew })),
    pairing: d.pairs,
    gain_sign: d.mv.map((r) => +r.direction),
  }
}
export function payload(d: Draft) {
  const broker = {
    host: d.host,
    port: +d.port,
    tls: d.tls,
    ...(d.kind === "external" && !d.keep ? { username: d.username, password: d.password } : {}),
  }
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
    ...channels(d),
  }
}

export function baseAddress(d: Draft) {
  const scheme = d.kind === "http" ? "http" : "mqtt"
  const host = d.host.includes(":") ? "[" + d.host + "]" : d.host
  return scheme + (d.tls ? "s" : "") + "://" + (host || "…") + ":" + (d.port || "…")
}
export function splitLine(line: string, delim: string, trim = true) {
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
      parts.push(trim ? col.trim() : col)
      col = ""
    } else col += ch
  }
  if (quoted) throw new Error(tr("CSV 引号未闭合", "Unclosed CSV quote"))
  return [...parts, trim ? col.trim() : col]
}
const columns = [
  "type",
  "id",
  "unit",
  "min",
  "max",
  "role",
  "precision",
  "priority",
  "slew",
  "direction",
  "paired_mv",
]
const advanced = ["scale", "tol"]
function pointRows(t: Table) {
  return [...t.cv, ...t.mv].map((r, i) => {
    const common = { type: r.type.toUpperCase(), id: r.id, unit: r.unit, min: +r.min, max: +r.max }
    return r.type === "cv"
      ? {
          ...common,
          ...cvSettings(r),
          paired_mv: t.mv.filter((_, j) => t.pairs[i][j]).map((m) => m.id),
        }
      : { ...common, slew: +r.slew, direction: +r.direction }
  })
}
export function pointJSON(t?: Table) {
  const points = t
    ? pointRows(t)
    : [
        { type: "CV", id: "", unit: "", min: null, max: null, role: "track", precision: null, paired_mv: [] },
        { type: "MV", id: "", unit: "", min: null, max: null, slew: null, direction: 0 },
      ]
  return JSON.stringify({ points }, null, 2)
}
export function tableText(t?: Table) {
  const headings = t?.cv.some((r) => r.scale || r.tol || r.explicitTol) ? [...columns, ...advanced] : columns
  const rows = (t ? pointRows(t) : []).map((r) =>
    headings.map((h) => {
      const v: unknown = (r as Record<string, unknown>)[h]
      return Array.isArray(v) ? v.join("|") : String(v ?? "")
    }),
  )
  return (
    [headings, ...rows]
      .map((row) =>
        row
          .map((x) => {
            if (/^[=+@\t\r]/.test(x) || (/^[-]/.test(x) && !decimal(x)))
              throw new Error(
                tr(
                  "字段可能被表格软件当作公式，请使用 JSON 点表",
                  "A cell may be interpreted as a formula. Use JSON.",
                ),
              )
            return /[,"\r\n]/.test(x) ? '"' + x.replaceAll('"', '""') + '"' : x
          })
          .join(","),
      )
      .join("\r\n") + "\r\n"
  )
}

function rowsAsTable(rows: unknown[]) {
  if (rows.length < 2 || rows.length > 384)
    throw new Error(tr("至少填写一个 CV 和一个 MV，最多 384 行", "Include a CV and an MV, up to 384 rows"))
  const cv: Point[] = [],
    mv: Point[] = [],
    links: string[][] = []
  rows.forEach((item, i) => {
    const line = tr("第 ", "Row ") + (i + 1) + tr(" 条数据", "")
    if (!item || typeof item !== "object" || Array.isArray(item))
      throw new Error(line + tr(" 应为点位对象", " must be a point object"))
    const row = item as Record<string, unknown>
    const r: Record<string, string> = {}
    for (const [key, v] of Object.entries(row)) {
      if (!columns.includes(key) && !advanced.includes(key))
        throw new Error(line + tr(" 有未知字段 ", " has an unknown field · ") + key)
      if (key === "paired_mv" && Array.isArray(v)) {
        if (!v.every((x) => typeof x === "string" && validPointName(x)))
          throw new Error(
            line + tr(" 的 paired_mv 应为 MV 点名数组", " · paired_mv must be an array of MV tags"),
          )
        r[key] = v.join("|")
      } else if (v === null) r[key] = ""
      else if (
        typeof v === "string" ||
        (typeof v === "number" && !["unit", "id", "paired_mv", "type", "role"].includes(key))
      )
        r[key] = String(v)
      else throw new Error(line + tr(" 的 ", " · ") + key + tr(" 类型不正确", " has the wrong type"))
    }
    const type = r.type?.toLowerCase()
    if (type !== "cv" && type !== "mv")
      throw new Error(line + tr(" 的 type 应为 CV 或 MV", " · type must be CV or MV"))
    const misplaced = (
      type === "cv" ? ["slew", "direction"] : ["role", "precision", "scale", "tol", "priority", "paired_mv"]
    ).find((k) => r[k])
    if (misplaced)
      throw new Error(
        line +
          tr(" 是 ", " is a ") +
          type.toUpperCase() +
          tr("，请将 ", ". Leave ") +
          misplaced +
          tr(" 留空", " blank"),
      )
    const common = {
      ...emptyPoint(type),
      id: r.id ?? "",
      unit: r.unit ?? "",
      min: r.min ?? "",
      max: r.max ?? "",
    }
    if (type === "cv") {
      cv.push(
        readCV(
          {
            ...common,
            role: (r.role || "track") as Role,
            priority: r.priority ?? "",
            precision: r.precision ?? "",
            scale: r.scale ?? "",
            tol: r.tol ?? "",
          },
          !Object.hasOwn(r, "precision"),
        ),
      )
      links.push(r.paired_mv ? r.paired_mv.split("|").map((x) => x.trim()) : [])
    } else mv.push({ ...common, slew: r.slew ?? "", direction: r.direction || "0" })
  })
  const pairs = links.map((names, i) => {
    for (const n of names)
      if (!mv.some((r) => r.id === n))
        throw new Error(cv[i].id + tr(" 关联的 MV 不存在，请检查 ", " references an unknown MV · ") + n)
    if (new Set(names).size !== names.length)
      throw new Error(cv[i].id + tr(" 重复填写了同一个 MV", " lists the same MV twice"))
    return mv.map((r) => Number(names.includes(r.id)))
  })
  return { cv, mv, pairs }
}
export function validateCVInput(r: Record<string, unknown>, label: string) {
  const allowed = ["id", "unit", "role", "min", "max", "precision", "tol", "scale", "priority"]
  if (
    !r ||
    typeof r !== "object" ||
    Object.keys(r).some((k) => !allowed.includes(k)) ||
    typeof r.id !== "string" ||
    typeof r.unit !== "string" ||
    !["track", "zone", "dv"].some((role) => r.role === role) ||
    !Number.isFinite(r.min) ||
    !Number.isFinite(r.max) ||
    (r.scale != null && !Number.isFinite(r.scale)) ||
    ["tol", "priority"].some((k) => k in r && !Number.isFinite(r[k]))
  )
    throw new Error(label + tr(" 的接口字段缺失或类型不正确", " has missing or invalid fields"))
  if (r.role === "track") {
    const precision = "precision" in r ? r.precision : (r.tol ?? r.scale)
    if (typeof precision !== "number" || !Number.isFinite(precision) || precision <= 0)
      throw new Error(label + tr(" 需要填写正的单侧精度 precision", " needs a positive one-sided precision"))
  } else if (r.precision != null)
    throw new Error(label + tr(" 只有跟踪点需要填写 precision", " only accepts precision in tracking mode"))
}

function parsePointJSON(text: string): Table {
  let body
  try {
    body = JSON.parse(text)
  } catch {
    throw new Error(
      tr("JSON 格式不正确，请检查引号、逗号和括号", "Invalid JSON. Check quotes, commas and brackets."),
    )
  }
  if (body?.source === "vfsdk")
    throw new Error(
      tr(
        "操作员站草稿请用「导入 / 导出 JSON」打开，保留位号映射",
        "Use Import / export JSON to open operator station drafts with mappings.",
      ),
    )
  if (Array.isArray(body)) return rowsAsTable(body)
  if (Array.isArray(body?.points)) return rowsAsTable(body.points)
  const profile = body?.profile ?? body
  if (Array.isArray(profile?.cv) && Array.isArray(profile?.mv)) {
    const { cv, mv, pairing, gain_sign } = profile
    if (
      !Array.isArray(pairing) ||
      !Array.isArray(gain_sign) ||
      gain_sign.length !== mv.length ||
      !gain_sign.every((n) => [0, -1, 1].includes(n)) ||
      cv.length > 256 ||
      mv.length > 128 ||
      !pairing.every(Array.isArray)
    )
      throw new Error(tr("接口点表需要完整的 pairing 和 gain_sign", "Include both pairing and gain_sign"))
    cv.forEach((r: Record<string, unknown>, index: number) => validateCVInput(r, "CV " + (index + 1)))
    mv.forEach((r: Record<string, unknown>, index: number) => {
      if (
        !r ||
        typeof r.id !== "string" ||
        typeof r.unit !== "string" ||
        ["min", "max", "slew"].some((k) => !Number.isFinite(r[k]))
      )
        throw new Error(
          "MV " + (index + 1) + tr(" 的接口字段缺失或类型不正确", " has missing or invalid fields"),
        )
    })
    const { cv: cs, mv: ms, pairs } = initial(profile)
    return { cv: cs, mv: ms, pairs }
  }
  throw new Error(
    tr(
      "请粘贴点表 JSON 模板、点位数组或完整接入资料",
      "Paste a JSON tag list, a point array or an interface profile",
    ),
  )
}
function parseSheet(text: string) {
  const lines = text.split(/\r?\n/).filter((x) => x.trim())
  if (lines.length < 3 || lines.length > 385)
    throw new Error(tr("请带表头粘贴，至少包含一个 CV 和一个 MV", "Include the header row, a CV and an MV"))
  const delim = lines[0].includes("\t") ? "\t" : ","
  const headers = splitLine(lines.shift()!, delim).map((x) => x.toLowerCase())
  if (
    !["type", "id", "unit", "min", "max", "slew"].every((x) => headers.includes(x)) ||
    headers.some((x) => !columns.includes(x) && !advanced.includes(x)) ||
    new Set(headers).size !== headers.length
  )
    throw new Error(
      tr(
        "表头不匹配。若只需按点名带入单位，请选择「匹配单位」。",
        "Unexpected headers. Use Match units to import units only.",
      ),
    )
  const rows = lines.map((line, index) => {
    const cols = splitLine(line, delim, false)
    if (cols.length !== headers.length)
      throw new Error(
        tr("第 ", "Row ") + (index + 2) + tr(" 行列数不匹配", " has the wrong number of columns"),
      )
    return Object.fromEntries(
      headers.map((h, i) => [h, ["id", "unit"].includes(h) ? cols[i] : cols[i].trim()]),
    )
  })
  return rowsAsTable(rows)
}
export function parseTable(text: string) {
  if (new TextEncoder().encode(text).length > 524288)
    throw new Error(tr("点表最多 512 KiB", "Tag list exceeds 512 KiB"))
  const raw = text.replace(/^\uFEFF/, "")
  const result = /^\s*[[{]/.test(raw) ? parsePointJSON(raw) : parseSheet(raw)
  const error = checkTable(result)
  if (error) throw new Error(error)
  return result
}
