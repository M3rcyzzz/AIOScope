import { tr } from "./i18n"
import { useState } from "react"
import { ChevronRight, Pin, PinOff, Search } from "lucide-react"
import { Panel, AntTag, Empty, Button, Choice, Input, Grid, Modal, Tool } from "./ui"
import { Chart } from "./Chart"
import { Spark } from "./Flow"
import {
  candidate,
  isHistorical,
  continuous,
  matching,
  delta,
  fmt,
  roles,
  signal,
  outside,
  clock,
  elapsed,
  eventLabel,
  type Frame,
  type Signal,
  type Entry,
} from "./data"

type View = { f: Frame; frames: Frame[]; jump: (t: Frame) => void }
type Detail = (id: string) => void
export function TagDetail({ f, frames, jump, id, close }: { id: string; close: () => void } & View) {
  const s = signal(f, id)!
  const next = frames.find((t) => t.seq === f.seq + 1)
  const seen = matching(next, s)
  const subsequent = seen && next && continuous(f, next) ? seen.value : null
  const paired = "move" in s ? s.pairs : f.mv.filter((m) => m.pairs.includes(s.id)).map((m) => m.id)
  const k = "move" in s ? candidate(s) : null
  return (
    <Modal
      title={s.name}
      description={id + " · " + tr(`第 ${f.seq} 拍`, `Step ${f.seq}`) + " · " + clock(f.ts, true)}
      close={close}
      wide
    >
      <Chart
        frames={frames}
        f={f}
        jump={(t) => {
          jump(t)
          close()
        }}
        only={id}
      />
      {"move" in s && k ? (
        <Grid
          headers={[
            tr("输入位置", "Input position"),
            tr("位置范围", "Position limits"),
            tr("模型动作 × 单拍限速", "Model move × step limit"),
            tr("原始建议", "Raw proposal"),
            tr("限幅建议", "Limited proposal"),
            tr("下一拍输入", "Next input"),
            tr("与建议之差", "Δ from proposal"),
          ]}
          rows={[
            [
              fmt(s.value, 4) + " " + s.unit,
              fmt(s.lo, 4) + " – " + fmt(s.hi, 4),
              delta(s.move, 4) + " × " + fmt(s.slew, 4),
              fmt(k.raw, 4),
              <b className={!k.valid ? "bad" : k.limited ? "warn" : ""}>
                {k.valid ? fmt(k.value, 4) : tr("动作无效", "Invalid move")}
              </b>,
              fmt(subsequent, 4),
              subsequent != null && k.value != null ? delta(subsequent - k.value, 4) : "—",
            ],
          ]}
        />
      ) : (
        "role" in s && (
          <Grid
            headers={[
              tr("读数", "Reading"),
              tr("类型", "Type"),
              tr("目标", "Setpoint"),
              tr("范围", "Range"),
              tr("标度 / 容差", "Scale / tolerance"),
              tr("数据年龄", "Age"),
              tr("优先级", "Priority"),
            ]}
            rows={[
              [
                <b className={outside(s) || s.value == null ? "bad" : ""}>
                  {fmt(s.value, 4)} {s.unit}
                </b>,
                roles[s.role],
                s.role === "track" ? fmt(s.target) : "—",
                fmt(s.lo) + " – " + fmt(s.hi),
                fmt(s.tol),
                elapsed(s.age),
                fmt(s.priority),
              ],
            ]}
          />
        )
      )}
      <div className="row wrap">
        <b>{tr("配置配对", "Configured pairs")}</b>
        <span>
          {paired.map((pid) => signal(f, pid)?.name || pid).join(tr("、", ", ")) ||
            tr("未指定", "Unspecified")}
        </span>
      </div>
    </Modal>
  )
}
export function Variables({
  f,
  history,
  open,
  pins,
  pin,
}: {
  pin: (id: string) => void
  pins: string[]
  f: Frame
  history: Frame[]
  open: Detail
}) {
  const [q, search] = useState("")
  const filter = (s: Signal) => (s.name + " " + s.id).toLowerCase().includes(q.trim().toLowerCase())
  const cv = f.cv.filter(filter),
    mv = f.mv.filter(filter)
  const link = (s: Signal) => (
    <Button title={s.name} variant="link" onClick={() => open(s.id)} className="link">
      <span className="truncate">{s.name}</span>
      <ChevronRight />
    </Button>
  )
  const pick = (s: Signal) => (
    <div className="row">
      <Tool
        label={(pins.includes(s.id) ? tr("取消置顶 ", "Unpin ") : tr("置顶 ", "Pin ")) + s.id}
        onClick={() => pin(s.id)}
      >
        {pins.includes(s.id) ? <PinOff /> : <Pin />}
      </Tool>
      {s.id}
    </div>
  )
  return (
    <div className="stack">
      <div className="field">
        <label htmlFor="variable-query">{tr("查找变量", "Find variable")}</label>
        <Input
          id="variable-query"
          icon={<Search size={16} />}
          wrapClassName="w-72 min-w-0"
          value={q}
          onChange={(e) => search(e.target.value)}
          placeholder={tr("搜索位号或名称", "Search by tag or name")}
        />
      </div>
      {!!cv.length && (
        <Panel>
          <h2>{tr("观测输入", "Inputs")}</h2>
          <Grid
            headers={[
              tr("位号", "Tag"),
              tr("名称", "Name"),
              tr("类型", "Type"),
              tr("读数", "Reading"),
              tr("目标", "Setpoint"),
              tr("上下限", "Limits"),
              tr("数据年龄", "Age"),
              tr("最近 60 拍", "Last 60 steps"),
            ]}
            rows={cv.map((c) => [
              pick(c),
              link(c),
              roles[c.role],
              <b className={outside(c) || c.value == null ? "bad" : ""}>
                {fmt(c.value, 3)} {c.unit}
              </b>,
              c.role === "track" ? fmt(c.target, 3) : "—",
              fmt(c.lo) + " – " + fmt(c.hi),
              elapsed(c.age),
              <Spark frames={history} id={c.id} />,
            ])}
          />
        </Panel>
      )}
      {!!mv.length && (
        <Panel>
          <h2>{tr("模型输出", "Model outputs")}</h2>
          <Grid
            headers={[
              tr("位号", "Tag"),
              tr("名称", "Name"),
              tr("当前位置", "Current position"),
              tr("归一化动作", "Normalized move"),
              tr("单拍限速", "Step limit"),
              tr("原始建议", "Raw proposal"),
              tr("限幅建议", "Limited proposal"),
              tr("配置配对", "Configured pairs"),
            ]}
            rows={mv.map((m) => {
              const k = candidate(m)
              return [
                pick(m),
                link(m),
                <b className={outside(m) ? "bad" : ""}>
                  {fmt(m.value, 3)} {m.unit}
                </b>,
                delta(m.move, 4),
                fmt(m.slew, 3),
                fmt(k.raw, 3),
                <b className={!k.valid ? "bad" : k.limited ? "warn" : ""}>
                  {k.valid ? fmt(k.value, 3) : tr("无效", "Invalid")}
                </b>,
                m.pairs.join(", ") || "—",
              ]
            })}
          />
        </Panel>
      )}
      {!cv.length && !mv.length && (
        <Empty title={tr("没有匹配的变量", "No matching variables")}>
          <Button variant="outline" onClick={() => search("")}>
            {tr("清除筛选", "Clear filters")}
          </Button>
        </Empty>
      )}
    </div>
  )
}

