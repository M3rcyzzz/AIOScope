import { tr } from "./i18n"
import { useState } from "react"
import { ArrowRight, ChevronRight } from "lucide-react"
import { Button, Panel } from "./ui"
import "./monitor-layout.css"
import {
  candidate,
  continuous,
  delta,
  fmt,
  outside,
  pct,
  roles,
  signal,
  matching,
  type CV,
  type MV,
  type Frame,
} from "./data"

export function Spark({ frames, id, timing = false }: { frames: Frame[]; id?: string; timing?: boolean }) {
  const row = signal(frames.at(-1), id || "")
  const values = frames.map((f) => (timing ? f.latency_ms : row ? matching(f, row)?.value : null))
  const nums = values.filter((v): v is number => v != null)
  if (!nums.length) return <span className="spark" />
  const top = Math.max(...nums),
    low = Math.min(...nums)
  const x = (i: number) => 2 + 96 * (values.length === 1 ? 1 : i / (values.length - 1))
  const y = (v: number) => (top === low ? 16 : 29 - (26 * (v - low)) / (top - low))
  const d = values
    .map((v, i) =>
      v == null
        ? ""
        : (values[i - 1] == null || !continuous(frames[i - 1], frames[i]) ? "M" : "L") +
          x(i).toFixed(1) +
          " " +
          y(v).toFixed(1),
    )
    .join("")
  const end = values.at(-1)
  return (
    <svg className="spark" viewBox="0 0 100 32" aria-hidden>
      <path d={d} stroke="var(--foreground)" fill="none" strokeWidth="1.5" strokeLinejoin="round" />
      {end != null && <circle cx="98" cy={y(end)} r="2" fill="var(--foreground)" />}
    </svg>
  )
}

// A history of actual signed actions, not a picture of network internals.
function Model({ f, history, open }: { f: Frame; history: Frame[]; open: () => void }) {
  const moves = history
    .slice(-24)
    .map((item) => item.mv.reduce((best, x) => (Math.abs(x.move) > Math.abs(best) ? x.move : best), 0))
  return (
    <Button variant="ghost" className="model" onClick={open} title={tr("查看本拍决策", "View decision")}>
      <span className="model-name" title={f.model}>
        {f.model.split(" · ")[0]}
      </span>
      <svg className="pulse" viewBox="0 0 116 44" aria-hidden>
        {moves.map((a, j) => {
          const h = Math.max(1, Math.min(1, Math.abs(a)) * 20)
          return (
            <rect
              key={j}
              x={1 + (24 - moves.length + j) * 4.8}
              y={a > 0 ? 22 - h : 22}
              width="3"
              height={h}
              fill="currentColor"
            />
          )
        })}
        <path d="M0 22H116" stroke="var(--ring)" />
      </svg>
      <span className="model-time">{fmt(f.latency_ms, 1)} ms</span>
    </Button>
  )
}

function Wires({ n, side, active }: { n: number; side: "in" | "out"; active: boolean[] }) {
  return (
    <svg className={"wires " + side} viewBox="0 0 100 240" preserveAspectRatio="none" aria-hidden>
      {Array.from({ length: n }, (_, i) => {
        const start = (240 * (i + 0.5)) / n,
          end = 120 + (i - (n - 1) / 2) * Math.min(26, 84 / n)
        const d = "M0 " + start + " C48 " + start + " 52 " + end + " 100 " + end
        return (
          <g key={i} className={active[i] ? "lit" : ""}>
            <path d={d} fill="none" vectorEffect="non-scaling-stroke" />
            <path d={d} className="packet" fill="none" vectorEffect="non-scaling-stroke" pathLength="100" />
            <rect x="0" y={start - 2.5} width="5" height="5" />
          </g>
        )
      })}
    </svg>
  )
}
function InputRow({
  c,
  history,
  open,
  hover,
  active,
}: {
  c: CV
  history: Frame[]
  open: () => void
  hover: () => void
  active: boolean
}) {
  return (
    <Button
      variant="ghost"
      className={"inlet" + (active ? " active" : "")}
      title={[
        c.id,
        c.name,
        roles[c.role],
        c.value == null ? tr("缺测", "Missing") : fmt(c.value) + " " + c.unit,
        tr("查看详情", "View details"),
      ].join(" · ")}
      onClick={open}
      onMouseEnter={hover}
      onFocus={hover}
    >
      <span className="name">
        <b>{c.name}</b>
        <small>
          {c.id} · {roles[c.role]}
        </small>
      </span>
      <Spark frames={history} id={c.id} />
      <span
        className={
          "read" + (c.value == null || outside(c) ? " bad" : c.age > history.at(-1)!.dt ? " warn" : "")
        }
      >
        <b>
          {c.value == null ? tr("缺测", "Missing") : fmt(c.value)} <small>{c.unit}</small>
        </b>
        <small>
          {c.value == null || c.age > history.at(-1)!.dt
            ? tr("滞后 ", "Lag ") + fmt(c.age, 1) + " s"
            : c.role === "track"
              ? tr("目标 ", "SP ") + fmt(c.target)
              : c.role === "zone"
                ? fmt(c.lo, 1) + " – " + fmt(c.hi, 1)
                : tr("测量扰动", "Measured DV")}
        </small>
      </span>
    </Button>
  )
}

