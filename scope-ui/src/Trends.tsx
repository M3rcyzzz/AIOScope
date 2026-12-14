import { tr } from "./i18n"
import { useEffect, useState } from "react"
import { usePlotSize } from "./Chart"
import { clock, fmt } from "./data"
import type { Profile } from "./Mqtt"
import { palette } from "./series"
import { Choice } from "./ui"
import type { TrendRow, useFeed } from "./useFeed"

type Read = ReturnType<typeof useFeed>["trend"]
type Line = { label: string; col: number }

function stamp(ms: number, period: number) {
  return clock(ms / 1000) + (period < 1000 ? "." + String(ms % 1000).padStart(3, "0") : "")
}

function Plot({
  rows,
  lines,
  period,
  cursor,
  point,
  label,
}: {
  rows: TrendRow[]
  lines: Line[]
  period: number
  cursor?: number
  point: (seq?: number) => void
  label: string
}) {
  const { ref, width } = usePlotSize()
  const current = rows.find((row) => row[0] === cursor) || rows.at(-1)
  const all = lines.flatMap((s) => rows.map((row) => row[s.col])).filter((v): v is number => v != null)
  const lo = all.length ? Math.min(...all) : 0
  const hi = all.length ? Math.max(...all) : 1
  const pad = hi === lo ? Math.max(0.01, Math.abs(lo) * 0.01) : (hi - lo) * 0.12
  const range = hi - lo + 2 * pad
  const digits = Math.max(1, Math.min(6, Math.ceil(-Math.log10(range / 8))))
  const ticks = [hi + pad, (hi + lo) / 2, lo - pad]
  const left = Math.min(width * 0.38, Math.max(...ticks.map((v) => fmt(v, digits).length)) * 7 + 12)
  const right = width - 6,
    top = 12,
    bottom = 122
  const first = rows[0]?.[1],
    last = rows.at(-1)?.[1]
  const x = (row: TrendRow) =>
    first === last ? right : left + ((row[1] - first) / (last! - first)) * (right - left)
  const y = (v: number) => bottom - ((v - lo + pad) * (bottom - top)) / range
  const seriesPaint = (i: number) => (lines.length === 1 ? "var(--foreground)" : palette[i])
  const paths = lines.map((s) => {
    let path = ""
    const singles: TrendRow[] = []
    const follows = (a: TrendRow | undefined, b: TrendRow | undefined) =>
      a && b && a[s.col] != null && b[s.col] != null && a[0] + 1 === b[0] && b[1] - a[1] <= period * 1.5
    rows.forEach((row, i) => {
      const val = row[s.col]
      if (val == null) return
      const draw = follows(rows[i - 1], row)
      if (!draw && !follows(row, rows[i + 1])) singles.push(row)
      const a = x(row).toFixed(2),
        b = y(val).toFixed(2)
      path += draw && s.col !== 2 && s.col !== 4 ? `H${a}V${b}` : `${draw ? "L" : "M"}${a} ${b}`
    })
    return { path, singles }
  })
  const pos = current ? rows.indexOf(current) : 0
  return (
    <>
      <div className="plot" ref={ref}>
        {current && all.length > 0 ? (
          <svg
            width={width}
            height={150}
            role="group"
            tabIndex={0}
            aria-label={
              label +
              tr(
                "，左右键逐拍查看，Esc 返回最新一拍",
                ". Use the arrow keys to step through readings. Press Esc for the latest.",
              )
            }
            onKeyDown={(e) => {
              if (e.key === "Escape") point()
              if (e.key === "ArrowLeft" || e.key === "ArrowRight") {
                e.preventDefault()
                point(rows[Math.min(rows.length - 1, Math.max(0, pos + (e.key === "ArrowLeft" ? -1 : 1)))][0])
              }
            }}
            onPointerMove={(e) => {
              const px = e.clientX - e.currentTarget.getBoundingClientRect().left
              point(rows.reduce((a, b) => (Math.abs(x(a) - px) < Math.abs(x(b) - px) ? a : b))[0])
            }}
            onBlur={() => point()}
            onPointerLeave={() => point()}
          >
            {ticks.map((v, i) => (
              <g key={i}>
                <line x1={left} x2={right} y1={y(v)} y2={y(v)} className="gridline" />
                <text x={left - 6} y={y(v) + 4} textAnchor="end">
                  {fmt(v, digits)}
                </text>
              </g>
            ))}
            {paths.map(({ path, singles }, i) => (
              <g key={i}>
                <path
                  d={path}
                  stroke={seriesPaint(i)}
                  strokeWidth={i === 0 ? 2 : 1.5}
                  fill="none"
                  strokeDasharray={i === 1 ? "5 3" : i === 2 ? "2 3" : undefined}
                />
                {singles.map((row) => (
                  <circle key={row[0]} cx={x(row)} cy={y(row[lines[i].col]!)} r="2.5" fill={seriesPaint(i)} />
                ))}
              </g>
            ))}
            <line
              className="cursor"
              x1={x(current)}
              x2={x(current)}
              y1={top}
              y2={bottom}
              strokeDasharray="2 3"
            />
            {lines.map(
              (s, i) =>
                current[s.col] != null && (
                  <circle key={s.col} cx={x(current)} cy={y(current[s.col]!)} r="3" fill={seriesPaint(i)} />
                ),
            )}
            {first !== last && right - left > 160 && (
              <text x={left} y={144}>
                {stamp(first, period)}
              </text>
            )}
            <text x={right} y={144} textAnchor="end">
              {stamp(last!, period)}
            </text>
          </svg>
        ) : (
          <div className="trend-empty">
            {current ? tr("暂无有效读数", "No valid readings") : tr("等待读数", "Waiting for readings")}
          </div>
        )}
      </div>
      <div className="row wrap trend-legend">
        {lines.map((s, i) => (
          <span key={s.col}>
            <i style={{ backgroundColor: seriesPaint(i) }} />
            {s.label} <b>{fmt(current?.[s.col], Math.max(2, digits))}</b>
          </span>
        ))}
      </div>
    </>
  )
}

