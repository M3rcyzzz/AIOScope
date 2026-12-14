export type CV = {
  id: string
  name: string
  unit: string
  role: "track" | "zone" | "dv"
  value: number | null
  target: number
  lo: number | null
  hi: number | null
  tol: number | null
  age: number
  priority: number
}
export type MV = {
  id: string
  name: string
  unit: string
  value: number
  lo: number
  hi: number
  slew: number
  move: number
  pairs: string[]
}
export type Signal = MV | CV
export type CallContext = {
  request_id?: string
  command_id?: string
  sample_ns?: string
  phase?: string
  batch_id?: string
  reason?: string
  mode?: "auto" | "manual" | "shadow" | "fallback" | "unknown"
  actor?: "m2" | "m3" | "operator" | "pid" | "other" | "unknown"
  quality?: "good" | "bad" | "stale" | "unknown"
}
export type Receipt = {
  context: CallContext
  after_ms: number
  issue: string | null
  moves: (number | null)[] | null
}
export type LaunchInfo = {
  mode: "simulation" | "service" | "mqtt" | "http"
  http?: { site: string; unit: string; environment: "field" | "bench"; id: string }
  mqtt?: { site: string; unit: string; environment: "bench" | "field"; id: string }
  weights: "policy" | "policy_ema"
  sha256: string
  example: boolean
  speed: number
}
export const isHistorical = (phase?: string) => phase === "scope.mqtt.replay" || phase === "scope.http.replay"
export const launchLabel = (l: LaunchInfo, phase?: string, omitUnit = false) =>
  [
    l.http
      ? (isHistorical(phase) ? "HTTP 历史回放" : l.http.environment === "bench" ? "HTTP 联调" : "HTTP") +
        (omitUnit ? "" : " · " + l.http.unit)
      : l.mqtt
        ? (isHistorical(phase) ? "MQTT 历史回放" : l.mqtt.environment === "bench" ? "MQTT 联调" : "MQTT") +
          (omitUnit ? "" : " · " + l.mqtt.unit)
        : l.mode === "simulation"
          ? "反应器仿真 · " + l.speed + " 倍"
          : "本机推理服务",
    l.example ? "未训练示例" : l.weights === "policy_ema" ? "EMA 权重" : "主权重",
  ].join(" · ")
export type Trace = {
  step: number
  lane: number
  batch: number
  device: string
  launch?: LaunchInfo
  host_ns: string
  context: CallContext
  sent: Receipt | null
  applied: Receipt | null
  plans: (number | null)[][]
  mu: (number | null)[]
  sign: (number | null)[]
}
export const modes = {
  auto: "自动",
  manual: "手动",
  shadow: "影子模式",
  fallback: "回退",
  unknown: "模式未知",
}
export const actors = {
  m2: "M2",
  m3: "M3",
  operator: "操作员",
  pid: "PID",
  other: "其他",
  unknown: "来源未知",
}
export const quality = { good: "正常", bad: "异常", stale: "陈旧", unknown: "未标注" }
export const changed = (a?: number | null, b?: number | null) =>
  a != null && b != null && Math.abs(a - b) > 1e-5
export const poor = (c?: CallContext) => c?.quality === "bad" || c?.quality === "stale"
export const adjusted = (f: Frame) => f.mv.some((m, i) => changed(m.move, f.trace?.sent?.moves?.[i]))
export const divergent = (f: Frame) =>
  f.mv.some((_, i) => changed(f.trace?.sent?.moves?.[i], f.trace?.applied?.moves?.[i]))
export const manual = (t: Trace) =>
  [t.context, t.sent?.context, t.applied?.context].some(
    (c) => c?.mode === "manual" || c?.actor === "operator",
  )
