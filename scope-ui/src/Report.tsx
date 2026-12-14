import { tr, locale, serverText } from "./i18n"
import { useEffect, useMemo, useRef, useState, type ReactNode } from "react"
import {
  Activity,
  Braces,
  ChevronLeft,
  ChevronRight,
  CircleHelp,
  Cpu,
  Download,
  SkipBack,
  SkipForward,
} from "lucide-react"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
  SidebarMenu,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarInset,
  useSidebar,
} from "@tier0/ui/sidebar"
import CnTabs from "@tier0/components/cn-tabs"
import { actors, fmt, launchLabel, modes, quality } from "./data"
import {
  channels,
  csv,
  groupEvents,
  incidentLabel,
  isCV,
  reading,
  sampleTime,
  severity,
  type Incident,
  type Recording,
  type Step,
} from "./flight"
import { ReportPlot } from "./ReportPlot"
import { MobileBar, ShellProvider, WorkspaceHeader } from "./shell"
import { AntTag, Button, Choice, Empty, Grid, Modal, Panel, Tool } from "./ui"

const icons = [Activity, Braces, Cpu]
type Channels = ReturnType<typeof channels>

const steps = (count: number) => tr(`${count} 步`, `${count} ${count === 1 ? "step" : "steps"}`)
const onlyAdvice = (r: Step) => !r.applied && !r.sent && (r.reason === "scope_shadow" || r.mode === "shadow")

function Stats({ data }: { data: Recording }) {
  const { rows, first, last } = data
  const total = last - first + 1
  const times = rows
    .filter((r) => !r.error)
    .map((r) => r.ms)
    .sort((a, b) => a - b)
  const ack = rows.filter((r) => r.applied).length
  const unconfirmed = rows.filter((r) => r.sent && !r.applied).length
  const shadowOnly = rows.every(onlyAdvice)
  const changed = rows.filter((r) => r.flags["服务调整"] || r.flags["执行差异"]).length
  const poor = rows.filter((r) =>
    ["质量异常", "测量缺失", "测量未更新", "回执质量异常", "非有限值"].some((k) => r.flags[k]),
  ).length
  return (
    <dl className="flight-stats">
      {[
        [
          tr("记录步数", "Recorded steps"),
          rows.length,
          " / " + total,
          total > rows.length
            ? tr(`缺少 ${total - rows.length} 步`, `${steps(total - rows.length)} missing`)
            : tr("窗口内无缺口", "No gaps in this window"),
        ],
        [
          tr("有执行回执", "Confirmed"),
          ack,
          tr("步", ack === 1 ? "step" : "steps"),
          shadowOnly
            ? tr("影子模式", "Shadow mode")
            : unconfirmed
              ? tr(`${unconfirmed} 步已发送未确认`, `${unconfirmed} sent without confirmation`)
              : "",
        ],
        [tr("动作有差异", "Move differences"), changed, tr("步", changed === 1 ? "step" : "steps")],
        [
          tr("数据质量异常", "Data quality issues"),
          poor,
          tr("步", poor === 1 ? "step" : "steps"),
          tr(
            `${rows.length - times.length} 步推理异常`,
            `${rows.length - times.length} inference ${rows.length - times.length === 1 ? "error" : "errors"}`,
          ),
        ],
        [tr("推理耗时 P95", "P95 latency"), fmt(times[Math.ceil(times.length * 0.95) - 1], 2), "ms"],
      ].map(([label, value, unit, hint]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>
            <strong>{value}</strong> {unit}
          </dd>
          {hint && <dd>{hint}</dd>}
        </div>
      ))}
    </dl>
  )
}

