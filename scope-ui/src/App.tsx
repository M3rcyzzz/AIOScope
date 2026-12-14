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
  CircleHelp,
  Download,
  FileKey,
  LockKeyhole,
  Pause,
  Play,
  Radio,
  Route,
  RotateCcw,
} from "lucide-react"
import {
  Sidebar,
  SidebarContent,
  SidebarFooter,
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

const pages = ["推理监控", "决策追踪", "现场运行", "模型接口"] as const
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
  help,
  offline,
}: {
  info?: State
  current?: string
  page: number
  navigate: (n: number) => void
  switchRun: (id: string) => void
  help: () => void
  offline: boolean
}) {
  const { setOpenMobile, state, isMobile } = useSidebar()
  const collapsed = state === "collapsed" && !isMobile
  const launcherTitle = info?.launcher?.monitor ? "现场监控" : "现场运行"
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
                {info.launcher.job.phase === "running" && <i className="dot" title="服务运行中" />}
              </SidebarMenuButton>
            </SidebarMenuItem>
          )}
          {info?.launcher && !info.launcher.monitor && (
            <SidebarMenuItem>
              <SidebarMenuButton
                tooltip="模型接口"
                aria-label="模型接口"
                isActive={page === INTERFACE}
                onClick={() => done(() => navigate(INTERFACE))}
              >
                <Cable />
                <span>模型接口</span>
              </SidebarMenuButton>
            </SidebarMenuItem>
          )}
          {(info?.launcher?.monitor ? [] : [MONITOR, TRACE]).map((i) => {
            const label = pages[i]
            const Icon = icons[i]
            return (
              <SidebarMenuItem key={label}>
                <SidebarMenuButton
                  tooltip={current ? label : "等待首拍推理记录"}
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
            {!collapsed && <div className="group-title">推理实例</div>}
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
                        {r.model} · {info.demo ? "仿真回放" : r.run.slice(0, 8)}
                        {r.ended ? " · 已结束" : ""}
                      </small>
                    </span>
                  </SidebarMenuButton>
                </SidebarMenuItem>
              ))}
            </SidebarMenu>
          </>
        )}
      </SidebarContent>
      <SidebarFooter>
        <SidebarMenu>
          <SidebarMenuItem>
            <SidebarMenuButton tooltip="接入与快捷键" aria-label="接入与快捷键" onClick={() => done(help)}>
              <CircleHelp />
              <span>接入与快捷键</span>
            </SidebarMenuButton>
          </SidebarMenuItem>
        </SidebarMenu>
      </SidebarFooter>
    </Sidebar>
  )
}

function Help({ close, launch, monitor }: { close: () => void; launch: boolean; monitor?: boolean }) {
  if (monitor)
    return (
      <Modal title="只读监控" close={close} description="当前令牌仅供查看现场运行状态和实时趋势。">
        <div className="copy">
          <p>
            切换 CV、MV 通道可追踪本次会话最近 240 拍的工程量。两幅曲线共用时间光标，可用方向键逐拍查看，Esc
            回到最新一拍。
          </p>
          <p>
            测点无效或采样中断时曲线断开。执行端回执表示它已接受的设定值，下一拍实测值在 MV 列中单独显示。
          </p>
          <p>启动、暂停、下发与导出由操作员负责。关闭页面不会改变服务状态。</p>
        </div>
      </Modal>
    )
  return (
    <Modal
      title="接入与快捷键"
      close={close}
      description={
        launch ? "模型启动器只管理自己创建的推理进程。" : "AIO Scope 只接收推理进程主动发出的记录。"
      }
    >
      <div className="copy">
        {launch && (
          <p>
            在模型接口选择协议、填写点表后可先单独采集，不运行模型。要启动推理，选择可信的 M2 / M3
            权重并预热。初始仅观察，核对装置、许可和限值后再启用下发。关闭页面不会停止推理或暂停下发。
          </p>
        )}
        <p>
          在推理监控看趋势、查变量。在决策追踪按请求 ID 查找，展开事件可跳到对应的一拍。拍号等于原始 step
          加一。执行回执取自推理服务，缺少时保留空白。
        </p>
        <p>AIO1 等控制器可使用 watch 模式及 Publisher 发布公开观测。与 Flight 选用一种接入方式即可。</p>
        <p>
          绿色竖线表示限幅建议，短竖线表示本拍输入。连线高亮的是配置配对，不代表因果关系。模型内的柱图显示最近
          24 拍绝对值最大的归一化动作，保留正负方向。缺测和断流处曲线断开。
        </p>
        <p>
          空格定格或播放，方向键逐拍查看，M 键添加标记。点击曲线定位，点击变量查看明细。定格只影响当前浏览器。
        </p>
      </div>
    </Modal>
  )
}

