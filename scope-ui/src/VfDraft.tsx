import { useEffect, useState } from "react"
import { ArrowLeft, ArrowRight, Check, Save } from "lucide-react"
import { tr } from "./i18n"
import { Button, Empty, Input, Modal, Panel } from "./ui"
import { PointTable, locateField } from "./PointTable"
import { initial, tableIssues, type Point, type Table } from "./interfaceModel"
import { VfJson } from "./VfJson"
import {
  fieldsFor,
  keyFor,
  inspect,
  readPlan,
  retainLinks,
  validPeriod,
  periodError,
  type Address,
  type Plan,
} from "./vfModel"
import type { Feed } from "./Handoff"

function blank(): Plan {
  const { cv, mv, pairs, period } = initial()
  return { table: { cv, mv, pairs }, period, links: new Map() }
}
function problem(e: unknown) {
  return e instanceof Error &&
    !(e instanceof SyntaxError || e instanceof TypeError || e instanceof DOMException)
    ? e.message
    : tr("无法确认草稿状态，请重新读取。", "Could not confirm the draft status. Reload the draft.")
}

export function VfDraft({ feed, visible }: { feed: Feed; visible: boolean }) {
  const [plan, set] = useState(blank)
  const [catalog, setCatalog] = useState(new Map<string, string>())
  const [revision, record] = useState("")
  const [dirty, mark] = useState(false)
  const [error, fail] = useState("")
  const [mapping, map] = useState(false)
  const [checked, check] = useState(false)
  const [saving, wait] = useState(false)
  const [discard, confirm] = useState(false)
  const [reload, retry] = useState(0)
  const [generation, reset] = useState(0)
  const { vfDraft } = feed
  const station = feed.info!.launcher!
  function replace(next: Plan, edited: boolean) {
    set(next)
    mark(edited)
    check(false)
    map(false)
    setCatalog(new Map())
    reset((n) => n + 1)
    fail("")
  }
  useEffect(() => {
    if (!visible || revision) return
    let cancelled = false
    vfDraft()
      .then((r) => {
        if (cancelled) return
        replace(r.draft === null ? blank() : readPlan(r.draft), false)
        record(r.revision)
      })
      .catch((e) => {
        if (!cancelled) fail(problem(e))
      })
    return () => {
      cancelled = true
    }
  }, [visible, vfDraft, revision, reload])
  function refresh() {
    confirm(false)
    fail("")
    record("")
    retry((n) => n + 1)
  }
  if (!visible) return null
  if (!revision)
    return error ? (
      <Empty title={error} retry={refresh} />
    ) : (
      <p role="status">{tr("正在读取草稿…", "Loading draft…")}</p>
    )
  const { table, links, period } = plan
  const issue = tableIssues(table, catalog)[0]
  const { draft, issues, missing } = inspect(plan)
  const valid = validPeriod(period) && !issue && !issues.size
  const rows = [...table.cv, ...table.mv]
  const canFill = rows.some((r) => !links.get(keyFor(r))?.read?.trim())
  function patch(update: Partial<Plan>) {
    set({ ...plan, ...update })
    mark(true)
    fail("")
  }
  function change(change: Partial<Table>) {
    const next = { ...table, ...change }
    // A wholesale import replaces all point definitions. Never silently carry over write addresses.
    const replaced = change.cv && change.mv && change.pairs
    patch({ table: next, links: replaced ? new Map() : retainLinks(next, links) })
  }
  function move(to: boolean) {
    map(to)
    window.scrollTo(0, 0)
  }
  function proceed() {
    check(true)
    const field = !validPeriod(period) ? "vf-period" : issue?.field
    if (field || issue) {
      move(false)
      if (field) requestAnimationFrame(() => locateField(field))
      return false
    }
    move(true)
    const first = issues.keys().next().value
    if (first) requestAnimationFrame(() => locateField("vf-" + first))
    return !first
  }
  async function save() {
    if (!proceed()) return
    wait(true)
    fail("")
    try {
      const saved = await vfDraft(revision, JSON.stringify(draft))
      set(readPlan(saved.draft))
      record(saved.revision)
      mark(false)
    } catch (e) {
      fail(problem(e))
    } finally {
      wait(false)
    }
  }
  function address(r: Point, k: Address) {
    const label =
      k === "read"
        ? r.type === "mv"
          ? tr("实际反馈位号", "Feedback tag")
          : tr("实测位号", "Measurement tag")
        : k === "sp"
          ? tr("目标 SP 位号", "Setpoint tag")
          : tr("写入位号（选填）", "Write tag (optional)")
    const id = r.id + ":" + k
    const reason = issues.get(id)
    const row = keyFor(r)
    return (
      <label key={k} className="form-field">
        <span>{label}</span>
        <Input
          id={"vf-" + id}
          spellCheck={false}
          autoComplete="off"
          aria-label={r.id + " " + label}
          aria-invalid={!!reason}
          value={links.get(row)?.[k] ?? ""}
          placeholder={k === "write" ? tr("留空只读", "Blank for read only") : tr("待填写", "Unassigned")}
          onChange={(e) =>
            patch({ links: new Map(links).set(row, { ...links.get(row), [k]: e.target.value }) })
          }
        />
        {reason && (
          <span role="alert" className="bad">
            {reason}
          </span>
        )}
      </label>
    )
  }
  return (
    <>
      <fieldset className="stack" disabled={saving}>
        <header className="row between wrap">
          <div className="row wrap">
            <h1>{tr("操作员站配点", "Operator station tags")}</h1>
            <span role="status" className="row">
              {dirty
                ? tr("未保存", "Unsaved")
                : revision !== "new" && (
                    <>
                      <Check />
                      {tr("草稿已保存", "Draft saved")}
                    </>
                  )}
            </span>
          </div>
          <div className="row wrap">
            <VfJson
              value={valid ? JSON.stringify(draft, null, 2) : undefined}
              onImport={(text) => {
                let raw
                try {
                  raw = JSON.parse(text)
                } catch {
                  throw new Error(tr("JSON 格式错误", "Invalid JSON."))
                }
                replace(readPlan(raw), true)
              }}
            />
            <Button icon={<Save />} onClick={save} loading={saving} disabled={!dirty || saving}>
              {tr("保存草稿", "Save draft")}
            </Button>
          </div>
        </header>
        {error && (
          <div className="row wrap between notice">
            <p role="alert" className="bad">
              {error}
            </p>
            <Button variant="outline" onClick={() => confirm(true)}>
              {tr("重新读取", "Reload")}
            </Button>
          </div>
        )}
        <div className="row wrap between">
          <div className="seg" role="group" aria-label={tr("配点步骤", "Tag setup")}>
            <Button variant="ghost" aria-pressed={!mapping} onClick={() => move(false)}>
              {tr("模型点表", "Model tags")}
            </Button>
            <Button variant="ghost" aria-pressed={mapping} onClick={proceed}>
              {tr("位号映射", "Station mapping")}
            </Button>
          </div>
          {mapping ? (
            <>
              <span role="status">
                {missing
                  ? tr("未填读取位号 " + missing + " 项", "Unassigned reads · " + missing)
                  : tr("读取位号已填齐", "All read addresses filled")}
              </span>
              {canFill && (
                <Button
                  variant="outline"
                  onClick={() => {
                    const next = new Map(links)
                    for (const r of rows) {
                      const item = next.get(keyFor(r))
                      if (!item?.read?.trim()) next.set(keyFor(r), { ...item, read: r.id })
                    }
                    patch({ links: next })
                  }}
                >
                  {tr("用点名补齐实测和反馈", "Fill empty measurements and feedback from names")}
                </Button>
              )}
            </>
          ) : (
            <div className="row wrap">
              {station.site && !dirty && revision === "new" && (
                <Button
                  variant="outline"
                  onClick={() => {
                    const { cv, mv, pairs, period } = initial(station.site, station.scaleOverrides)
                    replace({ period, table: { cv, mv, pairs }, links: new Map() }, true)
                  }}
                >
                  {tr("沿用当前点表", "Reuse current tags")}
                </Button>
              )}
              <label className="row vf-period">
                {tr("采样周期", "Sample period")}
                <Input
                  value={period}
                  id="vf-period"
                  inputMode="numeric"
                  aria-invalid={checked && !validPeriod(period)}
                  onChange={(e) => patch({ period: e.target.value })}
                />
                ms
              </label>
            </div>
          )}
        </div>
        {mapping ? (
          (["cv", "mv"] as const).map((kind) => (
            <Panel key={kind}>
              <h2>
                {kind === "cv"
                  ? tr("被控变量 CV", "Controlled variables (CV)")
                  : tr("操纵变量 MV", "Manipulated variables (MV)")}{" "}
                · {table[kind].length}
              </h2>
              {table[kind].map((r) => (
                <div className="form-grid vf-link" key={r.id}>
                  <div className="row wrap">
                    <b>{r.id}</b>
                    <span>{r.unit}</span>
                  </div>
                  {fieldsFor(r).map((k) => address(r, k))}
                </div>
              ))}
            </Panel>
          ))
        ) : (
          <>
            {checked && !validPeriod(period) && (
              <p role="alert" className="bad">
                {periodError()}
              </p>
            )}
            <PointTable
              clearMapping={links.size > 0}
              key={generation}
              table={table}
              period={period}
              checked={checked}
              change={change}
              catalog={catalog}
              setCatalog={setCatalog}
            />
          </>
        )}
        <div className="row end wrap">
          {mapping ? (
            <Button variant="outline" icon={<ArrowLeft />} onClick={() => move(false)}>
              {tr("返回点表", "Back to tags")}
            </Button>
          ) : (
            <Button icon={<ArrowRight />} onClick={proceed}>
              {tr("匹配操作员站位号", "Map operator station tags")}
            </Button>
          )}
        </div>
      </fieldset>
      {discard && (
        <Modal
          title={tr("放弃未保存修改，重新读取草稿？", "Discard unsaved edits and reload?")}
          close={() => confirm(false)}
        >
          <div className="row end wrap">
            <Button variant="outline" onClick={() => confirm(false)}>
              {tr("取消", "Cancel")}
            </Button>
            <Button onClick={refresh}>{tr("重新读取", "Reload")}</Button>
          </div>
        </Modal>
      )}
    </>
  )
}
