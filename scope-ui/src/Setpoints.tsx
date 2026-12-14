import { tr, serverText } from "./i18n"
import { useId, useRef, useState } from "react"
import { ChevronDown, ChevronUp, Search } from "lucide-react"
import { AntTag, Button, Grid, Input, Modal } from "./ui"
import type { Connection, Profile } from "./Mqtt"
import type { useFeed } from "./useFeed"
import "./setpoints.css"

type Channel = Profile["cv"][number]
type Edit = {
  point: Channel
  site: string
  episode: string
  revision: string
  original: number
  local: boolean
  text: string
}
type Props = {
  feed: ReturnType<typeof useFeed>
  site: Profile
  link: Connection
  fail: (message: string) => void
}

const decimal = /^[+-]?(?:\d+(?:\.\d*)?|\.\d+)(?:[eE][+-]?\d+)?$/
const display = (value?: number | null) => (Number.isFinite(value) ? String(value) : "—")
const range = (p: Channel) => p.min + tr(" 至 ", " to ") + p.max + " " + p.unit

function validate({ text, point }: Edit) {
  const raw = text.trim()
  if (!raw) return tr("请输入 SP", "Enter a setpoint")
  const value = Number(raw)
  if (!decimal.test(raw) || !Number.isFinite(value)) return tr("请输入有效数值", "Enter a valid number")
  if (value === 0 && /[1-9]/.test(raw.split(/[eE]/)[0]))
    return tr("数值精度超限", "Value exceeds numeric precision")
  return value < point.min || value > point.max ? tr("超出量程 · ", "Out of range · ") + range(point) : ""
}

