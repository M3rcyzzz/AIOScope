import { tr, serverText, locale } from "./i18n"
import { useEffect, useMemo, useState } from "react"
import {
  ArrowLeft,
  ArrowRight,
  Check,
  Copy,
  Download,
  Eye,
  EyeOff,
  FileKey2,
  KeyRound,
  Play,
  Plus,
  Settings2,
} from "lucide-react"
import { AntTag, Button, Choice, Grid, Input, Modal, Panel, Tool } from "./ui"
import { downloadBlob } from "./data"
import { channelNames, Topic, type Profile, reasons, outputStatus } from "./Mqtt"
import type { useFeed } from "./useFeed"
import { baseAddress, initial, pointJSON, type Reply, type Setup } from "./interfaceModel"
import { saveTable } from "./PointTable"
import { CopyButton } from "./CopyButton"

export type Feed = ReturnType<typeof useFeed>
export function jsonFile(name: string, content: unknown) {
  downloadBlob(new Blob([JSON.stringify(content, null, 2) + "\n"], { type: "application/json" }), name)
}
export function Credential({ result, close }: { result: Reply; close: () => void }) {
  const [visible, show] = useState(false)
  const [warning, setWarning] = useState(false)
  const [copy, setCopy] = useState<"done" | "manual">()
  const { site, credential } = result
  const secret = credential?.token ?? credential?.password ?? ""
  const address = baseAddress(initial(site))
  return (
    <Modal wide title={tr("保存接入凭据", "Save client credentials")} close={() => setWarning(true)}>
      <div className="stack interface">
        <div className="row wrap">
          <KeyRound />
          <b>
            {site.site} / {site.unit}
          </b>
          <span>{address}</span>
          <AntTag theme="warning">{tr("凭据仅显示一次", "Credentials shown only once")}</AntTag>
        </div>
        {result.launchError && (
          <p role="alert" className="bad">
            {serverText(result.launchError)}
          </p>
        )}
        {credential?.username ? (
          <p>
            {tr("MQTT 用户名", "MQTT username")} <b>{credential.username}</b>{" "}
            {tr("· 一个执行端连接", "· One controller connection")}
          </p>
        ) : (
          <p>{tr("Authorization: Bearer <令牌>", "Authorization: Bearer <token>")}</p>
        )}
        <div className="row">
          <Input
            aria-label={tr("接入凭据", "Client credentials")}
            type={visible ? "text" : "password"}
            value={secret}
            readOnly
            autoComplete="off"
            onFocus={(e) => e.target.select()}
          />
          <Tool
            label={visible ? tr("隐藏凭据", "Hide credentials") : tr("显示凭据", "Show credentials")}
            onClick={() => show(!visible)}
          >
            {visible ? <EyeOff /> : <Eye />}
          </Tool>
          <Button
            variant="outline"
            icon={copy === "done" ? <Check /> : <Copy />}
            onClick={async () => {
              try {
                await navigator.clipboard.writeText(secret)
                setCopy("done")
                window.setTimeout(() => setCopy(undefined), 1500)
              } catch {
                setCopy("manual")
              }
            }}
          >
            {copy === "done"
              ? tr("已复制", "Copied")
              : credential?.token
                ? tr("复制令牌", "Copy token")
                : tr("复制密码", "Copy password")}
          </Button>
        </div>
        {copy === "manual" && (
          <small role="alert" className="bad">
            {tr(
              "剪贴板不可用，请先显示凭据，再手动复制。",
              "Clipboard unavailable. Reveal the credentials and copy them manually.",
            )}
          </small>
        )}
        {warning && (
          <p className="warn" role="alert">
            {tr(
              "关闭后无法再次查看，遗失需重新签发。",
              "Credentials cannot be viewed after closing. Reissue them if lost.",
            )}
          </p>
        )}
        <div className="row between wrap">
          <Button
            variant="outline"
            icon={<FileKey2 />}
            onClick={() =>
              jsonFile("private-" + site.site + "-" + site.unit + ".json", {
                address,
                profile: site.id,
                ...credential,
              })
            }
          >
            {tr("下载私密凭据", "Download credentials")}
          </Button>
          <Button variant="primary" icon={<Check />} onClick={close}>
            {tr("我已保存", "I’ve saved them")}
          </Button>
        </div>
      </div>
    </Modal>
  )
}

