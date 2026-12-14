import { tr, locale } from "./i18n"
import { useMemo, type MouseEvent } from "react"
import { usePlotSize } from "./Chart"
import { fmt } from "./data"
import { incidentLabel, reading, severity, type Step, type Reading, type Incident } from "./flight"
import { labelPositions, palette } from "./series"
import { Choice } from "./ui"

type Line = { key: keyof Reading; title: string; dash?: string; limit?: boolean }
const plotDefinitions = (): { id: string; title: string; lines: Line[] }[] => [
  {
    id: "cplot",
    title: tr("受控变量", "Controlled variable"),
    lines: [
      { key: "cv", title: tr("测量", "Measured") },
      { key: "sp", title: tr("设定", "SP"), dash: "6 4" },
      { key: "lower", title: tr("下界", "Low"), limit: true },
      { key: "upper", title: tr("上界", "High"), limit: true },
    ],
  },
  {
    id: "mplot",
    title: tr("操纵变量", "Manipulated variable"),
    lines: [
      { key: "proposed", title: tr("建议", "Proposed"), dash: "6 4" },
      { key: "sent", title: tr("发送", "Sent"), dash: "3 5" },
      { key: "applied", title: tr("回执", "Applied") },
      { key: "observed", title: tr("位移", "Observed"), dash: "2 6" },
    ],
  },
  {
    id: "splot",
    title: tr("模型预测偏差", "Model prediction error"),
    lines: [{ key: "surprise", title: tr("预测偏差", "Prediction error") }],
  },
  {
    id: "tplot",
    title: tr("推理耗时", "Inference latency"),
    lines: [{ key: "ms", title: tr("主机计时", "Host time") }],
  },
]

type Channel = { labels: string[]; unit: (n: number) => string; index: number; select: (i: number) => void }
type Props = {
  rows: Step[]
  incidents: Incident[]
  cursor: number
  first: number
  last: number
  cv: Channel
  mv: Channel
  select: (i: number) => void
}

function axis(values: Reading[], lines: Line[], id: string, bottom: number) {
  let min = Infinity,
    max = -Infinity
  const series = lines.filter(({ key }) => {
    let hasData = false
    for (const v of values) {
      const value = v[key]
      if (value == null) continue
      min = Math.min(min, value)
      max = Math.max(max, value)
      hasData = true
    }
    return hasData
  })
  if (!series.length) return null
  if (id !== "cplot") {
    min = Math.min(min, 0)
    max = Math.max(max, 0)
  }
  const pad = (max - min || Math.max(0.1, Math.abs(max) * 0.1)) * 0.1
  min = id === "tplot" ? 0 : min - pad
  max += pad
  const y = (v: number) => bottom - ((v - min) / (max - min)) * (bottom - 8)
  const ticks = [max, (max + min) / 2, min].map((v) => ({
    y: y(v),
    text: String(+v.toPrecision(4)).length > 9 ? v.toExponential(2) : String(+v.toPrecision(4)),
  }))
  const multi = series.filter((s) => !s.limit).length > 1
  return {
    y,
    ticks,
    series: series.map((line) => ({
      ...line,
      color: line.limit ? "var(--destructive)" : multi ? palette[lines.indexOf(line)] : "var(--foreground)",
    })),
  }
}

function geometry(
  rows: Step[],
  values: Reading[],
  first: number,
  key: keyof Reading,
  x: (k: number) => number,
  y: (v: number) => number,
) {
  let d = "",
    connected = false,
    solitary = false
  const dots: [number, number][] = []
  let end: [number, number] | undefined
  values.forEach((v, i) => {
    const row = rows[i + first]
    const n = v[key]
    const join =
      connected &&
      n != null &&
      row.k === rows[i + first - 1].k + 1 &&
      !row.flags["时间异常"] &&
      !row.flags["工况切换"] &&
      !row.flags["位置历史不连续"]
    if (!join && solitary && end) dots.push(end)
    connected = n != null
    solitary = !join && connected
    if (n == null) return
    end = [x(row.k), y(n)]
    const a = end[0].toFixed(2),
      b = end[1].toFixed(2)
    d += !join
      ? "M" + a + " " + b
      : ["sp", "lower", "upper"].includes(key)
        ? "H" + a + "V" + b
        : "L" + a + " " + b
  })
  if (solitary && end) dots.push(end)
  return { d, dots, end }
}