export function Log({ list, go }: { list: Entry[]; go: (e: Entry) => void }) {
  const [filter, set] = useState("全部")
  const groups = [...new Set(["全部", "异常", "目标", "限幅", "标记", ...list.map((e) => e.kind), filter])]
  const rank = { bad: 0, warn: 1, normal: 2 }
  const theme = { bad: "error", warn: "warning", normal: "default" } as const
  const matches = (e: Entry, group: string) =>
    group === "全部" || (group === "异常" ? e.level !== "normal" : e.kind === group)
  const items = list
    .filter((e) => matches(e, filter))
    .sort((a, b) => rank[a.level] - rank[b.level] || b.seq - a.seq)
  const choices = groups.map((group) => {
    const entries = list.filter((e) => matches(e, group))
    const level =
      group === "全部"
        ? "normal"
        : entries.some((e) => e.level === "bad")
          ? "bad"
          : entries.some((e) => e.level === "warn")
            ? "warn"
            : "normal"
    return { group, count: entries.length, theme: theme[level] }
  })
  const [limit, more] = useState(80)
  return (
    <Panel>
      <div className="row between wrap">
        <h2>{tr("事件记录", "Event log")}</h2>
        <Choice
          label={tr("事件筛选", "Filter events")}
          options={choices.map((c) => eventLabel(c.group) + " " + c.count)}
          index={groups.indexOf(filter)}
          onChange={(i) => {
            set(groups[i])
            more(80)
          }}
          renderOption={(i) => (
            <>
              <AntTag theme={choices[i].theme}>{eventLabel(choices[i].group)}</AntTag>
              {choices[i].count}
            </>
          )}
        />
      </div>
      <div className="event-list">
        {items.slice(0, limit).map((e, i) => (
          <Button key={i} variant="ghost" className="event" onClick={() => go(e)}>
            <span>
              <AntTag theme={theme[e.level]}>{eventLabel(e.kind)}</AntTag>
            </span>
            <span>
              {e.text}
              <small>
                {tr(`第 ${e.seq} 拍`, `Step ${e.seq}`)}
                {e.id ? " · " + e.id : ""}
              </small>
            </span>
            <small title={clock(e.ts, true)}>{clock(e.ts)}</small>
            <ChevronRight />
          </Button>
        ))}
      </div>
      {items.length > limit && (
        <Button variant="outline" onClick={() => more(limit + 80)}>
          {tr("显示更多", "Show more")}
        </Button>
      )}
      {!items.length && (
        <Empty
          title={
            filter === "全部"
              ? tr("当前窗口暂无事件", "No events in this window")
              : tr("暂无匹配事件", "No matching events")
          }
        >
          {filter !== "全部" && (
            <Button variant="outline" onClick={() => set("全部")}>
              {tr("清除筛选", "Clear filters")}
            </Button>
          )}
        </Empty>
      )}
    </Panel>
  )
}

