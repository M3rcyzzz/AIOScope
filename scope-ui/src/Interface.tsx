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
import "./interface.css"

const steps = ["连接方式", "点表与配对", "核对并启动"]

function Wizard({
  feed,
  create,
  cancel,
  done,
  back,
}: {
  feed: Feed
  create: boolean
  cancel: () => void
  done: (result: Reply) => void
  back: () => void
}) {
  const s = feed.info!.launcher!
  const [draft, update] = useState(() => initial(create ? undefined : s.site))
  const [catalog, setCatalog] = useState(() => new Map<string, string>())
  const [step, go] = useState(0)
  const [error, fail] = useState("")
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
  function message(msg: string) {
    fail(msg)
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
      message(err)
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
      message("导入失败。请使用可信的 .pt、.pth 或 .ckpt 文件，确认文件名未重复。")
    } finally {
      wait(false)
    }
  }
  return (
    <>
      <header className="row between wrap">
        <div className="identity">
          <div className="row wrap">
            <h1>模型接口</h1>
            <AntTag theme="default">{create ? "新建" : "编辑"}</AntTag>
          </div>
        </div>
        {s.site && (
          <Button icon={<X />} variant="outline" disabled={pending} onClick={cancel}>
            取消编辑
          </Button>
        )}
      </header>
      <nav aria-label="接口配置步骤" className="setup-steps">
        {steps.map((label, i) => (
          <Button
            key={label}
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
            {s.site?.site} / {s.site?.unit} 运行中，停止后可保存
          </p>
          <Button variant="outline" onClick={back}>
            前往现场运行
          </Button>
        </div>
      )}
      {moved && (
        <div className="row between wrap notice">
          <p>当前接口已更换，草稿已过期。</p>
          <Button variant="outline" onClick={cancel}>
            读取当前接口
          </Button>
        </div>
      )}
      <fieldset className="stack" disabled={pending}>
        {step === 0 ? (
          <ConnectionForm feed={feed} d={draft} patch={patch} checked={checked} />
        ) : step === 1 ? (
          <PointTable
            table={draft}
            change={patch}
            checked={checked}
            catalog={catalog}
            setCatalog={setCatalog}
            period={draft.period}
          />
        ) : (
          test && (
            <>
              <Panel>
                <div className="row between wrap">
                  <h2>启动方式</h2>
                  {s.importLimit > 0 && (
                    <>
                      <input
                        hidden
                        type="file"
                        accept=".pt,.pth,.ckpt"
                        ref={picker}
                        aria-label="导入推理权重"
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
                        导入可信权重
                      </Button>
                    </>
                  )}
                </div>
                <div className="form-grid">
                  <label className="form-field">
                    <span>保存后</span>
                    <Choice
                      label="保存后"
                      options={["加载模型并启动推理", "仅启动数采", "仅保存配置"]}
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
                        <span>模型权重</span>
                        <Choice
                          label="选择推理权重"
                          options={s.models.map(
                            (m) => m.name + (m.source === "import" ? " · 已导入" : " · 本机"),
                          )}
                          index={s.models.findIndex((m) => m.id === model)}
                          onChange={(i) => select(s.models[i].id)}
                        />
                      </label>
                      <label className="form-field">
                        <span>分支</span>
                        <Choice
                          label="权重分支"
                          options={["主权重 · policy", "EMA · policy_ema"]}
                          index={weights}
                          onChange={changeWeights}
                        />
                      </label>
                      <label className="form-field">
                        <span>设备</span>
                        <Choice
                          label="推理设备"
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
                      ? "缺少模型依赖，请安装 " + s.missing.join("、")
                      : "请选择或导入模型权重，也可以先启动数采。"}
                  </p>
                )}
                {draft.model && <p>限定模型指纹 {draft.model}</p>}
              </Panel>
              <Panel>
                <div className="row between wrap">
                  <h2>
                    {draft.site} / {draft.unit}
                  </h2>
                  <div className="row wrap">
                    <AntTag theme={draft.observe ? "default" : "warning"}>
                      {draft.observe ? "只读接入" : "允许下发"}
                    </AntTag>
                    <AntTag theme="default">
                      {mode === 1
                        ? "仅采集"
                        : draft.replay
                          ? "历史回放 · 影子模式锁定"
                          : draft.observe
                            ? "影子模式锁定"
                            : "默认开启影子模式"}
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
                  <span>周期 {draft.period} ms</span>
                  <i />
                  <span>
                    {draft.keep ? "沿用凭据" : draft.kind === "external" ? "新 Broker 账号" : "签发新凭据"}
                  </span>
                  <i />
                  <span>输入时效 {draft.age} ms</span>
                  <i />
                  <span>指令有效期 {draft.ttl} ms</span>
                  <i />
                  <span>回执时限 {draft.timeout} ms</span>
                </div>
                <PairingNote t={draft} />
                <details>
                  <summary>核对点表与主配对</summary>
                  <div className="stack">
                    {draft.cv.map((r, i) => (
                      <p key={i}>
                        <b>
                          CV {i + 1} · {r.id}
                        </b>
                        　
                        {r.role === "track"
                          ? "跟踪目标 ±" + r.precision + " " + r.unit + "，量程 " + r.min + " 至 " + r.max
                          : (r.role === "zone" ? "区间 " : "扰动参考 ") +
                            r.min +
                            " 至 " +
                            r.max +
                            " " +
                            r.unit +
                            "，上报中点 " +
                            String((+r.min + +r.max) / 2)}
                        　·　
                        {draft.mv
                          .filter((_, j) => draft.pairs[i][j])
                          .map((m) => m.id)
                          .join("、") || "未指定配对"}
                        {r.scale && " · 已手动覆盖标度"}
                      </p>
                    ))}
                    {draft.mv.map((r, i) => (
                      <p key={i}>
                        <b>
                          MV {i + 1} · {r.id}
                        </b>
                        　{r.min} 至 {r.max} {r.unit}，每拍最多变化 {r.slew} {r.unit}
                      </p>
                    ))}
                  </div>
                </details>
                <Directory profile={test.site} capture={mode === 1} />
                {!draft.keep && draft.kind !== "external" && (
                  <p role="status" className="warn">
                    新凭据仅显示一次。{s.site && "旧地址或凭据可能失效。"}
                  </p>
                )}
                {requiresConfirm && (
                  <label className="row confirm-input">
                    <input type="checkbox" checked={confirm} onChange={(e) => setConfirm(e.target.checked)} />
                    <span>
                      {s.site ? "确认用此配置替换当前接口。" : ""}
                      {!draft.observe ? "已核对点位、限幅和控制权限。" : ""}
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
          {error}
        </p>
      )}
      {step === 2 && changed && !live && !moved && (
        <p role="status" className="warn">
          服务状态已更新，请重新校验。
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
              上一步
            </Button>
          )}
        </span>
        <div className="row wrap">
          {step < 2 || (changed && !live) ? (
            <Button loading={pending} disabled={pending || moved} icon={<ArrowRight />} onClick={verify}>
              {step === 0 ? "下一步，填写点表" : step === 1 ? "校验并预览" : "重新校验"}
            </Button>
          ) : (
            <Button
              loading={pending}
              disabled={!enabled || live || pending || changed || moved || (requiresConfirm && !confirm)}
              icon={mode === 2 ? <Save /> : mode === 1 ? <Database /> : <Play />}
              onClick={apply}
            >
              {mode === 2 ? "保存配置" : mode === 1 ? "保存并启动数采" : "保存并启动推理"}
            </Button>
          )}
        </div>
      </div>
    </>
  )
}

export function Interface({ feed, back }: { feed: Feed; back: () => void }) {
  const s = feed.info!.launcher!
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
      {editing ? (
        <Wizard
          feed={feed}
          create={editing === "create"}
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
        <Empty title="配置由推理机管理" detail={s.siteError || "工作台未启用接口配置权限。"} />
      )}
      {result?.launchError && !secret && (
        <p role="alert" className="bad">
          {result.launchError}
        </p>
      )}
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