function Gate({ feed, help }: { feed: Feed; help: () => void }) {
  const [key, set] = useState("")
  const input = useRef<HTMLInputElement>(null)
  const [invalid, warn] = useState(false)
  const run = feed.info?.runs.find((r) => r.run === feed.selected)
  if (feed.locked)
    return (
      <form
        className="empty gate"
        onSubmit={(e) => {
          e.preventDefault()
          feed.unlock(key.trim())
          set("")
        }}
      >
        <LockKeyhole />
        <h2>连接 AIO Scope</h2>
        <div className="field">
          <label htmlFor="access-token">访问令牌</label>
          <Input
            id="access-token"
            aria-invalid={!!feed.error || invalid}
            aria-describedby={feed.error || invalid ? "token-error" : undefined}
            required
            value={key}
            type="password"
            autoComplete="off"
            aria-label="访问令牌"
            onChange={(e) => {
              warn(false)
              set(e.target.value)
            }}
          />
          {(feed.error || invalid) && (
            <span id="token-error" role="alert" className="bad">
              {invalid
                ? "无法读取令牌，请选择 Scope 生成的 token 文件。"
                : feed.error + " 请核对令牌后重试。"}
            </span>
          )}
        </div>
        <input
          type="file"
          hidden
          aria-label="访问令牌文件"
          ref={input}
          onChange={async (e) => {
            const file = e.target.files?.[0]
            e.target.value = ""
            if (!file) return
            const text = file.size <= 260 ? (await file.text().catch(() => "")).trim() : ""
            if (!/^[\w.~+/=-]{32,256}$/.test(text)) {
              warn(true)
              return
            }
            warn(false)
            set("")
            feed.unlock(text)
          }}
        />
        <div className="row end wrap">
          <Button variant="outline" type="button" icon={<FileKey />} onClick={() => input.current?.click()}>
            从文件连接
          </Button>
          <Button variant="primary" type="submit">
            连接
          </Button>
        </div>
      </form>
    )
  if (feed.error) return <Empty title="无法读取推理记录" detail={feed.error} retry={feed.reconnect} />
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
      <h2>{run ? "本次会话暂无可展示的决策" : feed.info.warning ? "暂时无法读取记录" : "等待首个推理包"}</h2>
      {feed.info.flight && <Recorder info={feed.info} run={run} />}
      {!!feed.info.rejected && (
        <span className="warn">服务已拒收 {feed.info.rejected} 包，请检查数据格式。</span>
      )}
      <Button variant="primary" onClick={help}>
        查看接入方式
      </Button>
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
  const list = useMemo(() => events(frames, notes), [frames, notes])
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
    info.warning ||
    run?.warning ||
    (run?.lastError
      ? "最近一次推理失败 · step " + run.lastStep + " · " + run.lastError + "。显示最后一条有效记录。"
      : "") ||
    (late ? "已 " + elapsed(run!.age) + " 未收到新数据，最后一拍为 #" + latest.seq + "。" : "")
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
      ? targets + " 路目标变化"
      : clipped.length
        ? clipped.length + " 路建议受限"
        : changes[0]?.text || ""
  const status = feed.error
    ? "连接中断"
    : info.replay
      ? info.source === "simulation" ||
        f.trace?.launch?.http?.environment === "bench" ||
        f.trace?.launch?.mqtt?.environment === "bench" ||
        f.trace?.launch?.mode === "simulation" ||
        f.trace?.context.phase === "scope.hflash"
        ? "仿真文件回放"
        : info.source === "replay" || isHistorical(f.trace?.context.phase)
          ? "历史数据回放"
          : "文件回放"
      : demo
        ? "仿真回放"
        : run?.ended
          ? "会话已结束"
          : notice && !late
            ? "采集异常"
            : late
              ? "数据中断"
              : frozen
                ? "历史回看"
                : "实时接收"
  const clip = span === "now" ? [f] : frames
  const clipNotes = notes.filter((n) => n.seq >= clip[0].seq && n.seq <= clip[clip.length - 1].seq)
  const canPack = info.flight && f.trace?.batch === 1 && run?.batch === 1 && !feed.error
  const tooLarge = clip.at(-1)!.seq - clip[0].seq >= 240
  const control = !frozen
    ? "定格画面"
    : playing
      ? "暂停回放"
      : idx === frames.length - 1
        ? "从头播放"
        : "播放回放"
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
              <span>周期 {elapsed(f.dt)}</span>
              <i />
              <span>{f.units === "normalized" ? "无量纲" : "工程值"}</span>
              {f.trace && (
                <>
                  <i />
                  <span>
                    {info.demo
                      ? "M3 随机初始化 · 仿真"
                      : f.trace.launch
                        ? launchLabel(f.trace.launch, f.trace.context.phase, !!site)
                        : "Flight · 批次通道 " + f.trace.lane}
                  </span>
                </>
              )}
            </div>
          </div>
          <div className="row actions">
            <Button variant="outline" icon={<Download />} onClick={() => open("export")}>
              导出
            </Button>
            <Button icon={<Bookmark />} onClick={() => open("note")}>
              {notes.some((n) => n.seq === f.seq) ? "编辑标记" : "标记此拍"}
            </Button>
          </div>
        </header>
        {notice && (
          <Alert className="alert row between border-border rounded-md">
            <CircleAlert />
            <span>{notice}</span>
            {feed.error && (
              <Button variant="outline" onClick={feed.reconnect}>
                重试
              </Button>
            )}
          </Alert>
        )}
        {page === MONITOR && (
          <>
            {issues.length > 0 && (
              <Alert className="alert row between border-border rounded-md" role="status">
                <CircleAlert />
                <span>{issues.length} 个变量存在缺测、陈旧、越界或无效动作</span>
                <Button variant="ghost" onClick={showVariables}>
                  查看变量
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
                全部变量{" "}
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
                事件与标记 <small>窗口内 {list.length} 条</small>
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
            {feed.error ? "离线查看" : playing ? "历史回放" : "画面已定格"} · 最新收到 #{latest.seq}
            {updated && (
              <Button
                variant="link"
                onClick={() => {
                  play(false)
                  freeze(frames.map((t) => (t === f ? updated : t)))
                }}
              >
                有新回执，更新此拍
              </Button>
            )}
          </div>
        )}
        <div className="player">
          <div className="row controls">
            <Tool label="上一拍" disabled={!idx} onClick={() => seek(idx - 1)}>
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
            <Tool label="下一拍" disabled={idx === frames.length - 1} onClick={() => seek(idx + 1)}>
              <ChevronRight />
            </Tool>
            <Button
              variant="ghost"
              className="speed"
              title="回放速度（拍/秒）"
              onClick={() => setSpeed(speed === 4 ? 1 : speed * 2)}
            >
              {speed} 拍/s
            </Button>
          </div>
          <div className="row readout">
            <b title={f.trace ? "第 " + f.seq + " 拍 · 原始步 " + f.trace.step : "第 " + f.seq + " 拍"}>
              #{f.seq}
            </b>
            <span title={clock(f.ts, true)}>{clock(f.ts)}</span>
          </div>
          <div className="timeline" title="回放时间轴">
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
                thumb?.setAttribute("aria-label", "回放时间轴")
                thumb?.setAttribute("aria-valuetext", "第 " + f.seq + " 拍 " + clock(f.ts))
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
                限幅 {clipped.length}
              </Button>
            )}
            {!demo && (
              <Button
                variant={frozen ? "default" : "secondary"}
                onClick={follow}
                disabled={!frozen}
                icon={<Radio />}
              >
                {frozen ? "回到最新" : "跟随"}
              </Button>
            )}
          </div>
        </div>
      </div>
      {modal === "note" && (
        <Modal
          title={"标记第 " + f.seq + " 拍"}
          description={clock(f.ts, true) + " · 刷新或切换实例会清除标记"}
          close={close}
        >
          <div className="field">
            <label htmlFor="note-text">标记内容</label>
            <Input
              id="note-text"
              autoFocus
              aria-label="标记内容"
              maxLength={150}
              value={memo}
              placeholder="记录此刻的观察"
              onChange={(e) => setMemo(e.target.value.replace(/[\u0000-\u001f\u007f]/g, " "))}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing && memo.trim()) saveNote(memo.trim())
              }}
            />
          </div>
          <div className="row end">
            {notes.some((n) => n.seq === f.seq) && (
              <Button variant="ghost" onClick={() => saveNote("")}>
                移除标记
              </Button>
            )}
            <Button variant="primary" disabled={!memo.trim()} onClick={() => saveNote(memo.trim())}>
              保存标记
            </Button>
          </div>
        </Modal>
      )}
      {modal === "export" && (
        <Modal
          title="导出推理记录"
          description="含模型与工艺数据，请妥善保管。"
          close={() => !saving && close()}
        >
          <div className="stack">
            {info.launcher && f.trace?.launch && (
              <div className="row between wrap">
                <span>整次会话 · 原始记录与训练片段</span>
                {(f.trace.launch.mqtt || f.trace.launch.http) && (
                  <Journal feed={feed} episode={f.run} fail={setSaveError} />
                )}
                <SessionDownload key={f.run} feed={feed} episode={f.run} />
              </div>
            )}
            <div className="row wrap">
              <span>范围</span>
              <div className="seg">
                {(["all", "now"] as const).map((s, i) => (
                  <Button
                    key={s}
                    variant="ghost"
                    aria-pressed={span === s}
                    disabled={saving}
                    onClick={() => range(s)}
                  >
                    {["保留窗口", "当前拍"][i]}
                  </Button>
                ))}
              </div>
            </div>
            <div className="row wrap">
              <span>格式</span>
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
                      {t === "zip" ? "诊断包" : t.toUpperCase()}
                    </Button>
                  ))}
              </div>
            </div>
            <div className="row context wrap" role="status">
              <span>{clip.length} 拍</span>
              <i />
              <span>{format === "zip" ? "不含标记" : clipNotes.length + " 条标记"}</span>
              {format === "zip" && (
                <>
                  <i />
                  <span>上限 240 步 · 16 MiB</span>
                </>
              )}
              {format === "html" && <span className="warn">未加密</span>}
            </div>
            {format === "zip" && (tooLarge || !canPack) && (
              <p className="warn">
                {tooLarge ? "所选范围超过 240 步，请选择当前拍。" : "当前无法访问原始记录，请选择其他格式。"}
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
                        ? "无法打包离线工作台，请重试或使用 JSON 保存片段。"
                        : "导出失败，请缩小所选范围后重试。",
                  )
                } finally {
                  setSaving(false)
                }
              }}
            >
              下载文件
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
      <summary>运行信息</summary>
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
  const title = monitor ? "现场监控" : pages[page]
  const managed = !!feed.info?.launcher
  useEffect(() => {
    if (!managed) return
    const previous = document.title
    document.title = "AIO Scope · " + title
    return () => {
      document.title = previous
    }
  }, [managed, title])
  const [help, show] = useState(false)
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
        help={() => show(true)}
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
          page < LAUNCH && <Gate feed={feed} help={() => show(true)} />
        )}
      </SidebarInset>
      {help && <Help close={() => show(false)} launch={!!feed.info?.launcher} monitor={monitor} />}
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
