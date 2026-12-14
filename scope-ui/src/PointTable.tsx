import { useRef, useState } from "react"
import {
  Check,
  ClipboardPaste,
  Download,
  Plus,
  Trash2,
  Upload,
  Settings2,
  Ruler,
  FileJson,
  LocateFixed,
} from "lucide-react"
import { Textarea } from "@tier0/ui/textarea"
import { Button, Choice, Input, Modal, Panel, Tool } from "./ui"
import { downloadBlob } from "./data"
import {
  autoScale,
  emptyPoint,
  parseTable,
  tableText,
  tableIssues,
  pointKey,
  pointLabels,
  pointJSON,
  setRole,
  priorityOf,
  type PointField,
  type Table,
  type Point,
} from "./interfaceModel"
import { CopyButton } from "./CopyButton"
import { UnitImport } from "./UnitImport"
import { UnitSelect } from "./UnitSelect"
import { PairMatrix, pairingInfo } from "./PairMatrix"

export function saveTable(t?: Table) {
  downloadBlob(
    new Blob(["\uFEFF", tableText(t)], { type: "text/csv;charset=utf-8" }),
    t ? "points.csv" : "points-template.csv",
  )
}
function Files({ close, apply, current }: { close: () => void; apply: (t: Table) => void; current?: Table }) {
  const [raw, set] = useState("")
  const [error, fail] = useState("")
  const picker = useRef<HTMLInputElement>(null)
  let result: Table | undefined
  let issue = error
  if (raw && !issue) {
    try {
      result = parseTable(raw)
    } catch (e) {
      issue = (e as Error).message
    }
  }
  return (
    <Modal
      wide
      title="导入点表"
      description="粘贴 Excel 表格（含表头）或 JSON，也可以选择文件。确认后替换当前点位和配对。"
      close={close}
    >
      <div className="stack">
        <div className="row wrap">
          <Button variant="outline" icon={<Upload />} onClick={() => picker.current?.click()}>
            选择文件
          </Button>
          <input
            ref={picker}
            hidden
            type="file"
            accept=".csv,.tsv,.txt,.json"
            aria-label="导入点表文件"
            onChange={async (e) => {
              const file = e.target.files?.[0]
              e.target.value = ""
              if (!file) return
              try {
                if (file.size > 524288) throw new Error()
                set(await file.text())
                fail("")
              } catch {
                set("")
                fail("请检查文件可读且不超过 512 KiB")
              }
            }}
          />
          <Button variant="outline" icon={<Download />} onClick={() => saveTable()}>
            CSV 模板
          </Button>
          <CopyButton label="复制 JSON 模板" value={pointJSON()} />
          <Button variant="ghost" icon={<FileJson />} onClick={() => saveJson()}>
            下载 JSON 模板
          </Button>
        </div>
        <Textarea
          className="code-area"
          value={raw}
          aria-label="粘贴点表"
          placeholder="在这里粘贴表格或 JSON"
          onChange={(e) => {
            set(e.target.value)
            fail("")
          }}
        />
        <small>
          跟踪点的 precision 填单侧精度，±2 填 2。区间和扰动只填上下限。MV 的 slew
          按每个采样周期填写。配对可留空。
        </small>
        {issue ? (
          <p className="bad" role="alert">
            {issue}
          </p>
        ) : (
          result && (
            <div role="status">
              <b>
                {result.cv.length} 个 CV · {result.mv.length} 个 MV · {pairingInfo(result).counts} 组配对
              </b>
              <p>CV　{result.cv.map((r) => r.id + " (" + r.unit + ")").join("、")}</p>
              <p>MV　{result.mv.map((r) => r.id + " (" + r.unit + ")").join("、")}</p>
            </div>
          )
        )}
        <div className="row end wrap">
          <Button variant="outline" onClick={close}>
            取消
          </Button>
          <Button
            icon={<Check />}
            variant="primary"
            disabled={!result}
            onClick={() => {
              if (result) apply(result)
            }}
          >
            {current ? "替换草稿点表" : "导入到草稿"}
          </Button>
        </div>
      </div>
    </Modal>
  )
}
function saveJson(t?: Table) {
  downloadBlob(
    new Blob([pointJSON(t) + "\n"], { type: "application/json" }),
    t ? "points.json" : "points-template.json",
  )
}
function Export({ t, close }: { t?: Table; close: () => void }) {
  const [issue, fail] = useState("")
  const title = t ? "导出点表" : "获取空白模板"
  const text = pointJSON(t)
  return (
    <Modal
      wide
      title={title}
      description={
        t
          ? "仅含当前点位、工艺要求和主配对，不含连接凭据。"
          : "填写后在「导入点表」中粘贴。已有点表可先按点名匹配单位。"
      }
      close={close}
    >
      <div className="stack">
        <div className="row wrap">
          <CopyButton label={t ? "复制点表 JSON" : "复制 JSON 模板"} value={text} />
          <Button variant="outline" icon={<Download />} onClick={() => saveJson(t)}>
            下载 JSON
          </Button>
          <Button
            variant="outline"
            icon={<Download />}
            onClick={() => {
              try {
                saveTable(t)
              } catch (e) {
                fail((e as Error).message)
              }
            }}
          >
            下载 CSV
          </Button>
        </div>
        {issue && (
          <p role="alert" className="bad">
            {issue}
          </p>
        )}
        <Textarea className="code-area" readOnly aria-label="点表 JSON" value={text} />
      </div>
    </Modal>
  )
}

