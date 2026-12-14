import { tr, serverText, locale } from "./i18n"
import { useRef, useState } from "react"
import { Cable, Check, Copy, Download, Pause, Send, Database, Archive } from "lucide-react"
import { AntTag, Button, Grid, Modal, Panel, Tool } from "./ui"
import { isLocal } from "./interfaceModel"
import { Switch } from "@tier0/ui/switch"
import { Setpoints } from "./Setpoints"
import { Trends } from "./Trends"
import { clock, downloadBlob, modes, type CallContext } from "./data"
import type { useFeed } from "./useFeed"

type Feed = ReturnType<typeof useFeed>
type Channel = { id: string; unit: string; min: number; max: number }
export type Profile = {
  v: number
  id: string
  site: string
  unit: string
  broker: { host: string; port: number; tls: boolean }
  source_label?: string
  origin?: "live" | "replay"
  delivery?: "observe" | "gated"
  prefix?: string
  transport?: "http" | "mqtt"
  managed?: boolean
  endpoints?: Record<string, string>
  pairing: number[][]
  gain_sign: number[]
  environment: "bench" | "field"
  period_ms: number
  command_ttl_ms: number
  ack_timeout_ms: number
  max_age_ms: number
  topics: Record<string, string>
  cv: (Channel & { role: "track" | "zone" | "dv"; scale: number; tol?: number; priority: number })[]
  mv: (Channel & { slew: number })[]
  model?: string
}
type Values = Record<string, { value: number; unit: string }>
export type Connection = {
  online: boolean
  armed: boolean
  shadow?: boolean | null
  targets: Record<string, number>
  targetPending?: string | null
  targetVersion?: string | null
  pending: boolean
  block: string
  reason: string
  reasonTime?: number
  published: number
  applied: number
  rejected: number
  duplicates: number
  timeouts: number
  reconnects: number
  lastSample: number
  timings?: Partial<
    Record<"inference" | "ack" | "input_age", { last_ms: number; p95_ms: number; count: number }>
  >
  log: boolean
  bytes?: number
  last: {
    mode?: CallContext["mode"]
    permit?: boolean
    good?: boolean
    cv?: Record<
      string,
      {
        value: number | null
        unit: string
        target: number
        effective_target: number
        local: boolean
        age_ms: number
        quality: string
        known: boolean
      }
    >
    request?: string
    command?: string
    state?: string
    current?: Record<string, number>
    setpoints?: Values
    sent?: Values
    actual?: Values
  }
}