function OutputRow({
  m,
  open,
  hover,
  active,
}: {
  m: MV
  open: () => void
  hover: () => void
  active: boolean
}) {
  const { value, limited, valid } = candidate(m)
  const start = pct(m.value, m.lo, m.hi),
    end = pct(value ?? m.value, m.lo, m.hi)
  return (
    <Button
      variant="ghost"
      className={"outlet" + (active ? " active" : "")}
      onClick={open}
      onMouseEnter={hover}
      onFocus={hover}
      title={
        m.name +
        " · " +
        fmt(m.value, 3) +
        " → " +
        fmt(value, 3) +
        " " +
        m.unit +
        tr(" · 查看动作分解", " · View move details")
      }
    >
      <span className="row between">
        <b>{m.name}</b>
        <small className={!valid ? "bad" : limited ? "warn" : ""}>
          {!valid ? tr("无效", "Invalid") : limited ? tr("已限幅", "Limited") : m.id}
        </small>
      </span>
      <span className="row movement">
        <span className="sr-only">{tr("当前位置", "Current position")}</span>
        <span className={outside(m) ? "bad" : ""}>{fmt(m.value, 3)}</span>
        <ArrowRight />
        <span className="sr-only">{tr("限幅建议", "Limited proposal")}</span>
        <strong>
          {fmt(value, 3)}
          <small> {m.unit}</small>
        </strong>
        <small>{value != null ? delta(value - m.value, 3) : ""}</small>
      </span>
      <span className="ruler">
        <i style={{ left: Math.min(start, end) + "%", width: Math.abs(start - end) + "%" }} />
        <i style={{ left: start + "%" }} />
        {valid && <i className="marker" style={{ left: end + "%" }} />}
      </span>
      <small className="row between">
        <span>{fmt(m.lo, 1)}</span>
        <span>{fmt(m.hi, 1)}</span>
      </small>
    </Button>
  )
}

export function Flow({
  f,
  history,
  detail,
  info,
  all,
  summary,
}: {
  f: Frame
  history: Frame[]
  detail: (id: string) => void
  info: () => void
  all: () => void
  summary: string
}) {
  const [hot, setHot] = useState("")
  const cv = f.cv.slice(0, 4),
    mv = f.mv.slice(0, 3)
  const limited = cv.length !== f.cv.length || mv.length !== f.mv.length
  const focus = signal(f, hot)
  const inOn = (c: CV) => c.id === hot || !!(focus && "pairs" in focus && focus.pairs.includes(c.id))
  const outOn = (m: MV) => m.id === hot || m.pairs.includes(hot)
  return (
    <Panel className="flow" onMouseLeave={() => setHot("")} onBlur={() => setHot("")}>
      <div className="row between section-head">
        <div className="row flow-title">
          <h2>{tr("单拍推理", "Inference step")}</h2>
          <small title={summary}>{summary}</small>
        </div>
        <div className="row flow-links">
          {f.trace && (
            <Button variant="link" className="px-0" onClick={info}>
              {tr("查看本拍决策", "View decision")}
            </Button>
          )}
          <Button variant="ghost" className={limited ? "more extent" : "more"} onClick={all}>
            {limited
              ? tr(
                  `输入 ${cv.length}/${f.cv.length} · 输出 ${mv.length}/${f.mv.length} · 置顶变量`,
                  `In ${cv.length}/${f.cv.length} · Out ${mv.length}/${f.mv.length} · Pin variables`,
                )
              : tr(
                  `${f.cv.length} 路输入 · ${f.mv.length} 路输出`,
                  `Inputs ${f.cv.length} · Outputs ${f.mv.length}`,
                )}{" "}
            <ChevronRight />
          </Button>
        </div>
      </div>
      <div className="flow-titles">
        <small>{tr("观测输入", "Inputs")}</small>
        <small>{tr("推理耗时", "Latency")}</small>
        <small>{tr("当前位置 → 限幅建议", "Current → Limited proposal")}</small>
      </div>
      <div className="map">
        <div className="ports">
          {cv.map((c) => (
            <InputRow
              key={c.id}
              c={c}
              history={history}
              open={() => detail(c.id)}
              hover={() => setHot(c.id)}
              active={inOn(c)}
            />
          ))}
        </div>
        <Wires key={"in" + f.seq} n={cv.length} side="in" active={cv.map(inOn)} />
        <Model f={f} history={history} open={info} />
        <Wires key={"out" + f.seq} n={mv.length} side="out" active={mv.map(outOn)} />
        <div className="ports outputs">
          {mv.map((m) => (
            <OutputRow
              key={m.id}
              m={m}
              open={() => detail(m.id)}
              hover={() => setHot(m.id)}
              active={outOn(m)}
            />
          ))}
        </div>
      </div>
    </Panel>
  )
}
