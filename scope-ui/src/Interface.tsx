import { serverText, tr } from "./i18n"
import { useEffect, useRef, useState } from "react"
import { ArrowLeft, ArrowRight, Check, Database, FileUp, Play, Save, X } from "lucide-react"
import { AntTag, Button, Choice, Empty, Panel } from "./ui"
import { Handoff, Credential, Directory, type Feed } from "./Handoff"
import { PairingNote } from "./PairMatrix"
import { locateField, PointTable } from "./PointTable"
import { ConnectionForm } from "./ConnectionForm"
import {
  checkLink,
  tableIssues,
  initial,
  matches,
  baseAddress,
  type Draft,
  payload,
  type Reply,
} from "./interfaceModel"
import { VfDraft } from "./VfDraft"
import "./interface.css"

function Wizard({
  feed,
  create,
  visible,
  cancel,
  done,
  back,
}: {
  feed: Feed
  visible: boolean
  create: boolean
  cancel: () => void
  done: (result: Reply) => void
  back: () => void
}) {
  const s = feed.info!.launcher!
  const steps = [
    tr("连接方式", "Connection"),
    tr("点表与配对", "Tags and pairs"),
    tr("核对并启动", "Review and start"),
  ]
  const [draft, update] = useState(() => initial(create ? undefined : s.site, s.scaleOverrides))
  const [catalog, setCatalog] = useState(() => new Map<string, string>())
  const [step, go] = useState(0)
  const [error, fail] = useState<string | (() => string)>("")
  const [test, plan] = useState<Reply>()
  const [checked, check] = useState(false)
  const [pending, wait] = useState(false)
  const [model, select] = useState(s.job.model?.id ?? s.models[0]?.id ?? "")
  const [weights, changeWeights] = useState(s.job.weights === "policy_ema" ? 1 : 0)
  const [device, changeDevice] = useState(s.job.device === "cuda" ? 1 : 0)
  const [mode, choose] = useState(s.models.length && !s.missing.length ? 0 : 1)
  const [confirm, setConfirm] = useState(false)
  const [revision, record] = useState("")
  const [old, setOld] = useState(s.site?.id)
  const picker = useRef<HTMLInputElement>(null)
  const failure = useRef<HTMLParagraphElement>(null)
  const live = ["loading", "starting", "ready", "running", "stopping"].includes(s.job.phase)
  const moved = s.site?.id !== old
  const changed = revision !== s.revision
  const noModels = !s.models.length || !!s.missing.length
  const current = s.models.find((x) => x.id === model)
  const enabled = mode !== 0 || (!noModels && !!current)
  const requiresConfirm = !!s.site || !draft.observe
  function patch(value: Partial<Draft>) {
    if (value.site !== undefined && value.cv) setCatalog(new Map())
    update((d) => {
      const next = { ...d, ...value }
      if (!matches(next, s.site)) next.keep = false
      return next
    })
    fail("")
    plan(undefined)
    setConfirm(false)
  }
  function switchTo(i: number) {
    go(i)
    fail("")
    check(false)
    setConfirm(false)
    window.scrollTo({ top: 0 })
  }
  function message(msg: string | (() => string)) {
    fail(() => msg)
    window.requestAnimationFrame(() =>
      failure.current?.scrollIntoView({ behavior: "smooth", block: "nearest" }),
    )
  }
  async function verify() {
    const first = step === 0 ? undefined : tableIssues(draft, catalog)[0]
    const err = step === 0 ? checkLink(draft) : first?.message
    check(true)
    if (err) {
      if (first?.field && locateField(first.field)) {
        fail("")
        return
      }
      message(() => (step === 0 ? checkLink(draft) : (tableIssues(draft, catalog)[0]?.message ?? err)))
      return
    }
    if (step === 0) {
      switchTo(1)
      return
    }
    wait(true)
    fail("")
    try {
      const r = await feed.configure({ profile: payload(draft), keep: draft.keep }, s.revision, true)
      plan(r)
      record(s.revision)
      setOld(s.site?.id)
      switchTo(2)
    } catch (e) {
      message((e as Error).message)
    } finally {
      wait(false)
    }
  }
  async function apply() {
    if (!test || !enabled || live || changed || moved) return
    wait(true)
    fail("")
    try {
      const start =
        mode === 2
          ? null
          : mode === 1
            ? { mode: "acquire" }
            : {
                mode: "infer",
                model,
                device: device ? "cuda" : "cpu",
                weights: weights ? "policy_ema" : "policy",
              }
      const r = await feed.configure({ profile: payload(draft), keep: draft.keep, start }, revision, false)
      done(r)
    } catch (e) {
      message((e as Error).message)
    } finally {
      wait(false)
    }
  }
  async function upload(f: File) {
    wait(true)
    fail("")
    try {
      const r = await feed.launch(f)
      if (r.id) {
        select(r.id)
        choose(0)
      }
    } catch {
      message(() =>
        tr(
          "导入失败。请使用可信的 .pt、.pth 或 .ckpt 文件，确认文件名未重复。",
          "Import failed. Use a trusted .pt, .pth or .ckpt file with a unique name.",
        ),
      )
    } finally {
      wait(false)
    }
  }
  return (
    <>
      <header className="row between wrap">
        <div className="identity">
          <div className="row wrap">
            <h1>{tr("模型接口", "Model interface")}</h1>
            <AntTag theme="default">{create ? tr("新建", "New") : tr("编辑", "Edit")}</AntTag>
          </div>
        </div>
        {s.site && (
          <Button icon={<X />} variant="outline" disabled={pending} onClick={cancel}>
            {tr("取消编辑", "Cancel editing")}
          </Button>
        )}
      </header>
      <nav aria-label={tr("接口配置步骤", "Interface setup steps")} className="setup-steps">
        {steps.map((label, i) => (
          <Button
            key={i}
            variant="ghost"
            disabled={i > step || pending}
            aria-current={i === step ? "step" : undefined}
            onClick={() => switchTo(i)}
          >
            <span>{i < step ? <Check /> : i + 1}</span>
            {label}
          </Button>
        ))}
      </nav>
      {live && (
        <div className="row between wrap notice">
          <p>
            {tr(
              `${s.site?.site} / ${s.site?.unit} 运行中，停止后可保存`,
              `${s.site?.site} / ${s.site?.unit} is running. Stop it before saving.`,
            )}
          </p>
          <Button variant="outline" onClick={back}>
            {tr("前往现场运行", "Go to Operations")}
          </Button>
        </div>
      )}
      {moved && (
        <div className="row between wrap notice">
          <p>{tr("当前接口已更换，草稿已过期。", "The interface changed. This draft is out of date.")}</p>
          <Button variant="outline" onClick={cancel}>
            {tr("读取当前接口", "Load current interface")}
          </Button>
        </div>
      )}
      <fieldset className="stack" disabled={pending}>
        {step === 0 ? (
          <ConnectionForm feed={feed} d={draft} patch={patch} checked={checked} />
        ) : step === 1 ? (
          visible && (
            <PointTable
              table={draft}
              change={patch}
              checked={checked}
              catalog={catalog}
              setCatalog={setCatalog}
              period={draft.period}
            />
          )
        ) : (
          test && (
            <>
              <Panel>
                <div className="row between wrap">
                  <h2>{tr("启动方式", "Startup")}</h2>
                  {s.importLimit > 0 && (
                    <>
                      <input
                        hidden
                        type="file"
                        accept=".pt,.pth,.ckpt"
                        ref={picker}
                        aria-label={tr("导入推理权重", "Import inference weights")}
                        onChange={(e) => {
                          const f = e.target.files?.[0]
                          e.target.value = ""
                          if (f) void upload(f)
                        }}
                      />
                      <Button
                        variant="outline"
                        icon={<FileUp />}
                        disabled={pending || live}
                        onClick={() => picker.current?.click()}
                      >
                        {tr("导入可信权重", "Import trusted weights")}
                      </Button>
                    </>
                  )}
                </div>
                <div className="form-grid">
                  <label className="form-field">
                    <span>{tr("保存后", "After saving")}</span>
                    <Choice
                      label={tr("保存后", "After saving")}
                      options={[
                        tr("加载模型并启动推理", "Load model and start inference"),
                        tr("仅启动数采", "Start data collection only"),
                        tr("仅保存配置", "Save only"),
                      ]}
                      index={mode}
                      onChange={(i) => {
                        choose(i)
                        setConfirm(false)
                      }}
                    />
                  </label>
                  {mode === 0 && (
                    <>
                      <label className="form-field model-choice">
                        <span>{tr("模型权重", "Model weights")}</span>
                        <Choice
                          label={tr("选择推理权重", "Choose model weights")}
                          options={s.models.map(
                            (m) =>
                              m.name +
                              (m.source === "import"
                                ? tr(" · 已导入", " · Imported")
                                : tr(" · 本机", " · Local")),
                          )}
                          index={s.models.findIndex((m) => m.id === model)}
                          onChange={(i) => select(s.models[i].id)}
                        />
                      </label>
                      <label className="form-field">
                        <span>{tr("分支", "Branch")}</span>
                        <Choice
                          label={tr("权重分支", "Weight branch")}
                          options={[tr("主权重 · policy", "Main · policy"), "EMA · policy_ema"]}
                          index={weights}
                          onChange={changeWeights}
                        />
                      </label>
                      <label className="form-field">
                        <span>{tr("设备", "Device")}</span>
                        <Choice
                          label={tr("推理设备", "Inference device")}
                          options={["CPU", "CUDA"]}
                          index={device}
                          onChange={changeDevice}
                        />
                      </label>
                    </>
                  )}
                </div>
                {!enabled && (
                  <p role="alert" className="bad">
                    {s.missing.length
                      ? tr(
                          `缺少模型依赖，请安装 ${s.missing.join("、")}`,
                          `Install the missing model dependencies (${s.missing.join(", ")}).`,
                        )
                      : tr(
                          "请选择或导入模型权重，也可以先启动数采。",
                          "Select or import weights, or start data collection first.",
                        )}
                  </p>
                )}
                {draft.model && (
                  <p>
                    {tr("限定模型指纹", "Required model fingerprint")} {draft.model}
                  </p>
                )}
              </Panel>
              <Panel>
                <div className="row between wrap">
                  <h2>
                    {draft.site} / {draft.unit}
                  </h2>
                  <div className="row wrap">
                    <AntTag theme={draft.observe ? "default" : "warning"}>
                      {draft.observe ? tr("只读接入", "Read-only") : tr("允许下发", "Allow commands")}
                    </AntTag>
                    <AntTag theme="default">
                      {mode === 1
                        ? tr("仅采集", "Data collection only")
                        : draft.replay
                          ? tr("历史回放 · 影子模式锁定", "Replay · Shadow mode locked")
                          : draft.observe
                            ? tr("影子模式锁定", "Shadow mode locked")
                            : tr("默认开启影子模式", "Shadow mode on by default")}
                    </AntTag>
                  </div>
                </div>
                <div className="row context wrap">
                  <span>{baseAddress(draft)}</span>
                  <i />
                  <span>
                    {draft.cv.length} CV · {draft.mv.length} MV
                  </span>
                  <i />
                  <span>
                    {tr("周期", "Interval")} {draft.period} ms
                  </span>
                  <i />
                  <span>
                    {draft.keep
                      ? tr("沿用凭据", "Keep credentials")
                      : draft.kind === "external"
                        ? tr("新 Broker 账号", "New broker account")
                        : tr("签发新凭据", "Issue new credentials")}
                  </span>
                  <i />
                  <span>
                    {tr("输入时效", "Max input age")} {draft.age} ms
                  </span>
                  <i />
                  <span>
                    {tr("指令有效期", "Command lifetime")} {draft.ttl} ms
                  </span>
                  <i />
                  <span>
                    {tr("回执时限", "ACK timeout")} {draft.timeout} ms
                  </span>
                </div>
                <PairingNote t={draft} />
                <details>
                  <summary>{tr("核对点表与主配对", "Review tags and primary pairs")}</summary>
                  <div className="stack">
                    {draft.cv.map((r, i) => (
                      <p key={i}>
                        <b>
                          CV {i + 1} · {r.id}
                        </b>{" "}
                        {r.role === "track"
                          ? tr(
                              `跟踪目标 ±${r.precision} ${r.unit}，量程 ${r.min} 至 ${r.max}`,
                              `Tracking · Target accuracy ±${r.precision} ${r.unit} · Range ${r.min} to ${r.max}`,
                            )
                          : tr(
                              `${r.role === "zone" ? "区间" : "扰动参考"} ${r.min} 至 ${r.max} ${r.unit}，上报中点 ${(+r.min + +r.max) / 2}`,
                              `${r.role === "zone" ? "Range" : "Disturbance range"} ${r.min} to ${r.max} ${r.unit} · Report midpoint ${(+r.min + +r.max) / 2}`,
                            )}
                        {" · "}
                        {draft.mv
                          .filter((_, j) => draft.pairs[i][j])
                          .map((m) => m.id)
                          .join(tr("、", ", ")) || tr("未指定配对", "Unpaired")}
                        {r.scale && tr(" · 手动标度 ", " · Manual scale ") + test.site.cv[i].scale}
                        {r.tol && tr(" · 容差 ", " · Tolerance ") + test.site.cv[i].tol}
                        {r.priority &&
                          +r.priority !== (r.role === "track" ? 1 : 0) &&
                          tr(" · 优先级 ", " · Priority ") + test.site.cv[i].priority}
                      </p>
                    ))}
                    {draft.mv.map((r, i) => (
                      <p key={i}>
                        <b>
                          MV {i + 1} · {r.id}
                        </b>{" "}
                        {tr(
                          `${r.min} 至 ${r.max} ${r.unit}，每拍最多变化 ${r.slew} ${r.unit}`,
                          `${r.min} to ${r.max} ${r.unit} · Max change ${r.slew} ${r.unit} per step`,
                        )}
                        {" · "}
                        {
                          [
                            tr("反向", "Negative"),
                            tr("方向未知", "Direction unknown"),
                            tr("正向", "Positive"),
                          ][test.site.gain_sign[i] + 1]
                        }
                      </p>
                    ))}
                  </div>
                </details>
                <Directory profile={test.site} capture={mode === 1} />
                {!draft.keep && draft.kind !== "external" && (
                  <p role="status" className="warn">
                    {tr("新凭据仅显示一次。", "New credentials appear only once.")}
                    {s.site &&
                      tr("旧地址或凭据可能失效。", " The previous address or credentials may stop working.")}
                  </p>
                )}
                {requiresConfirm && (
                  <label className="row confirm-input">
                    <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />
                    <span>
                      {s.site
                        ? tr(
                            "确认用此配置替换当前接口。",
                            "Replace the current interface with this configuration. ",
                          )
                        : ""}
                      {!draft.observe
                        ? tr(
                            "已核对点位、限幅和控制权限。",
                            "I have checked the tags, limits and control permissions.",
                          )
                        : ""}
                    </span>
                  </label>
                )}
              </Panel>
            </>
          )
        )}
      </fieldset>
      {error && (
        <p role="alert" className="bad" ref={failure}>
          {typeof error === "function" ? error() : serverText(error)}
        </p>
      )}
      {step === 2 && changed && !live && !moved && (
        <p role="status" className="warn">
          {tr("服务状态已更新，请重新校验。", "The service state changed. Validate again.")}
        </p>
      )}
      <div className="row between wrap setup-footer">
        <span>
          {step > 0 && (
            <Button
              variant="outline"
              disabled={pending}
              icon={<ArrowLeft />}
              onClick={() => switchTo(step - 1)}
            >
              {tr("上一步", "Back")}
            </Button>
          )}
        </span>
        <div className="row wrap">
          {step < 2 || (changed && !live) ? (
            <Button loading={pending} disabled={pending || moved} icon={<ArrowRight />} onClick={verify}>
              {step === 0
                ? tr("下一步，填写点表", "Next, configure tags")
                : step === 1
                  ? tr("校验并预览", "Validate and preview")
                  : tr("重新校验", "Validate again")}
            </Button>
          ) : (
            <Button
              loading={pending}
              disabled={!enabled || live || pending || changed || moved || (requiresConfirm && !confirm)}
              icon={mode === 2 ? <Save /> : mode === 1 ? <Database /> : <Play />}
              onClick={apply}
            >
              {mode === 2
                ? tr("保存配置", "Save settings")
                : mode === 1
                  ? tr("保存并启动数采", "Save and start collection")
                  : tr("保存并启动推理", "Save and start inference")}
            </Button>
          )}
        </div>
      </div>
    </>
  )
}

