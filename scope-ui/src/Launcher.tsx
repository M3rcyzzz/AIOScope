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
  idle: "未加载",
  loading: "正在加载",
  ready: "已就绪",
  starting: "正在启动",
  running: "运行中",
  stopping: "正在停止",
  stopped: "已卸载",
  finished: "运行结束",
  failed: "运行失败",
}
const stages = { verify: "校验权重文件", weights: "匹配模型参数", warmup: "预热推理", loaded: "预热完成" }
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
  autostart_on: "已固定自动启动配置",
  autostart_off: "已取消自动启动",
  autostart_restored: "已恢复服务，仅观察",
  autostart_failed: "自动启动被阻止",
  profile_saved: "已保存现场配置",
  model_imported: "已导入权重",
  acquire_requested: "请求启动采集",
  load_requested: "请求加载模型",
  start_requested: "请求启动服务",
  stop_requested: "请求停止",
  enable_requested: "请求启用下发",
  pause_requested: "请求暂停下发",
  ready: "模型已预热",
  running: "服务已启动",
  connected: "MQTT 已连接",
  disconnected: "MQTT 已断开",
  enabled: "已启用下发",
  paused: "已暂停下发",
  stopped: "已停止",
  failed: "运行失败",
  finished: "已结束",
}
const sizeText = (n: number) =>
  n >= 1024 ** 3 ? (n / 1024 ** 3).toFixed(2) + " GiB" : (n / 1024 ** 2).toFixed(1) + " MiB"
const when = (s: number) =>
  new Date(s * 1000).toLocaleString("zh-CN", {
    month: "2-digit",
    day: "2-digit",
    hour: "2-digit",
    minute: "2-digit",
    hour12: false,
  })
