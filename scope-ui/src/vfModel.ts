import { channels, parseTable, type Point, type Table } from "./interfaceModel"
import { tr } from "./i18n"

export type Address = "read" | "sp" | "write"
export type Mapping = Partial<Record<Address, string>>
export type Links = Map<string, Mapping>
export type Plan = { table: Table; period: string; links: Links }
export const keyFor = (r: Point) => r.type + ":" + r.id
export const fieldsFor = (r: Point): Address[] =>
  r.type === "mv" ? ["read", "write"] : r.role === "track" ? ["read", "sp"] : ["read"]
export const validPeriod = (period: string) => /^\d+$/.test(period) && +period >= 100 && +period <= 3600000
export const periodError = () =>
  tr("采样周期应为 100 至 3600000 毫秒的整数", "Enter a whole number from 100 to 3600000 ms.")
const invalid = () =>
  new Error(
    tr("请核对操作员站草稿的版本、点名和字段", "Check the operator station draft version, tags and fields."),
  )

// Keep model tags and station addresses separate. A renamed or removed tag never inherits writes by row index.
export function retainLinks(table: Table, links: Links) {
  const kept: Links = new Map()
  const seen = new Set<string>()
  for (const r of [...table.cv, ...table.mv]) {
    if (seen.has(keyFor(r))) {
      kept.delete(keyFor(r))
      continue
    }
    seen.add(keyFor(r))
    const old = links.get(keyFor(r))
    if (!old) continue
    const m: Mapping = {}
    for (const key of fieldsFor(r)) if (old[key]) m[key] = old[key]
    kept.set(keyFor(r), m)
  }
  return kept
}
export function inspect({ table, period, links }: Plan) {
  const inputs = new Set<string>(),
    outputs = new Set<string>()
  const issues = new Map<string, string>()
  let missing = 0
  const bindings = [...table.cv, ...table.mv].map((r) => {
    const m = links.get(keyFor(r))
    const binding: Mapping & { id: string } = { id: r.id }
    for (const key of fieldsFor(r)) {
      const value = m?.[key]?.trim()
      if (!value) {
        if (key !== "write") missing++
        continue
      }
      if ([...value].length > 256 || /[\p{C}\p{Z}]/u.test(value.replaceAll(" ", "")))
        issues.set(r.id + ":" + key, tr("位号最多 256 个可打印字符", "Use up to 256 printable characters."))
      if (key !== "write") inputs.add(value)
      binding[key] = value
    }
    return binding
  })
  for (const b of bindings) {
    if (!b.write) continue
    if (inputs.has(b.write))
      issues.set(b.id + ":write", tr("与读取位号重复", "Already used as a read address."))
    if (outputs.has(b.write))
      issues.set(b.id + ":write", tr("多个 MV 不能写入同一位号", "Each MV needs a distinct write address."))
    outputs.add(b.write)
  }
  const draft = { v: 1, source: "vfsdk", period_ms: +period, ...channels(table), bindings }
  return { draft, issues, missing }
}

function fields(o: unknown, allowed: string[]): o is Record<string, unknown> {
  return !!o && typeof o === "object" && !Array.isArray(o) && Object.keys(o).every((k) => allowed.includes(k))
}
export function readPlan(raw: unknown): Plan {
  if (
    !fields(raw, ["v", "source", "period_ms", "cv", "mv", "pairing", "gain_sign", "bindings"]) ||
    raw.v !== 1 ||
    raw.source !== "vfsdk" ||
    !Array.isArray(raw.mv) ||
    !Array.isArray(raw.bindings) ||
    raw.mv.some((r) => !fields(r, ["id", "unit", "min", "max", "slew"]))
  )
    throw invalid()
  const period = String(raw.period_ms)
  if (typeof raw.period_ms !== "number" || !validPeriod(period)) throw new Error(periodError())
  const { cv, mv, pairing, gain_sign } = raw
  const table = parseTable(JSON.stringify({ cv, mv, pairing, gain_sign }))
  const rows = new Map([...table.cv, ...table.mv].map((p) => [p.id, p]))
  const links: Links = new Map()
  for (const b of raw.bindings) {
    const p = rows.get(b?.id)
    if (!p || !fields(b, ["id", ...fieldsFor(p)])) throw invalid()
    const item: Mapping = {}
    for (const key of fieldsFor(p)) {
      if (!(key in b)) continue
      const value = b[key]
      if (typeof value !== "string" || !value.trim()) throw invalid()
      item[key] = value.trim()
    }
    links.set(keyFor(p), item)
    rows.delete(p.id)
  }
  if (rows.size) throw invalid()
  const plan = { period, table, links }
  const issue = inspect(plan).issues.entries().next().value
  if (issue) throw new Error(issue.join(" · "))
  return plan
}