export function Trends({
  site,
  read,
  episode,
  capture,
}: {
  site: Profile
  read: Read
  episode: string
  capture: boolean
}) {
  const [cv, setCV] = useState(0)
  const [mv, setMV] = useState(0)
  const [cursor, point] = useState<number>()
  const [snapshot, setSnapshot] = useState<{ cv: number; mv: number; rows: TrendRow[] }>()
  const [error, fail] = useState(false)
  const rows = snapshot?.cv === cv && snapshot.mv === mv ? snapshot.rows : []
  const period = site.period_ms
  useEffect(() => {
    let closed = false,
      timer = 0
    let controller: AbortController | undefined
    async function poll() {
      controller = new AbortController()
      const timeout = window.setTimeout(() => controller?.abort(), 5000)
      try {
        const series = await read(episode, cv, mv, controller.signal)
        if (!closed) {
          setSnapshot({ cv, mv, rows: series })
          fail(false)
        }
      } catch {
        if (!closed) fail(true)
      } finally {
        clearTimeout(timeout)
        if (!closed) timer = window.setTimeout(poll, Math.min(2000, Math.max(450, period / 2)))
      }
    }
    poll()
    return () => {
      closed = true
      controller?.abort()
      clearTimeout(timer)
    }
  }, [read, episode, cv, mv, period])
  const current = rows.find((row) => row[0] === cursor) || rows.at(-1)
  const common = { period, cursor, point, rows }
  const measure = [{ label: tr("实测", "Measured"), col: 2 }]
  const control = [
    { label: tr("实测", "Measured"), col: 4 },
    { label: tr("建议", "Proposed"), col: 5 },
    { label: tr("已发送", "Sent"), col: 6 },
    { label: tr("回执", "Applied"), col: 7 },
  ]
  return (
    <section className="live-trends" aria-label={tr("工程量趋势", "Trends in engineering units")}>
      <div className="row between wrap">
        <h3>{tr("实时趋势", "Live trends")}</h3>
        {error ? (
          <span className="warn" role="alert">
            {tr("趋势更新中断，请核对采样时间", "Trend updates stopped. Check the sample time.")}
          </span>
        ) : (
          current && (
            <small>
              {stamp(current[1], period)} ·{" "}
              {tr(
                `第 ${current[0] + 1} 拍 · 最近 ${rows.length} 拍`,
                `Step ${current[0] + 1} · Last ${rows.length} ${rows.length === 1 ? "step" : "steps"}`,
              )}
            </small>
          )
        )}
      </div>
      <div className="trend-pair">
        <div>
          <div className="row">
            <b>CV</b>
            <Choice
              label={tr("趋势 CV", "CV trend")}
              options={site.cv.map((r) => r.id + " · " + r.unit)}
              index={cv}
              onChange={setCV}
            />
          </div>
          <Plot
            {...common}
            label={"CV " + site.cv[cv].id}
            lines={
              site.cv[cv].role === "track" ? [...measure, { label: tr("目标", "Setpoint"), col: 3 }] : measure
            }
          />
        </div>
        <div>
          <div className="row">
            <b>MV</b>
            <Choice
              label={tr("趋势 MV", "MV trend")}
              options={site.mv.map((r) => r.id + " · " + r.unit)}
              index={mv}
              onChange={setMV}
            />
          </div>
          <Plot
            {...common}
            label={"MV " + site.mv[mv].id}
            lines={
              capture ? control.slice(0, 1) : site.delivery === "observe" ? control.slice(0, 2) : control
            }
          />
        </div>
      </div>
    </section>
  )
}
