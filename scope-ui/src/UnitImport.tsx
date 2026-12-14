import { locale, tr } from "./i18n"
import { useMemo, useRef, useState } from "react"
import { Check, Upload } from "lucide-react"
import { Textarea } from "@tier0/ui/textarea"
import { Button, Choice, Grid, Modal } from "./ui"
import { CopyButton } from "./CopyButton"
import { splitLine, validPointName, validUnit, type Table } from "./interfaceModel"

const template = JSON.stringify(
  [
    { id: "T101", unit: "°C" },
    { id: "V101", unit: "%" },
  ],
  null,
  2,
)
const maxBytes = 512 * 1024
const idHeaders = new Set([
  "点名",
  "位号",
  "点位",
  "点位名",
  "点位名称",
  "测点名称",
  "变量名",
  "变量名称",
  "标签名",
  "标签名称",
  "标识",
  "tag",
  "tagname",
  "tagid",
  "id",
  "pointname",
  "pointid",
  "name",
])
const unitHeaders = new Set([
  "单位",
  "工程单位",
  "工程量单位",
  "物理单位",
  "量纲",
  "计量单位",
  "eu",
  "unit",
  "units",
  "engunit",
  "engunits",
  "engineeringunit",
  "engineeringunits",
  "uom",
])
const headerKey = (value: string) => value.toLowerCase().replace(/[\s_.\-/()（）]/g, "")
const object = (v: unknown): v is Record<string, unknown> => !!v && typeof v === "object" && !Array.isArray(v)

type Sheet = {
  columns: string[]
  rows: { line: number; cells: string[] }[]
  id: number
  unit: number
  json: boolean
}

// Keep the error bilingual without holding the imported file in component state.
class SheetError extends Error {
  constructor(
    readonly zh: string,
    readonly en: string,
  ) {
    super(zh)
  }
}

// Never retain a whole connection profile in the dialog or feed it to a generic table renderer.
function readJson(raw: string): Sheet {
  let value: unknown
  try {
    value = JSON.parse(raw)
  } catch {
    throw new SheetError(
      "JSON 格式有误，请核对引号、逗号和括号。",
      "Check the quotes, commas and brackets in the JSON.",
    )
  }
  if (object(value) && Object.hasOwn(value, "profile")) value = value.profile
  if (object(value)) {
    if (Array.isArray(value.points)) value = value.points
    else if (
      (Array.isArray(value.cv) || Array.isArray(value.mv)) &&
      (value.cv === undefined || Array.isArray(value.cv)) &&
      (value.mv === undefined || Array.isArray(value.mv))
    ) {
      value = [...(value.cv ?? []), ...(value.mv ?? [])]
    }
  }
  if (!Array.isArray(value) || !value.length)
    throw new SheetError(
      "请提供非空的点位数组，或含 points、cv / mv 的 JSON 点表。",
      "Provide an array of tags or a JSON object with points, cv or mv.",
    )
  const rows = value.map((row: unknown, i) => {
    if (!object(row) || typeof row.id !== "string" || typeof row.unit !== "string")
      throw new SheetError(
        `第 ${i + 1} 项需要字符串 id 和 unit。无量纲请填 "1"。`,
        `Item ${i + 1} needs string values for id and unit. Use "1" for dimensionless values.`,
      )
    return { line: i + 1, cells: [row.id, row.unit] }
  })
  return { columns: ["id", "unit"], rows, id: 0, unit: 1, json: true }
}