export function Health({
  frames,
  f,
  demo,
  replay,
  rejected,
}: {
  replay?: boolean
  frames: Frame[]
  f: Frame
  demo: boolean
  rejected: number
}) {
  const latency = frames.map((a) => a.latency_ms).sort((a, b) => a - b)
  const gaps = frames.at(-1)!.seq - frames[0].seq + 1 - frames.length
  return (
    <div className="stack">
      <Panel>
        <h2>{tr("运行信息", "Run details")}</h2>
        <dl className="details-list">
          {[
            [
              tr("数据来源", "Data source"),
              isHistorical(f.trace?.context.phase)
                ? tr("历史数据回放 · 仅观察", "Historical replay · Read-only")
                : replay
                  ? tr("本地导出记录 · 离线回放", "Local export · Offline replay")
                  : demo
                    ? f.trace
                      ? tr(
                          "Hflash 反应器仿真 · 随机初始化 M3 · 仿真回执",
                          "Hflash reactor simulation · Randomly initialized M3 · Simulated feedback",
                        )
                      : tr(
                          "Hflash 四水箱仿真 · AIO1 实权重 · 单线程 CPU 离线录制",
                          "Hflash four-tank simulation · Real AIO1 weights · Offline recording on a single CPU thread",
                        )
                    : f.trace
                      ? tr("本机推理进程 · Flight 日志", "Local inference · Flight log")
                      : tr("本机推理进程 · Unix 数据报", "Local inference · Unix datagrams"),
            ],
            [tr("实例", "Instance"), f.instance],
            [tr("运行 ID", "Run ID"), f.run],
            [tr("模型", "Model"), f.model],
            [tr("版本", "Version"), f.version || tr("未提供", "Not provided")],
            [
              tr("数据坐标", "Units"),
              f.units === "normalized"
                ? tr("无量纲 · 目标偏差 / 位置 [−1, 1]", "Normalized · Setpoint error / position [−1, 1]")
                : tr("工程值", "Engineering units"),
            ],
            [tr("决策步长", "Decision interval"), elapsed(f.dt)],
            [tr("预计发送周期", "Expected send interval"), elapsed(f.period)],
            [
              tr("缓存时段", "Buffered window"),
              clock(frames[0].ts, true) + tr(" 至 ", " to ") + clock(frames.at(-1)!.ts, true),
            ],
            [tr("缓存拍数", "Buffered steps"), frames.length],
            [tr("窗口内缺帧", "Missing steps"), gaps],
            [
              tr("服务启动后拒收", "Rejected since startup"),
              rejected + tr(" 包（全部实例）", " packets (all instances)"),
            ],
          ].map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </Panel>
      <Panel>
        <h2>{tr("主机推理调用耗时", "Host inference latency")}</h2>
        <div className="row wrap timing">
          <Spark frames={frames.slice(-120)} timing />
          {[0.5, 0.95, 1].map((p) => (
            <span key={p}>
              {p === 1 ? tr("最大", "Max") : "P" + 100 * p}{" "}
              <b>{fmt(latency[Math.ceil(latency.length * p) - 1], 1)}</b> ms
            </span>
          ))}
        </div>
      </Panel>
    </div>
  )
}