export const reasons: Record<string, string> = {
  get observe_only() {
    return tr("只读接入", "Read-only")
  },
  get shadow_on() {
    return tr("影子模式已开启", "Shadow mode enabled")
  },
  get target_pending() {
    return tr("SP 待生效", "Setpoint pending")
  },
  get target_denied() {
    return tr("当前状态不允许调整 SP", "Setpoint changes are currently blocked")
  },
  get replay_only() {
    return tr(
      "回放须使用 shadow 模式且无执行许可",
      "Replay requires shadow mode with execution permission off",
    )
  },
  get session_taken_over() {
    return tr("当前装置已被另一个 MQTT 客户端接管", "Another MQTT client has taken over this unit")
  },
  get cancelled() {
    return tr("发布前条件变化，指令已取消", "Conditions changed before sending. Command canceled.")
  },
  get ack_time() {
    return tr("回执时间超出指令有效期", "Acknowledgment outside the command validity period")
  },
  get ack_range() {
    return tr("回执值超出量程", "Acknowledged value out of range")
  },
  get ack_point_set() {
    return tr("回执的 MV 集合不正确", "Unexpected MV list in acknowledgment")
  },
  get late_ack() {
    return tr("执行回执迟到", "Late acknowledgment")
  },
  get mv_quality() {
    return tr("MV 实测位置无效", "Invalid MV feedback")
  },
  get mv_range() {
    return tr("MV 实测位置超出量程", "MV feedback out of range")
  },
  get point_set() {
    return tr("观测通道与配置不一致", "Observation tags do not match the configuration")
  },
  get too_fast() {
    return tr("相邻两拍间隔过短", "Samples are too close together")
  },
  get invalid_json() {
    return tr("报文不符合 JSON 规范", "Invalid JSON message")
  },
  get invalid_time() {
    return tr("请核对采样时钟", "Check the sampling clock")
  },
  get non_monotonic_time() {
    return tr("采样时间没有递增", "Sample timestamp did not advance")
  },
  get connecting() {
    return tr("正在连接 Broker", "Connecting to broker")
  },
  get connection_denied() {
    return tr("Broker 拒绝连接，请检查认证", "Broker refused the connection. Check credentials.")
  },
  get subscribe_denied() {
    return tr("订阅未获准，请检查主题权限和 QoS", "Subscription denied. Check topic permissions and QoS.")
  },
  get publish_denied() {
    return tr("发布未获准，请检查 Broker 权限", "Publish denied. Check broker permissions.")
  },
  get disconnected() {
    return tr("连接已中断，正在重试", "Disconnected. Retrying…")
  },
  get offline() {
    return tr("尚未连接 Broker", "Broker disconnected")
  },
  get connect_timeout() {
    return tr("连接超时，正在重试", "Connection timed out. Retrying…")
  },
  get tls_error() {
    return tr("TLS 握手失败，请核对证书", "TLS handshake failed. Check the certificate.")
  },
  get waiting() {
    return tr("等待第一拍观测", "Waiting for first observation")
  },
  get stale() {
    return tr("观测已中断", "Observation stream interrupted")
  },
  get response_unknown() {
    return tr("响应传输结果未知，请核对执行端", "Response delivery unknown. Check the controller.")
  },
  get no_permit() {
    return tr("下发已暂停 · 接入端状态或测量异常", "Commands paused · Check client status and measurements")
  },
  get recorder_busy() {
    return tr("采集器暂不可用", "Recorder unavailable")
  },
  get recorder_failed() {
    return tr("记录不完整，请检查采集器", "Incomplete recording. Check the recorder.")
  },
  get journal_unavailable() {
    return tr(
      "接口日志写入失败，请检查磁盘与配额",
      "Could not write the interface log. Check disk space and quota.",
    )
  },
  get no_subscriber() {
    return tr("指令没有订阅者，请检查执行端", "No command subscribers. Check the controller.")
  },
  get operator_pause() {
    return tr("已由操作员暂停", "Paused by operator")
  },
  get remote_pause() {
    return tr("执行端请求暂停", "Controller requested a pause")
  },
  get expired() {
    return tr("观测或指令已过期", "Observation or command expired")
  },
  get ack_timeout() {
    return tr("执行回执超时", "Acknowledgment timed out")
  },
  get executor_rejected() {
    return tr("执行端拒绝了指令", "Controller rejected the command")
  },
  get applied_mismatch() {
    return tr("回执值与下发设定值不同", "Acknowledged values differ from sent setpoints")
  },
  get enable_denied() {
    return tr("状态已变化，请核对后再启用", "State changed. Review before enabling commands.")
  },
  get sample_gap() {
    return tr("采样不连续", "Sampling gap")
  },
  get awaiting_ack() {
    return tr("上一条指令尚未确认", "Previous command not acknowledged")
  },
  get publish_failed() {
    return tr("指令发送失败，请核对接入端", "Command failed to send. Check the client.")
  },
  get invalid_frame() {
    return tr("无法识别本拍报文", "Unrecognized sample message")
  },
  get invalid_point_or_unit() {
    return tr("点名或单位不匹配", "Tag or unit mismatch")
  },
  get retained_or_qos() {
    return tr("已拒绝保留消息或错误的 QoS", "Retained message or incorrect QoS rejected")
  },
  get wrong_session() {
    return tr("会话标识不匹配", "Session ID mismatch")
  },
  get conflicting_step() {
    return tr("同一拍收到不同内容", "Conflicting data for the same step")
  },
  get unmatched_ack() {
    return tr("回执与当前指令不匹配", "Acknowledgment does not match the pending command")
  },
  get unexpected_step() {
    return tr("请求序号不连续", "Request sequence gap")
  },
}
const lastState: Record<string, string> = {
  get observed() {
    return tr("仅建议", "Advisory only")
  },
  get publishing() {
    return tr("发送中", "Sending")
  },
  get published() {
    return tr("待执行回执", "Awaiting acknowledgment")
  },
  get applied() {
    return tr("已确认执行", "Execution confirmed")
  },
  get rejected() {
    return tr("已拒绝", "Rejected")
  },
  get undelivered() {
    return tr("未送达", "Not delivered")
  },
  get timeout() {
    return tr("回执超时", "Ack timeout")
  },
  get unknown() {
    return tr("执行结果未知", "Execution unknown")
  },
}
export const channelNames: Record<string, string> = {
  get observation() {
    return tr("观测输入", "Observations")
  },
  get decision() {
    return tr("模型建议", "Model recommendation")
  },
  get command() {
    return tr("控制下发", "Control commands")
  },
  get ack() {
    return tr("执行回执", "Execution ack")
  },
  get control() {
    return tr("远程暂停", "Remote pause")
  },
  get status() {
    return tr("服务状态", "Service status")
  },
  get event() {
    return tr("接口事件", "Interface events")
  },
}
const fmt = (v?: number) => (v == null ? "—" : Number(v.toPrecision(5)).toString())
const endpoint = (s: Profile) => s.broker.host + ":" + s.broker.port