function readSheet(input: string): Sheet {
  if (new TextEncoder().encode(input).length > maxBytes)
    throw new SheetError("点表不能超过 512 KiB。", "The tag list must be 512 KiB or smaller.")
  const raw = input.replace(/^\uFEFF/, "")
  if (/^\s*[\[{]/.test(raw)) return readJson(raw)
  const lines = raw.split(/\r\n?|\n/)
  const first = lines.findIndex((s) => s.trim())
  if (first < 0)
    throw new SheetError("请粘贴含表头和数据的点表。", "Paste the tag list, including its header.")
  const delim = lines[first].includes("\t") ? "\t" : ","
  const headers = splitLine(lines[first], delim)
  if (headers.length < 2)
    throw new SheetError(
      "请带表头复制至少两列，以制表符或逗号分隔。",
      "Copy at least two columns with headers, separated by tabs or commas.",
    )
  const keep = headers.flatMap((title, i) =>
    /密码|密钥|私钥|令牌|凭据|口令|账号|用户名|password|passwd|credential|secret|token|username|apikey|privatekey|authorization/i.test(
      headerKey(title),
    )
      ? []
      : [i],
  )
  const columns = keep.map((i) => headers[i])
  if (columns.length < 2)
    throw new SheetError(
      "未找到可用的点名和单位列。请只复制这两列。",
      "Could not find tag and unit columns. Copy just those two columns.",
    )
  function detect(labels: Set<string>) {
    const matches = columns.flatMap((title, i) => (labels.has(headerKey(title)) ? [i] : []))
    return matches.length === 1 ? matches[0] : -1
  }
  const rows: Sheet["rows"] = []
  for (let i = first + 1; i < lines.length; i++) {
    if (!lines[i].trim()) continue
    let cells: string[]
    try {
      cells = splitLine(lines[i], delim, false)
    } catch {
      throw new SheetError(
        `第 ${i + 1} 行引号未闭合，请检查原表。`,
        `Check row ${i + 1} for an unclosed quote.`,
      )
    }
    if (cells.length !== headers.length)
      throw new SheetError(
        `第 ${i + 1} 行列数与表头不符，请重新复制完整区域。`,
        `Row ${i + 1} has a different column count from the header. Copy the full range again.`,
      )
    rows.push({ line: i + 1, cells: keep.map((j) => cells[j]) })
  }
  if (!rows.length)
    throw new SheetError(
      "只有表头，请一并复制点名和单位。",
      "Only the header was found. Include the tags and units.",
    )
  return { columns, rows, id: detect(idHeaders), unit: detect(unitHeaders), json: false }
}

function validate(sheet: Sheet) {
  const { rows, id, unit, json } = sheet
  const catalog = new Map<string, string>()
  const first = new Map<string, number>()
  const errors: string[] = []
  const where = (line: number) =>
    json ? tr(`第 ${line} 项`, `Item ${line}`) : tr(`第 ${line} 行`, `Row ${line}`)
  if (id < 0 || unit < 0) errors.push(tr("请选择点名列和单位列。", "Select the tag and unit columns."))
  else if (id === unit)
    errors.push(tr("点名和单位须分别选取不同列。", "Choose separate columns for tags and units."))
  else
    for (const { line, cells } of rows) {
      const name = cells[id],
        value = cells[unit]
      if (!validPointName(name)) {
        errors.push(
          tr(
            `${where(line)}点名无效。请核对空格、长度和字符。`,
            `${where(line)} has an invalid tag. Check spaces, length and characters.`,
          ),
        )
      } else if (!validUnit(value)) {
        errors.push(
          tr(
            `${where(line)} ${name} 单位缺失或格式有误。无量纲请填 1。`,
            `${where(line)} needs a valid unit for ${name}. Use 1 for dimensionless values.`,
          ),
        )
      } else if (catalog.has(name) && catalog.get(name) !== value) {
        errors.push(
          tr(
            `${name} 在${where(first.get(name)!)}为「${catalog.get(name)}」，${where(line)}为「${value}」。请先统一源表中的单位。`,
            `${name} uses “${catalog.get(name)}” in ${where(first.get(name)!)} and “${value}” in ${where(line)}. Use the same unit in both.`,
          ),
        )
      } else if (!catalog.has(name)) {
        first.set(name, line)
        catalog.set(name, value)
      }
    }
  return { catalog, errors }
}

function MatchPreview({ catalog, table }: { catalog: Map<string, string>; table: Table }) {
  const points = [...table.cv, ...table.mv].filter((p) => p.id)
  const matched = points.filter((p) => catalog.has(p.id))
  const fills = matched.filter((p) => !p.unit)
  const conflicts = matched.filter((p) => p.unit && p.unit !== catalog.get(p.id))
  const missing = points.filter((p) => !catalog.has(p.id))
  const same = matched.filter((p) => p.unit === catalog.get(p.id))
  const names = new Set(points.map((p) => p.id))
  const extra = Array.from(catalog.keys()).filter((name) => !names.has(name))
  const [page, setPage] = useState(0)
  const details = [
    ...conflicts.map((p) => [
      p.id,
      p.unit,
      catalog.get(p.id),
      <span className="warn">{tr("冲突，待确认", "Review conflict")}</span>,
    ]),
    ...fills.map((p) => [p.id, "—", catalog.get(p.id), tr("待补单位", "Will fill")]),
    ...missing.map((p) => [p.id, p.unit || "—", "—", tr("未命中", "No match")]),
    ...same.map((p) => [p.id, p.unit, p.unit, tr("一致", "Match")]),
    ...extra.map((id) => [id, "—", catalog.get(id), tr("待录入点名", "Unused tag")]),
  ]
  const size = 6
  const pages = Math.ceil(details.length / size)
  const current = Math.min(page, pages - 1)
  return (
    <div className="grid min-w-0 gap-2">
      <div className="row wrap between" role="status">
        <strong>
          {tr(
            `来源 ${catalog.size} 个点 · 已匹配 ${matched.length} / ${points.length}`,
            `Source tags ${catalog.size} · Matched ${matched.length} / ${points.length}`,
          )}
        </strong>
        <span>
          {tr(
            `待补单位 ${fills.length} · 冲突 ${conflicts.length} · 未命中 ${missing.length}`,
            `To fill ${fills.length} · Conflicts ${conflicts.length} · Unmatched ${missing.length}`,
          )}
        </span>
      </div>
      <Grid
        headers={[
          tr("点名", "Tag"),
          tr("当前单位", "Current unit"),
          tr("来源单位", "Source unit"),
          tr("处理", "Status"),
        ]}
        rows={details.slice(current * size, (current + 1) * size)}
      />
      {pages > 1 && (
        <div className="row end">
          <Button variant="ghost" disabled={!current} onClick={() => setPage(current - 1)}>
            {tr("上一页", "Previous")}
          </Button>
          <small>
            {current + 1} / {pages}
          </small>
          <Button variant="ghost" disabled={current + 1 >= pages} onClick={() => setPage(current + 1)}>
            {tr("下一页", "Next")}
          </Button>
        </div>
      )}
    </div>
  )
}

export function UnitImport({
  table,
  close,
  apply,
}: {
  table: Table
  close: () => void
  apply: (catalog: Map<string, string>) => void
}) {
  const picker = useRef<HTMLInputElement>(null)
  const seq = useRef(0)
  const [sheet, setSheet] = useState<Sheet>()
  const [error, setError] = useState<SheetError>()
  const [busy, setBusy] = useState(false)
  const language = locale()
  const result = useMemo(() => sheet && validate(sheet), [sheet, language])
  async function read(source: File | string) {
    const generation = ++seq.current
    setSheet(undefined)
    setError(undefined)
    setBusy(true)
    try {
      if (typeof source !== "string" && source.size > maxBytes)
        throw new SheetError("点表不能超过 512 KiB。", "The tag list must be 512 KiB or smaller.")
      const text =
        typeof source === "string"
          ? source
          : new TextDecoder("utf-8", { fatal: true }).decode(await source.arrayBuffer())
      if (generation === seq.current) setSheet(readSheet(text))
    } catch (e) {
      if (generation === seq.current)
        setError(
          e instanceof SheetError
            ? e
            : e instanceof TypeError || e instanceof DOMException
              ? new SheetError(
                  "文件无法读取，请先另存为 UTF-8。",
                  "Could not read the file. Save it as UTF-8 and try again.",
                )
              : new SheetError("请核对表头和分隔符。", "Check the column headers and delimiters."),
        )
    } finally {
      if (generation === seq.current) setBusy(false)
    }
  }
  const options = [
    tr("请选择", "Select"),
    ...(sheet?.columns.map((s, i) => i + 1 + " · " + (s || tr("无表头", "Untitled"))) ?? []),
  ]
  return (
    <Modal wide title={tr("按点名匹配单位", "Match units by tag")} close={close}>
      <div className="grid min-w-0 gap-3">
        <div className="row wrap">
          <Button variant="outline" icon={<Upload />} onClick={() => picker.current?.click()}>
            {tr("选择文件", "Choose file")}
          </Button>
          <input
            type="file"
            hidden
            ref={picker}
            accept=".csv,.tsv,.txt,.json"
            aria-label={tr("导入单位文件", "Import a unit list")}
            onChange={(e) => {
              const file = e.target.files?.[0]
              e.target.value = ""
              if (file) void read(file)
            }}
          />
          <CopyButton value={template} label={tr("复制单位 JSON 模板", "Copy unit JSON template")} />
        </div>
        <Textarea
          className="code-area"
          value=""
          aria-label={tr("粘贴单位点表", "Paste a unit list")}
          placeholder={tr(
            "粘贴点名和单位两列（含表头）或 JSON",
            "Paste tag and unit columns with headers, or paste JSON",
          )}
          onPaste={(e) => {
            e.preventDefault()
            void read(e.clipboardData.getData("text/plain"))
          }}
          onChange={(e) => void read(e.target.value)}
        />
        {busy && <p role="status">{tr("正在读取点表…", "Reading tag list…")}</p>}
        {error && (
          <p role="alert" className="bad">
            {tr(error.zh, error.en)}
          </p>
        )}
        {sheet && !sheet.json && (
          <div className="grid min-w-0 gap-3 sm:grid-cols-2">
            {(["id", "unit"] as const).map((key) => {
              const label = key === "id" ? tr("点名列", "Tag column") : tr("单位列", "Unit column")
              return (
                <div key={key} className="grid min-w-0 gap-1 [&_button]:w-full [&_button]:min-w-0">
                  <strong>{label}</strong>
                  <Choice
                    label={label}
                    options={options}
                    index={sheet[key] + 1}
                    onChange={(i) => setSheet({ ...sheet, [key]: i - 1 })}
                  />
                </div>
              )
            })}
          </div>
        )}
        {result &&
          (result.errors.length ? (
            <div role="alert" className="max-h-36 overflow-auto">
              {result.errors.slice(0, 8).map((msg, i) => (
                <p key={i} className="bad">
                  {msg}
                </p>
              ))}
              {result.errors.length > 8 && (
                <p>
                  {tr(
                    `共 ${result.errors.length} 处问题，请修正后重新导入。`,
                    `Fix all ${result.errors.length} issues and import again.`,
                  )}
                </p>
              )}
            </div>
          ) : (
            <MatchPreview
              key={seq.current + ":" + sheet?.id + ":" + sheet?.unit}
              catalog={result.catalog}
              table={table}
            />
          ))}
        <div className="row wrap end">
          <Button variant="outline" onClick={close}>
            {tr("取消", "Cancel")}
          </Button>
          <Button
            variant="primary"
            icon={<Check />}
            disabled={!result || !!result.errors.length || busy}
            onClick={() => {
              if (result && !result.errors.length) apply(result.catalog)
            }}
          >
            {tr("导入单位", "Import units")}
          </Button>
        </div>
      </div>
    </Modal>
  )
}