export function ReportPlot({ rows, first, last, cursor, incidents, cv, mv, select }: Props) {
  const { ref, width } = usePlotSize()
  const language = locale()
  const plots = useMemo(plotDefinitions, [language])
  const start = rows[first].k,
    span = rows[last].k - start
  const { left, right, charts, x } = useMemo(() => {
    const values = rows.slice(first, last + 1).map((r) => reading(r, cv.index, mv.index))
    const scales = plots.map((plot, i) => {
      const bottom = i < 2 ? 92 : 60
      const chart = axis(values, plot.lines, plot.id, bottom)
      if (!chart) return null
      return { ...chart, bottom }
    })
    const digits = Math.max(5, ...scales.flatMap((chart) => chart?.ticks.map((t) => t.text.length) || []))
    const left = Math.max(digits * 8 + 8, language === "en" ? 58 : 0),
      right = width - (width > 460 ? (language === "en" ? 100 : 56) : 16)
    const x = (k: number) => left + (right - left) * (span ? (k - start) / span : 0.5)
    const charts = scales.map((chart) => {
      if (!chart) return null
      const paths = chart.series.map((line) => geometry(rows, values, first, line.key, x, chart.y))
      const tags = labelPositions(
        paths.flatMap((p, index) => (p.end ? [{ index, y: p.end[1] }] : [])),
        8,
        chart.bottom,
      )
      return { ...chart, paths, tags }
    })
    return { left, right, charts, x }
  }, [rows, first, last, cv.index, mv.index, width, start, span, language, plots])
  const at = x(rows[cursor].k)
  const ticks = Math.min(
    span,
    Math.max(1, Math.floor((right - left) / Math.max(84, String(start + span).length * 12))),
  )
  const labels = Array.from({ length: ticks + 1 }, (_, i) => start + Math.round((span * i) / (ticks || 1)))
  const current = reading(rows[cursor], cv.index, mv.index)
  function jump(e: MouseEvent<SVGSVGElement>) {
    const px = e.clientX - e.currentTarget.getBoundingClientRect().left
    const step = start + (span * (px - left)) / (right - left)
    let index = first
    for (let i = first + 1; i <= last; i++)
      if (Math.abs(rows[i].k - step) < Math.abs(rows[index].k - step)) index = i
    select(index)
  }
  return (
    <div ref={ref} className="report-graphs plot">
      <svg
        id="bands"
        width={width}
        height={24}
        onClick={jump}
        role="img"
        aria-label={tr("事件分布，点击定位原始步", "Events by step. Click to select a step.")}
      >
        <text x={left - 8} textAnchor="end" y={16}>
          {tr("事件", "Events")}
        </text>
        <rect x={left} y={8} width={right - left} height={8} fill="var(--muted)" />
        {incidents.map((e, i) => {
          if (e.end < first || e.start > last) return null
          const a = Math.max(left, x(rows[e.start].k - 0.5))
          const b = Math.min(right, x(rows[e.end].k + 0.5))
          const state = severity(e.type)
          return (
            <rect
              key={i}
              x={a}
              width={Math.max(2, b - a)}
              y={8}
              height={8}
              fill={
                state === "error"
                  ? "var(--destructive)"
                  : state === "warning"
                    ? "var(--warning)"
                    : "var(--muted-foreground)"
              }
            >
              <title>
                {incidentLabel(e.type)} · {rows[e.start].k}–{rows[e.end].k}
              </title>
            </rect>
          )
        })}
        <path d={"M" + at + " 2V22"} className="cursor" />
      </svg>
      {plots.map(({ id, title }, i) => {
        if (id === "splot" && !charts[i]) return null
        const p = charts[i],
          channel = [cv, mv][i]
        return (
          <section key={id}>
            <div className="row between wrap graph-head">
              {channel ? (
                <div className="row">
                  <b>{i ? "MV" : "CV"}</b>
                  <Choice
                    id={i ? "mv" : "cv"}
                    label={title}
                    options={channel.labels}
                    index={channel.index}
                    onChange={channel.select}
                  />
                  <small>{i ? tr("单步限幅比", "Move / step limit") : channel.unit(channel.index)}</small>
                </div>
              ) : (
                <div className="row">
                  <b>{title}</b>
                  <small>{i === 2 ? "symlog" : "ms"}</small>
                </div>
              )}
              <div className="row wrap graph-values">
                {p?.series.map(({ key, title, color, dash }) => (
                  <span key={key}>
                    {p.series.length > 1 && (
                      <>
                        <i style={{ borderColor: color, borderTopStyle: dash ? "dashed" : "solid" }} />
                        {title}
                      </>
                    )}
                    <b>{fmt(current[key], i === 3 ? 2 : 4)}</b>
                  </span>
                ))}
              </div>
            </div>
            {!p ? (
              <p className="absent">
                {tr(`所选范围内没有可用的${title}数据`, `${title} · No data in this window`)}
              </p>
            ) : (
              <svg
                id={id}
                width={width}
                height={p.bottom + 28}
                onClick={jump}
                role="img"
                aria-label={title + tr("随原始步的变化", " by original step")}
              >
                {p.ticks.map((t, j) => (
                  <g key={j}>
                    <path d={"M" + left + " " + t.y + "H" + right} className="gridline" />
                    <text x={left - 8} y={t.y + 4} textAnchor="end">
                      {t.text}
                    </text>
                  </g>
                ))}
                {labels.map((k, j) => (
                  <g key={k}>
                    <path d={"M" + x(k) + " 8V" + p.bottom} strokeDasharray="2 4" className="gridline" />
                    <text
                      x={x(k)}
                      y={p.bottom + 20}
                      textAnchor={!span ? "middle" : j === 0 ? "start" : j === ticks ? "end" : "middle"}
                    >
                      {k}
                    </text>
                  </g>
                ))}
                {p.paths
                  .map(({ d, dots }, j) => {
                    const line = p.series[j]
                    return (
                      <g key={line.key}>
                        <path
                          d={d}
                          fill="none"
                          stroke={line.color}
                          strokeDasharray={line.dash}
                          strokeWidth={line.limit ? 1 : 2}
                          strokeLinejoin="round"
                        />
                        {dots.map(([a, b], n) => (
                          <circle key={n} cx={a} cy={b} r={2} fill={line.color} />
                        ))}
                      </g>
                    )
                  })
                  .reverse()}
                {width > 460 &&
                  p.series.length > 1 &&
                  p.tags.map(({ index, y, labelY }) => (
                    <g key={index}>
                      <path
                        d={"M" + right + " " + y + "l8 " + (labelY - y) + "h8"}
                        stroke={p.series[index].color}
                        fill="none"
                      />
                      <text x={right + 20} y={labelY + 4} className="series-name">
                        {p.series[index].title}
                      </text>
                    </g>
                  ))}
                <path d={"M" + at + " 4V" + p.bottom} className="cursor" />
                {p.series.map((line) => {
                  const n = current[line.key]
                  return n == null ? null : (
                    <circle
                      key={line.key}
                      cx={at}
                      cy={p.y(n)}
                      r={4}
                      fill={line.color}
                      stroke="var(--background)"
                      strokeWidth={1.5}
                    />
                  )
                })}
              </svg>
            )}
          </section>
        )
      })}
    </div>
  )
}