export function Topic({ value }: { value: string }) {
  const [done, setDone] = useState(false)
  const ref = useRef<HTMLElement>(null)
  return (
    <div className="row mqtt-topic">
      <code ref={ref}>{value}</code>
      <Tool
        label={done ? tr("已复制", "Copied") : tr("复制 ", "Copy ") + value}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value)
            setDone(true)
            window.setTimeout(() => setDone(false), 1400)
          } catch {
            if (ref.current) window.getSelection()?.selectAllChildren(ref.current)
          }
        }}
      >
        {done ? <Check /> : <Copy />}
      </Tool>
    </div>
  )
}

function Limits({ site }: { site: Profile }) {
  return (
    <Grid
      headers={[
        "MV",
        tr("单位", "Unit"),
        tr("下限", "Min"),
        tr("上限", "Max"),
        tr("单拍最大变化量", "Max change per step"),
      ]}
      rows={site.mv.map((r) => [r.id, r.unit, r.min, r.max, r.slew])}
    />
  )
}

function PauseButton({ feed, fail }: { feed: Feed; fail: (s: string) => void }) {
  const [busy, setBusy] = useState(false)
  return (
    <Button
      variant="destructive"
      loading={busy}
      icon={<Pause />}
      onClick={async () => {
        setBusy(true)
        try {
          await feed.launch({ action: "pause" })
        } catch {
          fail(
            tr(
              "暂停未确认，请立即核对执行端和服务连接。",
              "Pause not confirmed. Check the controller and service connection immediately.",
            ),
          )
        } finally {
          setBusy(false)
        }
      }}
    >
      {tr("暂停下发", "Pause commands")}
    </Button>
  )
}

export function ControlBanner({ feed }: { feed: Feed }) {
  const [error, fail] = useState("")
  const s = feed.info?.launcher
  if (s?.job.phase !== "running" || !s.job.mqtt?.armed || !s.site) return null
  return (
    <div className="row between wrap mqtt-banner">
      <span>
        {serverText(error) ||
          (feed.error
            ? tr("服务连接中断，下发状态未知", "Disconnected. Command status unknown.")
            : (s.site.environment === "bench"
                ? tr("联调下发中", "Test commands enabled")
                : tr("现场下发中", "Live commands enabled")) +
              " · " +
              s.site.site +
              " / " +
              s.site.unit)}
      </span>
      {!s.monitor && <PauseButton feed={feed} fail={fail} />}
    </div>
  )
}

export function SessionDownload({ feed, episode }: { feed: Feed; episode: string }) {
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState<
    string | { steps: number; observed: boolean; partial: boolean; missing: boolean }
  >()
  const message = !note
    ? ""
    : typeof note === "string"
      ? serverText(note)
      : [
          note.partial ? tr("运行中快照", "Live snapshot") : tr("已打包", "Exported"),
          note.steps
            ? (note.observed ? tr("实测变化 ", "Measured changes ") : tr("确认执行 ", "Confirmed actions ")) +
              note.steps +
              tr(" 拍", note.steps === 1 ? " step" : " steps")
            : note.observed && feed.info?.launcher?.missing.length
              ? tr(
                  "已保存原始工程量，可在分析机生成训练片段",
                  "Raw data saved. Generate training clips on the analysis machine.",
                )
              : tr("无连续训练片段", "No continuous training clips"),
          note.missing ? tr("缺少接口日志", "Interface log missing") : "",
        ]
          .filter(Boolean)
          .join(" · ")
  return (
    <div className="row wrap">
      <Button
        variant="outline"
        icon={<Archive />}
        loading={busy}
        title={tr(
          "从第一拍打包全部记录，包含可用训练片段，不含模型权重或凭据",
          "Export the entire session and available training clips. Excludes weights and credentials.",
        )}
        onClick={async () => {
          setBusy(true)
          setNote("")
          try {
            const result = await feed.bundle(episode)
            const observed = result.actions === "observed"
            const partial = result.active || result.protocol === "snapshot"
            const missing = ["missing", "incomplete"].includes(result.protocol || "")
            downloadBlob(result.blob, "AIO-" + (observed ? "observed" : "inference") + "-" + episode + ".zip")
            setNote({ observed, partial, missing, steps: result.steps })
          } catch (e) {
            setNote(e instanceof Error ? e.message : tr("未能打包会话", "Could not export session"))
          } finally {
            setBusy(false)
          }
        }}
      >
        {tr("打包会话", "Export session")}
      </Button>
      {message && <small role="status">{message}</small>}
    </div>
  )
}

