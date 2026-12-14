import { memo, useRef, useState, type KeyboardEvent } from "react"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@tier0/ui/table"
import { Undo2, ListOrdered } from "lucide-react"
import { Button, Panel } from "./ui"
import type { Table as Points, Point } from "./interfaceModel"

const label = (r: Point, i: number) =>
  [r.type.toUpperCase() + " " + (i + 1), r.id].filter(Boolean).join(" · ")

export function pairingInfo({ cv, mv, pairs }: Points) {
  const n = mv.map(() => 0)
  const rows = pairs.map((row) =>
    row.reduce((count, x, j) => {
      n[j] += x
      return count + x
    }, 0),
  )
  const counts = rows.reduce((a, b) => a + b, 0)
  const conflicts = [
    ...cv.flatMap((p, i) => (rows[i] > 1 || (rows[i] > 0 && p.role !== "track") ? [label(p, i)] : [])),
    ...mv.flatMap((p, j) => (n[j] > 1 ? [label(p, j)] : [])),
  ]
  return { counts, rows, conflicts }
}

export function PairingNote({ t }: { t: Points }) {
  const { conflicts } = pairingInfo(t)
  if (!conflicts.length) return null
  return (
    <p className="warn" role="status">
      请核对 {conflicts.slice(0, 3).join("、")}
      {conflicts.length > 3 ? " 等" : ""}。M2.30M 训练时只标注跟踪 CV
      的主配对，每行每列最多一项。多选或关联其他角色会超出这个约定。
    </p>
  )
}

// Use native checkbox state. Arrow navigation keeps thousands of cells out of the tab sequence.
function navigate(e: KeyboardEvent<HTMLInputElement>, i: number, j: number) {
  const step: Record<string, number[]> = {
    ArrowLeft: [0, -1],
    ArrowRight: [0, 1],
    ArrowUp: [-1, 0],
    ArrowDown: [1, 0],
  }
  if (!Object.hasOwn(step, e.key) || e.altKey || e.ctrlKey || e.metaKey) return
  const [di, dj] = step[e.key]
  const next = document.getElementById("pair-" + (i + di) + "-" + (j + dj))
  e.preventDefault()
  if (next) {
    next.focus({ preventScroll: true })
    next.scrollIntoView({ block: "nearest", inline: "nearest" })
  }
}
function Name({ point: p, i }: { point: Point; i: number }) {
  return (
    <span className="pair-name">
      <small>
        {p.type.toUpperCase()} {i + 1}
      </small>
      <strong>{p.id || "未命名"}</strong>
    </span>
  )
}
const Cells = memo(function Cells({
  row,
  mv,
  cv,
  i,
  column,
  select,
  focus,
}: {
  row: number[]
  mv: Point[]
  cv: Point
  i: number
  column: number
  select: (i: number, j: number) => void
  focus: (i: number, j: number) => void
}) {
  return (
    <TableRow>
      <TableHead scope="row">
        <Name point={cv} i={i} />
      </TableHead>
      {mv.map((m, j) => {
        const text = label(cv, i) + " 关联 " + label(m, j)
        return (
          <TableCell key={j} data-linked={!!row[j]}>
            <label title={text}>
              <input
                type="checkbox"
                id={"pair-" + i + "-" + j}
                aria-label={text}
                checked={!!row[j]}
                tabIndex={column === j ? 0 : -1}
                onFocus={() => focus(i, j)}
                onKeyDown={(e) => navigate(e, i, j)}
                onChange={() => select(i, j)}
              />
            </label>
          </TableCell>
        )
      })}
      <TableCell className="paired-names">
        {mv.flatMap((m, j) => (row[j] ? [m.id || "MV " + (j + 1)] : [])).join("、") || <small>未指定</small>}
      </TableCell>
    </TableRow>
  )
})
export function PairMatrix({ t, change }: { t: Points; change: (next: Partial<Points>) => void }) {
  const { cv, mv, pairs } = t
  const [active, move] = useState([0, 0])
  const [history, remember] = useState<{ before: number[][]; after: number[][] }>()
  const { counts, rows } = pairingInfo(t)
  const tracks = cv.filter((r) => r.role === "track").length
  const matching = tracks === mv.length
  let idx = 0
  const diagonal = cv.map((r) => {
    const target = r.role === "track" ? idx++ : -1
    return mv.map((_, j) => Number(target === j))
  })
  const same = pairs.every((row, i) => row.every((x, j) => x === diagonal[i][j]))
  function bulk(after: number[][]) {
    remember({ before: pairs, after })
    change({ pairs: after })
  }
  function select(i: number, j: number) {
    const next = pairs.slice()
    next[i] = pairs[i].slice()
    next[i][j] = 1 - next[i][j]
    change({ pairs: next })
    remember(undefined)
  }
  // Stable event callbacks let a keystroke refresh just the affected rows.
  const latest = useRef(select)
  latest.current = select
  const [events] = useState(() => ({
    select: (i: number, j: number) => latest.current(i, j),
    focus: (i: number, j: number) => move([i, j]),
  }))
  const current = active[0] < cv.length && active[1] < mv.length ? active : [0, 0]
  return (
    <Panel className="pair-panel">
      <div className="row between wrap">
        <div className="row wrap">
          <h2>CV 与 MV 主配对</h2>
          <span className="point-default">选填</span>
        </div>
        <div className="row wrap">
          {history && history.after === pairs && (
            <Button
              icon={<Undo2 />}
              variant="ghost"
              onClick={() => {
                change({ pairs: history.before })
                remember(undefined)
              }}
            >
              撤销
            </Button>
          )}
          <Button
            variant="ghost"
            disabled={!counts}
            onClick={() => bulk(pairs.map((row) => row.map(() => 0)))}
          >
            清空配对
          </Button>
          {matching && (
            <Button variant="outline" icon={<ListOrdered />} disabled={same} onClick={() => bulk(diagonal)}>
              按顺序一一配对
            </Button>
          )}
        </div>
      </div>
      <p>逐行勾选主要调节该 CV 的 MV。没有把握就留空，模型仍会使用该通道。</p>
      <div className="matrix-scroll">
        <Table aria-label="CV 与 MV 主配对，方向键移动，空格切换">
          <TableHeader>
            <TableRow>
              <TableHead scope="col">被控变量 CV</TableHead>
              {mv.map((m, j) => (
                <TableHead key={j} scope="col">
                  <Name point={m} i={j} />
                </TableHead>
              ))}
              <TableHead scope="col">已关联 MV</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {cv.map((r, i) => (
              <Cells
                key={i}
                i={i}
                cv={r}
                mv={mv}
                column={current[0] === i ? current[1] : -1}
                row={pairs[i]}
                {...events}
              />
            ))}
          </TableBody>
        </Table>
      </div>
      <div className="row between wrap">
        <small role="status">
          已选 {counts} 组 · {rows.filter((x) => !x).length} 个 CV 未指定
        </small>
        <small>方向键移动，空格勾选或取消</small>
      </div>
      <PairingNote t={t} />
    </Panel>
  )
}
