import { useRef, useState } from "react"
import { Cable, Check, Copy, Download, Pause, Send, Database, Archive } from "lucide-react"
import { AntTag, Button, Grid, Modal, Panel, Tool } from "./ui"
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
      { value: number | null; unit: string; target: number; age_ms: number; quality: string; known: boolean }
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
  observe_only: "此接口已锁定为仅观察",
  replay_only: "回放须使用 shadow 模式且无执行许可",
  session_taken_over: "当前装置已被另一个 MQTT 客户端接管",
  cancelled: "发布前条件变化，指令已取消",
  ack_time: "回执时间超出指令有效期",
  ack_range: "回执值超出量程",
  ack_point_set: "回执的 MV 集合不正确",
  late_ack: "执行回执迟到",
  mv_quality: "MV 实测位置无效",
  mv_range: "MV 实测位置超出量程",
  point_set: "观测通道与配置不一致",
  too_fast: "相邻两拍间隔过短",
  invalid_json: "报文不符合 JSON 规范",
  invalid_time: "请核对采样时钟",
  non_monotonic_time: "采样时间没有递增",
  connecting: "正在连接 Broker",
  connection_denied: "Broker 拒绝连接，请检查认证",
  subscribe_denied: "订阅未获准，请检查主题权限和 QoS",
  publish_denied: "发布未获准，请检查 Broker 权限",
  disconnected: "连接已中断，正在重试",
  offline: "尚未连接 Broker",
  connect_timeout: "连接超时，正在重试",
  tls_error: "TLS 握手失败，请核对证书",
  waiting: "等待第一拍观测",
  stale: "观测已中断",
  response_unknown: "响应传输结果未知，请核对执行端",
  no_permit: "等待自动模式、执行许可和有效测量",
  recorder_busy: "采集器暂不可用",
  recorder_failed: "记录不完整，请检查采集器",
  journal_unavailable: "接口日志写入失败，请检查磁盘与配额",
  no_subscriber: "指令没有订阅者，请检查执行端",
  operator_pause: "已由操作员暂停",
  remote_pause: "执行端请求暂停",
  expired: "观测或指令已过期",
  ack_timeout: "执行回执超时",
  executor_rejected: "执行端拒绝了指令",
  applied_mismatch: "回执值与下发设定值不同",
  enable_denied: "状态已变化，请核对后再启用",
  sample_gap: "采样不连续",
  awaiting_ack: "上一条指令尚未确认",
  publish_failed: "指令发送失败，请核对接入端",
  invalid_frame: "无法识别本拍报文",
  invalid_point_or_unit: "点名或单位不匹配",
  retained_or_qos: "已拒绝保留消息或错误的 QoS",
  wrong_session: "会话标识不匹配",
  conflicting_step: "同一拍收到不同内容",
  unmatched_ack: "回执与当前指令不匹配",
  unexpected_step: "请求序号不连续",
}
const lastState: Record<string, string> = {
  observed: "仅建议",
  publishing: "发送中",
  published: "待执行回执",
  applied: "已确认执行",
  rejected: "已拒绝",
  undelivered: "未送达",
  timeout: "回执超时",
  unknown: "执行结果未知",
}
export const channelNames: Record<string, string> = {
  observation: "观测输入",
  decision: "模型建议",
  command: "控制下发",
  ack: "执行回执",
  control: "远程暂停",
  status: "服务状态",
  event: "接口事件",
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
        label={done ? "已复制" : "复制 " + value}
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
      headers={["MV", "单位", "下限", "上限", "单拍最大变化量"]}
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
          fail("暂停未确认，请立即核对执行端和服务连接。")
        } finally {
          setBusy(false)
        }
      }}
    >
      暂停下发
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
        {error ||
          (feed.error
            ? "服务连接中断，下发状态未知"
            : (s.site.environment === "bench" ? "联调下发中" : "现场下发中") +
              " · " +
              s.site.site +
              " / " +
              s.site.unit)}
      </span>
      <PauseButton feed={feed} fail={fail} />
    </div>
  )
}

