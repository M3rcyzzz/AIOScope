import { tr, locale, serverText } from "./i18n"
import { useEffect, useMemo, useRef, useState } from "react"
import { ControlBanner, Journal, SessionDownload } from "./Mqtt"
import {
  Activity,
  Bookmark,
  Box,
  Cable,
  ChevronLeft,
  ChevronRight,
  CircleAlert,
  Download,
  Pause,
  Play,
  Radio,
  Route,
  RotateCcw,
} from "lucide-react"
import {
  Sidebar,
  SidebarContent,
  SidebarMenu,
  SidebarMenuItem,
  SidebarMenuButton,
  SidebarInset,
  useSidebar,
} from "@tier0/ui/sidebar"
import { Alert } from "@tier0/ui/alert"
import { Skeleton } from "@tier0/ui/skeleton"
import { useFeed } from "./useFeed"
import { Flow } from "./Flow"
import { Launcher } from "./Launcher"
import { Interface } from "./Interface"
import { Chart } from "./Chart"
import { Decision, Recorder } from "./Decision"
import { Variables, TagDetail, Log, Health } from "./Inspect"
import {
  clock,
  elapsed,
  events,
  download,
  saveBlob,
  staleAt,
  candidate,
  outside,
  type State,
  launchLabel,
  isHistorical,
  type Frame,
  type Note,
  type Format,
} from "./data"
import { AntTag, Button, Tool, Modal, Input, Empty } from "./ui"
import { Slider } from "@tier0/ui/slider"
import { MobileBar, ShellProvider, WorkspaceHeader } from "./shell"

const pages = () =>
  [
    tr("推理监控", "Inference monitor"),
    tr("决策追踪", "Decision trace"),
    tr("现场运行", "Operations"),
    tr("模型接口", "Model interface"),
  ] as const
const MONITOR = 0,
  TRACE = 1,
  LAUNCH = 2,
  INTERFACE = 3
