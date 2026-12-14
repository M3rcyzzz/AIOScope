import { locale, tr } from "./i18n"
import { memo, useRef, useState, type KeyboardEvent } from "react"
import { Table, TableBody, TableCell, TableFooter, TableHead, TableHeader, TableRow } from "@tier0/ui/table"
import { Undo2, ListOrdered, X } from "lucide-react"
import { Button, Choice, Panel } from "./ui"
import { pointKey, type Table as Points, type Point } from "./interfaceModel"

const label = (r: Point, i: number) =>
  [r.type.toUpperCase() + " " + (i + 1), r.id].filter(Boolean).join(" · ")

export function pairingInfo({ cv, mv, pairs }: Points) {
  const linked = mv.map((): number[] => [])
  const rows = pairs.map((row, i) =>
    row.reduce((count, x, j) => {
      if (x) linked[j].push(i)
      return count + x
    }, 0),
  )
  const counts = rows.reduce((a, b) => a + b, 0)
  const conflicts = [
    ...cv.flatMap((p, i) => (rows[i] > 1 || (rows[i] > 0 && p.role !== "track") ? [label(p, i)] : [])),
    ...mv.flatMap((p, j) => (linked[j].length > 1 ? [label(p, j)] : [])),
  ]
  return { counts, rows, conflicts, linked }
}

const primary = (links: number[]) => (links.length === 1 ? links[0] : undefined)
const signs = ["0", "1", "-1"]

function Direction({
  mv,
  j,
  cv,
  links,
  update,
}: {
  mv: Point
  j: number
  cv: Point[]
  links: number[]
  update: (direction: string) => void
}) {
  const id = pointKey("mv", j, "direction")
  const i = primary(links)
  const target =
    i !== undefined
      ? label(cv[i], i)
      : links.length
        ? tr("多个 CV", "Multiple CVs")
        : tr("未配对", "Unpaired")
  const options = [tr("未知", "Unknown"), tr("正向", "Positive"), tr("反向", "Negative")]
  const current = signs.indexOf(mv.direction)
  const name = label(mv, j)
  const clear = tr(`清除 ${name} 的作用方向`, `Clear direction for ${name}`)
  return (
    <TableCell>
      <div className="pair-direction">
        <span title={target}>{target}</span>
        {i !== undefined ? (
          <Choice
            id={id}
            label={tr(`${name} 对 ${target} 的作用方向`, `${name} direction for ${target}`)}
            options={options}
            index={current}
            onChange={(index) => update(signs[index])}
          />
        ) : current !== 0 ? (
          <Button id={id} variant="outline" title={clear} aria-label={clear} onClick={() => update("0")}>
            {options[current] ?? tr("无效方向", "Invalid direction")}
            <X aria-hidden />
          </Button>
        ) : null}
      </div>
    </TableCell>
  )
}