const roleCodes = ["track", "zone", "dv"] as const
const required = (
  <span className="bad" aria-hidden="true">
    {" "}
    *
  </span>
)
const fmt = (x: number) => (Number.isFinite(x) ? String(+x.toPrecision(12)) : "—")

export function locateField(id: string) {
  const field = document.getElementById(id)
  if (!field) return false
  const details = field.closest("details")
  if (details) details.open = true
  field.focus({ preventScroll: true })
  field.scrollIntoView({ block: "center" })
  return true
}
export function PointTable({
  table: t,
  change,
  checked,
  catalog,
  setCatalog,
  period,
}: {
  table: Table
  change: (next: Partial<Table>) => void
  checked: boolean
  catalog: Map<string, string>
  setCatalog: (v: Map<string, string>) => void
  period: string
}) {
  const [dialog, show] = useState<"import" | "units" | "export" | "template">()
  const [seen, touch] = useState<Set<string>>(new Set())
  const [revision, resetRows] = useState(0)
  const issues = tableIssues(t, catalog)
  const errors = new Map(issues.map((x) => [x.field, x.reason]))
  const options = Array.from(new Set(catalog.values()))
  const close = () => show(undefined)
  function reset() {
    touch(new Set())
    resetRows((n) => n + 1)
  }
  function update(r: Point, i: number, patch: Partial<Point>) {
    if (patch.id !== undefined || patch.unit !== undefined) patch.unitConfirmed = false
    if (patch.id !== undefined) {
      const unit = catalog.get(patch.id)
      if (!r.unit || r.linkedUnit) {
        patch.unit = unit ?? ""
        patch.linkedUnit = !!unit
      }
    }
    change({ [r.type]: t[r.type].map((p, j) => (j === i ? { ...p, ...patch } : p)) })
  }
  function useCatalog(map: Map<string, string>) {
    const fill = (p: Point) => {
      const unit = map.get(p.id)
      return !p.unit && unit
        ? { ...p, unit, linkedUnit: true }
        : { ...p, linkedUnit: false, unitConfirmed: false }
    }
    setCatalog(map)
    change({ cv: t.cv.map(fill), mv: t.mv.map(fill) })
    close()
  }
  function resize(kind: Point["type"], index?: number) {
    const remove = index !== undefined
    const rows = remove ? t[kind].filter((_, j) => j !== index) : [...t[kind], emptyPoint(kind)]
    if (remove) reset()
    if (kind === "cv")
      change({
        cv: rows,
        pairs: remove ? t.pairs.filter((_, j) => j !== index) : [...t.pairs, t.mv.map(() => 0)],
      })
    else
      change({
        mv: rows,
        pairs: t.pairs.map((row) => (remove ? row.filter((_, j) => j !== index) : [...row, 0])),
      })
    if (!remove) requestAnimationFrame(() => locateField(pointKey(kind, rows.length - 1, "id")))
  }
  function renderPoint(r: Point, i: number) {
    const kind = r.type,
      cv = kind === "cv",
      track = r.role === "track",
      name = kind.toUpperCase() + " " + (i + 1)
    const label = (s: string) => name + " " + s
    const key = (field: PointField) => pointKey(kind, i, field)
    const err = (field: PointField) =>
      checked || seen.has(key(field)) || r[field] !== "" ? errors.get(key(field)) : undefined
    const title = (s: string, must = true) => (
      <span className="point-label">
        {s}
        {must && required}
      </span>
    )
    const message = (k: PointField) =>
      err(k) && (
        <small id={key(k) + "-error"} className="bad">
          {err(k)}
        </small>
      )
    const unit = catalog.get(r.id)
    const scale = autoScale(r)
    const bounds = cv ? (track ? "量程" : r.role === "zone" ? "区间" : "参考") : "设定"
    const input = (
      field: Exclude<PointField, "direction" | "role" | "unit">,
      text: string = pointLabels[field],
      placeholder = "",
      must = true,
    ) => (
      <label className={"point-field point-" + field}>
        {title(text, must)}
        <Input
          aria-label={label(text)}
          id={key(field)}
          required={must}
          aria-invalid={!!err(field) || undefined}
          aria-describedby={err(field) ? key(field) + "-error" : undefined}
          inputMode={field === "id" ? "text" : "decimal"}
          placeholder={placeholder}
          icon={field === "precision" ? <span>±</span> : undefined}
          list={field === "id" && catalog.size ? "catalog-points" : undefined}
          value={r[field]}
          autoComplete="off"
          spellCheck={false}
          onBlur={() => touch((old) => new Set(old).add(key(field)))}
          onChange={(e) => update(r, i, { [field]: e.target.value })}
        />
        {message(field)}
      </label>
    )
    const advanced = !!r.scale || !!r.tol || (!!r.priority && +r.priority !== (track ? 1 : 0))
    return (
      <div className="point-row" key={revision + "-" + i}>
        <div className={"point-grid " + kind}>
          <div className="point-number">{name}</div>
          {input("id", "点名", catalog.size ? "选点或输入" : cv ? "如 TIC101" : "如 FV101")}
          <div className="point-field point-unit">
            {title("单位")}
            <UnitSelect
              id={key("unit")}
              label={label("单位")}
              value={r.unit}
              options={options}
              invalid={!!err("unit")}
              describedBy={err("unit") ? key("unit") + "-error" : undefined}
              onChange={(value) => update(r, i, { unit: value, linkedUnit: false })}
            />
            {message("unit")}
            {unit && unit !== r.unit && !r.unitConfirmed && (
              <small className="warn">
                点表为 {unit}{" "}
                <button
                  type="button"
                  className="underline"
                  onClick={() => update(r, i, { unit, linkedUnit: true })}
                >
                  采用
                </button>{" "}
                {r.unit && (
                  <button
                    type="button"
                    className="underline"
                    onClick={() => update(r, i, { unitConfirmed: true })}
                  >
                    保留当前
                  </button>
                )}
              </small>
            )}
          </div>
          {cv && (
            <label className="point-field point-role">
              {title("模式", false)}
              <Choice
                label={label("模式")}
                id={key("role")}
                options={["跟踪", "区间", "扰动"]}
                index={roleCodes.indexOf(r.role)}
                onChange={(v) => update(r, i, setRole(r, roleCodes[v]))}
              />
            </label>
          )}
          {input("min", bounds + "下限")}
          {input("max", bounds + "上限")}
          {cv ? (
            track ? (
              input("precision", "期望控制精度", "填正数")
            ) : (
              <div className="point-field midpoint">
                {title("参考中点", false)}
                <span>
                  {Number.isFinite(scale) ? fmt((+r.min + +r.max) / 2) + " " + r.unit : "由上下限计算"}
                </span>
              </div>
            )
          ) : (
            input("slew", "每拍最大变化量")
          )}
          {!cv && (
            <label className="point-field point-direction">
              {title("作用方向", false)}
              <Choice
                label={label("作用方向")}
                id={key("direction")}
                options={["未知", "正向", "反向"]}
                index={["0", "1", "-1"].indexOf(r.direction)}
                onChange={(v) => update(r, i, { direction: ["0", "1", "-1"][v] })}
              />
            </label>
          )}
          <div className="point-remove">
            <Tool label={"移除 " + name} disabled={t[kind].length === 1} onClick={() => resize(kind, i)}>
              <Trash2 />
            </Tool>
          </div>
        </div>
        {cv && (
          <details className="point-advanced">
            <summary>
              <Settings2 />
              高级设置{advanced && " · 已自定义"}
            </summary>
            <div className="advanced-fields">
              {input(
                "scale",
                "手动覆盖标度",
                Number.isFinite(scale) && scale > 0 ? "自动 " + fmt(scale) : "自动计算",
                false,
              )}
              {!track && input("tol", "模型容差", "默认与标度相同", false)}
              {input("priority", "优先级", "默认 " + (track ? 1 : 0), false)}
              <Button
                variant="outline"
                disabled={!r.scale && !r.priority && !r.tol}
                onClick={() => update(r, i, { scale: "", tol: "", priority: "" })}
              >
                恢复自动
              </Button>
            </div>
            <p>
              {track
                ? "标度默认等于期望控制精度。覆盖只改变标度，模型容差仍取期望控制精度。"
                : "标度默认取上下限之差的一半。工艺容差独立于区间宽度，有明确数值时请单独填写。"}{" "}
              当前标度 {r.scale || (scale > 0 ? fmt(scale) : "—")} {r.unit} · 优先级 {priorityOf(r)}
            </p>
          </details>
        )}
      </div>
    )
  }
  return (
    <>
      <div className="row between wrap">
        <div className="row wrap">
          <span>{required} 必填</span>
          {issues.length ? (
            <Button
              variant="ghost"
              icon={<LocateFixed />}
              onClick={() => {
                touch(new Set(issues.map((e) => e.field ?? "")))
                if (issues[0].field) locateField(issues[0].field)
              }}
            >
              待完善 {issues.length} 项
            </Button>
          ) : (
            <span className="row">
              <Check />
              点表完整
            </span>
          )}
        </div>
        <div className="row wrap">
          <Button variant="outline" icon={<ClipboardPaste />} onClick={() => show("import")}>
            导入点表
          </Button>
          <Button variant="outline" icon={<Ruler />} onClick={() => show("units")}>
            匹配单位{catalog.size ? " · " + catalog.size : ""}
          </Button>
          <Button
            variant="outline"
            icon={<Download />}
            onClick={() => show(issues.length ? "template" : "export")}
          >
            {issues.length ? "获取模板" : "导出点表"}
          </Button>
        </div>
      </div>
      {catalog.size > 0 && (
        <datalist id="catalog-points">
          {Array.from(catalog, ([id, unit]) => (
            <option key={id} value={id}>
              {unit}
            </option>
          ))}
        </datalist>
      )}
      {(["cv", "mv"] as const).map((kind) => {
        const cv = kind === "cv",
          rows = t[kind]
        const full = rows.length >= (cv ? 256 : 128) || (rows.length + 1) * (cv ? t.mv : t.cv).length > 8192
        return (
          <Panel className="point-panel" key={kind}>
            <div className="row between wrap">
              <h2>
                {cv ? "被控变量 CV" : "操纵变量 MV"} · {rows.length}
              </h2>
              <Button variant="outline" icon={<Plus />} disabled={full} onClick={() => resize(kind)}>
                添加 {kind.toUpperCase()}
              </Button>
            </div>
            <p>
              {cv
                ? "跟踪点的实测值和目标值共用一个点名。期望控制在目标 ±2 ℃ 以内，精度填 2。区间点只填上下限。"
                : "填写工程量绝对设定值的允许范围。每拍是 " +
                  period +
                  " ms，变化量按本点单位填写。方向不确定时保留「未知」。"}
            </p>
            {full && <small>已达到通道数量或配对矩阵上限。</small>}
            {rows.map(renderPoint)}
          </Panel>
        )
      })}
      <PairMatrix t={t} change={change} />
      {dialog === "units" && <UnitImport table={t} close={close} apply={useCatalog} />}
      {dialog === "import" && (
        <Files
          current={t.cv.some((x) => x.id) || t.mv.some((x) => x.id) ? t : undefined}
          close={close}
          apply={(next) => {
            change(next)
            reset()
            close()
          }}
        />
      )}
      {(dialog === "export" || dialog === "template") && (
        <Export t={dialog === "export" ? t : undefined} close={close} />
      )}
    </>
  )
}
