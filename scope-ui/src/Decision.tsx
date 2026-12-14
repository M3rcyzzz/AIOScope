import { tr, serverText } from "./i18n"
import { useState } from "react"
import { Database, Search } from "lucide-react"
import { Panel, AntTag, Button, Grid, Input } from "./ui"
import { Progress } from "@tier0/ui/progress"
import {
  actors,
  adjusted,
  candidate,
  changed,
  clock,
  continuous,
  divergent,
  elapsed,
  fmt,
  launchLabel,
  manual,
  matching,
  modes,
  poor,
  quality,
  type CallContext,
  type Frame,
  type Trace,
  type Receipt,
  type Run,
  type State,
} from "./data"

const receiptState = (r: Receipt | null) =>
  !r
    ? tr("未提供", "Not provided")
    : r.issue === "feedback_identity"
      ? tr("标识不符", "ID mismatch")
      : r.issue
        ? tr("维度不符", "Size mismatch")
        : poor(r.context)
          ? tr("质量异常", "Poor data quality")
          : r.moves?.some((x) => x == null)
            ? tr("含无效值", "Invalid values")
            : actors[r.context.actor || "unknown"]

const onlyAdvice = (t: Trace) =>
  !t.sent && !t.applied && (t.context.reason === "scope_shadow" || t.context.mode === "shadow")

function modeName(ctx: CallContext) {
  const incoming = ctx.mode === "shadow" ? tr("接入端影子", "Source shadow") : modes[ctx.mode || "unknown"]
  if (ctx.reason !== "scope_shadow") return incoming
  return (
    tr("本地影子 · ", "Local shadow · ") +
    (ctx.mode === "shadow" ? incoming : tr("接入端", "Source ") + incoming)
  )
}

const statusLabels: Record<string, string> = {
  回执不匹配: "Feedback mismatch",
  手动操作: "Manual control",
  执行有差异: "Applied value differs",
  服务已调整: "Adjusted by service",
  质量异常: "Poor data quality",
  仅建议: "Advice only",
  无发送记录: "No send record",
  未见执行回执: "No feedback",
  含无效值: "Invalid values",
  三者一致: "All three match",
}
const filterLabels: Record<string, string> = {
  服务调整: "Service adjustment",
  执行差异: "Applied value mismatch",
  手动: "Manual",
  缺测: "Missing readings",
  缺回执: "Missing feedback",
}

function label(f: Frame) {
  const t = f.trace!
  if (t.sent?.issue || t.applied?.issue) return "回执不匹配"
  if (manual(t)) return "手动操作"
  if (divergent(f)) return "执行有差异"
  if (adjusted(f)) return "服务已调整"
  if (poor(t.context)) return "质量异常"
  if (!t.sent && !t.applied) return onlyAdvice(t) ? "仅建议" : "无发送记录"
  if (!t.applied) return "未见执行回执"
  if (!t.sent) return "无发送记录"
  if ([t.applied.context, t.sent.context].some(poor)) return "质量异常"
  if ([t.sent, t.applied].some((r) => r.moves?.includes(null))) return "含无效值"
  return "三者一致"
}

function TraceStatus({ f }: { f: Frame }) {
  const text = label(f)
  const theme =
    text === "三者一致" || text === "仅建议" || text === "无发送记录"
      ? "default"
      : text === "回执不匹配" || text === "含无效值"
        ? "error"
        : "warning"
  return (
    <>
      <AntTag theme={theme}>{tr(text, statusLabels[text])}</AntTag>
      {text !== "仅建议" && onlyAdvice(f.trace!) && (
        <AntTag theme="default">{tr("仅建议", "Advice only")}</AntTag>
      )}
    </>
  )
}

function stageTitle(r: Receipt | null) {
  return r && !r.issue
    ? receiptState(r) + " · " + modeName(r.context) + " · " + fmt(r.after_ms, 2) + " ms"
    : receiptState(r)
}