function stepStatus(r: Step, { cv, mv }: Channels, selected: number) {
  if (r.error) return serverText(r.error)
  const f = r.flags
  const adjustment = f["服务调整"]
  const difference = f["执行差异"]
  if (adjustment?.length) {
    const i = adjustment.includes(selected) ? selected : adjustment[0]
    return (
      mv.labels[i] +
      tr(" · 建议 ", " · Proposed ") +
      fmt(r.proposed?.[i], 4) +
      tr(" → 发送 ", " → sent ") +
      fmt(r.sent?.[i], 4)
    )
  }
  if (difference?.length) {
    const i = difference.includes(selected) ? selected : difference[0]
    return (
      mv.labels[i] +
      (r.sent ? tr(" · 发送 ", " · Sent ") : tr(" · 建议 ", " · Proposed ")) +
      fmt((r.sent || r.proposed)?.[i], 4) +
      tr(" → 回执 ", " → applied ") +
      fmt(r.applied?.[i], 4)
    )
  }
  if (f["测量缺失"]?.length)
    return f["测量缺失"].map((i) => cv.labels[i]).join(tr("、", ", ")) + tr(" · 缺测", " · Missing reading")
  if (f["回执标识不符"] || f["反馈维度不符"]) return tr("回执不匹配 · 已排除", "Unmatched feedback excluded")
  if (f["设定变更"]?.length) {
    const i = f["设定变更"][0]
    return (
      cv.labels[i] +
      tr(" · 目标 ", " · Setpoint ") +
      fmt(r.cv_prev_target?.[i], 4) +
      " → " +
      fmt(r.cv_target?.[i], 4) +
      " " +
      cv.unit(i)
    )
  }
  const reason = [r.applied_context?.reason, r.sent_context?.reason, r.reason].find(
    (v) => v && v !== "scope_shadow",
  )
  return reason
    ? serverText(reason)
    : r.applied
      ? tr("已收到执行回执", "Execution confirmed")
      : onlyAdvice(r)
        ? tr("仅建议", "Advice only")
        : tr("执行未确认", "Execution unconfirmed")
}

function Facts({ pairs }: { pairs: [string, ReactNode][] }) {
  return (
    <dl className="flight-facts">
      {pairs.map(
        ([label, value]) =>
          value != null &&
          value !== "" && (
            <div key={label}>
              <dt>{label}</dt>
              <dd>{value}</dd>
            </div>
          ),
      )}
    </dl>
  )
}

function ChannelsView({ r, names }: { r: Step; names: Channels }) {
  if (r.error) return <Empty title={tr("推理异常", "Inference error")} detail={serverText(r.error)} />
  return (
    <>
      <section>
        <h2>{tr("受控变量", "Controlled variables")}</h2>
        <Grid
          headers={[
            tr("通道", "Channel"),
            tr("测量", "Measured"),
            tr("设定", "Setpoint"),
            tr("下界", "Lower limit"),
            tr("上界", "Upper limit"),
            ...(r.surprise ? [tr("M3 预测偏差", "M3 prediction error")] : []),
            tr("单位", "Unit"),
          ]}
          rows={names.cv.labels.map((name, i) => {
            const v = reading(r, i, 0)
            return [
              name,
              fmt(v.cv, 6),
              fmt(v.sp, 6),
              fmt(v.lower, 6),
              fmt(v.upper, 6),
              ...(r.surprise ? [fmt(v.surprise, 6)] : []),
              names.cv.unit(i),
            ]
          })}
        />
      </section>
      <section>
        <h2>{tr("操纵变量 · 归一化动作", "Manipulated variables · Normalized moves")}</h2>
        <Grid
          headers={[
            tr("通道", "Channel"),
            tr("模型建议", "Model proposal"),
            tr("服务发送", "Sent by service"),
            tr("执行回执", "Applied"),
            tr("下步观测位移", "Next observed move"),
            tr("当前位置", "Current position"),
            tr("位置单位", "Position unit"),
          ]}
          rows={names.mv.labels.map((name, i) => {
            const v = reading(r, 0, i)
            return [
              name,
              fmt(v.proposed, 6),
              fmt(v.sent, 6),
              fmt(v.applied, 6),
              fmt(v.observed, 6),
              fmt(r.mv_pos?.[i], 4),
              names.mv.unit(i),
            ]
          })}
        />
      </section>
    </>
  )
}

