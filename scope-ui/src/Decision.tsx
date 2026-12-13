import { useState } from "react"
import { ArrowRight, ChevronRight, Database, Route, Search } from "lucide-react"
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
  type Frame,
  type Receipt,
  type Run,
  type State,
} from "./data"

const receiptState = (r: Receipt | null) =>
  !r
    ? "未提供"
    : r.issue === "feedback_identity"
      ? "标识不符"
      : r.issue
        ? "维度不符"
        : poor(r.context)
          ? "质量异常"
          : r.moves?.some((x) => x == null)
            ? "含无效值"
            : actors[r.context.actor || "unknown"]

function label(f: Frame) {
  const t = f.trace!
  if (t.sent?.issue || t.applied?.issue) return "回执不匹配"
  if (manual(t)) return "手动操作"
  if (divergent(f)) return "执行有差异"
  if (adjusted(f)) return "服务已调整"
  if (poor(t.context)) return "质量异常"
  if (!t.sent && !t.applied) return t.context.mode === "shadow" ? "仅建议" : "无发送记录"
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
  return <AntTag theme={theme}>{text}</AntTag>
}

export function TraceLine({ f, open }: { f: Frame; open: () => void }) {
  const t = f.trace!
  const changedAt = f.mv.findIndex(
    (m, j) => changed(m.move, t.sent?.moves?.[j]) || changed(t.sent?.moves?.[j], t.applied?.moves?.[j]),
  )
  const j = Math.max(0, changedAt)
  return (
    <Button variant="ghost" className="trace-line" onClick={open} aria-label="查看决策追踪">
      <span className="row">
        <Route size={16} />
        <b>{t.context.request_id || "step " + t.step}</b>
      </span>
      <span className="row trace-values">
        <span>{f.mv[j].name}</span>
        <span>
          建议 <b>{fmt(f.mv[j].move, 4)}</b>
        </span>
        <ArrowRight />
        <span>
          发送 <b>{fmt(t.sent?.moves?.[j], 4)}</b>
        </span>
        <ArrowRight />
        <span>
          执行回执 <b>{fmt(t.applied?.moves?.[j], 4)}</b>
        </span>
      </span>
      <span className="row">
        <TraceStatus f={f} />
        <ChevronRight />
      </span>
    </Button>
  )
}