export function PairingNote({ t }: { t: Points }) {
  const { conflicts } = pairingInfo(t)
  if (!conflicts.length) return null
  return (
    <p className="warn" role="status">
      {tr(
        `${conflicts.slice(0, 3).join("、")}${conflicts.length > 3 ? " 等" : ""} 超出 M2.30M 的跟踪 CV 一对一主配对约定。`,
        `M2.30M expects one-to-one primary pairs for tracking CVs. Check ${conflicts.slice(0, 3).join(", ")}${conflicts.length > 3 ? " and others" : ""}.`,
      )}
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
      <strong>{p.id || tr("未命名", "Unnamed")}</strong>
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
  // Invalidate memoized labels on a language switch without resetting focus.
  lang: ReturnType<typeof locale>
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
        const text = label(cv, i) + tr(" 关联 ", " paired with ") + label(m, j)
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
        {mv.flatMap((m, j) => (row[j] ? [m.id || "MV " + (j + 1)] : [])).join(tr("、", ", ")) || (
          <small>{tr("未指定", "Unpaired")}</small>
        )}
      </TableCell>
    </TableRow>
  )
})
export function PairMatrix({ t, change }: { t: Points; change: (next: Partial<Points>) => void }) {
  const { cv, mv, pairs } = t
  const [active, move] = useState([0, 0])
  const [history, remember] = useState<{ before: number[][]; after: number[][]; directions: string[] }>()
  const { counts, rows, linked } = pairingInfo(t)
  const tracks = cv.filter((r) => r.role === "track").length
  const matching = tracks === mv.length
  let idx = 0
  const diagonal = cv.map((r) => {
    const target = r.role === "track" ? idx++ : -1
    return mv.map((_, j) => Number(target === j))
  })
  const same = pairs.every((row, i) => row.every((x, j) => x === diagonal[i][j]))
  function applyPairs(after: number[][], restore?: string[]) {
    const next = pairingInfo({ cv, mv, pairs: after }).linked
    // A sign belongs to an MV's specific primary CV. Never transfer it to another CV.
    // Save only the direction, so undo keeps subsequent tag, range and unit edits.
    const updated = mv.map((m, j) => {
      if (primary(linked[j]) === primary(next[j])) return m
      const direction = restore?.[j] ?? "0"
      return direction === m.direction ? m : { ...m, direction }
    })
    remember(restore ? undefined : { before: pairs, after, directions: mv.map((m) => m.direction) })
    change(updated.some((m, j) => m !== mv[j]) ? { pairs: after, mv: updated } : { pairs: after })
  }
  function select(i: number, j: number) {
    const next = pairs.slice()
    next[i] = pairs[i].slice()
    next[i][j] = 1 - next[i][j]
    applyPairs(next)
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
          <h2>{tr("CV 与 MV 主配对", "Primary CV–MV pairs")}</h2>
          <span className="point-default">{tr("选填", "Optional")}</span>
        </div>
        <div className="row wrap">
          {history && history.after === pairs && (
            <Button
              icon={<Undo2 />}
              variant="ghost"
              onClick={() => applyPairs(history.before, history.directions)}
            >
              {tr("撤销", "Undo")}
            </Button>
          )}
          <Button
            variant="ghost"
            disabled={!counts}
            onClick={() => applyPairs(pairs.map((row) => row.map(() => 0)))}
          >
            {tr("清空配对", "Clear pairs")}
          </Button>
          {matching && (
            <Button
              variant="outline"
              icon={<ListOrdered />}
              disabled={same}
              onClick={() => applyPairs(diagonal)}
            >
              {tr("按顺序一一配对", "Pair in order")}
            </Button>
          )}
        </div>
      </div>
      <div className="matrix-scroll">
        <Table
          aria-label={tr(
            "CV 与 MV 主配对，方向键移动，空格切换",
            "Primary CV–MV pairs. Use the arrow keys to move and Space to toggle.",
          )}
        >
          <TableHeader>
            <TableRow>
              <TableHead scope="col">{tr("被控变量 CV", "Controlled variable (CV)")}</TableHead>
              {mv.map((m, j) => (
                <TableHead key={j} scope="col">
                  <Name point={m} i={j} />
                </TableHead>
              ))}
              <TableHead scope="col">{tr("已关联 MV", "Paired MVs")}</TableHead>
            </TableRow>
          </TableHeader>
          <TableBody>
            {cv.map((r, i) => (
              <Cells
                key={i}
                lang={locale()}
                i={i}
                cv={r}
                mv={mv}
                column={current[0] === i ? current[1] : -1}
                row={pairs[i]}
                {...events}
              />
            ))}
          </TableBody>
          <TableFooter className="pair-directions">
            <TableRow>
              <TableHead scope="row">{tr("作用方向", "Direction")}</TableHead>
              {mv.map((m, j) => (
                <Direction
                  key={j}
                  mv={m}
                  j={j}
                  cv={cv}
                  links={linked[j]}
                  update={(direction) =>
                    change({ mv: mv.map((row, k) => (j === k ? { ...row, direction } : row)) })
                  }
                />
              ))}
              <TableCell />
            </TableRow>
          </TableFooter>
        </Table>
      </div>
      <span role="status">
        {tr(
          `已选 ${counts} 组 · ${rows.filter((x) => !x).length} 个 CV 未指定`,
          `Pairs selected ${counts} · Unpaired CVs ${rows.filter((x) => !x).length}`,
        )}
      </span>
      <PairingNote t={t} />
    </Panel>
  )
}