export function Journal({
  feed,
  episode,
  fail,
}: {
  feed: Feed
  episode: string
  fail: (msg: string) => void
}) {
  const [busy, setBusy] = useState(false)
  return (
    <Button
      variant="outline"
      icon={<Download />}
      loading={busy}
      onClick={async () => {
        setBusy(true)
        try {
          downloadBlob(await feed.journal(episode), "interface-" + episode + ".jsonl")
        } catch (e) {
          fail(e instanceof Error ? e.message : tr("无法下载接口记录", "Could not download interface log"))
        } finally {
          setBusy(false)
        }
      }}
    >
      {tr("接口日志", "Interface log")}
    </Button>
  )
}

export function outputStatus(link: Connection, locked: boolean, replay: boolean) {
  if (link.armed) return tr("下发中", "Commands enabled")
  if (replay) return tr("回放锁定", "Replay locked")
  if (locked) return tr("只读锁定", "Read-only")
  if (typeof link.shadow !== "boolean") return tr("状态未知", "Status unknown")
  if (link.shadow) return tr("仅建议", "Advisory only")
  if (link.pending) return tr("等待回执", "Awaiting acknowledgment")
  if (link.targetPending) return tr("SP 待生效", "Setpoint pending")
  if (!link.online) return tr("离线", "Offline")
  if (link.block === "waiting") return tr("等待首拍", "Waiting for first sample")
  if (link.block === "no_permit") {
    if (!link.last.good) return tr("测量异常", "Invalid measurement")
    if (link.last.mode === "shadow") return tr("接入端仅观察", "Client in shadow mode")
    if (link.last.mode === "manual") return tr("接入端手动", "Client in manual mode")
    if (link.last.mode === "fallback") return tr("接入端已回退", "Client in fallback mode")
    return tr("接入端禁止下发", "Client blocks commands")
  }
  return link.block ? tr("下发暂停", "Commands paused") : tr("下发未启用", "Commands disabled")
}