const inbound = ["observation", "ack", "control"]
export function Directory({ profile: p, capture = false }: { profile: Profile; capture?: boolean }) {
  const http = p.transport === "http"
  const location = baseAddress(initial(p))
  const links = http ? p.endpoints! : p.topics
  const channels = http
    ? ["status", "observation", "ack", "control", "openapi.json"]
    : ["status", "observation", "decision", "command", "ack", "control", "event"]
  return (
    <div className="directory">
      {channels.map((k) => {
        const write = inbound.includes(k)
        const locked =
          ((p.delivery === "observe" || capture) && (k === "command" || k === "ack")) ||
          (capture && k === "decision")
        return (
          <div key={k} className="directory-row">
            <div className="row">
              {write ? <ArrowRight /> : <ArrowLeft />}
              <b>{k === "openapi.json" ? tr("接口规范", "API spec") : channelNames[k]}</b>
              <AntTag theme={locked ? "default" : write ? "blue" : "default"}>
                {http ? (write ? "POST" : "GET") : write ? tr("发布", "Publish") : tr("订阅", "Subscribe")}
              </AntTag>
            </div>
            <Topic value={(http ? location : "") + links[k]} />
            <small>
              {locked
                ? capture
                  ? tr("仅采集 · 停用", "Capture only · Disabled")
                  : tr("只读 · 停用", "Read-only · Disabled")
                : http
                  ? k === "observation"
                    ? capture
                      ? tr("接收状态", "Capture status")
                      : tr("同步响应", "Synchronous response")
                    : k === "control"
                      ? tr("仅暂停", "Pause only")
                      : k === "status"
                        ? tr("会话状态", "Session status")
                        : k === "ack"
                          ? tr("执行回执", "Execution ack")
                          : "OpenAPI"
                  : k === "status"
                    ? tr("QoS 1 · 保留", "QoS 1 · Retained")
                    : tr("QoS 1 · 不保留", "QoS 1 · Not retained")}
            </small>
          </div>
        )
      })}
    </div>
  )
}

function Examples({ setup, capture }: { setup: Setup; capture: boolean }) {
  const [index, change] = useState(0)
  const http = setup.profile.transport === "http"
  const topics = [
    "",
    "observation",
    ...(capture || setup.profile.delivery === "observe" ? [] : ["ack"]),
    "control",
  ]
  const names = topics.map((k) =>
    k === ""
      ? tr("首次接入", "First connection")
      : k === "ack"
        ? tr("执行回执", "Execution ack")
        : k === "observation"
          ? tr("观测输入", "Observations")
          : tr("远程暂停", "Remote pause"),
  )
  const p = setup.profile
  const loc = baseAddress(initial(p))
  const key = topics[index]
  const tls = p.broker.tls
  const curl = (name: string) =>
    "curl --fail-with-body" +
    (tls ? " --cacert scope.crt" : "") +
    ' \\\n  -H "Authorization: Bearer $SCOPE_TOKEN" \\\n  ' +
    (name === "observation"
      ? "-H 'Content-Type: application/json' --data-binary @observation.json \\\n  "
      : "") +
    loc +
    p.endpoints?.[name]
  const text = index
    ? JSON.stringify(setup.examples[key], null, 2)
    : http
      ? curl("status") + "\n\n" + curl("observation")
      : [
          "MQTT 5.0   " + loc,
          "QoS 1      Clean Start = true",
          "",
          ...[
            "status",
            ...(capture ? [] : ["decision"]),
            "event",
            ...(capture || p.delivery === "observe" ? [] : ["command"]),
          ].map((k) => "SUB   " + p.topics[k]),
          "",
          "PUB   " + p.topics.observation + "   retain=false",
        ].join("\n")
  return (
    <Panel>
      <div className="row between wrap">
        <h2>{tr("接入示例", "Client examples")}</h2>
        <div className="row wrap">
          <Choice label={tr("示例类型", "Example type")} options={names} index={index} onChange={change} />
          <CopyButton value={text} label={tr("复制示例", "Copy example")} />
        </div>
      </div>
      <pre className="wire-example">{text}</pre>
    </Panel>
  )
}