export function Setpoints({ feed, site, link, fail }: Props) {
  const [expanded, setExpanded] = useState(false)
  const [query, search] = useState("")
  const [localOnly, setLocalOnly] = useState(false)
  const [edit, setEdit] = useState<Edit>()
  const [saving, setSaving] = useState<"apply" | "restore">()
  const [error, setError] = useState("")
  const input = useRef<HTMLInputElement>(null)
  const inputId = useId()
  const state = feed.info?.launcher
  const tracks = site.cv.filter((point) => point.role === "track")
  if (!state || !tracks.length || state.job.mode === "acquire") return null
  const { job, revision } = state
  const readOnly = !!state.monitor || site.origin === "replay"
  const more = tracks.length > 3
  const hasLocal = (id: string) => Object.hasOwn(link.targets ?? {}, id)
  const sample = (id: string) => link.last.cv?.[id]
  const local = tracks.filter(({ id }) => hasLocal(id) || sample(id)?.local)
  const filtered = more && localOnly && !!local.length
  const all = more && (expanded || filtered)
  const visible = all
    ? (filtered ? local : tracks).filter((point) =>
        point.id.toLowerCase().includes(query.trim().toLowerCase()),
      )
    : tracks.slice(0, 3)
  const pending = link.targetPending
  const next =
    pending && hasLocal(pending)
      ? display(link.targets[pending]) + " " + (tracks.find((p) => p.id === pending)?.unit ?? "")
      : tr("恢复跟随", "Follow client SP")

  const pendingStatus = tr("下一拍待生效", "Pending next step")
  function lock() {
    if (readOnly) return tr("只读", "Read-only")
    if (job.phase !== "running" || !job.episode || !revision) return tr("服务未就绪", "Service not ready")
    if (feed.error || !link.online) return tr("连接中断", "Disconnected")
    if (link.pending) return tr("指令在途", "Command in flight")
    if (link.armed) return tr("下发中", "Commands enabled")
    if (pending) return pendingStatus
    if (link.block === "waiting") return tr("等待首拍", "Waiting for first sample")
    if (link.block === "stale") return tr("采样过期", "Stale sample")
    if (
      state?.operationError ||
      feed.info?.warning ||
      feed.info?.receiver?.blocked ||
      !feed.info?.receiver?.live ||
      !["", "shadow_on", "observe_only", "no_permit"].includes(link.block)
    )
      return tr("记录服务异常", "Recorder error")
    return ""
  }
  const blocked = lock()
  function invalidPoint(id: string) {
    const point = sample(id)
    return (
      !point?.known ||
      point.quality !== "good" ||
      !Number.isFinite(point.value) ||
      !Number.isFinite(point.target) ||
      !Number.isFinite(point.effective_target)
    )
  }

  function open(point: Channel) {
    const current = sample(point.id)
    if (!current || invalidPoint(point.id) || !job.episode || blocked || saving) return
    setError("")
    setEdit({
      point,
      site: site.id,
      episode: job.episode,
      revision,
      original: current.effective_target,
      local: hasLocal(point.id),
      text: String(current.effective_target),
    })
  }
  const issue = edit ? validate(edit) : ""
  const changed =
    edit && (edit.episode !== job.episode || edit.site !== site.id || edit.revision !== revision)
  const unavailable = changed
    ? tr("会话或运行状态已变化", "Session or runtime state changed")
    : blocked || (edit && invalidPoint(edit.point.id) ? tr("测量异常", "Invalid measurement") : "")
  const unchanged = edit?.local && Number(edit.text) === edit.original

  async function submit(restore: boolean) {
    if (!edit || saving || unavailable || (restore ? !edit.local : issue || unchanged)) return
    setSaving(restore ? "restore" : "apply")
    setError("")
    fail("")
    try {
      await feed.launch({
        action: "target",
        site: edit.site,
        episode: edit.episode,
        id: edit.point.id,
        value: restore ? null : Number(edit.text),
        revision: edit.revision,
      })
      setEdit(undefined)
    } catch (e) {
      const message = e instanceof Error ? e.message : tr("SP 调整未确认", "Setpoint change unconfirmed")
      setError(message)
      fail(message)
    } finally {
      setSaving(undefined)
    }
  }

  return (
    <section
      className="mqtt-setpoints sp-targets"
      aria-label={tr("设定值 SP", "Setpoints (SP)")}
      data-expanded={all}
    >
      <div className="row between wrap">
        <div className="row wrap">
          <h3>{tr("设定值 SP", "Setpoints (SP)")}</h3>
          {more && !!local.length && (
            <Button
              variant={filtered ? "secondary" : "outline"}
              aria-pressed={filtered}
              onClick={() => {
                setLocalOnly(!filtered)
                setExpanded(true)
                search("")
              }}
            >
              {tr("本地", "Local")} {local.length}
            </Button>
          )}
          {blocked && blocked !== pendingStatus && (
            <span role="status" className="mqtt-name">
              {blocked}
            </span>
          )}
          {pending && (
            <span role="status" className="mqtt-name">
              {pendingStatus} · {pending} → {next}
            </span>
          )}
        </div>
        {more && (
          <div className="row wrap">
            {all && (
              <Input
                type="search"
                icon={<Search size={16} />}
                aria-label={tr("搜索跟踪点", "Search tracking tags")}
                placeholder={tr("搜索点名", "Search tags")}
                wrapClassName="w-48 min-w-0"
                value={query}
                onChange={(event) => search(event.target.value)}
              />
            )}
            <Button
              variant="ghost"
              aria-expanded={all}
              icon={all ? <ChevronUp /> : <ChevronDown />}
              onClick={() => {
                setExpanded(!all)
                setLocalOnly(false)
                search("")
              }}
            >
              {all
                ? tr("收起", "Collapse")
                : tr("全部 " + tracks.length + " 个", "Show all (" + tracks.length + ")")}
            </Button>
          </div>
        )}
      </div>
      {visible.length ? (
        <Grid
          headers={[
            tr("点名", "Tag"),
            tr("实测 PV", "PV"),
            tr("接入端 SP", "Client SP"),
            tr("推理 SP", "Model SP"),
            tr("来源", "Source"),
            ...(readOnly ? [] : [tr("操作", "Action")]),
          ]}
          rows={visible.map((point) => {
            const { id } = point
            const current = sample(id)
            const invalid = invalidPoint(id)
            return [
              <span>
                {id} · {point.unit}
              </span>,
              <span className={invalid ? "warn" : ""}>
                {display(current?.value)}
                {current && invalid ? tr(" · 无效", " · Invalid") : ""}
              </span>,
              display(current?.target),
              <b>{display(current?.effective_target)}</b>,
              current?.local ? (
                <AntTag theme="default">{tr("本地", "Local")}</AntTag>
              ) : current ? (
                tr("跟随", "Client")
              ) : (
                "—"
              ),
              ...(readOnly
                ? []
                : [
                    <Button
                      variant="outline"
                      aria-label={tr("调整 " + id + " 的 SP", "Adjust setpoint for " + id)}
                      disabled={!!blocked || invalid || !!saving}
                      onClick={() => open(point)}
                    >
                      {tr("调整", "Adjust")}
                    </Button>,
                  ]),
            ]
          })}
        />
      ) : (
        <span role="status">{tr("没有匹配的跟踪点", "No matching tracking tags")}</span>
      )}
      {edit && !readOnly && (
        <Modal title={tr("调整设定值 SP", "Adjust setpoint")} close={() => !saving && setEdit(undefined)}>
          <form
            className="stack"
            onSubmit={(e) => {
              e.preventDefault()
              void submit(false)
            }}
          >
            <dl className="details-list">
              <div>
                <dt>{tr("点名", "Tag")}</dt>
                <dd>{edit.point.id}</dd>
              </div>
              <div>
                <dt>{tr("量程", "Range")}</dt>
                <dd>{range(edit.point)}</dd>
              </div>
              <div>
                <dt>{tr("原推理 SP", "Original model SP")}</dt>
                <dd>
                  {edit.original} {edit.point.unit}
                </dd>
              </div>
              <div>
                <dt>{tr("接入端 SP", "Client SP")}</dt>
                <dd>
                  {changed ? "—" : display(sample(edit.point.id)?.target)} {edit.point.unit}
                </dd>
              </div>
              <div>
                <dt>{tr("本地设定", "Local override")}</dt>
                <dd>{tr("仅本次会话", "This session only")}</dd>
              </div>
            </dl>
            <div className="field">
              <label htmlFor={inputId}>
                {tr("新设定值 SP（" + edit.point.unit + "）", "New setpoint (" + edit.point.unit + ")")}
              </label>
              <div className="row">
                <Input
                  ref={input}
                  id={inputId}
                  inputMode="decimal"
                  wrapClassName="flex-1 min-w-0"
                  autoComplete="off"
                  onFocus={(e) => e.currentTarget.select()}
                  disabled={!!saving || !!changed}
                  value={edit.text}
                  aria-invalid={!!issue}
                  aria-describedby={issue ? inputId + "-issue" : undefined}
                  onChange={(e) => {
                    setError("")
                    setEdit({ ...edit, text: e.target.value })
                  }}
                />
                {edit.point.min < 0 && (
                  <Button
                    type="button"
                    variant="outline"
                    aria-label={tr("切换正负号", "Toggle sign")}
                    disabled={!!saving || !!changed}
                    onClick={() => {
                      const raw = edit.text.trim()
                      setEdit({
                        ...edit,
                        text: raw.startsWith("-") ? raw.slice(1) : "-" + raw.replace(/^\+/, ""),
                      })
                      input.current?.focus()
                      input.current?.setSelectionRange(raw.length + 1, raw.length + 1)
                    }}
                  >
                    ±
                  </Button>
                )}
              </div>
              {issue && (
                <span className="bad" id={inputId + "-issue"} role="alert">
                  {issue}
                </span>
              )}
            </div>
            {!saving && (error || unavailable) && (
              <span className="bad" role="alert">
                {serverText(error) || unavailable}
              </span>
            )}
            <div className="row end wrap">
              <Button type="button" variant="outline" disabled={!!saving} onClick={() => setEdit(undefined)}>
                {tr("取消", "Cancel")}
              </Button>
              {edit.local && (
                <Button
                  type="button"
                  variant="outline"
                  disabled={!!saving || !!unavailable}
                  loading={saving === "restore"}
                  onClick={() => void submit(true)}
                >
                  {tr("恢复跟随", "Follow client SP")}
                </Button>
              )}
              <Button
                type="submit"
                variant="primary"
                loading={saving === "apply"}
                disabled={!!saving || !!unavailable || !!issue || !!unchanged}
              >
                {tr("应用到下一拍", "Apply on next step")}
              </Button>
            </div>
          </form>
        </Modal>
      )}
    </section>
  )
}