const icons = [Activity, Route]
type Feed = ReturnType<typeof useFeed>
function SidebarNav({
  info,
  current,
  page,
  navigate,
  switchRun,
  offline,
}: {
  info?: State
  current?: string
  page: number
  navigate: (n: number) => void
  switchRun: (id: string) => void
  offline: boolean
}) {
  const { setOpenMobile, state, isMobile } = useSidebar()
  const collapsed = state === "collapsed" && !isMobile
  const launcherTitle = info?.launcher?.monitor
    ? tr("现场监控", "Live monitor")
    : tr("现场运行", "Operations")
  function done(fn: () => void) {
    setOpenMobile(false)
    fn()
  }
  return (
    <Sidebar collapsible="icon" className="navigation">
      <WorkspaceHeader />
      <SidebarContent>
        <SidebarMenu>
          {info?.launcher && (
            <SidebarMenuItem>
              <SidebarMenuButton
                tooltip={launcherTitle}
                aria-label={launcherTitle}
                isActive={page === LAUNCH}
                onClick={() => done(() => navigate(LAUNCH))}
              >
                <Box />
                <span>{launcherTitle}</span>
                {info.launcher.job.phase === "running" && (
                  <i className="dot" title={tr("服务运行中", "Service running")} />
                )}
              </SidebarMenuButton>
            </SidebarMenuItem>
          )}
          {info?.launcher && !info.launcher.monitor && (
            <SidebarMenuItem>
              <SidebarMenuButton
                tooltip={tr("模型接口", "Model interface")}
                aria-label={tr("模型接口", "Model interface")}
                isActive={page === INTERFACE}
                onClick={() => done(() => navigate(INTERFACE))}
              >
                <Cable />
                <span>{tr("模型接口", "Model interface")}</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )}
          {(info?.launcher?.monitor ? [] : [MONITOR, TRACE]).map((i) => {
            const label = pages()[i]
            const Icon = icons[i]
            return (
              <SidebarMenuItem key={i}>
                <SidebarMenuButton
                  tooltip={current ? label : tr("等待首拍推理记录", "Waiting for the first inference frame")}
                  aria-label={label}
                  isActive={page === i}
                  disabled={!current}
                  onClick={() => done(() => navigate(i))}
                >
                  <Icon />
                  <span>{label}</span>
                </SidebarMenuButton>
              </SidebarMenuItem>
            )
          })}
        </SidebarMenu>
        {!info?.launcher && !!info?.runs.length && (
          <>
            {!collapsed && <div className="group-title">{tr("推理实例", "Sessions")}</div>}
            <SidebarMenu className="runs">
              {info?.runs.map((r) => (
                <SidebarMenuItem key={r.run}>
                  <SidebarMenuButton
                    isActive={page < LAUNCH && r.run === current}
                    aria-label={r.instance}
                    title={r.instance + " · " + r.run}
                    tooltip={r.instance}
                    onClick={() => done(() => switchRun(r.run))}
                  >
                    <i
                      className={
                        "dot " +
                        (offline || r.ended || r.age > staleAt(r)
                          ? "muted"
                          : info.demo || info.replay
                            ? "sim"
                            : "")
                      }
                    />
                    <span>
                      <b>{r.instance}</b>
                      <small>
                        {r.model} · {info.demo ? tr("仿真回放", "Simulation replay") : r.run.slice(0, 8)}
                        {r.ended ? tr(" · 已结束", " · Ended") : ""}
                      </small>
                    </span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </>
        )}
      </SidebarContent>
    </Sidebar>
  )
}

function EmptyFeed({ feed }: { feed: Feed }) {
  const run = feed.info?.runs.find((r) => r.run === feed.selected)
  if (feed.error)
    return (
      <Empty
        title={tr("无法读取推理记录", "Cannot read inference data")}
        detail={feed.error}
        retry={feed.reconnect}
      />
    )
  if (!feed.info || feed.switching)
    return (
      <div className="workspace stack">
        <Skeleton className="h-10 w-1/3" />
        <Skeleton className="h-80" />
        <Skeleton className="h-56" />
      </div>
    )
  return (
    <div className="empty">
      <Radio />
      <h2>
        {run
          ? tr("本次会话暂无可展示的决策", "No decisions in this session yet")
          : feed.info.warning
            ? tr("暂时无法读取记录", "Records unavailable")
            : tr("等待首个推理包", "Waiting for the first inference frame")}
      </h2>
      {feed.info.flight && <Recorder info={feed.info} run={run} />}
      {!!feed.info.rejected && (
        <span className="warn">
          {tr(
            "服务已拒收 " + feed.info.rejected + " 包，请检查数据格式。",
            "Rejected packets: " + feed.info.rejected + ". Check the data format.",
          )}
        </span>
      )}
    </div>
  )
}

function Workspace({ feed, page, navigate }: { feed: Feed; page: number; navigate: (n: number) => void }) {
  const info = feed.info!
  const demo = info.demo || !!info.replay
  // Freeze the complete window, including the cursor, even when the server evicts old samples.
  const [frozen, freeze] = useState<Frame[] | null>(demo ? feed.frames : null)
  const frames = frozen || feed.frames
  const [at, setAt] = useState(info.demo ? Math.min(frames[0].trace ? 42 : 196, frames.length - 1) : 0)
  const idx = frozen ? at : frames.length - 1
  const f = frames[idx]
  const latest = feed.frames.at(-1)!
  const site = f.trace?.launch?.http || f.trace?.launch?.mqtt
  const updated =
    !demo && frozen && f.trace
      ? feed.frames.find(
          (t) =>
            t.seq === f.seq &&
            t.trace?.host_ns === f.trace?.host_ns &&
            ((!f.trace?.sent && t.trace?.sent) || (!f.trace?.applied && t.trace?.applied)),
        )
      : undefined
  const run = info.runs.find((r) => r.run === f.run)
  const late = !!run && !demo && !run.ended && run.age > staleAt(run)
  const [speed, setSpeed] = useState(1)
  const [playing, play] = useState(false)
  const [modal, setModal] = useState("")
  const [memo, setMemo] = useState("")
  const [notes, save] = useState<Note[]>(info.notes || [])
  const variables = useRef<HTMLDetailsElement>(null)
  const log = useRef<HTMLDetailsElement>(null)
  function showVariables() {
    if (!variables.current) return
    variables.current.open = true
    variables.current.scrollIntoView({ block: "start" })
  }
  const [span, range] = useState<"all" | "now">("all")
  const [format, file] = useState<Format | "zip">("json")
  const [saving, setSaving] = useState(false)
  const [saveError, setSaveError] = useState("")
  const list = useMemo(() => events(frames, notes), [frames, notes, locale()])
  const history = frames.slice(Math.max(0, idx - 59), idx + 1)
  const [pins, setPins] = useState<string[]>([])
  function togglePin(id: string) {
    setPins((ids) => (ids.includes(id) ? ids.filter((x) => x !== id) : [id, ...ids]))
  }
  function order<T extends { id: string }>(all: T[]) {
    const score = (t: T) => (pins.includes(t.id) ? pins.indexOf(t.id) : pins.length)
    return [...all].sort((a, b) => score(a) - score(b))
  }
  const display = { ...f, cv: order(f.cv), mv: order(f.mv) }
  function seek(index: number) {
    freeze(frames)
    setAt(Math.max(0, Math.min(frames.length - 1, index)))
    play(false)
  }
  function follow() {
    freeze(null)
    play(false)
  }
  function jump(frame: Frame) {
    seek(frames.indexOf(frame))
  }
  function open(kind: string) {
    seek(idx)
    setSaveError("")
    setMemo(notes.find((n) => n.seq === f.seq)?.text || "")
    range("all")
    setModal(kind)
  }
  function toggle() {
    if (!frozen || playing) seek(idx)
    else {
      if (idx === frames.length - 1) setAt(0)
      play(true)
    }
  }
  useEffect(() => {
    if (!playing || page >= LAUNCH) return
    const handle = window.setTimeout(() => {
      if (idx < frames.length - 1) setAt(idx + 1)
      if (idx >= frames.length - 2) play(false)
    }, 1000 / speed)
    return () => clearTimeout(handle)
  }, [playing, speed, idx, frames, page])
  useEffect(() => {
    if (page >= LAUNCH) return
    const key = (e: KeyboardEvent) => {
      if (
        modal ||
        e.isComposing ||
        e.ctrlKey ||
        e.altKey ||
        e.metaKey ||
        document.querySelector('[role="dialog"],[role="listbox"]') ||
        (e.target instanceof HTMLElement &&
          e.target.closest('input,textarea,select,[role="slider"],[role="combobox"],[role="listbox"]')) ||
        (e.key === " " && e.target instanceof HTMLElement && e.target.closest("button,summary"))
      )
        return
      switch (e.key.toLowerCase()) {
        case " ":
          toggle()
          break
        case "arrowleft":
          seek(idx - 1)
          break
        case "arrowright":
          seek(idx + 1)
          break
        case "m":
          open("note")
          break
        default:
          return
      }
      e.preventDefault()
    }
    window.addEventListener("keydown", key)
    return () => window.removeEventListener("keydown", key)
  })
  // Keep bookmarks and the cursor while visiting the launcher.
  if (page >= LAUNCH) return null
  const close = () => setModal("")
  const tag = (id: string) => open(id)
  function saveNote(text: string) {
    const rest = notes.filter((n) => n.seq !== f.seq && n.seq >= frames[0].seq)
    save(text ? [...rest, { seq: f.seq, text }] : rest)
    close()
  }
  const notice =
    feed.error ||
    serverText(info.warning || "") ||
    serverText(run?.warning || "") ||
    (run?.lastError
      ? tr("最近一次推理失败 · step ", "Inference failed at step ") +
        run.lastStep +
        " · " +
        serverText(run.lastError) +
        tr("。显示最后一条有效记录。", ". Showing the last valid frame.")
      : "") ||
    (late
      ? tr("已 ", "No data for ") +
        elapsed(run!.age) +
        tr(" 未收到新数据，最后一拍为 #", ". Last frame #") +
        latest.seq +
        tr("。", ".")
      : "")
  const issues = [...f.cv, ...f.mv].filter(
    (c) => outside(c) || c.value == null || ("age" in c ? c.age > f.dt : !candidate(c).valid),
  )
  const clipped = f.mv.filter((m) => candidate(m).limited)
  const changes = list.filter((e) => e.seq === f.seq)
  const targets = changes.filter((e) => e.kind === "目标").length
  const event = changes.find((e) => e.kind === "标记" || e.level === "bad")
  const summary = event
    ? event.text
    : targets
      ? targets + tr(" 路目标变化", " setpoint changes")
      : clipped.length
        ? clipped.length + tr(" 路建议受限", " limited outputs")
        : changes[0]?.text || ""
  const status = feed.error
    ? tr("连接中断", "Disconnected")
    : info.replay
      ? info.source === "simulation" ||
        f.trace?.launch?.http?.environment === "bench" ||
        f.trace?.launch?.mqtt?.environment === "bench" ||
        f.trace?.launch?.mode === "simulation" ||
        f.trace?.context.phase === "scope.hflash"
        ? tr("仿真文件回放", "Simulation file")
        : info.source === "replay" || isHistorical(f.trace?.context.phase)
          ? tr("历史数据回放", "Historical replay")
          : tr("文件回放", "File replay")
      : demo
        ? tr("仿真回放", "Simulation replay")
        : run?.ended
          ? tr("会话已结束", "Session ended")
          : notice && !late
            ? tr("采集异常", "Capture error")
            : late
              ? tr("数据中断", "Data interrupted")
              : frozen
                ? tr("历史回看", "History")
                : tr("实时接收", "Live")
  const clip = span === "now" ? [f] : frames
  const clipNotes = notes.filter((n) => n.seq >= clip[0].seq && n.seq <= clip[clip.length - 1].seq)
  const canPack = info.flight && f.trace?.batch === 1 && run?.batch === 1 && !feed.error
  const tooLarge = clip.at(-1)!.seq - clip[0].seq >= 240
  const control = !frozen
    ? tr("定格画面", "Freeze")
    : playing
      ? tr("暂停回放", "Pause")
      : idx === frames.length - 1
        ? tr("从头播放", "Restart")
        : tr("播放回放", "Play")
  const marks = new Map<number, string>()
  for (const e of list) if (e.kind !== "恢复" && marks.get(e.seq) !== "标记") marks.set(e.seq, e.kind)
  return (
    <>
      <div className="workspace stack">
        <header className="row between wrap">
          <div className="identity">
            <div className="row wrap">
              <h1 title={f.instance}>{site ? site.site + " / " + site.unit : f.instance}</h1>
              {demo || frozen || run?.ended ? (
                <AntTag
                  theme={feed.error ? "error" : run?.ended && !demo && !info.replay ? "success" : "default"}
                >
                  {status}
                </AntTag>
              ) : (
                <span className="row status">
                  <i className={"dot" + (notice ? " fault" : "")} />
                  {status}
                </span>
              )}
            </div>
            <div className="row context wrap">
              <span title={f.version}>
                {f.model}
                {f.version ? " / " + f.version.slice(0, f.trace ? 10 : 18) : ""}
              </span>
              <i />
              <span>
                {tr("周期", "Period")} {elapsed(f.dt)}
              </span>
              <i />
              <span>
                {f.units === "normalized" ? tr("无量纲", "Normalized") : tr("工程值", "Engineering units")}
              </span>
              {f.trace && (
                <>
                  <i />
                  <span>
                    {info.demo
                      ? tr("M3 随机初始化 · 仿真", "M3 random weights · Simulation")
                      : f.trace.launch
                        ? launchLabel(f.trace.launch, f.trace.context.phase, !!site)
                        : tr("Flight · 批次通道 ", "Flight · Batch lane ") + f.trace.lane}
                  </span>
                </>
              )}
            </div>
          </div>
          <div className="row actions">
            <Button variant="outline" icon={<Download />} onClick={() => open("export")}>
              {tr("导出", "Export")}
            </Button>
            <Button icon={<Bookmark />} onClick={() => open("note")}>
              {notes.some((n) => n.seq === f.seq) ? tr("编辑标记", "Edit note") : tr("标记此拍", "Add note")}
            </Button>
          </div>
        </header>
        {notice && (
          <Alert className="alert row between border-border rounded-md">
            <CircleAlert />
            <span>{notice}</span>
            {feed.error && (
              <Button variant="outline" onClick={feed.reconnect}>
                {tr("重试", "Retry")}
              </Button>
            )}
          </Alert>
        )}
        {page === MONITOR && (
          <>
            {issues.length > 0 && (
              <Alert className="alert row between border-border rounded-md" role="status">
                <CircleAlert />
                <span>
                  {issues.length}
                  {tr(
                    " 个变量存在缺测、陈旧、越界或无效动作",
                    " variables with missing, stale or invalid data",
                  )}
                </span>
                <Button variant="ghost" onClick={showVariables}>
                  {tr("查看变量", "View variables")}
                </Button>
              </Alert>
            )}
            <Flow
              f={display}
              summary={summary}
              history={history}
              detail={tag}
              info={() => {
                seek(idx)
                navigate(TRACE)
              }}
              all={showVariables}
            />
            <Chart frames={frames} f={display} jump={jump} />
            <details ref={variables} className="workspace-fold">
              <summary>
                {tr("全部变量", "All variables")}{" "}
                <small>
                  {f.cv.length} CV · {f.mv.length} MV
                </small>
              </summary>
              <Variables pins={pins} pin={togglePin} f={f} history={history} open={tag} />
            </details>
          </>
        )}
        {page === TRACE && (
          <>
            <details className="workspace-fold" ref={log} open={!f.trace || undefined}>
              <summary>
                {tr("事件与标记", "Events and notes")}{" "}
                <small>{tr("窗口内 " + list.length + " 条", list.length + " in view")}</small>
              </summary>
              <Log
                list={list}
                go={(e) => {
                  const pos = frames.findIndex((v) => v.seq === e.seq)
                  if (pos < 0) return
                  seek(pos)
                  if (log.current) log.current.open = false
                  navigate(frames[pos].trace ? TRACE : MONITOR)
                }}
              />
            </details>
            {f.trace && <Decision frames={frames} f={f} jump={jump} open={tag} />}
          </>
        )}
        {(!info.launcher || run?.run !== info.launcher.job.episode) && (
          <RunInfo info={info} frames={frames} />
        )}
      </div>
      <div className="transport">
        {!demo && frozen && (
          <div className="freeze-note">
            {feed.error
              ? tr("离线查看", "Offline")
              : playing
                ? tr("历史回放", "Replay")
                : tr("画面已定格", "Frozen")}{" "}
            · {tr("最新收到", "Latest")} #{latest.seq}
            {updated && (
              <Button
                variant="link"
                onClick={() => {
                  play(false)
                  freeze(frames.map((t) => (t === f ? updated : t)))
                }}
              >
                {tr("有新回执，更新此拍", "Update frame with new feedback")}
              </Button>
            )}
          </div>
        )}
        <div className="player">
          <div className="row controls">
            <Tool label={tr("上一拍", "Previous frame")} disabled={!idx} onClick={() => seek(idx - 1)}>
              <ChevronLeft />
            </Tool>
            <Tool
              label={control}
              onClick={toggle}
              variant="primary"
              disabled={!!frozen && frames.length === 1}
            >
              {!frozen || playing ? (
                <Pause fill="currentColor" />
              ) : idx === frames.length - 1 ? (
                <RotateCcw />
              ) : (
                <Play fill="currentColor" />
              )}
            </Tool>
            <Tool
              label={tr("下一拍", "Next frame")}
              disabled={idx === frames.length - 1}
              onClick={() => seek(idx + 1)}
            >
              <ChevronRight />
            </Tool>
            <Button
              variant="ghost"
              className="speed"
              title={tr("回放速度（拍/秒）", "Speed (frames/s)")}
              onClick={() => setSpeed(speed === 4 ? 1 : speed * 2)}
            >
              {speed} {tr("拍/s", "fps")}
            </Button>
          </div>
          <div className="row readout">
            <b
              title={
                f.trace
                  ? tr("第 ", "Frame ") + f.seq + tr(" 拍 · 原始步 ", " · Source step ") + f.trace.step
                  : tr("第 ", "Frame ") + f.seq + tr(" 拍", " ")
              }
            >
              #{f.seq}
            </b>
            <span title={clock(f.ts, true)}>{clock(f.ts)}</span>
          </div>
          <div className="timeline" title={tr("回放时间轴", "Timeline")}>
            <div className="track">
              {frames.map((t, i) =>
                marks.has(t.seq) ? (
                  <b
                    key={t.seq}
                    className={
                      ["限幅", "调整", "差异", "手动"].includes(marks.get(t.seq)!)
                        ? "clip"
                        : marks.get(t.seq) === "标记"
                          ? "saved"
                          : ""
                    }
                    style={{ left: (100 * i) / Math.max(1, frames.length - 1) + "%" }}
                  />
                ) : null,
              )}
            </div>
            <Slider
              ref={(el) => {
                const thumb = el?.querySelector('[role="slider"]')
                thumb?.setAttribute("aria-label", tr("回放时间轴", "Timeline"))
                thumb?.setAttribute(
                  "aria-valuetext",
                  tr("第 ", "Frame ") + f.seq + tr(" 拍 ", " ") + clock(f.ts),
                )
              }}
              min={0}
              max={Math.max(1, frames.length - 1)}
              value={[idx]}
              disabled={frames.length < 2}
              onValueChange={([value]) => seek(value)}
            />
          </div>
          <div className="row tools">
            {!!clipped.length && (
              <Button variant="ghost" className="limit" onClick={() => open(clipped[0].id)}>
                {tr("限幅", "Limited")} {clipped.length}
              </Button>
            )}
            {!demo && (
              <Button
                variant={frozen ? "default" : "secondary"}
                onClick={follow}
                disabled={!frozen}
                icon={<Radio />}
              >
                {frozen ? tr("回到最新", "Go live") : tr("跟随", "Follow")}
              </Button>
            )}
          </div>
        </div>
      </div>
      {modal === "note" && (
        <Modal
          title={tr("标记第 ", "Note on frame ") + f.seq + tr(" 拍", " ")}
          description={
            clock(f.ts, true) +
            tr(" · 刷新或切换实例会清除标记", " · Notes are cleared on reload or session change")
          }
          close={close}
        >
          <div className="field">
            <label htmlFor="note-text">{tr("标记内容", "Note")}</label>
            <Input
              id="note-text"
              autoFocus
              aria-label={tr("标记内容", "Note")}
              maxLength={150}
              value={memo}
              placeholder={tr("记录此刻的观察", "Add an observation")}
              onChange={(e) => setMemo(e.target.value.replace(/[\u0000-\u001f\u007f]/g, " "))}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && memo.trim()) saveNote(memo.trim())
              }}
            />
          </div>
          <div className="row end">
            {notes.some((n) => n.seq === f.seq) && (
              <Button variant="ghost" onClick={() => saveNote("")}>
                {tr("移除标记", "Remove note")}
              </Button>
            )}
            <Button variant="primary" disabled={!memo.trim()} onClick={() => saveNote(memo.trim())}>
              {tr("保存标记", "Save note")}
            </Button>
          </div>
        </Modal>
      )}
      {modal === "export" && (
        <Modal
          title={tr("导出推理记录", "Export inference data")}
          description={tr(
            "含模型与工艺数据，请妥善保管。",
            "Contains model and process data. Store securely.",
          )}
          close={() => !saving && close()}
        >
          <div className="stack">
            {info.launcher && f.trace?.launch && (
              <div className="row between wrap">
                <span>
                  {tr("整次会话 · 原始记录与训练片段", "Full session · Raw records and training clips")}
                </span>
                {(f.trace.launch.mqtt || f.trace.launch.http) && (
                  <Journal feed={feed} episode={f.run} fail={setSaveError} />
                )}
                <SessionDownload key={f.run} feed={feed} episode={f.run} />
              </div>
            )}
            <div className="row wrap">
              <span>{tr("范围", "Range")}</span>
              <div className="seg">
                {(["all", "now"] as const).map((s, i) => (
                  <Button
                    key={s}
                    variant="ghost"
                    aria-pressed={span === s}
                    disabled={saving}
                    onClick={() => range(s)}
                  >
                    {[tr("保留窗口", "Available window"), tr("当前拍", "Current frame")][i]}
                  </Button>
                ))}
              </div>
            </div>
            <div className="row wrap">
              <span>{tr("格式", "Format")}</span>
              <div className="seg">
                {(["json", "csv", "html", "zip"] as const)
                  .filter((t) => t !== "zip" || canPack)
                  .map((t) => (
                    <Button
                      key={t}
                      variant="ghost"
                      aria-pressed={t === format}
                      disabled={saving}
                      onClick={() => {
                        setSaveError("")
                        file(t)
                      }}
                    >
                      {t === "zip" ? tr("诊断包", "Diagnostics") : t.toUpperCase()}
                    </Button>
                  ))}
              </div>
            </div>
            <div className="row context wrap" role="status">
              <span>
                {clip.length} {tr("拍", "frames")}
              </span>
              <i />
              <span>
                {format === "zip"
                  ? tr("不含标记", "Notes excluded")
                  : clipNotes.length + tr(" 条标记", " notes")}
              </span>
              {format === "zip" && (
                <>
                  <i />
                  <span>{tr("上限 240 步 · 16 MiB", "Up to 240 steps · 16 MiB")}</span>
                </>
              )}
              {format === "html" && <span className="warn">{tr("未加密", "Unencrypted")}</span>}
            </div>
            {format === "zip" && (tooLarge || !canPack) && (
              <p className="warn">
                {tooLarge
                  ? tr("所选范围超过 240 步，请选择当前拍。", "Over 240 steps. Select the current frame.")
                  : tr(
                      "当前无法访问原始记录，请选择其他格式。",
                      "Raw data unavailable. Choose another format.",
                    )}
              </p>
            )}
            {saveError && (
              <p role="alert" className="bad">
                {saveError}
              </p>
            )}
          </div>
          <div className="row end">
            <Button
              variant="primary"
              icon={<Download />}
              loading={saving}
              disabled={format === "zip" && (!canPack || tooLarge)}
              onClick={async () => {
                setSaving(true)
                setSaveError("")
                try {
                  const simulation =
                    info.demo ||
                    info.source === "simulation" ||
                    clip.some(
                      (item) =>
                        item.trace?.launch?.http?.environment === "bench" ||
                        item.trace?.launch?.mqtt?.environment === "bench" ||
                        item.trace?.launch?.mode === "simulation" ||
                        item.trace?.context.phase === "scope.hflash",
                    )
                  if (format === "zip") saveBlob(await feed.incident(clip), clip, simulation, "flight.zip")
                  else await download(clip, clipNotes, simulation, format)
                  close()
                } catch (e) {
                  setSaveError(
                    format === "zip" && e instanceof Error
                      ? e.message
                      : format === "html"
                        ? tr(
                            "无法打包离线工作台，请重试或使用 JSON 保存片段。",
                            "Cannot create an offline view. Retry or save as JSON.",
                          )
                        : tr("导出失败，请缩小所选范围后重试。", "Export failed. Try a shorter range."),
                  )
                } finally {
                  setSaving(false)
                }
              }}
            >
              {tr("下载文件", "Download")}
            </Button>
          </div>
        </Modal>
      )}
      {/^(CV|MV)/.test(modal) && <TagDetail id={modal} f={f} frames={frames} jump={jump} close={close} />}
    </>
  )
}

