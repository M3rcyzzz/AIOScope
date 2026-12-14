import { tr, serverText, locale } from "./i18n"
import { useRef, useState } from "react"
import { Alert } from "@tier0/ui/alert"
import {
  ArrowRight,
  Check,
  ChevronRight,
  CircleAlert,
  Copy,
  FileBox,
  Folder,
  LoaderCircle,
  Play,
  RefreshCw,
  Square,
  Upload,
} from "lucide-react"
import { AntTag, Button, Choice, Input, Modal, Panel, Tool } from "./ui"
import type { Run } from "./data"
import type { useFeed } from "./useFeed"
import { MqttPanel, Journal, SessionDownload, reasons, type Profile, type Connection } from "./Mqtt"
import "./launcher.css"

type Model = {
  id: string
  name: string
  size?: number
  mtime?: number
  source: "import" | "disk"
}
const phases = {
  get idle() {
    return tr("未加载", "Not loaded")
  },
  get loading() {
    return tr("正在加载", "Loading")
  },
  get ready() {
    return tr("已就绪", "Ready")
  },
  get starting() {
    return tr("正在启动", "Starting")
  },
  get running() {
    return tr("运行中", "Running")
  },
  get stopping() {
    return tr("正在停止", "Stopping")
  },
  get stopped() {
    return tr("已卸载", "Unloaded")
  },
  get finished() {
    return tr("运行结束", "Finished")
  },
  get failed() {
    return tr("运行失败", "Run failed")
  },
}
const stages = {
  get verify() {
    return tr("校验权重文件", "Verifying weights")
  },
  get weights() {
    return tr("匹配模型参数", "Matching model parameters")
  },
  get warmup() {
    return tr("预热推理", "Warming up")
  },
  get loaded() {
    return tr("预热完成", "Warm-up complete")
  },
}
type Job = {
  phase: keyof typeof phases
  stage?: keyof typeof stages
  model?: Model
  pid?: number
  device?: "cpu" | "cuda"
  weights?: "policy" | "policy_ema"
  mode?: "service" | "mqtt" | "http" | "acquire"
  architecture?: string
  mqtt?: Connection
  fingerprint?: string
  sha256?: string
  parameters?: number
  layers?: number
  width?: number
  torch?: string
  warmupMs?: number
  steps?: number
  episode?: string
  error?: string
  complete?: boolean
  configured?: boolean
  rejected?: number
  recorderError?: string
  stats?: {
    acked: number
    queued: number
    dropped: number
    unconfirmed: number
    retries: number
    last_error: string
  }
}
export type LaunchState = {
  monitor?: boolean
  capabilities?: { mosquitto: boolean; openssl: boolean }
  operationError?: boolean
  operations?: {
    ms: number
    code: string
    point?: string
    target?: number | null
    site?: string
    unit?: string
    episode?: string
    mode?: string
    model?: string
    reason?: string
  }[]
  acquisitions?: {
    episode: string
    site: string
    unit: string
    started: number
    size: number
    count?: number
    closed: boolean
  }[]
  site?: Profile
  siteError: string
  scaleOverrides?: string[]
  siteEditable: boolean
  automatic?: boolean
  bootError?: string
  mqttMissing: boolean
  revision: string
  job: Job
  models: Model[]
  directory: string
  socket: string
  importLimit: number
  more: number
  missing: string[]
}
const actionNames: Record<string, string> = {
  get autostart_on() {
    return tr("已固定自动启动配置", "Auto-start saved")
  },
  get autostart_off() {
    return tr("已取消自动启动", "Auto-start disabled")
  },
  get autostart_restored() {
    return tr("已恢复服务，仅观察", "Service restored in observe-only mode")
  },
  get autostart_failed() {
    return tr("自动启动被阻止", "Auto-start blocked")
  },
  get profile_saved() {
    return tr("已保存接口配置", "Interface saved")
  },
  get model_imported() {
    return tr("已导入权重", "Weights imported")
  },
  get acquire_requested() {
    return tr("请求启动采集", "Data capture requested")
  },
  get load_requested() {
    return tr("请求加载模型", "Model load requested")
  },
  get start_requested() {
    return tr("请求启动服务", "Service start requested")
  },
  get stop_requested() {
    return tr("请求停止", "Stop requested")
  },
  get enable_requested() {
    return tr("请求启用下发", "Command enable requested")
  },
  get pause_requested() {
    return tr("请求暂停下发", "Command pause requested")
  },
  get target_local() {
    return tr("调整 SP", "Setpoint changed")
  },
  get target_follow() {
    return tr("恢复跟随", "Following client SP")
  },
  get shadow_on() {
    return tr("影子模式已开启", "Shadow mode enabled")
  },
  get shadow_off() {
    return tr("影子模式已关闭", "Shadow mode disabled")
  },
  get shadow_off_requested() {
    return tr("正在关闭影子模式", "Disabling shadow mode")
  },
  get ready() {
    return tr("模型已预热", "Model warmed up")
  },
  get running() {
    return tr("服务已启动", "Service started")
  },
  get connected() {
    return tr("MQTT 已连接", "MQTT connected")
  },
  get disconnected() {
    return tr("MQTT 已断开", "MQTT disconnected")
  },
  get enabled() {
    return tr("已启用下发", "Commands enabled")
  },
  get paused() {
    return tr("已暂停下发", "Commands paused")
  },
  get stopped() {
    return tr("已停止", "Stopped")
  },
  get failed() {
    return tr("运行失败", "Run failed")
  },
  get finished() {
    return tr("已结束", "Ended")
  },
}
const sizeText = (n: number) =>
  n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(2) + " GiB" : (n / 1024 ** 2).toFixed(1) + " MiB"