type Header = {
  run: string
  instance: string
  model: string
  version: string
  units: "normalized" | "physical"
  seq: number
  ts: number
  period: number
  dt: number
}
export type Frame = Header & {
  v: 1
  latency_ms: number
  cv: CV[]
  mv: MV[]
  trace?: Trace
  probes?: { id: string; target: number; moves: number[] }[]
}
export type Run = Header & {
  age: number
  count: number
  first: number
  revision?: string
  previousRevision?: string
  revisedFrom?: number
  ended?: boolean
  batch?: number
  lane?: number
  errors?: number
  missing?: number
  dropped?: number
  calls?: number
  sent?: number
  applied?: number
  lastError?: string
  lastStep?: number
  warning?: string
}
export type State = {
  launcher?: import("./Launcher").LaunchState
  demo: boolean
  replay?: boolean
  notes?: Note[]
  source?: "simulation" | "inference" | "replay"
  rejected: number
  runs: Run[]
  warning?: string
  flight?: boolean
  receiver?: {
    live: boolean
    blocked: string
    age_s: number
    used: number
    limit: number
    free: number
    reserve: number
    clients: number
    rejected: number
    denied: number
    duplicates: number
    head: number
  }
}
export type Note = { seq: number; text: string }
export const roles = { track: "跟踪", zone: "区间", dv: "扰动" }
export const fmt = (v: number | null | undefined, d = 2) => {
  if (v == null || !Number.isFinite(v)) return "—"
  if (Math.abs(v) >= 1e6 || (v && Math.abs(v) < 0.5 * 10 ** -d)) return v.toExponential(1)
  return v.toFixed(d)
}
export const delta = (v: number, d = 2) => (v > 0 ? "+" : "") + fmt(v, d)
export const clock = (ts: number, date = false) => {
  const t = new Date(ts * 1000)
  const two = (i: number) => String(i).padStart(2, "0")
  return (
    (date ? t.getFullYear() + "-" + two(t.getMonth() + 1) + "-" + two(t.getDate()) + " " : "") +
    [t.getHours(), t.getMinutes(), t.getSeconds()].map(two).join(":")
  )
}
export const elapsed = (v: number) =>
  v < 60 ? +v.toFixed(2) + " s" : v < 3600 ? +(v / 60).toFixed(1) + " min" : +(v / 3600).toFixed(1) + " h"
export const signal = (f: Frame | undefined, id: string): Signal | undefined =>
  id.startsWith("MV") ? f?.mv.find((x) => x.id === id) : f?.cv.find((x) => x.id === id)
export function matching(f: Frame | undefined, s: Signal) {
  const old = signal(f, s.id)
  return old?.unit === s.unit &&
    old.name === s.name &&
    ("role" in s ? "role" in old && s.role === old.role : "move" in old)
    ? old
    : undefined
}
export const pct = (v: number, lo: number, hi: number) =>
  Math.min(100, Math.max(0, hi > lo ? ((v - lo) / (hi - lo)) * 100 : 0))
export const outside = (s: Signal) =>
  s.value != null && ((s.lo != null && s.value < s.lo) || (s.hi != null && s.value > s.hi))
export const candidate = (s: MV, move = s.move) => {
  const raw = s.value + move * s.slew
  const valid = Math.abs(move) <= 1.000001 && s.hi > s.lo && s.slew >= 0 && Number.isFinite(raw)
  const value = valid ? Math.min(s.hi, Math.max(s.lo, raw)) : null
  return { value, raw, valid, limited: valid && raw !== value }
}
export const adjacent = (a: Frame | undefined, b: Frame | undefined) =>
  !!(a && b && a.seq + 1 === b.seq && a.run === b.run)
export const continuous = (a: Frame | undefined, b: Frame) =>
  !!a &&
  adjacent(a, b) &&
  b.ts > a.ts &&
  !!b.trace?.context.sample_ns === !!a.trace?.context.sample_ns &&
  b.ts - a.ts <= Math.max(2 * a.period, 2 * b.period)
export const staleAt = (run: Run) => Math.max(3 * run.period, 3)