export function SessionDownload({ feed, episode }: { feed: Feed; episode: string }) {
  const [busy, setBusy] = useState(false)
  const [note, setNote] = useState("")
  return (
    <div className="row wrap">
      <Button
        variant="outline"
        icon={<Archive />}
        loading={busy}
        title="从第一拍打包全部记录，包含可用训练片段，不含模型权重或凭据"
        onClick={async () => {
          setBusy(true)
          setNote("")
          try {
            const result = await feed.bundle(episode)
            const observed = result.actions === "observed"
            const partial = result.active || result.protocol === "snapshot"
            const missing = ["missing", "incomplete"].includes(result.protocol || "")
            downloadBlob(result.blob, "AIO-" + (observed ? "observed" : "inference") + "-" + episode + ".zip")
            setNote(
              [
                partial ? "运行中快照" : "已打包",
                result.steps
                  ? (observed ? "实测变化 " : "确认执行 ") + result.steps + " 拍"
                  : observed && feed.info?.launcher?.missing.length
                    ? "已保存原始工程量，可在分析机生成训练片段"
                    : "无连续训练片段",
                missing ? "缺少 接口日志" : "",
              ]
                .filter(Boolean)
                .join(" · "),
            )
          } catch (e) {
            setNote(e instanceof Error ? e.message : "未能打包会话")
          } finally {
            setBusy(false)
          }
        }}
      >
        打包会话
      </Button>
      {note && <small role="status">{note}</small>}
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
          fail(e instanceof Error ? e.message : "无法下载接口记录")
        } finally {
          setBusy(false)
        }
      }}
    >
      接口日志
    </Button>
  )
}