const when = (s: number) =>
  new Date(s * 1000).toLocaleString(locale(), {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  })
const origin = {
  get disk() {
    return tr("服务器目录", "Server folder")
  },
  get import() {
    return tr("本机模型库", "Local library")
  },
}
const active = (job: Job) => ["loading", "ready", "starting", "running", "stopping"].includes(job.phase)
type View = (id: string) => void

function CopyText({ value, label }: { value: string; label: string }) {
  const [copied, set] = useState(false)
  const ref = useRef<HTMLElement>(null)
  return (
    <div className="row copy-value">
      <code ref={ref} title={value}>
        {value}
      </code>
      <Tool
        label={copied ? tr("已复制", "Copied") : label}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value)
            set(true)
            window.setTimeout(() => set(false), 1500)
          } catch {
            if (ref.current) window.getSelection()?.selectAllChildren(ref.current)
          }
        }}
      >
        {copied ? <Check /> : <Copy />}
      </Tool>
    </div>
  )
}

function Details({
  job,
  state,
  run,
  view,
  journal,
}: {
  job: Job
  state: LaunchState
  run?: Run
  view: View
  journal?: React.ReactNode
}) {
  const live = active(job)
  const service = job.mode === "service"
  const field = job.mode === "mqtt" || job.mode === "http"
  const stats = job.stats
  const loading = job.phase === "loading"
  const running = job.phase === "running"
  if (!job.model) return null
  const issue = job.complete === false || !!stats?.dropped || job.recorderError
  const compact = running && field && !state.monitor
  const properties = job.fingerprint && !state.monitor && (
    <dl className="launch-properties">
      <dt>{tr("运行环境", "Runtime")}</dt>
      <dd>
        {job.device?.toUpperCase()} · PyTorch {job.torch} ·{" "}
        {live ? tr("进程", "PID") : tr("原进程", "Previous PID")} {job.pid}
      </dd>
      <dt>{tr("网络结构", "Architecture")}</dt>
      <dd>
        {job.architecture === "aio_m2_omniplan" ? "M2 OmniPlan" : "M3"} · {job.layers}{" "}
        {tr("层 · 隐藏维度", "layers · hidden size")} {job.width} · {job.weights}
      </dd>
      {compact && (
        <>
          <dt>{tr("模型参数", "Parameters")}</dt>
          <dd>{job.parameters?.toLocaleString("en-US") ?? "—"}</dd>
          <dt>{tr("预热耗时", "Warm-up time")}</dt>
          <dd>{job.warmupMs == null ? "—" : job.warmupMs + " ms"}</dd>
          <dt>{tr("记录事件", "Events")}</dt>
          <dd>
            {tr("已确认", "Confirmed")} {stats?.acked ?? 0} {tr("· 待写入", "· Queued")} {stats?.queued ?? 0}{" "}
            {tr("· 丢失", "· Lost")} {stats?.dropped ?? 0}
          </dd>
        </>
      )}
      {field && !live && job.mqtt?.log && job.episode && job.mqtt.published > 0 && (
        <>
          <dt>{tr("累计发送指令", "Commands sent")}</dt>
          <dd>{job.mqtt.published}</dd>
          <dt>{tr("累计收到已执行回执", "Execution confirmations received")}</dt>
          <dd>{job.mqtt.applied}</dd>
        </>
      )}
      <dt>{tr("模型指纹", "Model fingerprint")}</dt>
      <dd>
        <CopyText value={job.fingerprint} label={tr("复制模型指纹", "Copy model fingerprint")} />
      </dd>
      {job.sha256 && (
        <>
          <dt>{tr("文件 SHA-256", "File SHA-256")}</dt>
          <dd>
            <CopyText value={job.sha256} label={tr("复制文件摘要", "Copy file hash")} />
          </dd>
        </>
      )}
    </dl>
  )
  const warnings = (
    <>
      {job.error && (
        <p className="bad" role="alert">
          {serverText(job.error)}
        </p>
      )}
      {issue && (
        <p className="warn" role="alert">
          {tr("本次记录可能不完整。", "This recording may be incomplete.")}
        </p>
      )}
    </>
  )
  if (compact && properties)
    return (
      <>
        {warnings}
        <details className="workspace-fold launch-details">
          <summary>
            {tr("模型与进程信息", "Model and process")}{" "}
            <small>
              {job.device?.toUpperCase()} ·{" "}
              {job.weights === "policy_ema" ? tr("EMA 权重", "EMA weights") : tr("主权重", "Primary weights")}
            </small>
          </summary>
          {properties}
        </details>
      </>
    )
  return (
    <Panel className="launch-details">
      <div className="row between wrap">
        <div className="row wrap">
          <h2>{live ? tr("当前实例", "Current instance") : tr("上次启动", "Last run")}</h2>
          {!live && (
            <span className="launch-name" title={job.model.name}>
              {job.model.name}
            </span>
          )}
        </div>
        <div className="row wrap">
          {journal}
          {!live && run && run.seq > 0 && (
            <Button variant="outline" icon={<ArrowRight />} onClick={() => view(run.run)}>
              {tr("查看推理监控", "Open monitor")}
            </Button>
          )}
        </div>
      </div>
      <div className="row context wrap">
        <span>
          {field
            ? job.mode === "http"
              ? tr("HTTP 推理服务", "HTTP inference")
              : tr("MQTT 推理服务", "MQTT inference")
            : tr("本机推理服务", "Local inference")}
        </span>
        <i />
        <span>{job.device?.toUpperCase()}</span>
        <i />
        <span>
          {job.weights === "policy_ema" ? tr("EMA 权重", "EMA weights") : tr("主权重", "Primary weights")}
        </span>
      </div>
      {loading && (
        <div className="row" role="status">
          <LoaderCircle className="animate-spin" />
          {job.stage ? stages[job.stage] : tr("初始化模型环境", "Initializing runtime")}
        </div>
      )}
      {job.phase === "stopping" && <p role="status">{tr("正在写入剩余记录", "Saving remaining records")}</p>}
      {warnings}
      {job.fingerprint && (
        <dl className="launch-metrics">
          <div>
            <dt>{tr("模型参数", "Parameters")}</dt>
            <dd>{job.parameters?.toLocaleString("en-US")}</dd>
          </div>
          <div>
            <dt>{tr("预热耗时", "Warm-up time")}</dt>
            <dd>{job.warmupMs == null ? "—" : job.warmupMs + " ms"}</dd>
          </div>
          <div>
            <dt>{tr("本次推理", "Inference")}</dt>
            <dd>
              {job.steps ?? 0}
              {service || field
                ? tr(" 拍", job.steps === 1 ? " step" : " steps")
                : tr(" / 180 拍", " / 180 steps")}
            </dd>
          </div>
          <div>
            <dt>{tr("已确认事件", "Confirmed events")}</dt>
            <dd>{stats?.acked ?? 0}</dd>
          </div>
          <div>
            <dt>{tr("待写入 / 丢失", "Queued / lost")}</dt>
            <dd>
              {stats?.queued ?? 0} / {stats?.dropped ?? 0}
            </dd>
          </div>
        </dl>
      )}
      {service && running && !state.monitor && (
        <div className="launch-endpoint">
          <span>
            {!job.configured
              ? tr("等待本机客户端初始化", "Waiting for local client")
              : job.steps
                ? tr("本机推理接口", "Local endpoint")
                : tr("等待第一拍观测", "Waiting for first observation")}
          </span>
          <CopyText value={state.socket} label={tr("复制推理套接字路径", "Copy socket path")} />
        </div>
      )}
      {job.rejected ? (
        <p className="warn">
          {tr("本机接口已拒绝", "Local interface rejected")} {job.rejected}{" "}
          {tr("个无效或过期请求", "invalid or expired requests")}
        </p>
      ) : null}
      {properties && (
        <details>
          <summary>{tr("模型与进程信息", "Model and process")}</summary>
          {properties}
        </details>
      )}
    </Panel>
  )
}