function Metadata({ data }: { data: Recording }) {
  const { session, rows, runtime } = data
  return (
    <div className="stack flight-details">
      <Panel>
        <h2>{tr("模型与通道", "Model & channels")}</h2>
        <Facts
          pairs={[
            [tr("模型 SHA-256", "Model SHA-256"), <code>{session.model}</code>],
            [tr("启动配置", "Launch settings"), runtime.launch && launchLabel(runtime.launch, rows[0].phase)],
            [
              tr("权重文件 SHA-256", "Weights SHA-256"),
              runtime.launch && <code>{runtime.launch.sha256}</code>,
            ],
            [tr("会话", "Session"), <code>{session.episode}</code>],
            [tr("首条记录", "First record"), sampleTime(rows[0])],
            [tr("末条记录", "Last record"), sampleTime(rows.at(-1)!)],
            [tr("CPU 线程", "CPU threads"), runtime.threads],
            [tr("接入前步数", "Steps before attachment"), runtime.attached_after],
            [tr("会话记录", "Session total"), steps(session.calls)],
            [tr("当前窗口", "Current window"), steps(rows.length)],
            [tr("批次通道", "Batch lane"), data.lane],
          ]}
        />
      </Panel>
      <Panel>
        <h2>{tr("通道定义与运行信息", "Channel definitions and runtime details")}</h2>
        <pre id="meta">{JSON.stringify({ ...data, rows: undefined }, null, 2)}</pre>
      </Panel>
    </div>
  )
}

// Keep the full selection for charts, navigation and CSV. Bound the number
// of mounted sidebar controls on captures with rapidly alternating events.
function IncidentList({
  selected,
  names,
  rows,
  focused,
  go,
}: {
  selected: Incident[]
  names: Channels
  rows: Step[]
  focused?: Incident
  go: (event: Incident) => void
}) {
  const size = 64
  const pages = Math.ceil(selected.length / size)
  const [page, setPage] = useState(0)
  const listRef = useRef<HTMLUListElement>(null)
  useEffect(() => {
    if (focused) setPage(Math.floor(selected.indexOf(focused) / size))
  }, [focused, selected])
  useEffect(() => {
    const list = listRef.current
    if (!list) return
    const item = list.querySelector<HTMLElement>('[data-active="true"]')
    if (!item) {
      list.scrollTop = 0
      return
    }
    const box = list.getBoundingClientRect(),
      active = item.getBoundingClientRect()
    if (active.top < box.top) list.scrollTop += active.top - box.top
    else if (active.bottom > box.bottom) list.scrollTop += active.bottom - box.bottom
  }, [page, focused])
  return (
    <>
      {pages > 1 && (
        <div className="row between flight-filter">
          <Tool
            label={tr("上一页事件", "Previous event page")}
            disabled={!page}
            onClick={() => setPage(page - 1)}
          >
            <ChevronLeft />
          </Tool>
          <small>
            {page + 1} / {pages}
          </small>
          <Tool
            label={tr("下一页事件", "Next event page")}
            disabled={page === pages - 1}
            onClick={() => setPage(page + 1)}
          >
            <ChevronRight />
          </Tool>
        </div>
      )}
      <SidebarMenu id="events" className="runs" ref={listRef}>
        {selected.slice(page * size, (page + 1) * size).map((e) => {
          const range = rows[e.start].k + (e.end > e.start ? "–" + rows[e.end].k : "")
          const labels = isCV(e.type) ? names.cv.labels : names.mv.labels
          const detail = e.channels.length
            ? e.channels.map((i) => labels[i]).join(tr("、", ", "))
            : sampleTime(rows[e.start]).slice(11)
          return (
            <SidebarMenuItem key={e.type + e.start}>
              <SidebarMenuButton
                isActive={focused === e}
                title={incidentLabel(e.type) + " · " + detail}
                aria-label={incidentLabel(e.type) + " " + range}
                onClick={() => go(e)}
              >
                <span className="incident-text">
                  <b>{incidentLabel(e.type)}</b>
                  <small>{detail}</small>
                </span>
                <span className="incident-step">{range}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )
        })}
      </SidebarMenu>
    </>
  )
}