function stageTitle(r: Receipt | null) {
  return r && !r.issue
    ? receiptState(r) + " · " + modes[r.context.mode || "unknown"] + " · " + fmt(r.after_ms, 2) + " ms"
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
        <h2>决策追踪</h2>
        <p>本拍没有 Flight 记录。当前来源只提供观测和建议，不能推断服务发送值或执行回执。</p>
      </Panel>
    )
  const ctx = t.context
  const shadow = ctx.mode === "shadow" && !t.sent && !t.applied
  const next = frames.find((g) => g.seq === f.seq + 1)
  const fields = [
    ["请求 ID", ctx.request_id],
    ["指令 ID", t.sent?.context.command_id],
    ["接口配置 SHA-256", (t.launch?.mqtt || t.launch?.http)?.id],
    ["原始步号", String(t.step)],
    ["模式", modes[ctx.mode || "unknown"]],
    ["输入质量", quality[ctx.quality || "unknown"]],
    ["批内位置", t.lane + " / " + t.batch + " 路（从 0 起）"],
    ["样本时间", ctx.sample_ns ? clock(+ctx.sample_ns / 1e9, true) : "未提供"],
    ["调用时间", clock(+t.host_ns / 1e9, true)],
    ["设备", t.device],
    ["启动配置", t.launch && launchLabel(t.launch, t.context.phase)],
    ["权重文件 SHA-256", t.launch?.sha256],
    ["阶段", ctx.phase],
    ["批号", ctx.batch_id],
    ["原因", ctx.reason],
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
          <div className="row">
            <h2>决策追踪</h2>
            <small>
              原始步 {t.step} · {modes[ctx.mode || "unknown"]}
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
              <label htmlFor="request-query">查找请求</label>
              <Input
                id="request-query"
                placeholder="请求 ID、批号、#拍号"
                value={search}
                onChange={(e) => setSearch(e.target.value)}
              />
            </div>
            <Button type="submit" variant="outline" disabled={!results.length} icon={<Search />}>
              定位
            </Button>
          </form>
        </div>
        <div className="row between wrap">
          <div className="row wrap filters">
            {["", ...Object.keys(tests)].map((k) => (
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
                {k || "全部"}
              </Button>
            ))}
          </div>
          <div className="row wrap">
            <small aria-live="polite">匹配 {results.length} 拍</small>
            <Button variant="outline" disabled={!results.length} onClick={() => pick(-1)}>
              上一条
            </Button>
            <Button variant="outline" disabled={!results.length} onClick={() => pick(1)}>
              下一条
            </Button>
          </div>
        </div>
      </Panel>
      {!results.length ? (
        <Panel>
          <div className="row between wrap">
            <div role="status">
              <h2>{filter === "缺回执" && !q ? "没有缺回执的指令" : "当前窗口没有匹配的记录"}</h2>
              <p>
                {filter === "缺回执"
                  ? "只检查有发送记录、缺少有效执行回执的拍次。仅建议的拍次不计入。"
                  : "请调整关键词、筛选条件或时间范围。"}
              </p>
            </div>
            <Button
              variant="outline"
              onClick={() => {
                setFilter("")
                setSearch("")
              }}
            >
              清除筛选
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
                  动作增量
                </Button>
                <Button variant="ghost" aria-pressed={units} onClick={() => setUnits(true)}>
                  {t.launch?.mqtt || t.launch?.http ? "绝对设定值" : "换算位置"}
                </Button>
              </div>
            </div>
            <div className="stages">
              {["模型建议", "服务发送", "执行回执"].map((name, i) => {
                const r = i === 1 ? t.sent : t.applied
                return (
                  <article key={i}>
                    <div className="row">
                      <b>{name}</b>
                    </div>
                    <small>
                      {i
                        ? shadow
                          ? i === 1
                            ? "影子模式，不下发"
                            : "无需执行回执"
                          : stageTitle(r)
                        : f.model + " · " + fmt(f.latency_ms, 2) + " ms"}
                    </small>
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
                          title={m.name + " · 查看变量"}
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
            <p>
              {units
                ? t.launch?.mqtt || t.launch?.http
                  ? "模型建议已按单拍变化量和量程限幅。绝对值按记录换算，原始值见接口日志。"
                  : "位置按当拍输入加上动作乘以单拍限速换算，未截断。"
                : "动作以单拍限速为单位，横条截在 ±1。"}{" "}
              回执只取自推理服务，空白表示未提供或无效。发送与回执耗时相对调用起点。
            </p>
            <Grid
              headers={["操纵量", "当拍输入", "下一拍输入", "按回执换算", "下一拍与回执之差"]}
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
          </Panel>
          <Panel>
            <h2>模型规划过程</h2>
            <Grid
              headers={[
                "操纵量",
                ...t.plans.map((_, j) => (j ? "第 " + j + " 轮" : "初始值")),
                "最终 μ",
                "方向",
                "返回动作",
              ]}
              rows={f.mv.map((m, j) => [
                m.name,
                ...t.plans.map((p) => fmt(p[j], 5)),
                fmt(t.mu[j], 5),
                fmt(t.sign[j], 0),
                fmt(m.move, 5),
              ])}
            />
            <p>
              各轮为模型内部规划值。最终 μ 经过 tanh 和方向变换得到返回动作。
              {!t.plans.length && "此记录未包含中间轮次。"}
            </p>
          </Panel>
          <Panel>
            <h2>请求信息</h2>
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
          </Panel>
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
        ["采集器", !r.live ? "心跳中断" : r.blocked ? "暂停写入" : "正在运行"],
        ["最近心跳", elapsed(r.age_s) + " 前"],
        ["已连接进程", r.clients],
        ["库内事件", r.head],
        ["存储占用", bytes(r.used) + " / " + bytes(r.limit)],
        ["可用空间", bytes(r.free) + " · 预留 " + bytes(r.reserve)],
        ["重复事件", r.duplicates],
        ["拒绝连接", r.denied],
        ["拒收事件", r.rejected],
      ]
    : []
  if (run?.calls != null)
    fields.push(
      ["会话调用", run.calls],
      ["推理异常", run.errors ?? 0],
      ["发送记录", run.sent ?? 0],
      ["执行回执", run.applied ?? 0],
      ["发送端报告丢弃", run.dropped ?? 0],
    )
  return (
    <Panel className="recorder">
      <div className="row">
        <Database size={20} />
        <h2>采集记录</h2>
      </div>
      {r && (
        <Progress
          aria-label="日志占用"
          value={Math.min(100, (100 * r.used) / Math.max(1, r.limit))}
          className="bg-muted"
        />
      )}
      {r && (r.used >= r.limit * 0.9 || r.free <= r.reserve) && (
        <p className="warn">存储空间不足，请检查容量并在推理机上归档。</p>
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
          最近调用 step {run.lastStep} 失败 · {run.lastError}
        </p>
      )}
      {info.warning && <p className="warn">{info.warning}</p>}
      {run?.warning && <p className="warn">{run.warning}</p>}
    </Panel>
  )
}
