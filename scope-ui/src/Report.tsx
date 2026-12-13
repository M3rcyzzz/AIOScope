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
  isCV,
  reading,
  sampleTime,
  severity,
  type Incident,
  type Recording,
  type Step,
} from "./flight"
import { ReportPlot } from "./ReportPlot"
import { MobileBar, ShellProvider, ThemeItem, WorkspaceHeader } from "./shell"
import { AntTag, Button, Choice, Empty, Grid, Modal, Panel, Tool } from "./ui"

const pages = ["决策时间线", "单步数据", "模型与通道"]
const icons = [Activity, Braces, Cpu]
type Channels = ReturnType<typeof channels>

function Stats({ data }: { data: Recording }) {
  const { rows, first, last } = data
  const total = last - first + 1
  const times = rows
    .filter((r) => !r.error)
    .map((r) => r.ms)
    .sort((a, b) => a - b)
  const ack = rows.filter((r) => r.applied).length
  const unconfirmed = rows.filter((r) => r.sent && !r.applied).length
  const shadowOnly = rows.every((r) => r.mode === "shadow" && !r.applied && !r.sent)
  const changed = rows.filter((r) => r.flags["服务调整"] || r.flags["执行差异"]).length
  const poor = rows.filter((r) =>
    ["质量异常", "测量缺失", "测量未更新", "回执质量异常", "非有限值"].some((k) => r.flags[k]),
  ).length
  return (
    <dl className="flight-stats">
      {[
        [
          "记录步数",
          rows.length,
          " / " + total,
          total > rows.length ? "缺少 " + (total - rows.length) + " 步" : "窗口内无缺口",
        ],
        [
          "有执行回执",
          ack,
          "步",
          shadowOnly
            ? "影子模式，仅生成建议"
            : unconfirmed
              ? unconfirmed + " 步已发送未确认"
              : ack === rows.length
                ? "每步均有回执"
                : "未见缺失的执行回执",
        ],
        ["动作有差异", changed, "步", "建议、发送与回执对照"],
        ["数据质量异常", poor, "步", rows.length - times.length + " 步推理异常"],
        ["推理耗时 P95", fmt(times[Math.ceil(times.length * 0.95) - 1], 2), "ms", "主机调用计时"],
      ].map(([label, value, unit, hint]) => (
        <div key={label}>
          <dt>{label}</dt>
          <dd>
            <strong>{value}</strong> {unit}
          </dd>
          <dd>{hint}</dd>
        </div>
      ))}
    </dl>
  )
}

function explain(r: Step, { cv, mv }: Channels, selected: number) {
  if (r.error) return r.error
  const f = r.flags
  const adjustment = f["服务调整"]
  const difference = f["执行差异"]
  if (adjustment?.length) {
    const i = adjustment.includes(selected) ? selected : adjustment[0]
    return (
      mv.labels[i] + "的模型建议为 " + fmt(r.proposed?.[i], 4) + "，服务发送了 " + fmt(r.sent?.[i], 4) + "。"
    )
  }
  if (difference?.length) {
    const i = difference.includes(selected) ? selected : difference[0]
    return (
      mv.labels[i] +
      "的执行回执为 " +
      fmt(r.applied?.[i], 4) +
      "，与" +
      (r.sent ? "发送值" : "模型建议") +
      "不同。"
    )
  }
  if (f["测量缺失"]) return f["测量缺失"].map((i) => cv.labels[i]).join("、") + "缺测，曲线在此处断开。"
  if (f["回执标识不符"] || f["反馈维度不符"]) return "反馈与本次请求不匹配，已从动作对照中排除。"
  if (f["设定变更"]) {
    const i = f["设定变更"][0]
    return (
      cv.labels[i] +
      "的设定从 " +
      fmt(r.cv_prev_target?.[i], 4) +
      " 调整至 " +
      fmt(r.cv_target?.[i], 4) +
      "。"
    )
  }
  return (
    r.applied_context?.reason ||
    r.sent_context?.reason ||
    r.reason ||
    (r.applied
      ? "推理服务提供了执行回执。"
      : !r.sent && r.mode === "shadow"
        ? "影子模式仅生成建议，无需执行回执。"
        : "没有执行回执，无法确认建议是否被采纳。")
  )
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
  if (r.error) return <Empty title="推理异常" detail={r.error} />
  return (
    <>
      <section>
        <h2>受控变量</h2>
        <Grid
          headers={["通道", "测量", "设定", "下界", "上界", ...(r.surprise ? ["预测偏差"] : []), "单位"]}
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
        <h2>操纵变量</h2>
        <Grid
          headers={["通道", "模型建议", "服务发送", "执行回执", "下步观测位移", "当前位置", "位置单位"]}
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
      <small>
        前四项动作以单步变化限幅为单位，位置使用通道单位。{r.surprise && "预测偏差来自 M3 内部编码。"}
      </small>
    </>
  )
}