export function Interface({ feed, back }: { feed: Feed; back: () => void }) {
  const s = feed.info!.launcher!
  const [vf, chooseVf] = useState(s.siteEditable && !s.site)
  const [editing, edit] = useState<"create" | "edit" | undefined>(
    !s.site && s.siteEditable ? "create" : undefined,
  )
  const [result, done] = useState<Reply>()
  const [secret, show] = useState(false)
  const previous = useRef<string | undefined>(undefined)
  const profile = result && previous.current === s.site?.id ? result.site : s.site
  useEffect(() => {
    if (!result || secret || previous.current === s.site?.id) return
    if (result.site.id !== s.site?.id || !result.launchError) done(undefined)
  }, [result, s.site?.id, secret])
  return (
    <div className="workspace stack launcher interface">
      {s.siteEditable && (
        <div className="row between wrap">
          <div className="seg" role="group" aria-label={tr("接入方式", "Connection type")}>
            <Button aria-pressed={vf} variant="ghost" onClick={() => chooseVf(true)}>
              {tr("中控 DCS · VFSDK", "SUPCON DCS · VFSDK")}
            </Button>
            <Button aria-pressed={!vf} variant="ghost" onClick={() => chooseVf(false)}>
              HTTP / MQTT
            </Button>
          </div>
          {vf && (
            <AntTag theme="default">{tr("离线草稿 · SDK 未接入", "Offline draft · SDK unavailable")}</AntTag>
          )}
        </div>
      )}
      {s.siteEditable && <VfDraft feed={feed} visible={vf} />}
      <div hidden={s.siteEditable && vf}>
        <div className="stack">
          {editing ? (
            <Wizard
              feed={feed}
              create={editing === "create"}
              visible={!vf}
              cancel={() => {
                edit(undefined)
                done(undefined)
                window.scrollTo(0, 0)
              }}
              done={(r) => {
                edit(undefined)
                previous.current = s.site?.id
                done(r)
                show(!!r.credential)
                window.scrollTo(0, 0)
              }}
              back={back}
            />
          ) : profile ? (
            <Handoff
              key={profile.id}
              feed={feed}
              p={profile}
              edit={
                s.siteEditable
                  ? (create) => {
                      done(undefined)
                      edit(create ? "create" : "edit")
                      window.scrollTo(0, 0)
                    }
                  : undefined
              }
              back={back}
            />
          ) : (
            <Empty
              title={tr("配置由推理机管理", "Managed by the inference host")}
              detail={
                serverText(s.siteError || "") ||
                tr("工作台未启用接口配置权限。", "Interface editing is disabled on this workbench.")
              }
            />
          )}
          {result?.launchError && !secret && (
            <p role="alert" className="bad">
              {serverText(result.launchError)}
            </p>
          )}
        </div>
      </div>
      {result?.credential && secret && (
        <Credential
          result={result}
          close={() => {
            show(false)
            done({ ...result, credential: undefined })
          }}
        />
      )}
    </div>
  )
}