// The interface policy, the incoming frame and the operator's authorisation are independent.
function deliveryNote(
  site: Profile,
  link: Connection | undefined,
  capture: boolean,
  monitor: boolean,
  editable: boolean,
  live: boolean,
) {
  if (capture) return "仅记录接入端上报的工程量。当前未加载模型，不生成建议或指令。"
  const replay = site.origin === "replay"
  const shadow = link?.last.mode === "shadow"
  if (replay || site.delivery === "observe") {
    const lock = replay
      ? "历史回放只接受影子模式，模型建议不会下发。"
      : "接口已锁定为仅观察，收到许可也不会下发。" + (shadow ? "影子模式由接入端上报。" : "")
    if (monitor) return lock
    if (!editable) return lock + "接口配置由推理机管理。"
    const next = replay
      ? "如需接入实时数据，请在「模型接口」选择「在线接入」。"
      : "可在「模型接口」编辑「控制权限」。"
    return lock + next + (live ? "发布前须停止当前服务。" : "")
  }
  if (link?.armed) return "已启用绝对设定值下发。关闭页面不会暂停，已发送的指令无法撤回。"
  if (link?.pending) return "已暂停新指令。请核对上一条指令的执行结果。"
  if (shadow)
    return "影子模式由接入端逐拍上报。只有收到自动模式（mode=auto）和执行许可（permit=true）且测量、记录正常，操作员才能手动启用下发。"
  if (link?.online && !link.block)
    return monitor
      ? "当前仅观察。只有操作员可以启用下发。"
      : "当前仅观察。核对装置、许可和限值后，由操作员手动启用下发。"
  return "启动时仅观察。接入端须上报自动模式（mode=auto）和执行许可（permit=true）。采样及时有效、记录正常，操作员才能手动启用下发。"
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
  const disabled = !!(
    pending ||
    feed.error ||
    feed.info?.warning ||
    !feed.info?.receiver?.live ||
    feed.info.receiver.blocked ||
    !mqtt ||
    !mqtt.online ||
    mqtt.block ||
    mqtt.armed ||
    mqtt.pending
  )
  const last = mqtt?.last
  const suggestionsOnly = observe || (last?.mode === "shadow" && !last.sent && !last.actual && !mqtt?.pending)
  const lastOnly = !!feed.error || !mqtt?.online || mqtt.block === "stale"
  const controlUnknown = !!feed.error && !!mqtt
  const why = mqtt && (!mqtt.online ? mqtt.reason || "offline" : mqtt.block)
  const event =
    mqtt &&
    mqtt.online &&
    mqtt.reason &&
    mqtt.reason !== why &&
    !["enabled", "waiting", "connecting", "observe_only"].includes(mqtt.reason)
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
                  ? "托管 MQTT"
                  : "MQTT"
              : "模型接口"}
          </h2>
          {!site && <AntTag theme="default">待配置</AntTag>}
          {site && (
            <AntTag theme={field ? "default" : "warning"}>
              {site.origin === "replay" ? "历史回放" : field ? "现场" : "本机联调"}
            </AntTag>
          )}
          {mqtt && !controlUnknown && (
            <AntTag theme={mqtt.online ? "success" : "warning"}>
              {mqtt.online ? (http ? "监听中" : "已连接") : "连接中"}
            </AntTag>
          )}
          {site && !controlUnknown && (
            <AntTag theme={mqtt?.armed ? "warning" : "default"}>
              {capturing ? "仅采集" : mqtt?.armed ? "下发中" : !mqtt && !observe ? "允许手动启用" : "仅观察"}
            </AntTag>
          )}
        </div>
        {!state.monitor && (
          <div className="row wrap">
            {!site && state.siteEditable && (
              <Button icon={<Cable />} onClick={configure}>
                配置模型接口
              </Button>
            )}
            {site && (
              <Button variant="outline" icon={<Cable />} onClick={configure}>
                查看接口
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
                    fail(e instanceof Error ? e.message : "无法启动采集")
                  } finally {
                    busy(false)
                  }
                }}
              >
                仅启动采集
              </Button>
            )}
            {mqtt?.armed ? (
              <PauseButton fail={fail} feed={feed} />
            ) : mqtt && !capturing && !observe ? (
              <Button disabled={disabled} icon={<Send />} onClick={() => setConfirm(state.revision)}>
                启用下发
              </Button>
            ) : null}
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
                    {endpoint(site)} · {site.broker.tls ? "TLS" : "本机"}
                  </span>
                  <i />
                </>
              )}
              <span>
                {site.cv.length} CV · {site.mv.length} MV
              </span>
              <i />
              <span>周期 {site.period_ms} ms</span>
            </div>
          )}
          {controlUnknown ? (
            <p className="bad" role="alert">
              工作台连接中断。以下为最后收到的状态，请立即核对服务与执行端。
            </p>
          ) : (
            <p>{deliveryNote(site, mqtt, capturing, !!state.monitor, state.siteEditable, live)}</p>
          )}
          {mqtt?.pending && (
            <p className="warn" role="status">
              有一条指令在途，尚未收到执行确认。暂停不能撤回，停止前请核对执行端。
            </p>
          )}
          {mqtt?.online &&
            !controlUnknown &&
            !state.monitor &&
            !observe &&
            !capturing &&
            !mqtt.armed &&
            !mqtt.block &&
            !mqtt.pending &&
            disabled &&
            !pending && (
              <p className="warn" role="status">
                工作台尚未确认本机记录服务正常，暂不能启用下发。
              </p>
            )}
          {mqtt && (
            <>
              <dl className="field-metrics">
                <div>
                  <dt>已接收</dt>
                  <dd>
                    {job.steps ?? 0} <small>拍</small>
                  </dd>
                </div>
                <div>
                  <dt>最近采样</dt>
                  <dd>{mqtt.lastSample ? clock(mqtt.lastSample / 1000) : "—"}</dd>
                </div>
                <div>
                  <dt>输入延迟</dt>
                  <dd>
                    {mqtt.timings?.input_age?.last_ms ?? "—"} <small>ms</small>
                  </dd>
                </div>
                {!capturing && (
                  <div>
                    <dt>推理耗时 · P95</dt>
                    <dd>
                      {mqtt.timings?.inference?.p95_ms.toFixed(1) ?? "—"} <small>ms</small>
                    </dd>
                  </div>
                )}
                <div>
                  <dt>{capturing ? "采集日志" : observe ? "已确认事件" : "已发送 / 确认执行"}</dt>
                  <dd>
                    {capturing
                      ? ((mqtt.bytes || 0) / 1048576).toFixed(2)
                      : observe
                        ? (job.stats?.acked ?? "—")
                        : mqtt.published + " / " + mqtt.applied}{" "}
                    <small>{capturing ? "MiB" : observe ? "条" : "拍"}</small>
                  </dd>
                </div>
              </dl>
              {why &&
                !["observe_only", "waiting", "no_permit", "awaiting_ack"].includes(why) &&
                !(why === "stale" && replay) && (
                  <p className="warn" role="status">
                    {why === "offline" && http ? "尚未监听 HTTP 接口" : reasons[why] || "接口异常 · " + why}
                  </p>
                )}
              {event && (
                <p className="warn" role="status">
                  最近事件{" "}
                  {mqtt.reasonTime
                    ? new Date(mqtt.reasonTime).toLocaleTimeString("zh-CN", { hour12: false })
                    : ""}{" "}
                  · {reasons[event] || event}
                </p>
              )}
              {mqtt.online && !last?.current && (
                <div className="row between wrap connection-preview">
                  <p role="status">
                    等待首拍。
                    {http
                      ? "请读取 status，再向 observation 发送首个 POST 请求。"
                      : "请订阅 status 获取会话，再向 observation 发布首拍。"}
                  </p>
                </div>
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
                        {lastOnly ? "最后一拍" : "本拍输入"} · {site.period_ms} ms / 拍
                      </span>
                      <i />
                      <span className={last.good ? "" : "warn"}>{last.good ? "测量有效" : "测量异常"}</span>
                      {last.mode && (
                        <>
                          <i />
                          <span>
                            {modes[last.mode]}（mode={last.mode}）
                          </span>
                        </>
                      )}
                      {last.permit !== undefined && (
                        <>
                          <i />
                          <span className={!observe && !capturing && !last.permit ? "warn" : ""}>
                            {last.permit ? "已许可" : "未许可"}（permit={String(last.permit)}）
                          </span>
                        </>
                      )}
                      {!capturing && !observe && !mqtt.pending && !lastOnly && (
                        <>
                          <i />
                          <span>无在途指令</span>
                        </>
                      )}
                    </div>
                    <small className="mqtt-name">
                      {last.command || last.request} ·{" "}
                      {capturing ? "采集输入" : lastState[last.state || ""] || "—"}
                    </small>
                  </div>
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
                        <summary className="mb-2 cursor-pointer">观测输入 · {site.cv.length} 个 CV</summary>
                        <Grid
                          headers={["CV", "单位", "实测值", "目标值", "测量延迟", "质量"]}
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
                                  ? "正常"
                                  : "过期"
                                : point?.quality === "stale"
                                  ? "过期"
                                  : "无效",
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
                          {capturing ? "操纵变量反馈" : "反馈与建议"} · {site.mv.length} 个 MV
                        </summary>
                        <Grid
                          headers={["MV", "单位", "实测值", ...(capturing ? [] : ["建议设定值"])]}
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
                        <h3>下发与回执 · {site.mv.length} 个 MV</h3>
                        <Grid
                          headers={["MV", "单位", "实测值", "建议设定值", "已发送", "执行回执"]}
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
                  通信与记录 · 拒收 {mqtt.rejected} · 重复 {mqtt.duplicates} · 超时 {mqtt.timeouts} · 重连{" "}
                  {mqtt.reconnects}
                </summary>
                <div className="row context wrap">
                  {!state.monitor && (
                    <>
                      <span>{endpoint(site)}</span>
                      <i />
                    </>
                  )}
                  <span>接口日志 {((mqtt.bytes || 0) / 1048576).toFixed(2)} MiB</span>
                  {!capturing && (
                    <>
                      <i />
                      <span>本拍推理 {mqtt.timings?.inference?.last_ms.toFixed(1) ?? "—"} ms</span>
                      {!observe && (
                        <>
                          <i />
                          <span>回执 P95 {mqtt.timings?.ack?.p95_ms.toFixed(1) ?? "—"} ms</span>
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
        <p>
          {state.siteEditable
            ? "先选 HTTP 或 MQTT，填入 CV / MV 点表。可直接启动采集，有权重后再加载模型。"
            : "请由推理机管理员指定接口配置或启用工作台配置权限。"}
        </p>
      )}
      {state.siteError && (
        <p className="bad" role="alert">
          {state.siteError}
        </p>
      )}
      {state.mqttMissing && <p className="bad">请安装 paho-mqtt 或使用已集成 MQTT 的 Ubuntu 包。</p>}
      {confirm && mqtt && site && !state.monitor && !capturing && !observe && (
        <Modal
          wide
          title={field ? "启用现场控制下发？" : "启用联调下发？"}
          close={() => setConfirm(undefined)}
          description={
            field
              ? "下一拍起会向执行端发送全部 MV 的工程量绝对设定值。关闭页面不会暂停下发。"
              : "下一拍起会向本机联调执行端发送全部 MV 的工程量绝对设定值。"
          }
        >
          <div className="stack">
            <b>
              {site.site} / {site.unit} · {endpoint(site)} · {job.model?.name}
            </b>
            {job.fingerprint && <small className="mqtt-name">模型指纹 {job.fingerprint}</small>}
            <Topic
              value={http ? "POST " + site.endpoints!.observation + " → command" : site.topics.command}
            />
            <Limits site={site} />
            <p>
              单条指令最长有效 {site.command_ttl_ms} ms，回执超时 {site.ack_timeout_ms}{" "}
              ms。已发出的指令无法撤回。
            </p>
            {confirm !== state.revision && <p className="warn">会话状态已变化，请重新核对。</p>}
            <div className="row end">
              <Button variant="outline" disabled={pending} onClick={() => setConfirm(undefined)}>
                取消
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
                      site: site.id,
                      episode: job.episode,
                      revision: confirm,
                    })
                  } catch (e) {
                    fail(e instanceof Error ? e.message : "请核对下发状态")
                  } finally {
                    busy(false)
                    setConfirm(undefined)
                  }
                }}
              >
                确认启用下发
              </Button>
            </div>
          </div>
        </Modal>
      )}
    </Panel>
  )
}