const origin = { disk: "服务器目录", import: "本机模型库" }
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
        label={copied ? "已复制" : label}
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
      <dt>运行环境</dt>
      <dd>
        {job.device?.toUpperCase()} · PyTorch {job.torch} · {live ? "进程" : "原进程"} {job.pid}
      </dd>
      <dt>网络结构</dt>
      <dd>
        {job.architecture === "aio_m2_omniplan" ? "M2 OmniPlan" : "M3"} · {job.layers} 层 · 隐藏维度{" "}
        {job.width} · {job.weights}
      </dd>
      {compact && (
        <>
          <dt>模型参数</dt>
          <dd>{job.parameters?.toLocaleString("en-US") ?? "—"}</dd>
          <dt>预热耗时</dt>
          <dd>{job.warmupMs == null ? "—" : job.warmupMs + " ms"}</dd>
          <dt>记录事件</dt>
          <dd>
            已确认 {stats?.acked ?? 0} · 待写入 {stats?.queued ?? 0} · 丢失 {stats?.dropped ?? 0}
          </dd>
        </>
      )}
      <dt>模型指纹</dt>
      <dd>
        <CopyText value={job.fingerprint} label="复制模型指纹" />
      </dd>
      {job.sha256 && (
        <>
          <dt>文件 SHA-256</dt>
          <dd>
            <CopyText value={job.sha256} label="复制文件摘要" />
          </dd>
        </>
      )}
    </dl>
  )
  const warnings = (
    <>
      {job.error && (
        <p className="bad" role="alert">
          {job.error}
        </p>
      )}
      {issue && (
        <p className="warn" role="alert">
          本次记录可能不完整。请核对采集状态和记录缺口。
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
            模型与进程信息{" "}
            <small>
              {job.device?.toUpperCase()} · {job.weights === "policy_ema" ? "EMA 权重" : "主权重"}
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
          <h2>{live ? "当前实例" : "上次启动"}</h2>
          {!live && (
            <span className="launch-name" title={job.model.name}>
              {job.model.name}
            </span>
          )}
        </div>
        {field && !live && job.mqtt?.log && job.episode && (
          <small>
            已下发 {job.mqtt.published} · 已确认执行 {job.mqtt.applied}
          </small>
        )}
        <div className="row wrap">
          {journal}
          {!live && run && run.seq > 0 && (
            <Button variant="outline" icon={<ArrowRight />} onClick={() => view(run.run)}>
              查看推理监控
            </Button>
          )}
        </div>
      </div>
      <div className="row context wrap">
        <span>{field ? (job.mode === "http" ? "HTTP 推理服务" : "MQTT 推理服务") : "本机推理服务"}</span>
        <i />
        <span>{job.device?.toUpperCase()}</span>
        <i />
        <span>{job.weights === "policy_ema" ? "EMA 权重" : "主权重"}</span>
      </div>
      {loading && (
        <div className="row" role="status">
          <LoaderCircle className="animate-spin" />
          {job.stage ? stages[job.stage] : "初始化模型环境"}
        </div>
      )}
      {job.phase === "stopping" && <p role="status">正在等待本拍完成并写入剩余记录。</p>}
      {warnings}
      {job.fingerprint && (
        <dl className="launch-metrics">
          <div>
            <dt>模型参数</dt>
            <dd>{job.parameters?.toLocaleString("en-US")}</dd>
          </div>
          <div>
            <dt>预热耗时</dt>
            <dd>{job.warmupMs == null ? "—" : job.warmupMs + " ms"}</dd>
          </div>
          <div>
            <dt>本次推理</dt>
            <dd>
              {job.steps ?? 0}
              {service || field ? " 拍" : " / 180 拍"}
            </dd>
          </div>
          <div>
            <dt>已确认事件</dt>
            <dd>{stats?.acked ?? 0}</dd>
          </div>
          <div>
            <dt>待写入 / 丢失</dt>
            <dd>
              {stats?.queued ?? 0} / {stats?.dropped ?? 0}
            </dd>
          </div>
        </dl>
      )}
      {service && running && !state.monitor && (
        <div className="launch-endpoint">
          <span>
            {!job.configured ? "等待本机客户端初始化" : job.steps ? "本机推理接口" : "等待第一拍观测"}
          </span>
          <CopyText value={state.socket} label="复制推理套接字路径" />
        </div>
      )}
      {job.rejected ? <p className="warn">本机接口已拒绝 {job.rejected} 个无效或过期请求</p> : null}
      {properties && (
        <details>
          <summary>模型与进程信息</summary>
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
      ? "等待连接"
      : job.phase === "running" && job.mqtt?.block === "waiting"
        ? "等待首拍"
        : job.phase === "running" && job.mqtt?.block === "stale"
          ? state.site?.origin === "replay"
            ? "等待回放输入"
            : "采样中断"
          : acquiring
            ? job.phase === "running"
              ? "采集中"
              : job.phase === "loading"
                ? "正在接入"
                : "正在停止"
            : job.mode === "acquire" && job.phase === "stopped"
              ? "已停止采集"
              : job.phase === "idle"
                ? "待启动"
                : phases[job.phase]

  function choose(input?: File) {
    if (!input || disabled || !state.importLimit) return
    fail("")
    if (!/\.(pt|pth|ckpt)$/i.test(input.name) || !input.size || input.size > state.importLimit) {
      fail("请选择不超过 2 GiB 的 M2 / M3 权重文件。较大的文件请放入服务器模型目录。")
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
      fail(e instanceof Error ? e.message : "操作失败，请刷新后重试")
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
            <h1>{monitor ? "现场监控" : "现场运行"}</h1>
            {monitor && <AntTag theme="default">只读</AntTag>}
            {state.automatic && <AntTag theme="default">自动启动</AntTag>}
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
                {feed.error ? "状态未知" : jobTitle}
              </AntTag>
            </span>
          </div>
          <div className="row context wrap">
            <span>{state.site && field ? state.site.site + " / " + state.site.unit : "AIO Scope"}</span>
            <i />
            <span className="launch-name" title={selected?.name}>
              {acquiring ? "仅采集 · 未加载模型" : selected?.name || (monitor ? "未加载模型" : "未选模型")}
            </span>
            <i />
            <span>
              {info.receiver?.live && !info.receiver.blocked ? "本机记录服务就绪" : "等待本机记录服务"}
            </span>
            {info.receiver && (
              <>
                <i />
                <span>可用空间 {sizeText(info.receiver.free)}</span>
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
                    查看推理监控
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
                    ? "停止采集"
                    : job.phase === "ready"
                      ? "卸载模型"
                      : job.phase === "loading"
                        ? "取消加载"
                        : job.phase === "stopping"
                          ? "停止中"
                          : "停止并卸载"}
                </Button>
                {job.phase === "ready" && (
                  <Button
                    icon={<Play />}
                    loading={pending === "start"}
                    disabled={unavailable}
                    onClick={() => launch(true)}
                  >
                    启动服务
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
                  仅加载
                </Button>
                <Button
                  icon={<Play />}
                  loading={pending === "auto"}
                  disabled={unavailable}
                  onClick={() => launch(true)}
                >
                  加载并启动
                </Button>
              </>
            )}
          </div>
        )}
      </header>
      {monitor && !live && (
        <Panel>
          <h2>{job.phase === "failed" ? "服务异常" : "等待服务启动"}</h2>
          <p>
            {job.phase === "failed"
              ? "请通知操作员检查运行记录。"
              : "采集或推理启动后，当前状态和趋势会在这里更新。"}
          </p>
        </Panel>
      )}
      {(error || trouble || state.missing.length > 0) && (
        <Alert className="alert row border-border rounded-md">
          <CircleAlert />
          <span>
            {error ||
              trouble ||
              (!state.mqttMissing
                ? "可直接启动现场采集。加载 M2 / M3 或生成训练片段需要安装 PyTorch 和 NumPy。"
                : "当前 Python 环境缺少 " + state.missing.join("、") + "，请使用模型环境启动 Scope。")}
          </span>
          {error && (
            <Button variant="ghost" onClick={() => fail("")}>
              知道了
            </Button>
          )}
        </Alert>
      )}
      {state.bootError && (
        <p role="alert" className="bad">
          {state.bootError}
        </p>
      )}
      {state.operationError && (
        <p className="bad" role="alert">
          操作记录写入失败，请检查存储空间和权限。
        </p>
      )}
      {field && (!monitor || live) && <MqttPanel feed={feed} live={live} fail={fail} configure={configure} />}
      {job.mode === "acquire" && !live && job.error && (
        <p className="bad" role="alert">
          {job.error}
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
              <h2>模型库</h2>
              <div className="row">
                <Tool label="刷新模型目录" disabled={!!pending} onClick={() => send("refresh")}>
                  <RefreshCw />
                </Tool>
                {!!state.importLimit && (
                  <>
                    <input
                      hidden
                      ref={picker}
                      type="file"
                      aria-label="模型权重文件"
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
                      {pending === "import" ? "正在导入" : "导入权重"}
                    </Button>
                  </>
                )}
              </div>
            </div>
            {(models.length > 5 || filter) && (
              <Input
                type="search"
                aria-label="搜索模型"
                placeholder="搜索模型名称"
                value={filter}
                onChange={(e) => search(e.target.value)}
              />
            )}
            {hiddenSelection && (
              <div className="row between">
                <p>请选择搜索结果中的模型</p>
                <Button variant="ghost" onClick={() => search("")}>
                  清除筛选
                </Button>
              </div>
            )}
            <div className="model-list" role="group" aria-label="选择模型">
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
                      {m.size != null ? " · " + sizeText(m.size) : " · 仅供联调"}
                      {m.mtime ? " · " + when(m.mtime) : ""}
                    </small>
                  </span>
                  {m.id === selected?.id && <Check />}
                </Button>
              ))}
              {!match.length &&
                (models.length ? (
                  <p>没有匹配的模型</p>
                ) : (
                  <div className="launch-blank">
                    <FileBox />
                    <span>
                      {state.importLimit
                        ? "拖入已发布的 M2 / M3 权重文件，或从模型目录加载"
                        : "将已发布的 M2 / M3 权重放入模型目录后刷新"}
                    </span>
                    <small>.pt · .pth · .ckpt</small>
                  </div>
                ))}
            </div>
            {state.more > 0 && (
              <p className="warn">只列出最近更新的 256 个文件，还有 {state.more} 个文件未展示。</p>
            )}
            <div className="model-path">
              <Folder />
              <CopyText value={state.directory} label="复制模型目录" />
            </div>
          </Panel>
          <Panel className="launch-settings">
            <h2>运行配置</h2>
            <div className="launch-fields">
              <label>
                运行方式
                <Choice
                  label="运行方式"
                  options={[
                    state.site
                      ? (state.site.origin === "replay" ? "历史回放" : "现场推理") +
                        " · " +
                        (state.site.transport === "http"
                          ? state.site.broker.tls
                            ? "HTTPS"
                            : "HTTP"
                          : "MQTT")
                      : "现场推理",
                    "本机推理服务",
                  ]}
                  index={mode}
                  onChange={changeMode}
                  disabled={disabled}
                />
              </label>
              <label>
                计算设备
                <Choice
                  label="计算设备"
                  options={["CPU", "CUDA"]}
                  index={device}
                  onChange={changeDevice}
                  disabled={disabled}
                />
              </label>
              <label>
                模型权重
                <Choice
                  label="模型权重"
                  options={["主权重", "EMA 权重"]}
                  index={weights}
                  onChange={changeWeights}
                  disabled={disabled}
                />
              </label>
            </div>
            {!selected ? (
              <p>
                {field
                  ? "接入现场接口后可先采集数据。启动推理前，请选择已发布的 M2 / M3 权重。"
                  : "请选择已发布的 M2 / M3 权重。"}
              </p>
            ) : (
              <p>
                {field
                  ? "「仅加载」会校验并预热模型。「加载并启动」还会接收观测并开始推理。"
                  : "启动后等待同一用户的本机请求。服务只返回建议，回执由调用方提供。"}
              </p>
            )}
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
            采集历史 <small>{history.length} 次</small>
            {history.some((item) => !item.closed) && <small className="warn">有未结束记录</small>}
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
                    {item.closed ? (item.count == null ? "已结束" : item.count + " 拍") : "未收到结束记录"}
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
            操作记录 <small>最近 {state.operations.length} 条</small>
          </summary>
          <div className="site-records">
            {state.operations.map((op, i) => (
              <div className="row between wrap" key={op.ms + "-" + i}>
                <div className="row wrap">
                  <small>{new Date(op.ms).toLocaleString("zh-CN", { hour12: false })}</small>
                  <b>{actionNames[op.code] || op.code}</b>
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
            推理记录 <small>{info.runs.length} 次</small>
            {info.runs.some((r) => r.errors || r.missing) && <small className="warn">有异常记录</small>}
          </summary>
          <ul>
            {info.runs.map((r) => (
              <li key={r.run}>
                <Button
                  variant="ghost"
                  disabled={!r.seq}
                  onClick={() => view(r.run)}
                  aria-label={"查看运行 " + r.run.slice(0, 8)}
                >
                  <span className="history-name">
                    <b>{r.instance}</b>
                    <small>
                      {when(r.ts)} · {r.run.slice(0, 8)}
                    </small>
                  </span>
                  <span className="history-fingerprint" title={r.version}>
                    模型 / {r.version.slice(0, 10)}
                  </span>
                  <span>{r.calls ?? r.count} 拍</span>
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
                      ? "有异常"
                      : r.ended
                        ? "已结束"
                        : r.run === job.episode && live
                          ? "运行中"
                          : "未结束"}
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
          title="导入权重"
          description="请只导入来源可信的 M2 / M3 权重。文件将保存在推理机上，导入后需手动加载。"
          close={() => {
            if (!pending) setFile(undefined)
          }}
        >
          <p className="launch-filename">
            {file.name} · {sizeText(file.size)}
          </p>
          <div className="row end">
            <Button variant="outline" disabled={!!pending} onClick={() => setFile(undefined)}>
              取消
            </Button>
            <Button
              variant="primary"
              loading={pending === "import"}
              disabled={!!pending}
              onClick={() => send("import")}
            >
              确认导入
            </Button>
          </div>
        </Modal>
      )}
      {stop && (
        <Modal
          title={acquiring ? "停止现场采集？" : field ? "停止现场推理服务？" : "停止本机推理服务？"}
          description={
            acquiring
              ? "停止后将关闭接口，已写入的观测记录会保留。"
              : field
                ? "停止后不再接收观测或发送新指令。已发出的指令无法撤回，尚未收到的回执可能无法记录。"
                : "客户端将无法继续请求此实例。停止后会写入剩余记录并释放模型。"
          }
          close={() => confirmStop(undefined)}
        >
          {job.mqtt?.armed && (
            <p className="warn" role="alert">
              下发仍在启用中。请先暂停下发并核对现场接管状态。
            </p>
          )}
          {job.mqtt?.pending && (
            <p className="warn" role="alert">
              仍有指令在途。请先核对执行端回执。
            </p>
          )}
          {state.automatic && <p className="warn">手动停止会同时取消此接口的自动启动。</p>}
          <p className="launch-filename">
            {acquiring
              ? state.site?.site + " / " + state.site?.unit
              : job.model?.name + " · " + job.device?.toUpperCase()}
          </p>
          <div className="row end">
            <Button variant="outline" onClick={() => confirmStop(undefined)}>
              取消
            </Button>
            <Button
              variant="destructive"
              disabled={!!pending || stop !== state.revision}
              onClick={() => send("stop", { revision: stop })}
            >
              {acquiring ? "确认停止采集" : "确认停止并卸载"}
            </Button>
          </div>
        </Modal>
      )}
    </div>
  )
}