function RunInfo({ info, frames }: { info: State; frames: Frame[] }) {
  const f = frames.at(-1)
  if (!f) return null
  const run = info.runs.find((r) => r.run === f.run)
  return (
    <details className="workspace-fold">
      <summary>{tr("运行信息", "Runtime details")}</summary>
      <div className="stack">
        {info.flight && <Recorder info={info} run={run} />}
        <Health f={f} frames={frames} demo={info.demo} replay={info.replay} rejected={info.rejected} />
      </div>
    </details>
  )
}
function Shell() {
  const feed = useFeed()
  const [chosenPage, setPage] = useState<number>()
  const [opened, openSettings] = useState(false)
  const monitor = !!feed.info?.launcher?.monitor
  const page = monitor
    ? LAUNCH
    : feed.info?.launcher
      ? (chosenPage ?? LAUNCH)
      : (chosenPage ?? 0) >= LAUNCH
        ? 0
        : (chosenPage ?? 0)
  const title = monitor ? tr("现场监控", "Live monitor") : pages()[page]
  const managed = !!feed.info?.launcher
  useEffect(() => {
    if (!managed) return
    const previous = document.title
    document.title = "AIO Scope · " + title
    return () => {
      document.title = previous
    }
  }, [managed, title])
  function navigate(i: number) {
    if (i === INTERFACE) openSettings(true)
    setPage(i)
    window.scrollTo(0, 0)
  }
  const current = feed.frames[0]?.run
  const job = feed.info?.launcher?.job
  const activeRun =
    page >= LAUNCH && job?.phase === "running"
      ? feed.info?.runs.find((r) => r.run === job.episode && r.seq > 0)?.run
      : current
  function view(id: string) {
    feed.switchRun(id)
    navigate(0)
  }
  return (
    <>
      <SidebarNav
        info={feed.info}
        current={activeRun}
        page={page}
        navigate={(i) => {
          if (i < LAUNCH && activeRun && activeRun !== current) feed.switchRun(activeRun)
          navigate(i)
        }}
        offline={!!feed.error}
        switchRun={view}
      />
      <SidebarInset className="stage">
        <MobileBar page={title} />
        {page !== LAUNCH && <ControlBanner feed={feed} />}
        {page === LAUNCH && feed.info?.launcher && (
          <Launcher feed={feed} view={view} configure={() => navigate(INTERFACE)}>
            {!monitor && current && current === job?.episode && (
              <RunInfo info={feed.info} frames={feed.frames} />
            )}
          </Launcher>
        )}
        {opened && feed.info?.launcher && !monitor && (
          <div hidden={page !== INTERFACE}>
            <Interface feed={feed} back={() => navigate(LAUNCH)} />
          </div>
        )}
        {current ? (
          <Workspace
            key={current + ":" + !!feed.info?.demo + ":" + !!feed.info?.replay}
            feed={feed}
            page={page}
            navigate={navigate}
          />
        ) : (
          page < LAUNCH && <EmptyFeed feed={feed} />
        )}
      </SidebarInset>
    </>
  )
}
export default function App() {
  return (
    <ShellProvider>
      <Shell />
    </ShellProvider>
  )
}