export type Entry = {
  seq: number
  ts: number
  text: string
  kind: string
  id?: string
  level: "warn" | "normal" | "bad"
}
export function events(frames: Frame[], notes: Note[]) {
  const list: Entry[] = []
  const marks = new Map(notes.map((n) => [n.seq, n.text]))
  frames.forEach((f, i) => {
    const p = frames[i - 1]
    const prev = continuous(p, f) ? p : undefined
    function emit(kind: string, text: string, id?: string, level: Entry["level"] = "normal") {
      list.push({ seq: f.seq, ts: f.ts, text, kind, id, level })
    }
    if (p && !adjacent(p, f))
      emit("缺帧", "缺少 " + (f.seq - p.seq - 1) + " 拍，前一条为 #" + p.seq, undefined, "bad")
    else if (p && !prev)
      emit(
        "间隔",
        f.ts <= p.ts ? "时间未递增" : "时钟来源改变或间隔 " + elapsed(f.ts - p.ts),
        undefined,
        "warn",
      )
    const t = f.trace
    if (t) {
      const rid = t.context.request_id || "step " + t.step
      if (
        prev?.trace &&
        (t.context.reason === "scope_shadow") !== (prev.trace.context.reason === "scope_shadow")
      )
        emit("模式", rid + " · 本地影子模式已" + (t.context.reason === "scope_shadow" ? "开启" : "关闭"))
      if (adjusted(f)) emit("调整", rid + " · 服务发送值与模型建议不同", undefined, "warn")
      if (divergent(f)) emit("差异", rid + " · 执行回执与服务发送值不同", undefined, "warn")
      if (manual(t) && (!prev?.trace || !manual(prev.trace)))
        emit("手动", rid + " · 服务标注手动模式或操作员介入", undefined, "warn")
      if (prev?.trace && !manual(t) && (manual(prev.trace) || prev.trace.context.mode !== t.context.mode))
        emit(
          "模式",
          rid + " · 接入端" + modes[t.context.mode || "unknown"],
          undefined,
          t.context.mode === "fallback" ? "warn" : "normal",
        )
      else if (!prev?.trace && t.context.mode === "fallback") emit("模式", rid + " · 回退", undefined, "warn")
      if (t.sent?.issue || t.applied?.issue)
        emit("回执", rid + " · 回执与本次请求不匹配，已排除", undefined, "bad")
      if ([t.context, t.sent?.context, t.applied?.context].some(poor))
        emit("质量", rid + " · 服务标注数据异常或陈旧", undefined, "warn")
    }
    if (f.latency_ms > f.period * 1000 && !(prev && prev.latency_ms > prev.period * 1000))
      emit(
        "耗时",
        "调用耗时 " + fmt(f.latency_ms, 1) + " ms，超过发送周期 " + elapsed(f.period),
        undefined,
        "warn",
      )
    if (marks.has(f.seq)) emit("标记", marks.get(f.seq)!)
    for (const c of f.cv) {
      const last = prev?.cv.find(
        (x) => x.id === c.id && x.unit === c.unit && x.name === c.name && x.role === c.role,
      )
      if (last && c.role === "track" && c.target !== last.target)
        emit("目标", c.name + "  " + fmt(last.target) + " → " + fmt(c.target) + " " + c.unit, c.id)
      if (c.value == null && last?.value !== null) emit("缺测", c.name + " 无读数", c.id, "bad")
      if (last?.value === null && c.value != null) emit("恢复", c.name + " 恢复测量", c.id)
      if (c.value != null && c.age > f.dt && (!last || last.age <= prev!.dt))
        emit("陈旧", c.name + " 数据已滞后 " + elapsed(c.age), c.id, "warn")
      if (outside(c) && (!last || !outside(last)))
        emit(
          "越界",
          c.name + " 为 " + fmt(c.value) + " " + c.unit + "，超出 [" + fmt(c.lo) + ", " + fmt(c.hi) + "]",
          c.id,
          "bad",
        )
    }
    for (const m of f.mv) {
      const last = prev?.mv.find((x) => x.id === m.id && x.unit === m.unit && x.name === m.name)
      const k = candidate(m)
      if (!k.valid && (!last || candidate(last).valid)) emit("无效", m.name + " 动作或限值无效", m.id, "bad")
      if (outside(m) && (!last || !outside(last))) emit("越界", m.name + " 输入已超出上下限", m.id, "bad")
      if (k.limited && (!last || !candidate(last).limited || Math.sign(last.move) !== Math.sign(m.move)))
        emit("限幅", m.name + "  " + fmt(k.raw, 3) + " → " + fmt(k.value, 3) + " " + m.unit, m.id, "warn")
    }
  })
  return list.reverse()
}

async function portableClip(data: string) {
  // Copy only the static viewer. Never serialize the page, token, or the rest of the window.
  let assets: string
  if (location.protocol === "file:") {
    assets = ["csp", "icon", "style", "app", "licenses"]
      .map((key) => document.getElementById("scope-" + key)!.outerHTML)
      .join("\n")
  } else {
    const controller = new AbortController()
    const timer = setTimeout(() => controller.abort(), 5000)
    try {
      const res = await fetch("/replay-assets.txt", {
        signal: controller.signal,
        credentials: "omit",
        redirect: "error",
      })
      if (!res.ok) throw new Error("missing viewer assets")
      assets = await res.text()
      if (!assets.startsWith('<meta id="scope-csp"')) throw new Error("unknown viewer assets")
    } finally {
      clearTimeout(timer)
    }
  }
  const block = document.createElement("script")
  block.id = "scope-clip"
  block.type = "application/json"
  block.textContent = data.replaceAll("<", "\\u003c")
  return [
    '<!doctype html><html lang="zh-CN"><head><meta charset="utf-8">',
    '<meta name="color-scheme" content="only light">',
    '<meta name="viewport" content="width=device-width, initial-scale=1">',
    assets,
    '<title>AIO Scope · 片段回放</title></head><body><div id="root"></div>',
    "<noscript>请使用启用 JavaScript 的浏览器打开本地回放。</noscript>",
    block.outerHTML,
    "</body></html>",
  ].join("\n")
}

