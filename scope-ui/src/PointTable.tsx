import { tr } from "./i18n"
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
function Files({
  close,
  apply,
  current,
  clearMapping,
}: {
  clearMapping?: boolean
  close: () => void
  apply: (t: Table) => void
  current?: Table
}) {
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
    <Modal wide title={tr("导入点表", "Import tags")} close={close}>
      <div className="stack">
        <div className="row wrap">
          <Button variant="outline" icon={<Upload />} onClick={() => picker.current?.click()}>
            {tr("选择文件", "Choose file")}
          </Button>
          <input
            ref={picker}
            hidden
            type="file"
            accept=".csv,.tsv,.txt,.json"
            aria-label={tr("导入点表文件", "Import tag file")}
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
                fail(tr("请检查文件可读且不超过 512 KiB", "Select a readable file up to 512 KiB"))
              }
            }}
          />
          <Button variant="outline" icon={<Download />} onClick={() => saveTable()}>
            {tr("CSV 模板", "CSV template")}
          </Button>
          <CopyButton label={tr("复制 JSON 模板", "Copy JSON template")} value={pointJSON()} />
          <Button variant="ghost" icon={<FileJson />} onClick={() => saveJson()}>
            {tr("下载 JSON 模板", "Download JSON template")}
          </Button>
        </div>
        <Textarea
          className="code-area"
          value={raw}
          aria-label={tr("粘贴点表", "Paste tags")}
          placeholder={tr(
            "粘贴带表头的 Excel、CSV 或点表 JSON",
            "Paste Excel or CSV with headers, or JSON tags",
          )}
          onChange={(e) => {
            set(e.target.value)
            fail("")
          }}
        />
        {issue ? (
          <p className="bad" role="alert">
            {issue}
          </p>
        ) : (
          result && (
            <div role="status">
              <b>
                {result.cv.length} {tr("个 CV", "CV")} · {result.mv.length} {tr("个 MV", "MV")} ·{" "}
                {pairingInfo(result).counts} {tr("组配对", "pairs")}
              </b>
              <p>CV　{result.cv.map((r) => r.id + " (" + r.unit + ")").join(tr("、", ", "))}</p>
              <p>MV　{result.mv.map((r) => r.id + " (" + r.unit + ")").join(tr("、", ", "))}</p>
            </div>
          )
        )}
        <div className="row end wrap">
          <Button variant="outline" onClick={close}>
            {tr("取消", "Cancel")}
          </Button>
          <Button
            icon={<Check />}
            variant="primary"
            disabled={!result}
            onClick={() => {
              if (result) apply(result)
            }}
          >
            {clearMapping
              ? tr("替换点表并清空位号映射", "Replace tags and clear station mapping")
              : current
                ? tr("替换点表和配对", "Replace tags and pairings")
                : tr("导入到草稿", "Import into draft")}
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
  const title = t ? tr("导出点表", "Export tags") : tr("获取空白模板", "Blank template")
  const text = pointJSON(t)
  return (
    <Modal wide title={title} close={close}>
      <div className="stack">
        <div className="row wrap">
          <CopyButton
            label={t ? tr("复制点表 JSON", "Copy tags as JSON") : tr("复制 JSON 模板", "Copy JSON template")}
            value={text}
          />
          <Button variant="outline" icon={<Download />} onClick={() => saveJson(t)}>
            {tr("下载 JSON", "Download JSON")}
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
            {tr("下载 CSV", "Download CSV")}
          </Button>
        </div>
        {issue && (
          <p role="alert" className="bad">
            {issue}
          </p>
        )}
        <Textarea className="code-area" readOnly aria-label={tr("点表 JSON", "Tags (JSON)")} value={text} />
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
  clearMapping,
  change,
  checked,
  catalog,
  setCatalog,
  period,
}: {
  table: Table
  clearMapping?: boolean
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
        ...(remove ? { mv: t.mv.map((m, j) => (t.pairs[index][j] ? { ...m, direction: "0" } : m)) } : {}),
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
    const bounds = cv
      ? track
        ? tr("量程", "Span ")
        : r.role === "zone"
          ? tr("区间", "Range ")
          : tr("参考", "Ref ")
      : tr("设定", "Limit ")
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
    const manual = !!r.manualScale || !!r.scale
    const advanced = manual || !!r.tol || (!!r.priority && +r.priority !== (track ? 1 : 0))
    return (
      <div className="point-row" key={revision + "-" + i}>
        <div className={"point-grid " + kind}>
          <div className="point-number">{name}</div>
          {input(
            "id",
            tr("点名", "Tag"),
            catalog.size
              ? tr("选点或输入", "Select or enter")
              : cv
                ? tr("如 TIC101", "e.g. TIC101")
                : tr("如 FV101", "e.g. FV101"),
          )}
          <div className="point-field point-unit">
            {title(tr("单位", "Unit"))}
            <UnitSelect
              id={key("unit")}
              label={label(tr("单位", "Unit"))}
              value={r.unit}
              options={options}
              invalid={!!err("unit")}
              describedBy={err("unit") ? key("unit") + "-error" : undefined}
              onChange={(value) => update(r, i, { unit: value, linkedUnit: false })}
            />
            {message("unit")}
            {unit && unit !== r.unit && !r.unitConfirmed && (
              <small className="warn">
                {tr("点表为", "Imported unit")} {unit}{" "}
                <button
                  type="button"
                  className="underline"
                  onClick={() => update(r, i, { unit, linkedUnit: true })}
                >
                  {tr("采用", "Use")}
                </button>{" "}
                {r.unit && (
                  <button
                    type="button"
                    className="underline"
                    onClick={() => update(r, i, { unitConfirmed: true })}
                  >
                    {tr("保留当前", "Keep current")}
                  </button>
                )}
              </small>
            )}
          </div>
          {cv && (
            <label className="point-field point-role">
              {title(tr("模式", "Mode"), false)}
              <Choice
                label={label(tr("模式", "Mode"))}
                id={key("role")}
                options={[tr("跟踪", "Tracking"), tr("区间", "Range"), tr("扰动", "Disturbance")]}
                index={roleCodes.indexOf(r.role)}
                onChange={(v) => update(r, i, setRole(r, roleCodes[v]))}
              />
            </label>
          )}
          {input("min", bounds + tr("下限", "min"))}
          {input("max", bounds + tr("上限", "max"))}
          {cv ? (
            track ? (
              input("precision", tr("期望控制精度", "Target accuracy"), tr("单侧精度", "Accuracy"))
            ) : (
              <div className="point-field midpoint">
                {title(tr("参考中点", "Midpoint"), false)}
                <span>
                  {Number.isFinite(scale)
                    ? fmt((+r.min + +r.max) / 2) + " " + r.unit
                    : tr("由上下限计算", "From limits")}
                </span>
              </div>
            )
          ) : (
            input("slew", tr("每拍最大变化量", "Max change/step"))
          )}
          <div className="point-remove">
            <Tool
              label={tr("移除 ", "Remove ") + name}
              disabled={t[kind].length === 1}
              onClick={() => resize(kind, i)}
            >
              <Trash2 />
            </Tool>
          </div>
        </div>
        {cv && (
          <details className="point-advanced">
            <summary>
              <Settings2 />
              {tr("高级设置", "Advanced")}
              {advanced && tr(" · 已自定义", " · Custom")}
            </summary>
            <div className="advanced-fields">
              <div className="point-field">
                {title(tr("标度", "Scale"), false)}
                <Choice
                  label={label(tr("标度模式", "Scale mode"))}
                  options={[tr("自动", "Automatic"), tr("手动", "Manual")]}
                  index={manual ? 1 : 0}
                  onChange={(v) => {
                    update(r, i, { manualScale: v === 1, scale: v && scale > 0 ? String(scale) : "" })
                    if (v) requestAnimationFrame(() => locateField(key("scale")))
                  }}
                />
              </div>
              {manual ? (
                input("scale", tr("手动标度", "Manual scale"))
              ) : (
                <div className="point-field midpoint">
                  {title(track ? tr("单侧精度", "One-sided accuracy") : tr("区间半宽", "Half range"), false)}
                  <span>
                    <output aria-label={label(tr("自动标度", "Automatic scale"))}>
                      {scale > 0 ? fmt(scale) + " " + r.unit : "—"}
                    </output>
                  </span>
                </div>
              )}
              {!track &&
                input("tol", tr("模型容差", "Tolerance"), tr("默认与标度相同", "Same as scale"), false)}
              {input("priority", tr("优先级", "Priority"), tr("默认 ", "Default ") + (track ? 1 : 0), false)}
            </div>
          </details>
        )}
      </div>
    )
  }
  return (
    <>
      <div className="row between wrap">
        <div className="row wrap">
          <span>
            {required} {tr("必填", "Required")}
          </span>
          {issues.length ? (
            <Button
              variant="ghost"
              icon={<LocateFixed />}
              onClick={() => {
                touch(new Set(issues.map((e) => e.field ?? "")))
                if (issues[0].field) locateField(issues[0].field)
              }}
            >
              {tr("待完善 " + issues.length + " 项", "Issues · " + issues.length)}
            </Button>
          ) : (
            <span className="row">
              <Check />
              {tr("点表完整", "Tags complete")}
            </span>
          )}
        </div>
        <div className="row wrap">
          <Button variant="outline" icon={<ClipboardPaste />} onClick={() => show("import")}>
            {tr("导入点表", "Import tags")}
          </Button>
          <Button variant="outline" icon={<Ruler />} onClick={() => show("units")}>
            {tr("匹配单位", "Match units")}
            {catalog.size ? " · " + catalog.size : ""}
          </Button>
          <Button
            variant="outline"
            icon={<Download />}
            onClick={() => show(issues.length ? "template" : "export")}
          >
            {issues.length ? tr("获取模板", "Template") : tr("导出点表", "Export tags")}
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
              <div className="row wrap">
                <h2>
                  {cv
                    ? tr("被控变量 CV", "Controlled variables (CV)")
                    : tr("操纵变量 MV", "Manipulated variables (MV)")}{" "}
                  · {rows.length}
                </h2>
                {!cv && (
                  <span>
                    {period} {tr("ms / 拍", "ms / step")}
                  </span>
                )}
              </div>
              <Button variant="outline" icon={<Plus />} disabled={full} onClick={() => resize(kind)}>
                {tr("添加", "Add")} {kind.toUpperCase()}
              </Button>
            </div>
            {full && (
              <p role="status" className="warn">
                {tr("已达通道数量或配对矩阵上限", "Channel or pairing limit reached")}
              </p>
            )}
            {rows.map(renderPoint)}
          </Panel>
        )
      })}
      <PairMatrix t={t} change={change} />
      {dialog === "units" && <UnitImport table={t} close={close} apply={useCatalog} />}
      {dialog === "import" && (
        <Files
          clearMapping={clearMapping}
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
