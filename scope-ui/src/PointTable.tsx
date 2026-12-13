import { useRef, useState } from "react"
import { Check, ClipboardPaste, Download, Plus, Trash2, Upload } from "lucide-react"
import { Textarea } from "@tier0/ui/textarea"
import { Button, Choice, Input, Modal, Panel, Tool } from "./ui"
import { downloadBlob } from "./data"
import { checkTable, emptyPoint, parseTable, tableText, type Table, type Point } from "./interfaceModel"

export function saveTable(t?: Table) {
  downloadBlob(
    new Blob(["\uFEFF", tableText(t)], { type: "text/csv;charset=utf-8" }),
    t ? "points.csv" : "points-template.csv",
  )
}

function Paste({ close, apply }: { close: () => void; apply: (t: Table) => void }) {
  const [raw, set] = useState("")
  const [issue, error] = useState("")
  const picker = useRef<HTMLInputElement>(null)
  let result: Table | undefined
  let detail = issue
  if (raw && !issue) {
    try {
      result = parseTable(raw)
    } catch (e) {
      detail = (e as Error).message
    }
  }
  return (
    <Modal
      wide
      title="批量导入点表"
      description="从表格复制带表头的单元格，或选择 UTF-8 CSV。确认后替换当前草稿的通道和配对。"
      close={close}
    >
      <div className="stack">
        <div className="row wrap">
          <Button variant="outline" icon={<Download />} onClick={() => saveTable()}>
            下载 CSV 模板
          </Button>
          <Button variant="outline" icon={<Upload />} onClick={() => picker.current?.click()}>
            选择文件
          </Button>
          <input
            hidden
            ref={picker}
            type="file"
            accept=".csv,.tsv,.txt"
            aria-label="导入点表文件"
            onChange={async (e) => {
              const file = e.target.files?.[0]
              e.target.value = ""
              if (!file) return
              try {
                if (file.size > 524288) throw new Error("点表最多 512 KiB")
                set(await file.text())
                error("")
              } catch {
                error("请检查文件可读且不超过 512 KiB")
              }
            }}
          />
        </div>
        <small>
          CV 填角色 track、zone 或 dv，以及标度 scale、优先级 priority。关联多个 MV 时在 paired_mv 列用 |
          分隔点名。
        </small>
        <small>MV 填每拍最大变化量 slew、作用方向 direction（1 正、-1 反、0 未知）。不适用的列留空。</small>
        <Textarea
          aria-label="粘贴点表"
          value={raw}
          placeholder="在此粘贴表头和点表内容"
          className="code-area"
          onChange={(e) => {
            set(e.target.value)
            error("")
          }}
        />
        {detail ? (
          <p role="alert" className="bad">
            {detail}
          </p>
        ) : result ? (
          <p role="status">
            可导入 {result.cv.length} 个 CV、{result.mv.length} 个 MV，请按模型顺序核对。
          </p>
        ) : null}
        <div className="row end">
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
            替换草稿点表
          </Button>
        </div>
      </div>
    </Modal>
  )
}

