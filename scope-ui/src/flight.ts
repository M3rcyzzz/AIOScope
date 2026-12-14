import { tr } from "./i18n"
// The portable Flight report keeps the original step IDs and nanosecond
// strings. It never opens the live feed or derives a response from a later call.
import { isHistorical, actors, modes, quality, downloadBlob, type LaunchInfo } from "./data"

type Vector = (number | null)[]
type Receipt = { actor?: keyof typeof actors; reason?: string }
export type Step = {
  k: number
  ms: number
  rid: string
  when: string
  source: boolean
  actor: keyof typeof actors
  mode: keyof typeof modes
  quality: keyof typeof quality
  phase: string
  batch: string
  reason?: string
  error?: string
  flags: Record<string, number[]>
  sent_context?: Receipt
  applied_context?: Receipt
  applied_after_ms?: number
  cv_value?: Vector
  cv_mask?: Vector
  cv_known?: Vector
  cv_target?: Vector
  cv_prev_target?: Vector
  cv_is_tracked?: Vector
  cv_is_zone?: Vector
  cv_lo?: Vector
  cv_hi?: Vector
  mv_mask?: Vector
  mv_pos?: Vector
  proposed?: Vector
  sent?: Vector
  applied?: Vector
  observed?: Vector
  surprise?: Vector
}
export type Recording = {
  rows: Step[]
  first: number
  last: number
  lane: number
  focus: number | null
  session: {
    episode: string
    model: string
    stream: string
    calls: number
    expected: number
    ended: number
  }
  runtime: { threads?: number; arch?: string; attached_after?: number; launch?: LaunchInfo }
  spec: {
    row_names?: string[]
    mv_names?: string[]
    cv_units?: string[]
    mv_units?: string[]
    units?: string
  }
}
export type Incident = { type: string; channels: number[]; start: number; end: number }
// The original flag names are part of the offline report format.
const incidentLabels: Record<string, string> = {
  推理异常: "Inference error",
  回执质量异常: "Poor feedback quality",
  手动操作: "Manual control",
  非自动回执: "Non-automatic feedback",
  反馈维度不符: "Feedback size mismatch",
  回执标识不符: "Feedback ID mismatch",
  "PID 操作": "PID control",
  其他控制来源: "Other control source",
  非有限值: "Non-finite value",
  质量异常: "Poor data quality",
  服务回退: "Service fallback",
  影子模式: "Shadow mode",
  测量缺失: "Missing reading",
  测量未更新: "Stale reading",
  区域越界: "Outside range",
  服务调整: "Service adjustment",
  执行差异: "Applied value mismatch",
  动作饱和: "Move saturated",
  推理超周期: "Inference overrun",
  设定变更: "Setpoint change",
  记录缺口: "Recording gap",
  时间异常: "Time anomaly",
  工况切换: "Operating state change",
  位置历史不连续: "Position history gap",
  回执与位移不符: "Feedback differs from observed move",
}
export const incidentLabel = (type: string) =>
  tr(type, Object.hasOwn(incidentLabels, type) ? incidentLabels[type] : type)
export const isCV = (type: string) => ["测量缺失", "区域越界", "测量未更新", "设定变更"].includes(type)
export function severity(type: string) {
  if (["推理异常", "记录缺口", "非有限值", "回执标识不符", "反馈维度不符", "区域越界"].includes(type))
    return "error"
  if (["设定变更", "工况切换", "影子模式", "手动操作", "PID 操作", "其他控制来源"].includes(type))
    return "default"
  return "warning"
}
export function groupEvents(rows: Step[]) {
  const byType = new Map<string, Incident>()
  const incidents: Incident[] = []
  rows.forEach((r, i) => {
    for (const [type, channels] of Object.entries(r.flags)) {
      const key = JSON.stringify([type, channels])
      const prev = byType.get(key)
      if (prev && prev.end === i - 1 && rows[i - 1].k + 1 === r.k) {
        prev.end = i
      } else {
        const event = { type, channels, start: i, end: i }
        incidents.push(event)
        byType.set(key, event)
      }
    }
  })
  return incidents
}

export function channels({ rows, spec }: Recording) {
  const ref = rows.find((r) => r.cv_mask && r.mv_mask)
  function list(mask: Vector = [], names: string[] = [], units: string[] = [], label: string) {
    const labels = mask.map((_, i) => names[i] || label + " " + (i + 1))
    return {
      labels,
      unit: (i: number) => (spec.units === "normalized" ? tr("无量纲", "Unitless") : units[i] || ""),
    }
  }
  return {
    cv: list(ref?.cv_mask, spec.row_names, spec.cv_units, "CV"),
    mv: list(ref?.mv_mask, spec.mv_names, spec.mv_units, "MV"),
  }
}

export function reading(r: Step, cv: number, mv: number) {
  const known = r.cv_mask?.[cv] && r.cv_known?.[cv]
  const tracked = r.cv_mask?.[cv] && r.cv_is_tracked?.[cv]
  const zone = r.cv_mask?.[cv] && r.cv_is_zone?.[cv]
  const active = r.mv_mask?.[mv]
  return {
    cv: known ? r.cv_value?.[cv] : null,
    sp: tracked ? r.cv_target?.[cv] : null,
    lower: zone ? r.cv_lo?.[cv] : null,
    upper: zone ? r.cv_hi?.[cv] : null,
    proposed: active ? r.proposed?.[mv] : null,
    sent: active ? r.sent?.[mv] : null,
    applied: active ? r.applied?.[mv] : null,
    observed: active ? r.observed?.[mv] : null,
    surprise: known && r.k > 0 ? r.surprise?.[cv] : null,
    ms: r.ms,
  }
}
export type Reading = ReturnType<typeof reading>

export function sampleTime(r: Step) {
  const date = new Date(Number(r.when) / 1e6)
  return Number.isFinite(date.getTime())
    ? date.toISOString().replace("T", " ").replace("Z", " UTC")
    : tr("时间未知", "Unknown time")
}

export function csv(rows: Step[], episode: string, cv: number, mv: number) {
  const lines = ["step,time_ns,cv,sp,proposed,sent,applied,observed,surprise,host_ms,session,source"]
  for (const r of rows) {
    const v = reading(r, cv, mv)
    lines.push(
      [
        r.k,
        r.when,
        v.cv,
        v.sp,
        v.proposed,
        v.sent,
        v.applied,
        v.observed,
        v.surprise,
        r.ms,
        episode,
        isHistorical(r.phase)
          ? "replay"
          : r.phase === "scope.hflash" || r.phase.endsWith(".bench")
            ? "simulation"
            : "inference",
      ].join(","),
    )
  }
  downloadBlob(
    new Blob([lines.join("\n")], { type: "text/csv" }),
    "flight-" + episode.slice(0, 8) + "-cv" + cv + "-mv" + mv + ".csv",
  )
}