export function Launcher({
  feed,
  view,
  configure,
  children,
}: {
  feed: ReturnType<typeof useFeed>
  view: View
  configure: () => void
  children?: React.ReactNode
}) {
  const info = feed.info!,
    state = info.launcher!
  const { models, job, monitor } = state
  const live = active(job)
  const [key, select] = useState(job.model?.id ?? models[0]?.id ?? "")
  const [mode, changeMode] = useState(live && job.mode === "service" ? 1 : 0)
  const [device, changeDevice] = useState(job.device === "cuda" ? 1 : 0)
  const [weights, changeWeights] = useState(job.weights === "policy_ema" ? 1 : 0)
  const [error, fail] = useState("")
  const [pending, busy] = useState("")
  const [file, setFile] = useState<File>()
  const [stop, confirmStop] = useState<string>()
  const [filter, search] = useState("")
  const [drag, dragging] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const selected = live ? job.model : models.find((x) => x.id === key)
  const disabled = live || !!pending
  const acquiring = live && job.mode === "acquire"
  const history = (state.acquisitions || []).filter((a) => !acquiring || a.episode !== job.episode)
  const field = live ? job.mode === "mqtt" || job.mode === "http" || acquiring : mode === 0
  const run = info.runs.find((r) => r.run === job.episode)
  const trouble = feed.error || info.warning
  const text = filter.trim().toLowerCase()
  const match = models.filter((m) => m.name.toLowerCase().includes(text))
  const hiddenSelection = !live && !!selected && !match.includes(selected)
  const unavailable =
    !selected ||
    hiddenSelection ||
    !!pending ||
    !!trouble ||
    !!state.missing.length ||
    (field && (!state.site || state.mqttMissing))
  const jobTitle =
    (acquiring || job.mode === "mqtt" || job.mode === "http") && job.phase === "running" && !job.mqtt?.online
      ? tr("等待连接", "Waiting for connection")
      : job.phase === "running" && job.mqtt?.block === "waiting"
        ? tr("等待首拍", "Waiting for first sample")
        : job.phase === "running" && job.mqtt?.block === "stale"
          ? state.site?.origin === "replay"
            ? tr("等待回放输入", "Waiting for replay data")
            : tr("采样中断", "Sampling interrupted")
          : acquiring
            ? job.phase === "running"
              ? tr("采集中", "Capturing")
              : job.phase === "loading"
                ? tr("正在接入", "Connecting")
                : tr("正在停止", "Stopping")
            : job.mode === "acquire" && job.phase === "stopped"
              ? tr("已停止采集", "Capture stopped")
              : job.phase === "idle"
                ? tr("待启动", "Idle")
                : phases[job.phase]

  function choose(input?: File) {
    if (!input || disabled || !state.importLimit) return
    fail("")
    if (!/\.(pt|pth|ckpt)$/i.test(input.name) || !input.size || input.size > state.importLimit) {
      fail(
        tr(
          "请选择不超过 2 GiB 的 M2 / M3 权重文件。较大的文件请放入服务器模型目录。",
          "Select an M2 or M3 checkpoint up to 2 GiB. Place larger files in the server model folder.",
        ),
      )
      return
    }
    setFile(input)
  }
  async function send(action: string, config: Record<string, unknown> = {}) {
    if (pending) return
    fail("")
    busy(action === "load" && config.start ? "auto" : action)
    try {
      const result = await feed.launch(action === "import" && file ? file : { action, ...config })
      if (result.id) {
        select(result.id)
        search("")
      }
      if (action === "stop") confirmStop(undefined)
    } catch (e) {
      fail(
        e instanceof Error
          ? e.message
          : tr("操作失败，请刷新后重试", "Action failed. Refresh and try again."),
      )
    } finally {
      setFile(undefined)
      confirmStop(undefined)
      busy("")
    }
  }
  function launch(start: boolean) {
    if (job.phase === "ready") return send("start")
    return send("load", {
      model: selected?.id,
      mode: field ? (state.site?.transport ?? "mqtt") : "service",
      ...(field ? { site: state.site?.id } : {}),
      device: device ? "cuda" : "cpu",
      weights: weights ? "policy_ema" : "policy",
      speed: 1,
      start,
    })
  }
  return (
    <div className="workspace stack launcher">
      <header className="row between wrap">
        <div className="identity">
          <div className="row wrap">
            <h1>{monitor ? tr("现场监控", "Live monitor") : tr("现场运行", "Operations")}</h1>
            {monitor && <AntTag theme="default">{tr("只读", "Read-only")}</AntTag>}
            {state.automatic && <AntTag theme="default">{tr("自动启动", "Auto-start")}</AntTag>}
            <span role="status" aria-live="polite">
              <AntTag
                theme={
                  feed.error || job.phase === "failed"
                    ? "error"
                    : job.phase === "running" &&
                        job.mqtt &&
                        (!job.mqtt.online || job.mqtt.block === "waiting" || job.mqtt.block === "stale")
                      ? job.mqtt.block === "waiting" || state.site?.origin === "replay"
                        ? "default"
                        : "warning"
                      : job.phase === "running"
                        ? "blue"
                        : job.phase === "ready"
                          ? "success"
                          : "default"
                }
              >
                {feed.error ? tr("状态未知", "Status unknown") : jobTitle}
              </AntTag>
            </span>
          </div>
          <div className="row context wrap">
            <span>{state.site && field ? state.site.site + " / " + state.site.unit : "AIO Scope"}</span>
            <i />
            <span className="launch-name" title={selected?.name}>
              {acquiring
                ? tr("仅采集 · 未加载模型", "Capture only · No model loaded")
                : selected?.name ||
                  (monitor ? tr("未加载模型", "No model loaded") : tr("未选模型", "No model selected"))}
            </span>
            <i />
            <span>
              {info.receiver?.live && !info.receiver.blocked
                ? tr("本机记录服务就绪", "Recorder ready")
                : tr("等待本机记录服务", "Waiting for recorder")}
            </span>
            {info.receiver && (
              <>
                <i />
                <span>
                  {tr("可用空间", "Free space")} {sizeText(info.receiver.free)}
                </span>
              </>
            )}
          </div>
        </div>
        {!monitor && (
          <div className="row wrap">
            {live ? (
              <>
                {run && run.seq > 0 && (
                  <Button variant="outline" icon={<ArrowRight />} onClick={() => view(run.run)}>
                    {tr("查看推理监控", "Open monitor")}
                  </Button>
                )}
                <Button
                  variant="outline"
                  icon={<Square />}
                  disabled={job.phase === "stopping" || !!pending || !!feed.error}
                  onClick={() => {
                    if (job.phase === "running" || job.phase === "starting") confirmStop(state.revision)
                    else void send("stop")
                  }}
                >
                  {acquiring
                    ? tr("停止采集", "Stop capture")
                    : job.phase === "ready"
                      ? tr("卸载模型", "Unload model")
                      : job.phase === "loading"
                        ? tr("取消加载", "Cancel loading")
                        : job.phase === "stopping"
                          ? tr("停止中", "Stopping")
                          : tr("停止并卸载", "Stop and unload")}
                </Button>
                {job.phase === "ready" && (
                  <Button
                    icon={<Play />}
                    loading={pending === "start"}
                    disabled={unavailable}
                    onClick={() => launch(true)}
                  >
                    {tr("启动服务", "Start service")}
                  </Button>
                )}
              </>
            ) : (
              <>
                <Button
                  variant="secondary"
                  loading={pending === "load"}
                  disabled={unavailable}
                  onClick={() => launch(false)}
                >
                  {tr("仅加载", "Load only")}
                </Button>
                <Button
                  icon={<Play />}
                  loading={pending === "auto"}
                  disabled={unavailable}
                  onClick={() => launch(true)}
                >
                  {tr("加载并启动", "Load and start")}
                </Button>
              </>
            )}
          </div>
        )}
      </header>
      {monitor && !live && (
        <Panel>
          <h2>
            {job.phase === "failed"
              ? tr("服务异常", "Service error")
              : tr("等待服务启动", "Waiting for service")}
          </h2>
        </Panel>
      )}
      {(error || trouble || state.missing.length > 0) && (
        <Alert className="alert row border-border rounded-md">
          <CircleAlert />
          <span>
            {serverText(error || trouble || "") ||
              tr("缺少 ", "Missing ") +
                state.missing.join(tr("、", ", ")) +
                (state.mqttMissing ? "" : tr(" · 仅支持采集", " · Capture only"))}
          </span>
          {error && (
            <Button variant="ghost" onClick={() => fail("")}>
              {tr("知道了", "Dismiss")}
            </Button>
          )}
        </Alert>
      )}
      {state.bootError && (
        <p role="alert" className="bad">
          {serverText(state.bootError)}
        </p>
      )}
      {state.operationError && (
        <p className="bad" role="alert">
          {tr(
            "操作记录写入失败，请检查存储空间和权限。",
            "Could not write the activity log. Check storage and permissions.",
          )}
        </p>
      )}
      {field && (!monitor || live) && <MqttPanel feed={feed} live={live} fail={fail} configure={configure} />}
      {job.mode === "acquire" && !live && job.error && (
        <p className="bad" role="alert">
          {serverText(job.error)}
        </p>
      )}
      {live && <Details job={job} state={state} view={view} run={run} />}
      {!live && !monitor && (
        <div className="launch-layout">
          <Panel
            className={"model-library" + (drag ? " dragging" : "")}
            onDragOver={(e) => {
              e.preventDefault()
              if (state.importLimit && !disabled) dragging(true)
            }}
            onDragLeave={(e) => {
              if (!e.currentTarget.contains(e.relatedTarget as Node)) dragging(false)
            }}
            onDrop={(e) => {
              e.preventDefault()
              dragging(false)
              choose(e.dataTransfer.files[0])
            }}
          >
            <div className="row between wrap">
              <h2>{tr("模型库", "Model library")}</h2>
              <div className="row">
                <Tool
                  label={tr("刷新模型目录", "Refresh model folder")}
                  disabled={!!pending}
                  onClick={() => send("refresh")}
                >
                  <RefreshCw />
                </Tool>
                {!!state.importLimit && (
                  <>
                    <input
                      hidden
                      ref={picker}
                      type="file"
                      aria-label={tr("模型权重文件", "Model weights")}
                      accept=".pt,.pth,.ckpt"
                      onChange={(e) => {
                        choose(e.target.files?.[0])
                        e.target.value = ""
                      }}
                    />
                    <Button
                      variant="outline"
                      disabled={disabled}
                      icon={<Upload />}
                      onClick={() => picker.current?.click()}
                    >
                      {pending === "import" ? tr("正在导入", "Importing") : tr("导入权重", "Import weights")}
                    </Button>
                  </>
                )}
              </div>
            </div>
            {(models.length > 5 || filter) && (
              <Input
                type="search"
                aria-label={tr("搜索模型", "Search models")}
                placeholder={tr("搜索模型名称", "Search by model name")}
                value={filter}
                onChange={(e) => search(e.target.value)}
              />
            )}
            {hiddenSelection && (
              <div className="row between">
                <span role="status">
                  {tr("已选模型不在筛选结果中", "Selected model is outside this filter")}
                </span>
                <Button variant="ghost" onClick={() => search("")}>
                  {tr("清除筛选", "Clear filter")}
                </Button>
              </div>
            )}
            <div className="model-list" role="group" aria-label={tr("选择模型", "Select model")}>
              {match.map((m) => (
                <Button
                  key={m.id}
                  variant="ghost"
                  className="model-item"
                  aria-label={m.name}
                  aria-pressed={m.id === selected?.id}
                  disabled={disabled && m.id !== selected?.id}
                  onClick={() => {
                    if (!disabled) {
                      select(m.id)
                      fail("")
                    }
                  }}
                >
                  <FileBox />
                  <span>
                    <b title={m.name}>{m.name}</b>
                    <small>
                      {origin[m.source]}
                      {m.size != null ? " · " + sizeText(m.size) : tr(" · 仅供联调", " · Test only")}
                      {m.mtime ? " · " + when(m.mtime) : ""}
                    </small>
                  </span>
                  {m.id === selected?.id && <Check />}
                </Button>
              ))}
              {!match.length &&
                (models.length ? (
                  <p>{tr("没有匹配的模型", "No matching models")}</p>
                ) : (
                  <div className="launch-blank">
                    <FileBox />
                    <span>
                      {state.importLimit
                        ? tr("拖入 M2 / M3 权重", "Drop M2 or M3 weights here")
                        : tr("模型目录为空", "Model folder is empty")}
                    </span>
                  </div>
                ))}
            </div>
            {state.more > 0 && (
              <p className="warn">
                {tr(
                  "仅显示最近 256 个文件 · 另有 " + state.more + " 个",
                  "Showing the latest 256 files · " + state.more + " more",
                )}
              </p>
            )}
            <div className="model-path">
              <Folder />
              <CopyText value={state.directory} label={tr("复制模型目录", "Copy model folder")} />
            </div>
          </Panel>
          <Panel className="launch-settings">
            <h2>{tr("运行配置", "Run settings")}</h2>
            <div className="launch-fields">
              <label>
                {tr("运行方式", "Mode")}
                <Choice
                  label={tr("运行方式", "Mode")}
                  options={[
                    state.site
                      ? (state.site.origin === "replay"
                          ? tr("历史回放", "Replay")
                          : state.site.environment === "bench"
                            ? tr("本机联调", "Local test")
                            : tr("现场推理", "Live inference")) +
                        " · " +
                        (state.site.transport === "http"
                          ? state.site.broker.tls
                            ? "HTTPS"
                            : "HTTP"
                          : "MQTT")
                      : tr("现场推理", "Live inference"),
                    tr("本机推理服务", "Local inference"),
                  ]}
                  index={mode}
                  onChange={changeMode}
                  disabled={disabled}
                />
              </label>
              <label>
                {tr("计算设备", "Device")}
                <Choice
                  label={tr("计算设备", "Device")}
                  options={["CPU", "CUDA"]}
                  index={device}
                  onChange={changeDevice}
                  disabled={disabled}
                />
              </label>
              <label>
                {tr("模型权重", "Weights")}
                <Choice
                  label={tr("模型权重", "Weights")}
                  options={[tr("主权重", "Primary weights"), tr("EMA 权重", "EMA weights")]}
                  index={weights}
                  onChange={changeWeights}
                  disabled={disabled}
                />
              </label>
            </div>
          </Panel>
        </div>
      )}
      {!live && !monitor && (
        <Details
          job={job}
          state={state}
          view={view}
          run={run}
          journal={
            job.episode && (
              <>
                {(job.mode === "mqtt" || job.mode === "http") && job.mqtt?.log && (
                  <Journal feed={feed} episode={job.episode} fail={fail} />
                )}
                {!!job.steps && <SessionDownload key={job.episode} feed={feed} episode={job.episode} />}
              </>
            )
          }
        />
      )}
      {children}
      {!!history.length && (
        <details className="workspace-fold">
          <summary>
            {tr("采集历史", "Capture history")}{" "}
            <small>{tr(history.length + " 次", String(history.length))}</small>
            {history.some((item) => !item.closed) && (
              <small className="warn">{tr("有未结束记录", "Unclosed sessions")}</small>
            )}
          </summary>
          <div className="site-records">
            {history.map((item) => (
              <div key={item.episode} className="row between wrap">
                <div className="row context wrap">
                  <b className="mqtt-name">
                    {item.site} / {item.unit}
                  </b>
                  <i />
                  <span>{when(item.started / 1000)}</span>
                  <i />
                  <span>
                    {item.closed
                      ? item.count == null
                        ? tr("已结束", "Ended")
                        : item.count + tr(" 拍", item.count === 1 ? " step" : " steps")
                      : tr("未收到结束记录", "Missing end record")}
                  </span>
                  <i />
                  <span>{sizeText(item.size)}</span>
                  <i />
                  <span title={item.episode}>{item.episode.slice(0, 8)}</span>
                </div>
                <div className="row wrap">
                  <Journal feed={feed} episode={item.episode} fail={fail} />
                  <SessionDownload feed={feed} episode={item.episode} />
                </div>
              </div>
            ))}
          </div>
        </details>
      )}
      {!!state.operations?.length && (
        <details className="workspace-fold">
          <summary>
            {tr("操作记录", "Activity log")}{" "}
            <small>
              {tr("最近 " + state.operations.length + " 条", "Latest " + state.operations.length)}
            </small>
          </summary>
          <div className="site-records">
            {state.operations.map((op, i) => (
              <div className="row between wrap" key={op.ms + "-" + i}>
                <div className="row wrap">
                  <small>{new Date(op.ms).toLocaleString(locale(), { hour12: false })}</small>
                  <b>{actionNames[op.code] || op.code}</b>
                  {op.point && (
                    <span className="mqtt-name">
                      {op.point}
                      {op.target != null ? " → " + op.target : ""}
                    </span>
                  )}
                  {op.reason && reasons[op.reason] && <span>{reasons[op.reason]}</span>}
                </div>
                <div className="row context wrap">
                  {op.site && (
                    <span className="mqtt-name">
                      {op.site} / {op.unit}
                    </span>
                  )}
                  {op.model && <span className="mqtt-name">{op.model}</span>}
                  {op.episode && <span title={op.episode}>{op.episode.slice(0, 8)}</span>}
                </div>
              </div>
            ))}
          </div>
        </details>
      )}
      {!monitor && !!info.runs.length && (
        <details className="workspace-fold launch-history">
          <summary>
            {tr("推理记录", "Inference history")}{" "}
            <small>{tr(info.runs.length + " 次", String(info.runs.length))}</small>
            {info.runs.some((r) => r.errors || r.missing) && (
              <small className="warn">{tr("有异常记录", "Issues detected")}</small>
            )}
          </summary>
          <ul>
            {info.runs.map((r) => (
              <li key={r.run}>
                <Button
                  variant="ghost"
                  disabled={!r.seq}
                  onClick={() => view(r.run)}
                  aria-label={tr("查看运行 ", "View run ") + r.run.slice(0, 8)}
                >
                  <span className="history-name">
                    <b>{r.instance}</b>
                    <small>
                      {when(r.ts)} · {r.run.slice(0, 8)}
                    </small>
                  </span>
                  <span className="history-fingerprint" title={r.version}>
                    {tr("模型 /", "Model /")} {r.version.slice(0, 10)}
                  </span>
                  <span>
                    {r.calls ?? r.count} {tr("拍", (r.calls ?? r.count) === 1 ? "step" : "steps")}
                  </span>
                  <AntTag
                    theme={
                      r.errors || r.missing
                        ? "warning"
                        : r.ended
                          ? "default"
                          : r.run === job.episode && live
                            ? "success"
                            : "default"
                    }
                  >
                    {r.errors || r.missing
                      ? tr("有异常", "Issues")
                      : r.ended
                        ? tr("已结束", "Ended")
                        : r.run === job.episode && live
                          ? tr("运行中", "Running")
                          : tr("未结束", "Not ended")}
                  </AntTag>
                  <ChevronRight />
                </Button>
              </li>
            ))}
          </ul>
        </details>
      )}
      {file && (
        <Modal
          title={tr("导入权重", "Import weights")}
          description={tr(
            "仅导入来源可信的 M2 / M3 权重。",
            "Only import M2 or M3 weights from a trusted source.",
          )}
          close={() => {
            if (!pending) setFile(undefined)
          }}
        >
          <p className="launch-filename">
            {file.name} · {sizeText(file.size)}
          </p>
          <div className="row end">
            <Button variant="outline" disabled={!!pending} onClick={() => setFile(undefined)}>
              {tr("取消", "Cancel")}
            </Button>
            <Button
              variant="primary"
              loading={pending === "import"}
              disabled={!!pending}
              onClick={() => send("import")}
            >
              {tr("确认导入", "Confirm import")}
            </Button>
          </div>
        </Modal>
      )}
      {stop && (
        <Modal
          title={
            state.site?.environment === "bench" && field
              ? tr("停止本机联调？", "Stop local test?")
              : acquiring
                ? tr("停止现场采集？", "Stop data capture?")
                : field
                  ? tr("停止现场推理服务？", "Stop live inference?")
                  : tr("停止本机推理服务？", "Stop local inference?")
          }
          description={
            acquiring
              ? tr("接口将关闭，已采集记录保留。", "The interface will close. Captured data will be kept.")
              : field
                ? tr(
                    "接口将关闭。已发送的指令无法撤回，未到达的回执可能丢失。",
                    "The interface will close. Sent commands cannot be recalled. Pending acknowledgments may be lost.",
                  )
                : tr("本机客户端将无法继续请求此实例。", "Local clients will lose access to this instance.")
          }
          close={() => confirmStop(undefined)}
        >
          {job.mqtt?.armed && (
            <p className="warn" role="alert">
              {tr(
                "下发仍在启用中。请先暂停下发并核对现场接管状态。",
                "Commands are enabled. Pause them and verify local control has resumed before stopping.",
              )}
            </p>
          )}
          {job.mqtt?.pending && (
            <p className="warn" role="alert">
              {tr(
                "仍有指令在途。请先核对执行端回执。",
                "A command is pending. Check its acknowledgment before stopping.",
              )}
            </p>
          )}
          {state.automatic && (
            <p className="warn">
              {tr(
                "手动停止会同时取消此接口的自动启动。",
                "Stopping manually also disables auto-start for this interface.",
              )}
            </p>
          )}
          <p className="launch-filename">
            {acquiring
              ? state.site?.site + " / " + state.site?.unit
              : job.model?.name + " · " + job.device?.toUpperCase()}
          </p>
          <div className="row end">
            <Button variant="outline" onClick={() => confirmStop(undefined)}>
              {tr("取消", "Cancel")}
            </Button>
            <Button
              variant="destructive"
              disabled={!!pending || stop !== state.revision}
              onClick={() => send("stop", { revision: stop })}
            >
              {acquiring ? tr("确认停止采集", "Stop capture") : tr("确认停止并卸载", "Stop and unload")}
            </Button>
          </div>
        </Modal>
      )}
    </div>
  )
}