type Props = { frames: Frame[]; f: Frame; jump: (f: Frame) => void; open: (id: string) => void }
export function Decision({ frames, f, jump, open }: Props) {
  const [filter, setFilter] = useState("")
  const [search, setSearch] = useState("")
  const [units, setUnits] = useState(!!(f.trace?.launch?.mqtt || f.trace?.launch?.http))
  const t = f.trace
  if (!t)
    return (
      <Panel>
        <h2>{tr("决策追踪", "Decision trace")}</h2>
        <span role="status">
          {tr(
            "本拍无 Flight 记录 · 发送与回执未知",
            "No Flight record for this step · Send and feedback status unknown",
          )}
        </span>
      </Panel>
    )
  const ctx = t.context
  const shadow = onlyAdvice(t)
  const next = frames.find((g) => g.seq === f.seq + 1)
  const fields = [
    [tr("请求 ID", "Request ID"), ctx.request_id],
    [tr("指令 ID", "Command ID"), t.sent?.context.command_id],
    [tr("接口配置 SHA-256", "Interface SHA-256"), (t.launch?.mqtt || t.launch?.http)?.id],
    [tr("原始步号", "Original step"), String(t.step)],
    [tr("模式", "Mode"), modeName(ctx)],
    [tr("输入质量", "Input quality"), quality[ctx.quality || "unknown"]],
    [tr("批内索引", "Batch index"), tr(`${t.lane} · 共 ${t.batch} 路`, `${t.lane} · Batch size ${t.batch}`)],
    [
      tr("样本时间", "Sample time"),
      ctx.sample_ns ? clock(+ctx.sample_ns / 1e9, true) : tr("未提供", "Not provided"),
    ],
    [tr("调用时间", "Call time"), clock(+t.host_ns / 1e9, true)],
    [tr("设备", "Device"), t.device],
    [tr("启动配置", "Launch settings"), t.launch && launchLabel(t.launch, t.context.phase)],
    [tr("权重文件 SHA-256", "Weights SHA-256"), t.launch?.sha256],
    [tr("阶段", "Phase"), ctx.phase],
    [tr("批号", "Batch ID"), ctx.batch_id],
    [tr("原因", "Reason"), ctx.reason && ctx.reason !== "scope_shadow" ? serverText(ctx.reason) : undefined],
  ]
  const tests: Record<string, (f: Frame) => boolean> = {
    服务调整: adjusted,
    执行差异: divergent,
    手动: (g) => manual(g.trace!),
    缺测: (g) => g.cv.some((c) => c.value == null),
    缺回执: (g) => !!g.trace?.sent?.moves && !g.trace?.applied?.moves,
  }
  const q = search.trim().toLowerCase()
  function matches(g: Frame, group: string) {
    if (!g.trace || (group && !tests[group](g))) return false
    const c = g.trace.context
    return (
      !q ||
      [
        c.request_id,
        g.trace.sent?.context.command_id,
        c.batch_id,
        c.phase,
        "#" + g.seq,
        "step " + g.trace.step,
      ].some((v) => v?.toLowerCase().includes(q))
    )
  }
  const onlyShadow = frames.every((g) => !g.trace || onlyAdvice(g.trace))
  const groups = Object.keys(tests).filter(
    (k) => !onlyShadow || k === filter || frames.some((g) => !!g.trace && tests[k](g)),
  )
  const results = frames.filter((g) => matches(g, filter))
  const pick = (direction: number) => {
    const row =
      direction === 0
        ? results[0]
        : direction > 0
          ? results.find((g) => g.seq > f.seq) || results[0]
          : [...results].reverse().find((g) => g.seq < f.seq) || results.at(-1)
    if (row) jump(row)
  }
  return (
    <div className="stack decision">
      <Panel>
        <div className="row between wrap">
          <div className="row wrap">
            <h2>{tr("决策追踪", "Decision trace")}</h2>
            <small>
              {tr(`原始步 ${t.step}`, `Original step ${t.step}`)} · {modeName(ctx)}
            </small>
          </div>
          <form
            className="row query"
            onSubmit={(e) => {
              e.preventDefault()
              pick(0)
            }}
          >
            <div className="field">
              <label htmlFor="request-query">{tr("查找请求", "Find request")}</label>
              <Input
                id="request-query"
                placeholder={tr("请求 ID、批号、#拍号", "Request ID, batch, #step")}
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <Button type="submit" variant="outline" disabled={!results.length} icon={<Search />}>
              {tr("定位", "Find")}
            </Button>
          </form>
        </div>
        <div className="row between wrap">
          <div className="row wrap filters">
            {groups.length > 0 &&
              ["", ...groups].map((k) => (
                <Button
                  key={k}
                  aria-pressed={k === filter}
                  variant={k === filter ? "secondary" : "ghost"}
                  onClick={() => {
                    setFilter(k)
                    const first = frames.find((g) => matches(g, k))
                    if (first) jump(first)
                  }}
                >
                  {k ? tr(k, filterLabels[k]) : tr("全部", "All")}
                </Button>
              ))}
          </div>
          <div className="row wrap">
            <small aria-live="polite">
              {tr(
                `匹配 ${results.length} 拍`,
                `${results.length} ${results.length === 1 ? "match" : "matches"}`,
              )}
            </small>
            <Button variant="outline" disabled={!results.length} onClick={() => pick(-1)}>
              {tr("上一条", "Previous")}
            </Button>
            <Button variant="outline" disabled={!results.length} onClick={() => pick(1)}>
              {tr("下一条", "Next")}
            </Button>
          </div>
        </div>
      </Panel>
      {!results.length ? (
        <Panel>
          <div className="row between wrap">
            <div role="status">
              <h2>
                {filter === "缺回执" && !q
                  ? tr("没有缺回执的指令", "No commands missing feedback")
                  : tr("当前窗口没有匹配的记录", "No matching records in this window")}
              </h2>
            </div>
            <Button
              variant="outline"
              onClick={() => {
                setFilter("")
                setSearch("")
              }}
            >
              {tr("清除筛选", "Clear filters")}
            </Button>
          </div>
        </Panel>
      ) : (
        <>
          <Panel>
            <div className="row between wrap">
              <div className="row wrap">
                <h2>{ctx.request_id || "step " + t.step}</h2>
                <TraceStatus f={f} />
              </div>
              <div className="seg">
                <Button variant="ghost" aria-pressed={!units} onClick={() => setUnits(false)}>
                  {tr("归一化增量", "Normalized move")}
                </Button>
                <Button variant="ghost" aria-pressed={units} onClick={() => setUnits(true)}>
                  {t.launch?.mqtt || t.launch?.http
                    ? tr("绝对设定值", "Absolute setpoint")
                    : tr("换算位置（未限幅）", "Unclamped position")}
                </Button>
              </div>
            </div>
            <div className={shadow ? "stages observe-stages" : "stages"}>
              {(shadow
                ? [tr("模型建议", "Model proposal")]
                : [
                    tr("模型建议", "Model proposal"),
                    tr("服务发送", "Sent by service"),
                    tr("执行回执", "Applied"),
                  ]
              ).map((name, i) => {
                const r = i === 1 ? t.sent : t.applied
                return (
                  <article key={i}>
                    <div className="row">
                      <b>
                        {!i && units && (t.launch?.mqtt || t.launch?.http)
                          ? tr("模型建议（限幅）", "Model proposal (limited)")
                          : name}
                      </b>
                    </div>
                    <small>{i ? stageTitle(r) : f.model + " · " + fmt(f.latency_ms, 2) + " ms"}</small>
                    {f.mv.map((m, j) => {
                      const a = i ? r?.moves?.[j] : m.move
                      const v =
                        a == null
                          ? null
                          : !units
                            ? a
                            : (t.launch?.mqtt || t.launch?.http) && !i
                              ? candidate(m, Math.max(-1, Math.min(1, a))).value
                              : m.value + a * m.slew
                      const diff = changed(a, i === 1 ? m.move : i === 2 ? t.sent?.moves?.[j] : null)
                      return (
                        <Button
                          variant="ghost"
                          key={m.id}
                          className="move-row"
                          onClick={() => open(m.id)}
                          title={m.name + tr(" · 查看变量", " · View variable")}
                        >
                          <span>{m.name}</span>
                          <b className={diff ? "warn" : ""}>
                            {fmt(v, 4)}
                            {units && v != null ? " " + m.unit : ""}
                          </b>
                          <span className="move-scale">
                            {a != null && (
                              <i
                                style={{
                                  left: 50 + 50 * Math.max(-1, Math.min(a, 0)) + "%",
                                  width: 50 * Math.min(1, Math.abs(a)) + "%",
                                  background: "var(--foreground)",
                                }}
                              />
                            )}
                          </span>
                        </Button>
                      )
                    })}
                  </article>
                )
              })}
            </div>
            {!shadow && (
              <Grid
                headers={[
                  tr("操纵量", "MV"),
                  tr("当拍输入", "Current input"),
                  tr("下一拍输入", "Next input"),
                  tr("按回执换算", "Reported position"),
                  tr("下一拍与回执之差", "Next input − reported"),
                ]}
                rows={f.mv.map((m, j) => {
                  const obs = next && continuous(f, next) ? matching(next, m)?.value : null
                  const a = t.applied?.moves?.[j],
                    pos = a != null ? m.value + a * m.slew : null
                  return [
                    m.name + " " + m.unit,
                    fmt(m.value, 4),
                    fmt(obs, 4),
                    fmt(pos, 4),
                    fmt(pos != null && obs != null ? obs - pos : null, 4),
                  ]
                })}
              />
            )}
          </Panel>
          <details className="workspace-fold">
            <summary>
              {tr("模型规划过程", "Model planning")}{" "}
              <small>
                {t.plans.length
                  ? tr(
                      `共 ${t.plans.length} 组规划值`,
                      `${t.plans.length} ${t.plans.length === 1 ? "plan" : "plans"}`,
                    )
                  : tr("无中间记录", "No intermediate records")}
              </small>
            </summary>
            <Grid
              headers={[
                tr("操纵量", "MV"),
                ...t.plans.map((_, j) => (j ? tr(`第 ${j} 轮`, `Round ${j}`) : tr("初始值", "Initial"))),
                tr("最终 μ", "Final μ"),
                tr("方向", "Direction"),
                tr("返回动作", "Returned move"),
              ]}
              rows={f.mv.map((m, j) => [
                m.name,
                ...t.plans.map((p) => fmt(p[j], 5)),
                fmt(t.mu[j], 5),
                fmt(t.sign[j], 0),
                fmt(m.move, 5),
              ])}
            />
          </details>
          <details className="workspace-fold">
            <summary>{tr("请求信息", "Request details")}</summary>
            <dl className="details-list">
              {fields
                .filter(([, v]) => v)
                .map(([k, v]) => (
                  <div key={k}>
                    <dt>{k}</dt>
                    <dd>{v}</dd>
                  </div>
                ))}
            </dl>
          </details>
        </>
      )}
    </div>
  )
}

