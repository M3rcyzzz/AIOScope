import { tr } from "./i18n"
import { useEffect, useRef, useState } from "react"
import { Button, Choice, Panel } from "./ui"
import { clock, continuous, fmt, signal, matching, type Signal, type Frame } from "./data"
import { labelPositions, palette } from "./series"

export function usePlotSize(measureHeight = false) {
  const ref = useRef<HTMLDivElement>(null)
  const [width, setWidth] = useState(700)
  const [height, setHeight] = useState(160)
  useEffect(() => {
    const ro = new ResizeObserver(([entry]) => {
      setWidth(Math.max(160, Math.floor(entry.contentRect.width)))
      if (measureHeight) setHeight(Math.max(100, Math.floor(entry.contentRect.height)))
    })
    ro.observe(ref.current!)
    return () => ro.disconnect()
  }, [measureHeight])
  return { ref, width, height }
}

type Props = { frames: Frame[]; f: Frame; jump: (f: Frame) => void; only?: string }
export function Chart({ frames, f, jump, only }: Props) {
  const { ref, width: w, height } = usePlotSize(!only)
  const [hover, setHover] = useState<number>()
  const [mode, setMode] = useState<"track" | "mv" | "zone">(
    f.cv.some((c) => c.role === "track") ? "track" : "zone",
  )
  const [count, setCount] = useState(120)
  const [unit, setUnit] = useState<string>()
  const ids: Signal[] = only
    ? [signal(f, only)!]
    : mode === "mv"
      ? f.mv
      : f.cv.filter((c) => (mode === "track" ? c.role === "track" : c.role !== "track"))
  const pool = ids.length ? ids : f.cv
  const units = [...new Set(pool.map((s) => s.unit))]
  const activeUnit = unit != null && units.includes(unit) ? unit : pool[0].unit
  const compatible = pool.filter((s) => s.unit === activeUnit)
  const lines = compatible.slice(0, 4)
  // Pinning changes display order only. Keep the colour of each channel
  // tied to its original position in the recorded frame.
  const index = frames.findIndex((t) => t.seq === f.seq)
  const original = frames[index]
  const idsBySource = [...original.cv, ...original.mv]
    .filter((s) => lines.some((line) => line.id === s.id))
    .map((s) => s.id)
  const colors = lines.map((s) =>
    lines.length === 1 ? "var(--foreground)" : palette[idsBySource.indexOf(s.id)],
  )
  const end =
    count === 0 ? frames.length : Math.min(frames.length, Math.max(count, index + Math.ceil(count * 0.22)))
  const window = frames.slice(count ? Math.max(0, end - count) : 0, end)
  const first = window[0],
    last = window.at(-1)!
  const values = lines.map((s) => window.map((t) => matching(t, s)))
  const nums: number[] = []
  for (const line of values)
    for (const a of line) {
      if (!a) continue
      if (a.value != null) nums.push(a.value)
      if ("role" in a && a.role === "track") nums.push(a.target)
    }
  const numMin = nums.length ? Math.min(...nums) : 0,
    numMax = nums.length ? Math.max(...nums) : 1
  const pad = numMin === numMax ? Math.max(0.1, Math.abs(numMax) * 0.05) : (numMax - numMin) * 0.12
  const showNames = w >= 540 && lines.length > 1
  const right = w - (showNames ? 132 : 10),
    top = 24,
    bottom = only ? 142 : height - 30
  const h = bottom + 30
  const range = numMax - numMin + pad * 2
  const n = range < 0.02 ? 4 : range < 0.2 ? 3 : range < 2 ? 2 : range <= 25 ? 1 : 0
  const levels = (bottom < 108 ? [0, 2, 4] : [0, 1, 2, 3, 4]).map((i) => numMin - pad + (range * i) / 4)
  const left = Math.max(40, ...levels.map((v) => fmt(v, n).length * 8 + 12))
  const byTime = last.ts > first.ts && window.every((f, i) => !i || f.ts > window[i - 1].ts)
  const x = (frame: Frame) =>
    left +
    (right - left) *
      (byTime
        ? (frame.ts - first.ts) / (last.ts - first.ts)
        : (frame.seq - first.seq) / Math.max(1, last.seq - first.seq))
  const y = (v: number) => bottom - ((v - numMin + pad) * (bottom - top)) / range
  const endpoints = labelPositions(
    values.flatMap((items, index) => {
      const lastValue = items.at(-1)?.value
      return lastValue == null ? [] : [{ index, y: y(lastValue) }]
    }),
    top,
    bottom,
  )
  function path(items: (Signal | undefined)[], target = false) {
    let p = "",
      start = true
    items.forEach((item, i) => {
      const v = target ? (item && "role" in item && item.role === "track" ? item.target : null) : item?.value
      if (v == null) {
        start = true
        return
      }
      const a = x(window[i]).toFixed(2),
        b = y(v).toFixed(2)
      if (start || !continuous(window[i - 1], window[i])) p += "M" + a + " " + b
      else p += target ? "H" + a + "V" + b : "L" + a + " " + b
      start = false
    })
    return p
  }
  const ticks = Math.max(2, Math.min(8, Math.floor((right - left) / 110)))
  const pick = (pos: number) => window.reduce((a, b) => (Math.abs(x(a) - pos) < Math.abs(x(b) - pos) ? a : b))
  const cursor = hover != null ? pick(hover) : f
  const canTarget = lines.some((s) => "role" in s && s.role === "track")
  const noteX = Math.max(left, Math.min(right - 64, x(cursor) - 32))
  const tickLabel = (t: Frame) => (last.ts - first.ts < 10 ? "#" + t.seq : clock(t.ts))
  const tickWidth = Math.max(tickLabel(first).length, tickLabel(last).length) * 8 + 4
  const labels = [
    ...new Set(Array.from({ length: ticks + 1 }, (_, i) => pick(left + (i * (right - left)) / ticks))),
  ].filter(
    (t, i, ticks) =>
      i === 0 ||
      (i === ticks.length - 1
        ? right - left >= 2 * tickWidth
        : Math.min(x(t) - left, right - x(t)) > tickWidth * 1.5 && x(t) - x(ticks[i - 1]) > tickWidth),
  )
  const Container = only ? "section" : Panel
  return (
    <Container className={only ? "mini-chart" : "chart"}>
      <div className="row section-head between wrap">
        <div className="row wrap">
          {!only && <h2>{tr("运行趋势", "Trends")}</h2>}
          {!only && (
            <div className="seg">
              {(["track", "mv", "zone"] as const).map((k, i) => {
                const enabled = k === "mv" || f.cv.some((c) => (k === "track") === (c.role === "track"))
                return (
                  enabled && (
                    <Button
                      variant="ghost"
                      key={k}
                      aria-pressed={mode === k}
                      onClick={() => {
                        setUnit(undefined)
                        setMode(k)
                      }}
                    >
                      {
                        [
                          tr("目标跟踪", "Tracking"),
                          tr("操纵量", "MVs"),
                          tr("区间与扰动", "Range & disturbance"),
                        ][i]
                      }
                    </Button>
                  )
                )
              })}
            </div>
          )}
        </div>
        <div className="seg">
          {[60, 120, 0].map((m) => (
            <Button variant="ghost" key={m} aria-pressed={m === count} onClick={() => setCount(m)}>
              {m ? m + tr(" 拍", " steps") : tr("全部", "All")}
            </Button>
          ))}
        </div>
      </div>
      <div className="row legend wrap">
        {lines.map((s, i) => (
          <span className="row" key={s.id}>
            <i style={{ background: colors[i] }} />
            <span className="truncate" title={s.name}>
              {s.name}
            </span>
            <b>
              {fmt(matching(cursor, s)?.value)} {s.unit}
            </b>
          </span>
        ))}
        {canTarget && (
          <span className="row">
            <i className="dashes" />
            {tr("目标值", "Setpoint")}
          </span>
        )}
        {units.length > 1 && (
          <Choice
            label={tr("切换趋势单位", "Trend unit")}
            options={units.map((u) => u || tr("未标单位", "No unit"))}
            index={units.indexOf(activeUnit)}
            onChange={(i) => setUnit(units[i])}
          />
        )}
        {lines.length < compatible.length && (
          <small>
            {tr(
              `同单位 ${lines.length} / ${compatible.length} 路`,
              `${lines.length} of ${compatible.length} in this unit`,
            )}
          </small>
        )}
      </div>
      <div ref={ref} className="plot">
        <svg
          width={w}
          height={h}
          role="img"
          aria-label={tr(
            "按采样时间排列的运行趋势。点击可定格到这一拍",
            "Trends by sample time. Select a step to pause there.",
          )}
          onPointerMove={(e) => setHover(e.clientX - e.currentTarget.getBoundingClientRect().left)}
          onPointerLeave={() => setHover(undefined)}
          onClick={(e) => {
            jump(pick(e.clientX - e.currentTarget.getBoundingClientRect().left))
            setHover(undefined)
          }}
        >
          {levels.map((v, i) => {
            return (
              <g key={i}>
                <path d={"M" + left + " " + y(v) + "H" + right} className="gridline" />
                <text x={left - 8} y={y(v) + 4} textAnchor="end">
                  {fmt(v, n)}
                </text>
              </g>
            )
          })}
          {labels.map((t, i) => (
            <g key={t.seq}>
              <path d={"M" + x(t) + " " + top + "V" + bottom} strokeDasharray="2 4" className="gridline" />
              <text
                x={x(t)}
                y={h - 6}
                textAnchor={i === 0 ? "start" : i === labels.length - 1 ? "end" : "middle"}
              >
                {tickLabel(t)}
              </text>
            </g>
          ))}
          {values.map((items, i) => (
            <g key={lines[i].id}>
              <path
                d={path(items, true)}
                fill="none"
                stroke={colors[i]}
                strokeDasharray="5 4"
                strokeWidth="1.5"
              />
              <path d={path(items)} fill="none" stroke={colors[i]} strokeWidth="2" strokeLinejoin="round" />
            </g>
          ))}
          {showNames &&
            endpoints.map(({ index, y, labelY }) => (
              <g key={lines[index].id}>
                <path
                  d={"M" + right + " " + y + "l8 " + (labelY - y) + "h8"}
                  stroke={colors[index]}
                  fill="none"
                />
                <text x={right + 20} y={labelY + 4} className="series-name">
                  <title>{lines[index].name}</title>
                  {Array.from(lines[index].name).length > 8
                    ? Array.from(lines[index].name).slice(0, 7).join("") + "…"
                    : lines[index].name}
                </text>
              </g>
            ))}
          <path className="cursor" d={"M" + x(cursor) + " 0V" + bottom} />
          {lines.map((s, i) => {
            const a = matching(cursor, s)
            return a?.value == null ? null : (
              <circle
                key={s.id}
                cx={x(cursor)}
                cy={y(a.value)}
                r={4}
                fill={colors[i]}
                stroke="var(--background)"
                strokeWidth="1.5"
              />
            )
          })}
          <rect x={noteX} width={64} height={20} rx={2} fill="var(--foreground)" />
          <text x={noteX + 32} y={14} textAnchor="middle" className="tip">
            {clock(cursor.ts)}
          </text>
        </svg>
        {!nums.length && (
          <div className="no-reads">{tr("这段时间缺少读数", "No readings in this window")}</div>
        )}
      </div>
    </Container>
  )
}