export function Handoff({
  feed,
  p,
  edit,
  back,
}: {
  feed: Feed
  p: Profile
  edit?: (create: boolean) => void
  back: () => void
}) {
  const state = feed.info!.launcher!
  const [setup, got] = useState<Setup>()
  const [error, fail] = useState<"changed" | "unavailable" | "">("")
  const [tries, retry] = useState(0)
  const [issue, problem] = useState("")
  const [csvIssue, setCsvIssue] = useState("")
  const { job } = state
  const active = job.phase === "running" && job.mode !== "service"
  const link = active ? job.mqtt : undefined
  const stale = link?.block === "stale"
  const http = p.transport === "http"
  const loc = baseAddress(initial(p))
  const capture = active && job.mode === "acquire"
  const readOnly = p.delivery === "observe" || p.origin === "replay"
  const name = p.site + "-" + p.unit
  const [format, select] = useState(0)
  const documents = [tr("接入资料", "Connection package"), http ? "OpenAPI" : "AsyncAPI"]
  const attachment = format ? setup?.spec : setup
  const suffix = (format ? " " : "") + documents[format]
  const json = useMemo(() => (attachment ? JSON.stringify(attachment, null, 2) + "\n" : ""), [attachment])
  const points = useMemo(() => pointJSON(initial(p, state.scaleOverrides)), [p, state.scaleOverrides])
  const [saving, save] = useState(false)
  const load = feed.contract
  useEffect(() => {
    let stale = false
    got(undefined)
    fail("")
    load()
      .then((v) => {
        if (stale) return
        if (v.profile.id === p.id) got(v)
        else fail("changed")
      })
      .catch(() => {
        if (!stale) fail("unavailable")
      })
    return () => {
      stale = true
    }
  }, [p.id, tries, load])
  const status = feed.error
    ? tr("状态未知", "Status unknown")
    : job.phase === "failed"
      ? tr("启动失败", "Start failed")
      : job.phase === "loading" || job.phase === "starting"
        ? tr("正在启动", "Starting")
        : job.phase === "stopping"
          ? tr("正在关闭", "Shutting down")
          : !active
            ? tr("尚未启动", "Not started")
            : !link?.online
              ? tr("连接中", "Connecting")
              : stale
                ? p.origin === "replay"
                  ? tr("等待回放输入", "Waiting for replay data")
                  : tr("输入已过期", "Input expired")
                : !job.steps
                  ? tr("等待首拍", "Waiting for first sample")
                  : capture
                    ? tr("采集中", "Capturing")
                    : tr("已接入", "Connected")
  return (
    <>
      <header className="row between wrap">
        <div className="identity">
          <div className="row wrap">
            <h1>{tr("模型接口", "Model interface")}</h1>
            <AntTag
              theme={
                feed.error || job.phase === "failed"
                  ? "error"
                  : stale
                    ? p.origin === "replay"
                      ? "default"
                      : "warning"
                    : link?.online && job.steps
                      ? capture
                        ? "blue"
                        : "success"
                      : "default"
              }
            >
              {status}
            </AntTag>
          </div>
          <div className="row context wrap">
            <span>
              {p.site} / {p.unit}
            </span>
            <i />
            <span>
              {p.origin === "replay"
                ? tr("本机历史回放", "Local replay")
                : p.managed
                  ? http
                    ? tr("Scope HTTP 服务", "Scope HTTP service")
                    : tr("Scope 托管 MQTT", "Scope-managed MQTT")
                  : tr("外部 MQTT Broker", "External MQTT broker")}
            </span>
            <i />
            <span>{p.period_ms} ms</span>
            <i />
            <span>
              {p.cv.length} CV · {p.mv.length} MV
            </span>
          </div>
        </div>
        <div className="row wrap">
          {edit && (
            <>
              {p.environment !== "bench" && (
                <Button variant="outline" icon={<Settings2 />} onClick={() => edit(false)}>
                  {tr("编辑接口", "Edit interface")}
                </Button>
              )}
              <Button variant="outline" icon={<Plus />} onClick={() => edit(true)}>
                {tr("新建接口", "New interface")}
              </Button>
            </>
          )}
          <Button icon={active ? <ArrowLeft /> : <Play />} onClick={back}>
            {active ? tr("查看运行", "View operations") : tr("现场运行", "Operations")}
          </Button>
        </div>
      </header>
      {error && (
        <div className="row">
          <p role="alert" className="bad">
            {error === "changed"
              ? tr(
                  "接口配置已变化，请重新读取接入资料。",
                  "Interface changed. Reload the connection package.",
                )
              : tr(
                  "暂时无法读取接入资料。请检查服务和公钥证书。",
                  "Could not load the connection package. Check the service and certificate.",
                )}
          </p>
          <Button variant="outline" onClick={() => retry(tries + 1)}>
            {tr("重试", "Retry")}
          </Button>
        </div>
      )}
      {job.phase === "failed" && (
        <p role="alert" className="bad">
          {serverText(job.error ?? "")}
        </p>
      )}
      <Panel>
        <div className="row between wrap">
          <h2>{tr("接入端收发清单", http ? "Client endpoints" : "Client topics")}</h2>
          <div className="row wrap">
            <Choice
              label={tr("接入资料类型", "Document type")}
              options={documents}
              index={format}
              onChange={select}
            />
            <div className="row">
              <CopyButton label={tr("复制" + suffix, "Copy " + documents[format])} value={json} />
              <Tool
                label={tr("下载" + suffix, "Download " + documents[format])}
                disabled={!attachment}
                onClick={() =>
                  jsonFile(
                    name + (format ? (http ? ".openapi.json" : ".asyncapi.json") : ".interface.json"),
                    attachment,
                  )
                }
              >
                <Download />
              </Tool>
            </div>
          </div>
        </div>
        {issue && (
          <p role="alert" className="bad">
            {serverText(issue)}
          </p>
        )}
        <div className="row wrap">
          <Topic value={loc} />
          <AntTag theme="default">{p.broker.tls ? "TLS" : tr("仅本机", "Local only")}</AntTag>
          {p.environment === "bench" && <AntTag theme="warning">{tr("本机联调", "Local test")}</AntTag>}
          {!link?.online && (
            <AntTag theme="default">
              {readOnly ? tr("只读接入", "Read-only") : tr("允许下发", "Commands permitted")}
            </AntTag>
          )}
          {link?.online && !feed.error && (
            <AntTag theme={link?.armed ? "warning" : "default"}>
              {capture
                ? tr("仅采集", "Capture only")
                : link.shadow && !readOnly
                  ? tr("影子模式", "Shadow mode")
                  : outputStatus(link, readOnly, p.origin === "replay")}
            </AntTag>
          )}
          {link?.online && !feed.error && (
            <span>{tr("已接收 " + job.steps + " 拍", "Steps received · " + job.steps)}</span>
          )}
        </div>
        {link?.reason &&
          reasons[link.reason] &&
          !["waiting", "enabled", "connecting", "no_permit"].includes(link.reason) && (
            <p className="warn">{reasons[link.reason]}</p>
          )}
        <Directory profile={p} capture={capture} />
        <div className="row context wrap">
          <span>
            {tr("输入时效", "Max input age")} {p.max_age_ms} ms
          </span>
          {!capture && p.delivery !== "observe" && (
            <>
              <span>
                {tr("指令有效期", "Command lifetime")} {p.command_ttl_ms} ms
              </span>
              <span>
                {tr("回执时限", "Ack timeout")} {p.ack_timeout_ms} ms
              </span>
            </>
          )}
        </div>
      </Panel>
      {state.siteEditable && p.origin !== "replay" && p.environment !== "bench" && (
        <Panel>
          <div className="row between wrap">
            <div className="row wrap">
              <h2>{tr("服务重启后", "On service restart")}</h2>
              <AntTag theme="default">
                {state.bootError
                  ? tr("恢复失败", "Restore failed")
                  : !state.automatic
                    ? tr("手动启动", "Manual start")
                    : capture
                      ? tr("自动采集", "Auto-capture")
                      : tr("自动启动 · 影子模式", "Auto-start · Shadow mode")}
              </AntTag>
            </div>
            <Button
              variant="outline"
              disabled={saving || (!link?.online && !state.automatic && !state.bootError)}
              icon={state.automatic ? <Check /> : <Play />}
              loading={saving}
              onClick={async () => {
                save(true)
                problem("")
                try {
                  await feed.launch({ action: "autostart", active: !(state.automatic || state.bootError) })
                } catch (e) {
                  problem((e as Error).message)
                } finally {
                  save(false)
                }
              }}
            >
              {state.automatic || state.bootError
                ? tr("取消自动启动", "Disable auto-start")
                : tr("设为自动启动", "Enable auto-start")}
            </Button>
          </div>
          {state.bootError && (
            <p role="alert" className="bad">
              {serverText(state.bootError)}
            </p>
          )}
        </Panel>
      )}
      <Panel>
        <div className="row between wrap">
          <h2>{tr("认证与信任", "Authentication and trust")}</h2>
          {setup?.certificate && (
            <Button
              variant="outline"
              icon={<Download />}
              onClick={() => downloadBlob(new Blob([setup.certificate!.pem]), "scope.crt")}
            >
              {tr("服务公钥证书", "Server certificate")}
            </Button>
          )}
        </div>
        <div className="row wrap">
          <span>{tr("接入认证", "Client authentication")}</span>
          {http ? (
            <code>{tr("Authorization: Bearer <令牌>", "Authorization: Bearer <token>")}</code>
          ) : p.managed ? (
            <span>{tr("账号 dcs · 独立密码 · 单连接", "User dcs · Separate password · One connection")}</span>
          ) : (
            <span>{tr("独立 Broker 账号与客户端 ID", "Separate broker account and client ID")}</span>
          )}
        </div>
        {setup?.certificate && (
          <div className="row wrap">
            <span>{tr("证书 SHA-256", "Certificate SHA-256")}</span>
            <Topic value={setup.certificate.sha256} />
            {setup.certificate.expires_ms && (
              <span
                className={setup.certificate.expires_ms < Date.now() + 30 * 86400000 ? "warn" : undefined}
              >
                {tr("有效期至", "Expires")}{" "}
                {new Date(setup.certificate.expires_ms).toLocaleString(locale(), { hour12: false })}
                {setup.certificate.expires_ms < Date.now() + 30 * 86400000 &&
                  tr(" · 需停机换证", " · Stop service to renew")}
              </span>
            )}
          </div>
        )}
        <div className="row wrap">
          <span>{tr("接口 SHA-256", "Interface SHA-256")}</span>
          <Topic value={p.id} />
        </div>
        {p.model && (
          <div className="row wrap">
            <span>{tr("限定模型指纹", "Required model fingerprint")}</span>
            <Topic value={p.model} />
          </div>
        )}
      </Panel>
      {setup && <Examples key={String(capture)} setup={setup} capture={capture} />}
      <Panel>
        <div className="row between wrap">
          <h2>{tr("点表与配对", "Tags and pairing")}</h2>
          <div className="row wrap">
            <div className="row">
              <CopyButton label={tr("复制点表 JSON", "Copy tags as JSON")} value={points} />
              <Tool
                label={tr("下载点表 JSON", "Download tags as JSON")}
                onClick={() =>
                  downloadBlob(new Blob([points], { type: "application/json" }), name + ".points.json")
                }
              >
                <Download />
              </Tool>
            </div>
            <Button
              variant="outline"
              icon={<Download />}
              onClick={() => {
                try {
                  saveTable(initial(p, state.scaleOverrides))
                  setCsvIssue("")
                } catch (e) {
                  setCsvIssue((e as Error).message)
                }
              }}
            >
              {tr("点表 CSV", "Tags CSV")}
            </Button>
          </div>
        </div>
        {csvIssue && (
          <p role="alert" className="bad">
            {serverText(csvIssue)}
          </p>
        )}
        <Grid
          headers={[
            "CV",
            tr("单位", "Unit"),
            tr("角色", "Role"),
            tr("下限", "Min"),
            tr("上限", "Max"),
            tr("期望控制精度", "Target accuracy"),
            "target",
            tr("关联 MV", "Paired MVs"),
          ]}
          rows={p.cv.map((r, i) => [
            r.id,
            r.unit,
            { track: tr("跟踪", "Tracking"), dv: tr("扰动", "Disturbance"), zone: tr("区间", "Range") }[
              r.role
            ],
            r.min,
            r.max,
            r.role === "track" ? "±" + (r.tol ?? r.scale) : "—",
            r.role === "track" ? tr("每拍目标值", "Target per step") : (r.min + r.max) / 2,
            p.mv
              .filter((_, j) => p.pairing[i][j])
              .map((m) => m.id)
              .join(" · ") || "—",
          ])}
        />
        <Grid
          headers={[
            "MV",
            tr("单位", "Unit"),
            tr("下限", "Min"),
            tr("上限", "Max"),
            tr("每拍最大变化量", "Max change per step"),
            tr("方向", "Direction"),
          ]}
          rows={p.mv.map((r, i) => [
            r.id,
            r.unit,
            r.min,
            r.max,
            r.slew,
            [tr("反向", "Negative"), tr("未知", "Unknown"), tr("正向", "Positive")][p.gain_sign[i] + 1],
          ])}
        />
        <details>
          <summary>{tr("高级参数", "Advanced parameters")}</summary>
          <Grid
            headers={["CV", tr("标度", "Scale"), tr("容差", "Tolerance"), tr("优先级", "Priority")]}
            rows={p.cv.map((r) => [r.id, r.scale, r.tol ?? r.scale, r.priority])}
          />
        </details>
      </Panel>
    </>
  )
}