function ReportView({ data }: { data: Recording }) {
  const { rows, session } = data
  const language = locale()
  const pages = [
    tr("决策时间线", "Decision timeline"),
    tr("单步数据", "Step details"),
    tr("模型与通道", "Model & channels"),
  ]
  const { state, isMobile, setOpenMobile, openMobile } = useSidebar()
  const expanded = isMobile || state === "expanded"
  const names = useMemo(() => channels(data), [data])
  const stats = useMemo(() => <Stats data={data} />, [data, language])
  const events = useMemo(() => groupEvents(rows), [rows])
  const types = useMemo(() => ["", ...new Set(events.map((e) => e.type))], [events])
  const [filter, setFilter] = useState(0)
  const selected = useMemo(
    () => (filter ? events.filter((e) => e.type === types[filter]) : events),
    [filter, events, types],
  )
  const [cursor, setCursor] = useState(() => {
    const focus = rows.findIndex((r) => r.k === data.focus)
    return focus >= 0
      ? focus
      : ((events.find((e) => e.type !== "设定变更") || events[0])?.start ?? rows.length - 1)
  })
  const [active, setActive] = useState<Incident>()
  const [cv, setCV] = useState(
    () => events.find((e) => isCV(e.type) && e.start <= cursor && cursor <= e.end)?.channels[0] ?? 0,
  )
  const [mv, setMV] = useState(() => {
    const actions = events.filter((e) => !isCV(e.type) && e.channels.length)
    return (actions.find((e) => e.start <= cursor && cursor <= e.end) || actions[0])?.channels[0] ?? 0
  })
  const [page, setPage] = useState(0)
  const [help, setHelp] = useState(false)
  const [zoom, setZoom] = useState(false)
  const [tab, setTab] = useState("signals")
  const r = rows[cursor]
  // Zoom is measured in original steps, even across lost calls.
  const first = zoom ? rows.findIndex((row) => row.k >= r.k - 20) : 0
  const end = zoom ? rows.findIndex((row) => row.k > r.k + 20) : -1
  const last = end === -1 ? rows.length - 1 : end - 1
  const focused =
    active && selected.includes(active) ? active : selected.find((e) => e.start <= cursor && cursor <= e.end)
  const actions = reading(r, cv, mv)
  function navigate(index: number) {
    setPage(index)
    setOpenMobile(false)
    window.scrollTo(0, 0)
  }
  function step(index: number) {
    setCursor(Math.max(0, Math.min(rows.length - 1, index)))
    setActive(undefined)
  }
  function go(event: Incident, close = true) {
    setActive(event)
    setCursor(event.start)
    if (event.channels.length) (isCV(event.type) ? setCV : setMV)(event.channels[0])
    if (close || page !== 0) navigate(0)
  }
  function cycle(direction: number) {
    const index = focused ? selected.indexOf(focused) : -1
    if (index >= 0) go(selected[(index + direction + selected.length) % selected.length], false)
    else if (direction === 1) go(selected.find((e) => e.start > cursor) ?? selected[0], false)
    else go([...selected].reverse().find((e) => e.end < cursor) ?? selected.at(-1)!, false)
  }
  useEffect(() => {
    if (help || openMobile || page === 2) return
    function onKey(e: KeyboardEvent) {
      if (
        e.defaultPrevented ||
        e.isComposing ||
        document.querySelector('[role="listbox"]') ||
        e.metaKey ||
        e.ctrlKey ||
        e.altKey ||
        e.shiftKey ||
        (e.target instanceof Element &&
          e.target.closest(
            'input,textarea,select,[role="dialog"],[role="listbox"],[role="combobox"],[role="tablist"],[role="slider"],[contenteditable]',
          ))
      )
        return
      if (e.key === "ArrowRight" || e.key === "ArrowLeft") {
        e.preventDefault()
        step(cursor + (e.key === "ArrowRight" ? 1 : -1))
      }
    }
    window.addEventListener("keydown", onKey)
    return () => window.removeEventListener("keydown", onKey)
  }, [cursor, page, help, openMobile])
  const stepper = (
    <div className="row between">
      <h2 id="step" aria-live="polite">
        {tr(`原始步 ${r.k}`, `Original step ${r.k}`)}
      </h2>
      <div className="row controls">
        <Tool
          id="left"
          label={tr("上一步", "Previous step")}
          disabled={cursor === 0}
          onClick={() => step(cursor - 1)}
        >
          <ChevronLeft />
        </Tool>
        <Tool
          id="right"
          label={tr("下一步", "Next step")}
          disabled={cursor === rows.length - 1}
          onClick={() => step(cursor + 1)}
        >
          <ChevronRight />
        </Tool>
      </div>
    </div>
  )

  return (
    <>
      <Sidebar collapsible="icon" className="navigation">
        <WorkspaceHeader />
        <SidebarContent>
          <SidebarMenu>
            {pages.map((label, i) => {
              const Icon = icons[i]
              return (
                <SidebarMenuItem key={i}>
                  <SidebarMenuButton
                    tooltip={label}
                    aria-label={label}
                    isActive={page === i}
                    onClick={() => navigate(i)}
                  >
                    <Icon />
                    <span>{label}</span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              )
            })}
          </SidebarMenu>
          {expanded && (
            <>
              <div className="group-title" id="count">
                {tr("事件", "Events")} · {selected.length}
              </div>
              {events.length ? (
                <>
                  <div className="flight-filter">
                    <Choice
                      label={tr("事件筛选", "Filter events")}
                      id="filter"
                      options={types.map((type) =>
                        type ? incidentLabel(type) : tr("全部类型", "All types"),
                      )}
                      index={filter}
                      onChange={(i) => {
                        setFilter(i)
                        go(i ? events.find((e) => e.type === types[i])! : events[0])
                      }}
                    />
                  </div>
                  <IncidentList
                    selected={selected}
                    names={names}
                    rows={rows}
                    focused={focused}
                    go={go}
                    key={filter}
                  />
                </>
              ) : (
                <div className="flight-filter" role="status">
                  {tr("暂无事件", "No events")}
                </div>
              )}
            </>
          )}
        </SidebarContent>
        <SidebarFooter>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                tooltip={tr("读图说明", "Chart guide")}
                aria-label={tr("读图说明", "Chart guide")}
                onClick={() => {
                  setOpenMobile(false)
                  setHelp(true)
                }}
              >
                <CircleHelp />
                <span>{tr("读图说明", "Chart guide")}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          </SidebarMenu>
        </SidebarFooter>
      </Sidebar>
      <SidebarInset className="stage">
        <MobileBar page={pages[page]} />
        <div className="workspace stack flight">
          <header className="row between wrap">
            <div className="identity">
              <div className="row wrap">
                <h1>{session.stream}</h1>
                <AntTag theme={session.ended ? "success" : "warning"}>
                  {session.ended ? tr("已结束", "Ended") : tr("未见结束标记", "No end marker")}
                </AntTag>
              </div>
              <div className="row wrap context">
                <span>
                  {data.runtime.arch === "aio_m2_omniplan" ? "M2 OmniPlan" : "M3 OmniFound"} ·{" "}
                  {tr("离线报告", "Offline report")}
                </span>
                <i />
                <span>
                  {rows[0].source ? tr("样本时间", "Sample time") : tr("主机时间", "Host time")}{" "}
                  {sampleTime(rows[0]).slice(0, 19)} UTC
                </span>
                <i />
                <span>
                  {tr("批次通道", "Batch lane")} {data.lane}
                </span>
                {data.runtime.launch && <span>{launchLabel(data.runtime.launch, rows[0].phase)}</span>}
                <i />
                <span>
                  {tr("原始步", "Steps")} {data.first}–{data.last}
                </span>
                {!!data.runtime.attached_after && (
                  <span>
                    {tr(
                      `接入前已运行 ${data.runtime.attached_after} 步`,
                      `${steps(data.runtime.attached_after)} before attachment`,
                    )}
                  </span>
                )}
                {(data.first > 0 || data.last + 1 < session.expected) && (
                  <span>{tr(`会话共记录 ${session.calls} 步`, `${steps(session.calls)} recorded`)}</span>
                )}
              </div>
            </div>
            {page === 0 && (
              <Button
                id="save"
                icon={<Download />}
                onClick={() => csv(rows.slice(first, last + 1), session.episode, cv, mv)}
                title={
                  tr("导出当前通道，原始步 ", "Export selected channels, steps ") +
                  rows[first].k +
                  "–" +
                  rows[last].k
                }
              >
                {tr("导出 CSV", "Export CSV")}
              </Button>
            )}
          </header>
          {page === 0 && (
            <>
              {stats}
              <div className="flight-body">
                <Panel className="flight-plot">
                  <div className="row between wrap">
                    <h2>{tr("决策时间线", "Decision timeline")}</h2>
                    <div className="row wrap">
                      <div className="seg">
                        <Button id="all" variant="ghost" aria-pressed={!zoom} onClick={() => setZoom(false)}>
                          {tr("全程", "Full run")}
                        </Button>
                        <Button id="zoom" variant="ghost" aria-pressed={zoom} onClick={() => setZoom(true)}>
                          {tr("前后 20 步", "±20 steps")}
                        </Button>
                      </div>
                      <div className="row controls">
                        <Tool
                          label={tr("上个事件", "Previous event")}
                          id="back"
                          disabled={!selected.length}
                          onClick={() => cycle(-1)}
                        >
                          <SkipBack />
                        </Tool>
                        <Tool
                          label={tr("下个事件", "Next event")}
                          id="next"
                          disabled={!selected.length}
                          onClick={() => cycle(1)}
                        >
                          <SkipForward />
                        </Tool>
                      </div>
                    </div>
                  </div>
                  <ReportPlot
                    rows={rows}
                    incidents={selected}
                    first={first}
                    last={last}
                    cursor={cursor}
                    select={step}
                    cv={{ ...names.cv, index: cv, select: setCV }}
                    mv={{ ...names.mv, index: mv, select: setMV }}
                  />
                </Panel>
                <Panel className="flight-aside">
                  <div className="flight-selected">
                    {stepper}
                    <small id="time">{sampleTime(r)}</small>
                  </div>
                  <div className="flight-note">
                    {!!Object.keys(r.flags).length && (
                      <div className="row wrap">
                        {Object.keys(r.flags).map((type) => (
                          <AntTag key={type} theme={severity(type)}>
                            {incidentLabel(type)}
                          </AntTag>
                        ))}
                      </div>
                    )}
                    <span className={r.error ? "bad" : ""}>{stepStatus(r, names, mv)}</span>
                  </div>
                  <section>
                    <h3>
                      {names.mv.labels[mv] || tr("操纵变量", "Manipulated variable")} ·{" "}
                      {tr("归一化动作", "Normalized moves")}
                    </h3>
                    <Facts
                      pairs={[
                        [tr("模型建议", "Model proposal"), fmt(actions.proposed, 6)],
                        [tr("服务发送", "Sent by service"), fmt(actions.sent, 6)],
                        [tr("执行回执", "Applied"), fmt(actions.applied, 6)],
                        [tr("下步观测位移", "Next observed move"), fmt(actions.observed, 6)],
                        [
                          tr("当前位置", "Current position"),
                          fmt(r.mv_pos?.[mv], 4) + " " + names.mv.unit(mv),
                        ],
                      ]}
                    />
                  </section>
                  <section>
                    <h3>{tr("调用信息", "Call details")}</h3>
                    <Facts
                      pairs={[
                        [tr("请求", "Request"), r.rid || "—"],
                        [
                          tr("接入端模式", "Source mode"),
                          r.mode === "shadow" ? tr("接入端影子", "Source shadow") : modes[r.mode],
                        ],
                        [
                          tr("本地影子", "Local shadow"),
                          r.reason === "scope_shadow" ? tr("已开启", "On") : null,
                        ],
                        [tr("数据质量", "Data quality"), quality[r.quality]],
                        [tr("调用耗时", "Latency"), fmt(r.ms, 3) + " ms"],
                        [tr("批号", "Batch ID"), r.batch],
                        [tr("阶段", "Phase"), r.phase],
                        [
                          tr("执行来源", "Applied by"),
                          r.applied && actors[r.applied_context?.actor || "unknown"],
                        ],
                        [
                          tr("调用至回执记录", "Time to feedback"),
                          r.applied && fmt(r.applied_after_ms, 3) + " ms",
                        ],
                      ]}
                    />
                  </section>
                  <Button
                    variant="outline"
                    icon={<Braces />}
                    onClick={() => {
                      setTab("raw")
                      navigate(1)
                    }}
                  >
                    {tr("查看本步数据", "View step details")}
                  </Button>
                </Panel>
              </div>
            </>
          )}
          {page === 1 && (
            <div className="stack flight-details">
              <div>
                {stepper}
                <small>
                  {sampleTime(r)} · {r.rid || tr("未提供请求标识", "No request ID")}
                </small>
              </div>
              <CnTabs
                value={tab}
                onValueChange={setTab}
                items={[
                  {
                    key: "signals",
                    label: tr("全部通道", "All channels"),
                    children: (
                      <div className="stack">
                        <ChannelsView r={r} names={names} />
                      </div>
                    ),
                  },
                  {
                    key: "raw",
                    label: tr("原始记录", "Raw record"),
                    children: <pre id="json">{JSON.stringify(r, null, 2)}</pre>,
                  },
                ]}
              />
            </div>
          )}
          {page === 2 && <Metadata data={data} />}
        </div>
      </SidebarInset>
      {help && (
        <Modal
          title={tr("读图说明", "Chart guide")}
          description={tr("AIO 推理记录 · 离线报告", "AIO inference · Offline report")}
          close={() => setHelp(false)}
        >
          <p>
            {tr(
              "原始步从 0 开始。按左右方向键逐步查看，或从侧栏选择事件。相邻且涉及相同通道的同类事件合并显示。",
              "Steps start at 0. Use the arrow keys to move one step at a time or select an event in the sidebar. Consecutive events of the same type and channels are grouped.",
            )}
          </p>
          <p>
            {tr(
              "横轴采用记录里的原始步号。测量缺失、时间异常、工况切换和记录缺口会断开对应曲线。区域上下界用阈值线表示。",
              "The horizontal axis shows original step numbers. Lines break at missing readings, timing errors, changes in operating conditions and gaps in the recording. Threshold lines show range limits.",
            )}
          </p>
          <p>
            {tr(
              "建议、发送、执行回执和下步观测位移以单步变化限幅为单位。下步观测位移由相邻位置计算，不能代替执行回执。",
              "Proposed, sent, applied and observed moves are in units of the per-step limit. Observed moves come from consecutive positions and cannot confirm execution. ",
            )}
            {data.runtime.arch !== "aio_m2_omniplan" &&
              tr(
                "预测偏差来自 M3 内部编码，单独出现时无法判断故障。",
                "Prediction error comes from M3’s internal encoding. It cannot identify a fault by itself. ",
              )}
            {tr(
              "推理 P95 排除失败调用，计时没有强制同步 GPU。",
              "P95 latency excludes failed calls. Timing does not force GPU synchronization.",
            )}
          </p>
          <p>
            {tr(
              "导出的 CSV 覆盖当前曲线窗口及所选 CV 和 MV 通道。时间以纳秒记录，有样本时间时优先使用，否则使用主机时间。",
              "The CSV includes the visible window for the selected CV and MV. Timestamps are in nanoseconds, using sample time when available and host time otherwise.",
            )}
          </p>
        </Modal>
      )}
    </>
  )
}

export default function Report() {
  const data = useMemo(() => {
    try {
      const parsed: Recording = JSON.parse(document.getElementById("data")?.textContent || "")
      if (
        parsed?.session &&
        parsed.spec &&
        parsed.runtime &&
        Array.isArray(parsed.rows) &&
        parsed.rows.length &&
        parsed.rows.every((r) => Number.isSafeInteger(r?.k) && r.flags && typeof r.when === "string")
      )
        return parsed
    } catch {
      // Never try the live API if an offline recording is damaged.
    }
  }, [])
  return data ? (
    <ShellProvider>
      <ReportView data={data} />
    </ShellProvider>
  ) : (
    <Empty
      title={tr("无法打开推理记录", "Cannot open recording")}
      detail={tr(
        "报告缺少有效的记录。请从原始 .flight 文件重新生成报告。",
        "No valid records found. Regenerate the report from the original .flight file.",
      )}
    />
  )
}