export function MqttPanel({
  feed,
  live,
  fail,
  configure,
}: {
  feed: Feed
  live: boolean
  fail: (msg: string) => void
  configure: () => void
}) {
  const state = feed.info!.launcher!
  const { job, site } = state
  const mqtt = live && job.phase === "running" ? job.mqtt : undefined
  const [confirm, setConfirm] = useState<string>()
  const http = site?.transport === "http"
  const replay = site?.origin === "replay"
  const observe = replay || site?.delivery === "observe"
  const [pending, busy] = useState(false)
  const field = site?.environment === "field"
  const capturing = live && job.mode === "acquire"
  const showTrends = capturing || !!state.monitor
  const blocked = !!(
    feed.info?.warning ||
    !feed.info?.receiver?.live ||
    feed.info.receiver.blocked ||
    state.operationError
  )
  const [switching, setSwitching] = useState(false)
  const disabled = !!(
    pending ||
    switching ||
    blocked ||
    mqtt?.shadow !== false ||
    mqtt?.targetPending ||
    feed.error ||
    !mqtt ||
    !mqtt.online ||
    mqtt.block ||
    mqtt.armed ||
    mqtt.pending
  )
  const last = mqtt?.last
  const suggestionsOnly = !mqtt?.armed && !last?.sent && !last?.actual && !mqtt?.pending
  async function switchShadow(active: boolean) {
    if (!site || !mqtt || switching || state.monitor || observe || capturing) return
    setConfirm(undefined)
    setSwitching(true)
    fail("")
    try {
      await feed.launch({
        action: "shadow",
        active,
        site: site.id,
        episode: job.episode,
        revision: state.revision,
      })
    } catch (e) {
      fail(e instanceof Error ? e.message : tr("影子模式切换未确认", "Shadow mode change unconfirmed"))
    } finally {
      setSwitching(false)
    }
  }
  const lastOnly = !!feed.error || !mqtt?.online || mqtt.block === "stale"
  const controlUnknown = !!feed.error && !!mqtt
  const why = mqtt && (!mqtt.online ? mqtt.reason || "offline" : mqtt.block)
  const event =
    mqtt &&
    mqtt.online &&
    mqtt.reason &&
    mqtt.reason !== why &&
    !["enabled", "waiting", "connecting", "observe_only", "shadow_on", "shadow_off"].includes(mqtt.reason)
      ? mqtt.reason
      : ""
  return (
    <Panel className="mqtt-panel">
      <div className="row between wrap">
        <div className="row wrap">
          <h2>
            {site
              ? http
                ? site.broker.tls
                  ? "HTTPS"
                  : "HTTP"
                : site.managed
                  ? tr("托管 MQTT", "Managed MQTT")
                  : "MQTT"
              : tr("模型接口", "Model interface")}
          </h2>
          {!site && (
            <AntTag theme="default">
              {state.siteEditable
                ? tr("操作员站 · VFSDK 未接入", "Operator station · VFSDK unavailable")
                : tr("待配置", "Not configured")}
            </AntTag>
          )}
          {site && (
            <AntTag theme={field ? "default" : "warning"}>
              {replay
                ? tr("历史回放", "Replay")
                : !field
                  ? tr("本机联调", "Local test")
                  : site.managed && isLocal(site.broker.host)
                    ? tr("本机接入", "Local connection")
                    : tr("现场", "Live")}
            </AntTag>
          )}
          {mqtt && !controlUnknown && (
            <AntTag theme={mqtt.online ? "success" : "warning"}>
              {mqtt.online
                ? http
                  ? tr("监听中", "Listening")
                  : tr("已连接", "Connected")
                : tr("连接中", "Connecting")}
            </AntTag>
          )}
          {site && !controlUnknown && (!mqtt || capturing) && (
            <AntTag theme="default">
              {capturing
                ? tr("仅采集", "Capture only")
                : observe
                  ? tr("只读接入", "Read-only")
                  : tr("允许下发", "Commands permitted")}
            </AntTag>
          )}
        </div>
        {!state.monitor && (
          <div className="row wrap">
            {!site && state.siteEditable && (
              <Button icon={<Cable />} onClick={configure}>
                {tr("配置模型接口", "Configure interface")}
              </Button>
            )}
            {site && (
              <Button variant="outline" icon={<Cable />} onClick={configure}>
                {tr("查看接口", "View interface")}
              </Button>
            )}
            {mqtt?.log && job.episode && <Journal episode={job.episode} fail={fail} feed={feed} />}
            {mqtt?.log && job.episode && !!job.steps && (
              <SessionDownload key={job.episode} episode={job.episode} feed={feed} />
            )}
            {!live && site && (
              <Button
                variant="outline"
                icon={<Database />}
                disabled={pending || !!feed.error || state.mqttMissing}
                onClick={async () => {
                  busy(true)
                  fail("")
                  try {
                    await feed.launch({ action: "acquire", site: site.id })
                  } catch (e) {
                    fail(e instanceof Error ? e.message : tr("无法启动采集", "Could not start capture"))
                  } finally {
                    busy(false)
                  }
                }}
              >
                {tr("仅启动采集", "Start capture only")}
              </Button>
            )}
          </div>
        )}
      </div>
      {site ? (
        <>
          {!mqtt && (
            <div className="row context wrap">
              <span>
                {site.site} / {site.unit}
              </span>
              <i />
              {!state.monitor && (
                <>
                  <span>
                    {endpoint(site)} · {site.broker.tls ? "TLS" : tr("本机", "Local")}
                  </span>
                  <i />
                </>
              )}
              <span>
                {site.cv.length} CV · {site.mv.length} MV
              </span>
              <i />
              <span>
                {tr("周期", "Period")} {site.period_ms} ms
              </span>
            </div>
          )}
          {mqtt && !capturing && (
            <div className="row between wrap shadow-control">
              <div className="row wrap">
                <span className="row">
                  <b id="shadow-label">{tr("影子模式", "Shadow mode")}</b>
                  {controlUnknown || typeof mqtt.shadow !== "boolean" ? (
                    <AntTag theme="warning">{tr("状态未知", "Status unknown")}</AntTag>
                  ) : state.monitor ? (
                    <span>{mqtt.shadow ? tr("开", "On") : tr("关", "Off")}</span>
                  ) : (
                    <Switch
                      aria-labelledby="shadow-label"
                      aria-describedby="output-status"
                      checked={mqtt.shadow}
                      aria-busy={switching}
                      onCheckedChange={switchShadow}
                      disabled={
                        observe || switching || pending || (mqtt.shadow && (!mqtt.online || mqtt.pending))
                      }
                    />
                  )}
                </span>
                {!controlUnknown && typeof mqtt.shadow === "boolean" && (
                  <span id="output-status" role="status">
                    <AntTag theme={mqtt.armed || mqtt.block === "no_permit" ? "warning" : "default"}>
                      {switching ? tr("切换中", "Switching") : outputStatus(mqtt, observe, replay)}
                    </AntTag>
                  </span>
                )}
              </div>
              {!state.monitor &&
                (mqtt.armed ? (
                  <PauseButton fail={fail} feed={feed} />
                ) : !controlUnknown && !observe && mqtt.shadow === false ? (
                  <Button disabled={disabled} icon={<Send />} onClick={() => setConfirm(state.revision)}>
                    {tr("启用下发", "Enable commands")}
                  </Button>
                ) : null)}
            </div>
          )}
          {controlUnknown && (
            <p className="bad" role="alert">
              {tr("连接中断，以下为最后收到的状态", "Disconnected. Showing last known status.")}
            </p>
          )}
          {mqtt?.pending && (
            <p className="warn" role="status">
              {tr("1 条指令在途，等待执行回执", "One command in flight. Awaiting acknowledgment.")}
            </p>
          )}
          {mqtt?.online &&
            !controlUnknown &&
            !state.monitor &&
            !observe &&
            !capturing &&
            mqtt.shadow === false &&
            !mqtt.armed &&
            !mqtt.block &&
            !mqtt.pending &&
            blocked && (
              <p className="warn" role="status">
                {tr("记录服务异常，下发已锁定", "Recorder error. Commands locked.")}
              </p>
            )}
          {mqtt && (
            <>
              <dl className="field-metrics">
                <div>
                  <dt>{tr("已接收", "Received")}</dt>
                  <dd>
                    {job.steps ?? 0} <small>{tr("拍", job.steps === 1 ? "step" : "steps")}</small>
                  </dd>
                </div>
                <div>
                  <dt>{tr("最近采样", "Last sample")}</dt>
                  <dd>{mqtt.lastSample ? clock(mqtt.lastSample / 1000) : "—"}</dd>
                </div>
                <div>
                  <dt>{tr("输入延迟", "Input latency")}</dt>
                  <dd>
                    {mqtt.timings?.input_age?.last_ms ?? "—"} <small>ms</small>
                  </dd>
                </div>
                {!capturing && (
                  <div>
                    <dt>{tr("推理耗时 · P95", "Inference P95")}</dt>
                    <dd>
                      {mqtt.timings?.inference?.p95_ms.toFixed(1) ?? "—"} <small>ms</small>
                    </dd>
                  </div>
                )}
                {capturing ? (
                  <div>
                    <dt>{tr("采集日志", "Capture log")}</dt>
                    <dd>
                      {((mqtt.bytes || 0) / 1048576).toFixed(2)} <small>MiB</small>
                    </dd>
                  </div>
                ) : null}
              </dl>
              {why &&
                ![
                  "observe_only",
                  "shadow_on",
                  "target_pending",
                  "waiting",
                  "no_permit",
                  "awaiting_ack",
                ].includes(why) &&
                !(why === "stale" && replay) && (
                  <p className="warn" role="status">
                    {why === "offline" && http
                      ? tr("尚未监听 HTTP 接口", "HTTP listener inactive")
                      : reasons[why] || tr("接口异常 · ", "Interface error · ") + why}
                  </p>
                )}
              {event && (
                <p className="warn" role="status">
                  {tr("最近事件", "Last event")}{" "}
                  {mqtt.reasonTime
                    ? new Date(mqtt.reasonTime).toLocaleTimeString(locale(), { hour12: false })
                    : ""}{" "}
                  · {reasons[event] || event}
                </p>
              )}
              {mqtt.online && !last?.current && mqtt.shadow !== false && (
                <div role="status">{tr("等待首拍", "Waiting for first sample")}</div>
              )}
              {last?.current && (
                <>
                  <div className="row between wrap">
                    <div className="row context wrap">
                      {replay && site.source_label && (
                        <>
                          <span>{site.source_label}</span>
                          <i />
                        </>
                      )}
                      <span>
                        {lastOnly ? tr("最后一拍", "Last sample") : tr("本拍输入", "Current input")} ·{" "}
                        {site.period_ms} {tr("ms / 拍", "ms / step")}
                      </span>
                      <i />
                      <span className={last.good ? "" : "warn"}>
                        {last.good
                          ? tr("测量有效", "Valid measurement")
                          : tr("测量异常", "Invalid measurement")}
                      </span>
                      {last.mode && (
                        <>
                          <i />
                          <span>
                            {tr("接入端", "Client · ")}
                            {last.mode === "shadow" ? tr("仅观察", "Observe only") : modes[last.mode]}
                          </span>
                        </>
                      )}
                    </div>
                    <small className="mqtt-name">
                      {last.command || last.request} ·{" "}
                      {capturing ? tr("采集输入", "Capture input") : lastState[last.state || ""] || "—"}
                    </small>
                  </div>
                  {!capturing && last.cv && (
                    <Setpoints key={job.episode} feed={feed} site={site} link={mqtt} fail={fail} />
                  )}
                  {job.episode && showTrends && (
                    <Trends
                      key={job.episode}
                      episode={job.episode}
                      site={site}
                      capture={capturing}
                      read={feed.trend}
                    />
                  )}
                  <div className={showTrends || !last.good ? "point-pair" : "grid min-w-0 gap-3"}>
                    {last.cv && (
                      <details
                        key={String(!last.good)}
                        open={showTrends || !last.good}
                        className="mqtt-setpoints"
                      >
                        <summary className="mb-2 cursor-pointer">
                          {tr("观测输入 ·", "Observations ·")} {site.cv.length}{" "}
                          {tr("个 CV", site.cv.length === 1 ? "CV" : "CVs")}
                        </summary>
                        <Grid
                          headers={[
                            "CV",
                            tr("单位", "Unit"),
                            tr("实测值", "Measured"),
                            tr("接入端 SP", "Client SP"),
                            tr("测量延迟", "Sample age"),
                            tr("质量", "Quality"),
                          ]}
                          rows={site.cv.map((row) => {
                            const point = last.cv?.[row.id]
                            return [
                              row.id,
                              row.unit,
                              fmt(point?.value ?? undefined),
                              row.role === "track" ? fmt(point?.target) : "—",
                              point ? point.age_ms + " ms" : "—",
                              point?.quality === "good"
                                ? point.known
                                  ? tr("正常", "Good")
                                  : tr("过期", "Stale")
                                : point?.quality === "stale"
                                  ? tr("过期", "Stale")
                                  : tr("无效", "Invalid"),
                            ]
                          })}
                        />
                      </details>
                    )}
                    {capturing || suggestionsOnly ? (
                      <details
                        key={"mv-" + String(!last.good)}
                        open={showTrends || !last.good}
                        className="mqtt-setpoints"
                      >
                        <summary className="mb-2 cursor-pointer">
                          {capturing
                            ? tr("操纵变量反馈", "MV feedback")
                            : tr("反馈与建议", "Feedback and recommendations")}{" "}
                          · {site.mv.length} {tr("个 MV", site.mv.length === 1 ? "MV" : "MVs")}
                        </summary>
                        <Grid
                          headers={[
                            "MV",
                            tr("单位", "Unit"),
                            tr("实测值", "Measured"),
                            ...(capturing ? [] : [tr("建议设定值", "Proposed setpoint")]),
                          ]}
                          rows={site.mv.map((row) => [
                            row.id,
                            row.unit,
                            fmt(last.current?.[row.id]),
                            ...(capturing ? [] : [fmt(last.setpoints?.[row.id]?.value)]),
                          ])}
                        />
                      </details>
                    ) : (
                      <div className="mqtt-setpoints">
                        <h3>
                          {tr("下发与回执 ·", "Commands and acknowledgments ·")} {site.mv.length}{" "}
                          {tr("个 MV", site.mv.length === 1 ? "MV" : "MVs")}
                        </h3>
                        <Grid
                          headers={[
                            "MV",
                            tr("单位", "Unit"),
                            tr("实测值", "Measured"),
                            tr("建议设定值", "Proposed setpoint"),
                            tr("已发送", "Sent"),
                            tr("执行回执", "Execution ack"),
                          ]}
                          rows={site.mv.map((row) => [
                            row.id,
                            row.unit,
                            fmt(last.current?.[row.id]),
                            fmt(last.setpoints?.[row.id]?.value),
                            fmt(last.sent?.[row.id]?.value),
                            fmt(last.actual?.[row.id]?.value),
                          ])}
                        />
                      </div>
                    )}
                  </div>
                </>
              )}
              <details className="diagnostic">
                <summary>
                  {tr("通信与记录", "Communications and logging")}
                  {mqtt.rejected > 0 && tr(" · 拒收 ", " · Rejected ") + mqtt.rejected}
                  {mqtt.duplicates > 0 && tr(" · 重复 ", " · Duplicates ") + mqtt.duplicates}
                  {mqtt.timeouts > 0 && tr(" · 超时 ", " · Timeouts ") + mqtt.timeouts}
                  {mqtt.reconnects > 0 && tr(" · 重连 ", " · Reconnects ") + mqtt.reconnects}
                </summary>
                <div className="row context wrap">
                  {!state.monitor && (
                    <>
                      <span>{endpoint(site)}</span>
                      <i />
                    </>
                  )}
                  <span>
                    {tr("接口日志", "Interface log")} {((mqtt.bytes || 0) / 1048576).toFixed(2)} MiB
                  </span>
                  {!capturing && (
                    <>
                      <i />
                      <span>
                        {tr("本拍推理", "Last inference")}{" "}
                        {mqtt.timings?.inference?.last_ms.toFixed(1) ?? "—"} ms
                      </span>
                      {observe ? (
                        <>
                          <i />
                          <span>
                            {tr("已确认记录事件", "Recorder events acknowledged")} {job.stats?.acked ?? "—"}
                          </span>
                        </>
                      ) : (
                        <>
                          <i />
                          <span>
                            {tr("累计发送指令", "Commands sent")} {mqtt.published}
                          </span>
                          <i />
                          <span>
                            {tr("累计收到已执行回执", "Execution confirmations received")} {mqtt.applied}
                          </span>
                          <i />
                          <span>
                            {tr("回执 P95", "Ack P95")} {mqtt.timings?.ack?.p95_ms.toFixed(1) ?? "—"} ms
                          </span>
                        </>
                      )}
                    </>
                  )}
                </div>
              </details>
            </>
          )}
        </>
      ) : (
        !state.siteEditable && (
          <p role="status">{tr("接口由推理机管理", "Interface managed on the inference host")}</p>
        )
      )}
      {state.siteError && (
        <p className="bad" role="alert">
          {serverText(state.siteError)}
        </p>
      )}
      {state.mqttMissing && (
        <p className="bad">
          {tr(
            "请安装 paho-mqtt 或使用已集成 MQTT 的 Ubuntu 包。",
            "Install paho-mqtt or use the Ubuntu package with MQTT support.",
          )}
        </p>
      )}
      {confirm &&
        mqtt?.shadow === false &&
        !controlUnknown &&
        site &&
        !state.monitor &&
        !capturing &&
        !observe && (
          <Modal
            wide
            title={
              field
                ? tr("启用现场控制下发？", "Enable live commands?")
                : tr("启用联调下发？", "Enable test commands?")
            }
            close={() => setConfirm(undefined)}
            description={
              field
                ? tr(
                    "下一拍起会向执行端发送全部 MV 的工程量绝对设定值。关闭页面不会暂停下发。",
                    "Starting with the next step, the controller will receive absolute setpoints in engineering units for all MVs. Closing this page will not pause commands.",
                  )
                : tr(
                    "下一拍起会向本机联调执行端发送全部 MV 的工程量绝对设定值。关闭页面不会暂停下发。",
                    "Starting with the next step, the local test client will receive absolute setpoints in engineering units for all MVs. Closing this page will not pause commands.",
                  )
            }
          >
            <div className="stack">
              <b>
                {site.site} / {site.unit} · {endpoint(site)} · {job.model?.name}
              </b>
              {job.fingerprint && (
                <small className="mqtt-name">
                  {tr("模型指纹", "Model fingerprint")} {job.fingerprint}
                </small>
              )}
              <Topic
                value={http ? "POST " + site.endpoints!.observation + " → command" : site.topics.command}
              />
              {Object.keys(mqtt.targets ?? {}).length > 0 && (
                <div className="stack">
                  <h3>{tr("本地设定值 SP", "Local setpoints")}</h3>
                  <Grid
                    headers={[
                      tr("跟踪点", "Tracking tag"),
                      tr("接入端 SP", "Client SP"),
                      tr("推理 SP", "Model SP"),
                      tr("单位", "Unit"),
                    ]}
                    rows={site.cv
                      .filter((r) => Object.hasOwn(mqtt.targets, r.id))
                      .map((r) => [r.id, mqtt.last.cv?.[r.id]?.target ?? "—", mqtt.targets[r.id], r.unit])}
                  />
                </div>
              )}
              <Limits site={site} />
              <p>
                {tr("单条指令最长有效", "Command lifetime")} {site.command_ttl_ms}{" "}
                {tr("ms，回执超时", "ms · Ack timeout")} {site.ack_timeout_ms}{" "}
                {tr("ms。已发出的指令无法撤回。", "ms. Sent commands cannot be recalled.")}
              </p>
              {confirm !== state.revision ? (
                <p className="warn">
                  {tr("会话状态已变化，请重新核对。", "Session changed. Review before proceeding.")}
                </p>
              ) : disabled && !pending ? (
                <p className="warn" role="status">
                  {blocked ? tr("记录服务异常", "Recorder error") : outputStatus(mqtt, observe, replay)}
                </p>
              ) : null}
              <div className="row end">
                <Button variant="outline" disabled={pending} onClick={() => setConfirm(undefined)}>
                  {tr("取消", "Cancel")}
                </Button>
                <Button
                  variant="primary"
                  disabled={disabled || confirm !== state.revision}
                  loading={pending}
                  icon={<Send />}
                  onClick={async () => {
                    busy(true)
                    fail("")
                    try {
                      await feed.launch({
                        action: "enable",
                        targetVersion: mqtt.targetVersion,
                        site: site.id,
                        episode: job.episode,
                        revision: confirm,
                      })
                    } catch (e) {
                      fail(e instanceof Error ? e.message : tr("请核对下发状态", "Check command status"))
                    } finally {
                      busy(false)
                      setConfirm(undefined)
                    }
                  }}
                >
                  {tr("确认启用下发", "Confirm and enable commands")}
                </Button>
              </div>
            </div>
          </Modal>
        )}
    </Panel>
  )
}