function bytes(n: number) {
  return n >= 2 ** 30 ? fmt(n / 2 ** 30, 2) + " GiB" : fmt(n / 2 ** 20, 1) + " MiB"
}
export function Recorder({ info, run }: { info: State; run?: Run }) {
  const r = info.receiver
  const fields = r
    ? [
        [
          tr("采集器", "Recorder"),
          !r.live
            ? tr("心跳中断", "Heartbeat lost")
            : r.blocked
              ? tr("暂停写入", "Writes paused")
              : tr("正在运行", "Running"),
        ],
        [tr("最近心跳", "Last heartbeat"), elapsed(r.age_s) + tr(" 前", " ago")],
        [tr("已连接进程", "Connected processes"), r.clients],
        [tr("库内事件", "Stored events"), r.head],
        [tr("存储占用", "Storage used"), bytes(r.used) + " / " + bytes(r.limit)],
        [tr("可用空间", "Free space"), bytes(r.free) + tr(" · 预留 ", " · Reserved ") + bytes(r.reserve)],
        [tr("重复事件", "Duplicate events"), r.duplicates],
        [tr("拒绝连接", "Denied connections"), r.denied],
        [tr("拒收事件", "Rejected events"), r.rejected],
      ]
    : []
  if (run?.calls != null)
    fields.push(
      [tr("会话调用", "Session calls"), run.calls],
      [tr("推理异常", "Inference errors"), run.errors ?? 0],
      [tr("发送记录", "Send records"), run.sent ?? 0],
      [tr("执行回执", "Applied"), run.applied ?? 0],
      [tr("发送端报告丢弃", "Sender-reported drops"), run.dropped ?? 0],
    )
  return (
    <Panel className="recorder">
      <div className="row">
        <Database size={20} />
        <h2>{tr("采集记录", "Recording")}</h2>
      </div>
      {r && (
        <Progress
          aria-label={tr("日志占用", "Log storage used")}
          value={Math.min(100, (100 * r.used) / Math.max(1, r.limit))}
          className="bg-muted"
        />
      )}
      {r && (r.used >= r.limit * 0.9 || r.free <= r.reserve) && (
        <p className="warn">
          {tr(
            "存储空间不足，请检查容量并在推理机上归档。",
            "Low disk space. Check capacity and archive logs on the inference host.",
          )}
        </p>
      )}
      <dl className="details-list">
        {fields.map(([k, v]) => (
          <div key={k}>
            <dt>{k}</dt>
            <dd>{v}</dd>
          </div>
        ))}
      </dl>
      {run?.lastError && (
        <p className="bad">
          {tr(`最近调用 step ${run.lastStep} 失败`, `Last call failed at step ${run.lastStep}`)} ·{" "}
          {serverText(run.lastError)}
        </p>
      )}
      {info.warning && <p className="warn">{serverText(info.warning)}</p>}
      {run?.warning && <p className="warn">{serverText(run.warning)}</p>}
    </Panel>
  )
}