export type Format = "json" | "csv" | "html"
export async function download(frames: Frame[], notes: Note[], demo: boolean, type: Format) {
  const managed = frames.some((f) => f.trace?.launch)
  const source = demo
    ? "simulation"
    : frames.some((f) => isHistorical(f.trace?.context.phase))
      ? "replay"
      : "inference"
  const data =
    type !== "csv"
      ? JSON.stringify({ source, frames, notes })
      : "\uFEFF" +
        [
          [
            "source",
            "run",
            "seq",
            "time_utc",
            "model",
            "version",
            "instance",
            "units",
            "latency_ms",
            "id",
            "name",
            "role",
            "unit",
            "value",
            "target",
            "lo",
            "hi",
            "age_s",
            "slew",
            "move",
            "candidate",
            "step",
            "lane",
            "request_id",
            "mode",
            "quality",
            "sample_ns",
            "host_ns",
            "sent_move",
            "applied_move",
            "sent_actor",
            "applied_actor",
            "sent_issue",
            "applied_issue",
            "sent_quality",
            "applied_quality",
            ...(managed
              ? [
                  "launch_mode",
                  "weights",
                  "checkpoint_sha256",
                  "untrained_example",
                  "sim_speed",
                  "command_id",
                  "interface_profile",
                  "interface_site",
                  "interface_unit",
                  "interface_environment",
                ]
              : []),
            "note",
          ],
          ...frames.flatMap((f) =>
            ([...f.cv, ...f.mv] as Signal[]).map((x) => [
              source,
              f.run,
              f.seq,
              new Date(f.ts * 1000).toISOString(),
              f.model,
              f.version,
              f.instance,
              f.units,
              f.latency_ms,
              x.id,
              x.name,
              "role" in x ? x.role : "mv",
              x.unit,
              x.value,
              "role" in x && x.role === "track" ? x.target : null,
              x.lo,
              x.hi,
              ...("move" in x ? [null, x.slew, x.move, candidate(x).value] : [x.age, null, null, null]),
              f.trace?.step,
              f.trace?.lane,
              f.trace?.context.request_id,
              f.trace?.context.mode,
              f.trace?.context.quality,
              f.trace?.context.sample_ns,
              f.trace?.host_ns,
              "move" in x ? f.trace?.sent?.moves?.[f.mv.indexOf(x)] : null,
              "move" in x ? f.trace?.applied?.moves?.[f.mv.indexOf(x)] : null,
              f.trace?.sent?.context.actor,
              f.trace?.applied?.context.actor,
              f.trace?.sent?.issue,
              f.trace?.applied?.issue,
              f.trace?.sent?.context.quality,
              f.trace?.applied?.context.quality,
              ...(managed
                ? [
                    f.trace?.launch?.mode,
                    f.trace?.launch?.weights,
                    f.trace?.launch?.sha256,
                    f.trace?.launch?.example,
                    f.trace?.launch?.speed,
                    f.trace?.sent?.context.command_id,
                    (f.trace?.launch?.http ?? f.trace?.launch?.mqtt)?.id,
                    (f.trace?.launch?.http ?? f.trace?.launch?.mqtt)?.site,
                    (f.trace?.launch?.http ?? f.trace?.launch?.mqtt)?.unit,
                    (f.trace?.launch?.http ?? f.trace?.launch?.mqtt)?.environment,
                  ]
                : []),
              notes.find((n) => n.seq === f.seq)?.text,
            ]),
          ),
        ]
          .map((row) =>
            row
              .map((v) => {
                // Avoid interpreting labels, model names, or notes as spreadsheet formulas.
                const str = typeof v === "string" && /^\s*[=+@-]/.test(v) ? "'" + v : String(v ?? "")
                return '"' + str.replaceAll('"', '""') + '"'
              })
              .join(","),
          )
          .join("\r\n")
  const mime = { csv: "text/csv;charset=utf-8", html: "text/html;charset=utf-8", json: "application/json" }
  saveBlob(
    new Blob([type === "html" ? await portableClip(data) : data], { type: mime[type] }),
    frames,
    demo,
    type,
  )
}
export function saveBlob(blob: Blob, frames: Frame[], demo: boolean, type: Format | "flight.zip") {
  const filename =
    "aio-" +
    (demo ? "sim-" : frames.some((f) => isHistorical(f.trace?.context.phase)) ? "replay-" : "") +
    frames[0].run.slice(0, 8) +
    "-" +
    frames[0].seq +
    "-" +
    frames.at(-1)!.seq +
    "." +
    type
  downloadBlob(blob, filename)
}

export function downloadBlob(blob: Blob, filename: string) {
  const url = URL.createObjectURL(blob)
  const a = document.createElement("a")
  a.href = url
  a.download = filename
  a.click()
  setTimeout(() => URL.revokeObjectURL(url), 1000)
}