export function PointTable({ table: t, change }: { table: Table; change: (next: Partial<Table>) => void }) {
  const [paste, setPaste] = useState(false)
  const [error, fail] = useState("")
  const [focus, setFocus] = useState(0)
  function update(r: Point, i: number, changeRow: Partial<Point>) {
    change({ [r.type]: t[r.type].map((x, k) => (k === i ? { ...x, ...changeRow } : x)) })
  }
  function resize(kind: "cv" | "mv", index?: number) {
    const remove = index !== undefined
    const rows = remove ? t[kind].filter((_, j) => j !== index) : [...t[kind], emptyPoint(kind)]
    if (kind === "cv") {
      change({
        cv: rows,
        pairs: remove ? t.pairs.filter((_, j) => j !== index) : [...t.pairs, t.mv.map(() => 0)],
      })
      setFocus(remove ? 0 : t.cv.length)
    } else
      change({
        mv: rows,
        pairs: t.pairs.map((row) => (remove ? row.filter((_, j) => j !== index) : [...row, 0])),
      })
  }
  const errors = checkTable(t)
  const count = t.pairs.flat().reduce((n, v) => n + v, 0)
  return (
    <>
      <div className="row between wrap">
        <p>按模型顺序填写。点名将直接用于接入报文，单位按原文校验。</p>
        <div className="row wrap">
          <Button icon={<ClipboardPaste />} variant="outline" onClick={() => setPaste(true)}>
            从 Excel 粘贴或导入
          </Button>
          <Button
            icon={<Download />}
            variant="outline"
            onClick={() => {
              try {
                saveTable(errors ? undefined : t)
                fail("")
              } catch (e) {
                fail((e as Error).message)
              }
            }}
          >
            {errors ? "下载模板" : "导出点表"}
          </Button>
        </div>
      </div>
      {error && (
        <p role="alert" className="bad">
          {error}
        </p>
      )}
      {(["cv", "mv"] as const).map((kind) => {
        const cv = kind === "cv"
        const rows = t[kind]
        const names = [
          "点名",
          "单位",
          "下限",
          "上限",
          ...(cv ? ["角色", "标度", "优先级"] : ["每拍最大变化量", "作用方向"]),
        ]
        return (
          <Panel key={kind}>
            <div className="row between wrap">
              <h2>
                {cv ? "被控变量 CV" : "操纵变量 MV"} · {rows.length}
              </h2>
              <Button
                variant="outline"
                icon={<Plus />}
                disabled={rows.length >= (cv ? 256 : 128)}
                onClick={() => resize(kind)}
              >
                添加 {kind.toUpperCase()}
              </Button>
            </div>
            <div className={"edit-points " + kind}>
              <div className="edit-head">
                {names.map((n) => (
                  <span key={n}>{n}</span>
                ))}
              </div>
              {rows.map((r, i) => {
                const label = (s: string) => kind.toUpperCase() + " " + (i + 1) + " " + s
                const input = (key: keyof Point, n: number, placeholder = "") => (
                  <label>
                    <span>{names[n]}</span>
                    <Input
                      aria-label={label(names[n])}
                      placeholder={placeholder}
                      inputMode={n < 2 ? "text" : "decimal"}
                      value={r[key]}
                      onChange={(e) => update(r, i, { [key]: e.target.value })}
                      autoComplete="off"
                    />
                  </label>
                )
                return (
                  <div className="edit-line" key={i}>
                    {input("id", 0, cv ? "如 T101" : "如 V101")}
                    {input("unit", 1, cv ? "°C" : "%")}
                    {input("min", 2)}
                    {input("max", 3)}
                    {cv ? (
                      <>
                        <label>
                          <span>角色</span>
                          <Choice
                            label={label("角色")}
                            options={["跟踪", "区间", "扰动"]}
                            index={["track", "zone", "dv"].indexOf(r.role)}
                            onChange={(v) => update(r, i, { role: (["track", "zone", "dv"] as const)[v] })}
                          />
                        </label>
                        {input("scale", 5)}
                        {input("priority", 6)}
                      </>
                    ) : (
                      <>
                        {input("slew", 4)}
                        <label>
                          <span>作用方向</span>
                          <Choice
                            label={label("作用方向")}
                            options={["未知", "正向", "反向"]}
                            index={["0", "1", "-1"].indexOf(r.direction)}
                            onChange={(v) => update(r, i, { direction: ["0", "1", "-1"][v] })}
                          />
                        </label>
                      </>
                    )}
                    <Tool
                      label={"移除 " + kind.toUpperCase() + " " + (i + 1)}
                      disabled={rows.length === 1}
                      onClick={() => resize(kind, i)}
                    >
                      <Trash2 />
                    </Tool>
                  </div>
                )
              })}
            </div>
            <small>
              {cv
                ? "标度是模型用于归一化偏差的工程量。角色和优先级须与训练约定一致。"
                : "每拍最大变化量使用本通道的工程单位。下发值为绝对设定值，受量程和每拍变化量共同约束。"}
            </small>
          </Panel>
        )
      })}
      <Panel>
        <div className="row between wrap">
          <h2>CV 与 MV 配对 · {count} 组</h2>
          <Button
            variant="outline"
            disabled={t.cv.length !== t.mv.length}
            onClick={() => change({ pairs: t.cv.map((_, i) => t.mv.map((_, j) => Number(i === j))) })}
          >
            按顺序一一配对
          </Button>
        </div>
        <div className="row wrap">
          <Choice
            label="需要配对的 CV"
            options={t.cv.map((r, i) => r.id || "CV " + (i + 1))}
            index={focus}
            onChange={setFocus}
          />
          <span>关联</span>
          {t.mv.map((r, j) => (
            <Button
              key={j}
              variant="outline"
              aria-pressed={!!t.pairs[focus]?.[j]}
              icon={t.pairs[focus]?.[j] ? <Check /> : undefined}
              className="pair"
              onClick={() =>
                change({
                  pairs: t.pairs.map((a, k) => (k === focus ? a.map((v, n) => (j === n ? 1 - v : v)) : a)),
                })
              }
            >
              {r.id || "MV " + (j + 1)}
            </Button>
          ))}
        </div>
        <small>可多选。未选择表示未指定配对。此关系影响模型输入，不会代替现场联锁。</small>
      </Panel>
      {paste && (
        <Paste
          close={() => setPaste(false)}
          apply={(result) => {
            change(result)
            setFocus(0)
            setPaste(false)
            fail("")
          }}
        />
      )}
    </>
  )
}
