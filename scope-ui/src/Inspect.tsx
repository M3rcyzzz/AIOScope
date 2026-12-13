import { useState } from "react"
import { ArrowRight, Bookmark, ChevronRight, Pin, PinOff, Search } from "lucide-react"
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
      description={id + " · 第 " + f.seq + " 拍 · " + clock(f.ts, true)}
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
        <>
          <Grid
            headers={["输入位置", "模型动作 × 单拍限速", "原始建议", "限幅建议", "下一拍输入", "与建议之差"]}
            rows={[
              [
                fmt(s.value, 4),
                delta(s.move, 4) + " × " + fmt(s.slew, 4),
                fmt(k.raw, 4),
                <b className={!k.valid ? "bad" : k.limited ? "warn" : ""}>
                  {k.valid ? fmt(k.value, 4) : "动作无效"}
                </b>,
                fmt(subsequent, 4),
                subsequent != null && k.value != null ? delta(subsequent - k.value, 4) : "—",
              ],
            ]}
          />
          <p>
            位置范围为 {fmt(s.lo, 4)} 至 {fmt(s.hi, 4)} {s.unit}
            。下一拍输入来自推理服务，无法据此确认现场是否执行。
          </p>
        </>
      ) : (
        "role" in s && (
          <Grid
            headers={["读数", "类型", "目标", "范围", "标度 / 容差", "数据年龄", "优先级"]}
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
      <p>
        配置配对　{paired.map((pid) => signal(f, pid)?.name || pid).join("、") || "未指定"}
        。配对只描述配置，不能说明因果关系。
      </p>
    </Modal>
  )
}
export function Variables({
  f,
  history,
  open,
  base,
  pins,
  pin,
}: {
  pin: (id: string) => void
  pins: string[]
  f: Frame
  history: Frame[]
  open: Detail
  base?: Frame
}) {
  const [q, search] = useState("")
  const filter = (s: Signal) => (s.name + " " + s.id).toLowerCase().includes(q.trim().toLowerCase())
  const cv = f.cv.filter(filter),
    mv = f.mv.filter(filter)
  const link = (s: Signal) => (
    <Button title={s.name} variant="link" onClick={() => open(s.id)} className="link">
      {s.name}
      <ChevronRight />
    </Button>
  )
  function change(s: Signal) {
    if (!base) return []
    const before = matching(base, s)
    return [
      before?.value != null && s.value != null && s.unit === before.unit
        ? delta(s.value - before.value, 3)
        : "—",
    ]
  }
  const pick = (s: Signal) => (
    <div className="row">
      <Tool label={(pins.includes(s.id) ? "取消置顶 " : "置顶 ") + s.id} onClick={() => pin(s.id)}>
        {pins.includes(s.id) ? <PinOff /> : <Pin />}
      </Tool>
      {s.id}
    </div>
  )
  const head = base ? ["较 #" + base.seq + " 变化"] : []
  return (
    <div className="stack">
      <div className="field">
        <label htmlFor="variable-query">查找变量</label>
        <Input
          id="variable-query"
          icon={<Search size={16} />}
          className="w-72"
          value={q}
          onChange={(e) => search(e.target.value)}
          placeholder="搜索位号或名称"
        />
      </div>
      {!!cv.length && (
        <Panel>
          <h2>观测输入</h2>
          <Grid
            headers={["位号", "名称", "类型", "读数", ...head, "目标", "上下限", "数据年龄", "最近 60 拍"]}
            rows={cv.map((c) => [
              pick(c),
              link(c),
              roles[c.role],
              <b className={outside(c) || c.value == null ? "bad" : ""}>
                {fmt(c.value, 3)} {c.unit}
              </b>,
              ...change(c),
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
          <h2>模型输出</h2>
          <Grid
            headers={[
              "位号",
              "名称",
              "当前位置",
              ...head,
              "归一化动作",
              "单拍限速",
              "原始建议",
              "限幅建议",
              "配置配对",
            ]}
            rows={mv.map((m) => {
              const k = candidate(m)
              return [
                pick(m),
                link(m),
                <b className={outside(m) ? "bad" : ""}>
                  {fmt(m.value, 3)} {m.unit}
                </b>,
                ...change(m),
                delta(m.move, 4),
                fmt(m.slew, 3),
                fmt(k.raw, 3),
                <b className={!k.valid ? "bad" : k.limited ? "warn" : ""}>
                  {k.valid ? fmt(k.value, 3) : "无效"}
                </b>,
                m.pairs.join(", ") || "—",
              ]
            })}
          />
        </Panel>
      )}
      {!cv.length && !mv.length && (
        <Empty title="没有匹配的变量" detail="换个名称或位号试试，或清除筛选查看全部变量。">
          <Button variant="outline" onClick={() => search("")}>
            清除筛选
          </Button>
        </Empty>
      )}
    </div>
  )
}

export function Comparison({
  f,
  base,
  setBase,
  detail,
}: {
  f: Frame
  base?: Frame
  setBase: (t?: Frame) => void
  detail: Detail
}) {
  const [choice, choose] = useState("")
  const probes = f.probes || []
  const key = (p: (typeof probes)[number]) => p.id + "/" + p.target
  const probe = probes.find((p) => key(p) === choice) || probes[0]
  const target = f.cv.find((c) => c.id === probe?.id)
  return (
    <div className="stack">
      <Panel style={{ order: base ? 0 : 1 }}>
        <div className="row between wrap">
          <h2>跨拍对比</h2>
          <div className="row">
            {base && (
              <Button variant="ghost" onClick={() => setBase()}>
                清除
              </Button>
            )}
            <Button variant="outline" icon={<Bookmark />} onClick={() => setBase(f)}>
              以 #{f.seq} 为基准
            </Button>
          </div>
        </div>
        {base ? (
          <>
            <p>
              基准 #{base.seq}　{clock(base.ts)}　→　当前 #{f.seq}　{clock(f.ts)}
            </p>
            <Grid
              headers={["变量", "位号", "基准读数", "当前读数", "变化", "基准限幅建议", "当前限幅建议"]}
              rows={[...f.cv, ...f.mv].map((s) => {
                const prev = matching(base, s)
                const k = prev?.unit === s.unit ? prev : undefined
                return [
                  <Button variant="link" className="link" onClick={() => detail(s.id)}>
                    {s.name}
                  </Button>,
                  s.id,
                  fmt(k?.value, 3),
                  fmt(s.value, 3) + " " + s.unit,
                  k?.value != null && s.value != null ? delta(s.value - k.value, 3) : "—",
                  k && "move" in k ? fmt(candidate(k).value, 3) : "—",
                  "move" in s ? fmt(candidate(s).value, 3) : "—",
                ]
              })}
            />
          </>
        ) : (
          <p>选一拍作为基准，再拖动下方时间轴，查看读数和建议的变化。</p>
        )}
      </Panel>
      <Panel>
        <h2>同拍试算</h2>
        {target ? (
          <>
            <p>保留第 {f.seq} 拍的输入与模型记忆，只改变一路目标。下面展示推理端提前计算的独立分支。</p>
            <div className="choices">
              {probes.map((p, j) => {
                const c = f.cv.find((x) => x.id === p.id)!
                return (
                  <Button
                    variant={probe === p ? "secondary" : "outline"}
                    key={j}
                    aria-pressed={probe === p}
                    onClick={() => choose(key(p))}
                  >
                    {c.name} {fmt(c.target)}
                    <ArrowRight />
                    {fmt(p.target)} {c.unit}
                  </Button>
                )
              })}
            </div>
            <Grid
              headers={["操纵量", "原动作", "试算动作", "原限幅建议", "试算限幅建议", "建议变化"]}
              rows={f.mv.map((m, j) => {
                const a = candidate(m).value,
                  b = candidate(m, probe.moves[j]).value
                return [
                  m.name,
                  delta(m.move, 4),
                  delta(probe.moves[j], 4),
                  fmt(a, 4),
                  fmt(b, 4),
                  a != null && b != null ? (
                    <div className="impact">
                      <span className="impact-track" aria-hidden>
                        <i
                          style={{
                            width: Math.min(50, (Math.abs(b - a) / Math.max(m.slew, 1e-12)) * 25) + "%",
                            left:
                              50 + Math.max(-50, (Math.min(0, b - a) / Math.max(m.slew, 1e-12)) * 25) + "%",
                          }}
                        />
                      </span>
                      <b>
                        {delta(b - a, 4)} {m.unit}
                      </b>
                    </div>
                  ) : (
                    "—"
                  ),
                ]
              })}
            />
            <p>这里只比较本拍建议，不能推断工艺后续响应。试算不会发送到在线模型。</p>
          </>
        ) : (
          <p>本拍没有隔离试算记录。推理服务可随观测包提供 probes，工作台不会发起额外推理。</p>
        )}
      </Panel>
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
        <h2>事件记录</h2>
        <Choice
          label="事件筛选"
          options={choices.map((c) => c.group + " " + c.count)}
          index={groups.indexOf(filter)}
          onChange={(i) => {
            set(groups[i])
            more(80)
          }}
          renderOption={(i) => (
            <>
              <AntTag theme={choices[i].theme}>{choices[i].group}</AntTag>
              {choices[i].count}
            </>
          )}
        />
      </div>
      <div className="event-list">
        {items.slice(0, limit).map((e, i) => (
          <Button key={i} variant="ghost" className="event" onClick={() => go(e)}>
            <span>
              <AntTag theme={theme[e.level]}>{e.kind}</AntTag>
            </span>
            <span>
              {e.text}
              <small>
                第 {e.seq} 拍{e.id ? " · " + e.id : ""}
              </small>
            </span>
            <small title={clock(e.ts, true)}>{clock(e.ts)}</small>
            <ChevronRight />
          </Button>
        ))}
      </div>
      {items.length > limit && (
        <Button variant="outline" onClick={() => more(limit + 80)}>
          显示更多
        </Button>
      )}
      {!items.length && (
        <Empty
          title="暂无匹配事件"
          detail={
            filter === "全部"
              ? "当前窗口没有记录到事件。可以切换实例或查看其他时段。"
              : "当前窗口没有这类记录。"
          }
        >
          {filter !== "全部" && (
            <Button variant="outline" onClick={() => set("全部")}>
              清除筛选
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
        <h2>运行信息</h2>
        <dl className="details-list">
          {[
            [
              "数据来源",
              isHistorical(f.trace?.context.phase) ? "历史数据回放 · 仅观察" : replay
                ? "本地导出记录 · 离线回放"
                : demo
                  ? f.trace
                    ? "Hflash 反应器仿真 · 随机初始化 M3 · 仿真回执"
                    : "Hflash 四水箱仿真 · AIO1 实权重 · 单线程 CPU 离线录制"
                  : f.trace
                    ? "本机推理进程 · Flight 日志"
                    : "本机推理进程 · Unix 数据报",
            ],
            ["实例", f.instance],
            ["运行 ID", f.run],
            ["模型", f.model],
            ["版本", f.version || "未提供"],
            [
              "数据坐标",
              f.units === "normalized"
                ? "无量纲 · 输入为相对目标的偏差，输出位置映射至 [−1, 1]"
                : "工程值 · 单位由推理服务提供",
            ],
            ["决策步长", elapsed(f.dt)],
            ["预计发送周期", elapsed(f.period)],
            ["缓存时段", clock(frames[0].ts, true) + " 至 " + clock(frames.at(-1)!.ts, true)],
            ["缓存拍数", frames.length],
            ["窗口内缺帧", gaps],
            ["服务启动后拒收", rejected + " 包（全部实例）"],
          ].map(([k, v]) => (
            <div key={k}>
              <dt>{k}</dt>
              <dd>{v}</dd>
            </div>
          ))}
        </dl>
      </Panel>
      <Panel>
        <h2>推理调用耗时</h2>
        <div className="row wrap timing">
          <Spark frames={frames.slice(-120)} timing />
          {[0.5, 0.95, 1].map((p) => (
            <span key={p}>
              {p === 1 ? "最大" : "P" + 100 * p} <b>{fmt(latency[Math.ceil(latency.length * p) - 1], 1)}</b>{" "}
              ms
            </span>
          ))}
        </div>
        <p>统计保留窗口内推理服务上报的主机调用耗时，未包含采集、发送与界面刷新。</p>
      </Panel>
    </div>
  )
}