function Metadata({ data }: { data: Recording }) {
  const { session, rows, runtime } = data
  return (
    <div className="stack flight-details">
      <Panel>
        <h2>模型与通道</h2>
        <Facts
          pairs={[
            ["模型 SHA-256", <code>{session.model}</code>],
            ["启动配置", runtime.launch && launchLabel(runtime.launch, rows[0].phase)],
            ["权重文件 SHA-256", runtime.launch && <code>{runtime.launch.sha256}</code>],
            ["会话", <code>{session.episode}</code>],
            ["首条记录", sampleTime(rows[0])],
            ["末条记录", sampleTime(rows.at(-1)!)],
            ["CPU 线程", runtime.threads],
            ["接入前步数", runtime.attached_after],
            ["会话记录", session.calls + " 步"],
            ["当前窗口", rows.length + " 步"],
            ["批次通道", data.lane],
          ]}
        />
      </Panel>
      <Panel>
        <h2>通道定义与运行信息</h2>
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
          <Tool label="上一页事件" disabled={!page} onClick={() => setPage(page - 1)}>
            <ChevronLeft />
          </Tool>
          <small>
            {page + 1} / {pages}
          </small>
          <Tool label="下一页事件" disabled={page === pages - 1} onClick={() => setPage(page + 1)}>
            <ChevronRight />
          </Tool>
        </div>
      )}
      <SidebarMenu id="events" className="runs" ref={listRef}>
        {selected.slice(page * size, (page + 1) * size).map((e) => {
          const range = rows[e.start].k + (e.end > e.start ? "–" + rows[e.end].k : "")
          const labels = isCV(e.type) ? names.cv.labels : names.mv.labels
          const detail = e.channels.length
            ? e.channels.map((i) => labels[i]).join("、")
            : sampleTime(rows[e.start]).slice(11)
          return (
            <SidebarMenuItem key={e.type + e.start}>
              <SidebarMenuButton
                isActive={focused === e}
                title={e.type + " · " + detail}
                aria-label={e.type + " " + range}
                onClick={() => go(e)}
              >
                <span className="incident-text">
                  <b>{e.type}</b>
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
  const { state, isMobile, setOpenMobile, openMobile } = useSidebar()
  const expanded = isMobile || state === "expanded"
  const names = useMemo(() => channels(data), [data])
  const stats = useMemo(() => <Stats data={data} />, [data])
  const events = useMemo(() => groupEvents(rows), [rows])
  const types = useMemo(() => ["全部类型", ...new Set(events.map((e) => e.type))], [events])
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
        原始步 {r.k}
      </h2>
      <div className="row controls">
        <Tool id="left" label="上一步" disabled={cursor === 0} onClick={() => step(cursor - 1)}>
          <ChevronLeft />
        </Tool>
        <Tool
          id="right"
          label="下一步"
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
                <SidebarMenuItem key={label}>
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
                事件 · {selected.length}
              </div>
              {events.length ? (
                <>
                  <div className="flight-filter">
                    <Choice
                      label="事件筛选"
                      id="filter"
                      options={types}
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
                <p className="flight-filter">当前窗口没有识别到事件。</p>
              )}
            </>
          )}
        </SidebarContent>
        <SidebarFooter>
          <SidebarMenu>
            <SidebarMenuItem>
              <SidebarMenuButton
                tooltip="读图说明"
                aria-label="读图说明"
                onClick={() => {
                  setOpenMobile(false)
                  setHelp(true)
                }}
              >
                <CircleHelp />
                <span>读图说明</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
            <ThemeItem />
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
                  {session.ended ? "已结束" : "未见结束标记"}
                </AntTag>
              </div>
              <div className="row wrap context">
                <span>
                  {data.runtime.arch === "aio_m2_omniplan" ? "M2 OmniPlan" : "M3 OmniFound"} · 离线报告
                </span>
                <i />
                <span>
                  {rows[0].source ? "样本时间" : "主机时间"} {sampleTime(rows[0]).slice(0, 19)} UTC
                </span>
                <i />
                <span>批次通道 {data.lane}</span>
                {data.runtime.launch && <span>{launchLabel(data.runtime.launch, rows[0].phase)}</span>}
                <i />
                <span>
                  原始步 {data.first}–{data.last}
                </span>
                {!!data.runtime.attached_after && <span>接入前已运行 {data.runtime.attached_after} 步</span>}
                {(data.first > 0 || data.last + 1 < session.expected) && (
                  <span>会话共记录 {session.calls} 步</span>
                )}
              </div>
            </div>
            {page === 0 && (
              <Button
                id="save"
                icon={<Download />}
                onClick={() => csv(rows.slice(first, last + 1), session.episode, cv, mv)}
                title={"导出当前通道，原始步 " + rows[first].k + "–" + rows[last].k}
              >
                导出 CSV
              </Button>
            )}
          </header>
          {page === 0 && (
            <>
              {stats}
              <div className="flight-body">
                <Panel className="flight-plot">
                  <div className="row between wrap">
                    <h2>决策时间线</h2>
                    <div className="row wrap">
                      <div className="seg">
                        <Button id="all" variant="ghost" aria-pressed={!zoom} onClick={() => setZoom(false)}>
                          全程
                        </Button>
                        <Button id="zoom" variant="ghost" aria-pressed={zoom} onClick={() => setZoom(true)}>
                          前后 20 步
                        </Button>
                      </div>
                      <div className="row controls">
                        <Tool
                          label="上个事件"
                          id="back"
                          disabled={!selected.length}
                          onClick={() => cycle(-1)}
                        >
                          <SkipBack />
                        </Tool>
                        <Tool label="下个事件" id="next" disabled={!selected.length} onClick={() => cycle(1)}>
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
                  <small>横轴为原始步号。点击曲线或按左右方向键选步，空白处表示没有连续读数。</small>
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
                            {type}
                          </AntTag>
                        ))}
                      </div>
                    )}
                    <p>{explain(r, names, mv)}</p>
                  </div>
                  <section>
                    <h3>{names.mv.labels[mv] || "操纵变量"} · 动作对照</h3>
                    <Facts
                      pairs={[
                        ["模型建议", fmt(actions.proposed, 6)],
                        ["服务发送", fmt(actions.sent, 6)],
                        ["执行回执", fmt(actions.applied, 6)],
                        ["下步观测位移", fmt(actions.observed, 6)],
                        ["当前位置", fmt(r.mv_pos?.[mv], 4) + " " + names.mv.unit(mv)],
                      ]}
                    />
                  </section>
                  <section>
                    <h3>调用信息</h3>
                    <Facts
                      pairs={[
                        ["请求", r.rid || "—"],
                        ["运行模式", modes[r.mode]],
                        ["数据质量", quality[r.quality]],
                        ["调用耗时", fmt(r.ms, 3) + " ms"],
                        ["批号", r.batch],
                        ["阶段", r.phase],
                        ["执行来源", r.applied && actors[r.applied_context?.actor || "unknown"]],
                        ["调用至回执记录", r.applied && fmt(r.applied_after_ms, 3) + " ms"],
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
                    查看本步数据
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
                  {sampleTime(r)} · {r.rid || "未提供请求标识"}
                </small>
              </div>
              <CnTabs
                value={tab}
                onValueChange={setTab}
                items={[
                  {
                    key: "signals",
                    label: "全部通道",
                    children: (
                      <div className="stack">
                        <ChannelsView r={r} names={names} />
                      </div>
                    ),
                  },
                  {
                    key: "raw",
                    label: "原始记录",
                    children: <pre id="json">{JSON.stringify(r, null, 2)}</pre>,
                  },
                ]}
              />
            </div>
          )}
          {page === 2 && <Metadata data={data} />}
          <small className="flight-foot">
            回执由推理服务提供。下步观测位移由相邻位置计算，不能证明设备执行了建议。报告只含所选时间窗和批次通道，完整精度以原始记录为准。
          </small>
        </div>
      </SidebarInset>
      {help && (
        <Modal title="读图说明" description="AIO 推理记录 · 离线报告" close={() => setHelp(false)}>
          <p>
            原始步从 0 开始。按左右方向键逐步查看，或从侧栏选择事件。相邻且涉及相同通道的同类事件合并显示。
          </p>
          <p>
            横轴采用记录里的原始步号。测量缺失、时间异常、工况切换和记录缺口会断开对应曲线。区域上下界用阈值线表示。
          </p>
          <p>
            建议、发送、执行回执和下步观测位移以单步变化限幅为单位。
            {data.runtime.arch !== "aio_m2_omniplan" && "预测偏差来自 M3 内部编码，单独出现时无法判断故障。"}
            推理 P95 排除失败调用，计时没有强制同步 GPU。
          </p>
          <p>
            导出的 CSV 覆盖当前曲线窗口及所选 CV 和 MV
            通道。时间以纳秒记录，有样本时间时优先使用，否则使用主机时间。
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
    <Empty title="无法打开推理记录" detail="报告缺少有效的记录。请从原始 .flight 文件重新生成报告。" />
  )
}
