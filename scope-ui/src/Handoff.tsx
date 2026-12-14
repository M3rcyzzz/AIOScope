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
import { channelNames, Topic, type Profile, reasons } from "./Mqtt"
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
    <Modal
      wide
      title="保存接入凭据"
      description="凭据仅展示一次。请存入凭据管理器，遗失后需重新签发。接入资料中不含此密钥。"
      close={() => setWarning(true)}
    >
      <div className="stack interface">
        <div className="row wrap">
          <KeyRound />
          <b>
            {site.site} / {site.unit}
          </b>
          <span>{address}</span>
        </div>
        {result.launchError && (
          <p role="alert" className="bad">
            {result.launchError}
          </p>
        )}
        {credential?.username ? (
          <p>
            MQTT 用户名 <b>{credential.username}</b> · 一个执行端连接
          </p>
        ) : (
          <p>请求头使用 Authorization: Bearer &lt;令牌&gt;</p>
        )}
        <div className="row">
          <Input
            aria-label="接入凭据"
            type={visible ? "text" : "password"}
            value={secret}
            readOnly
            autoComplete="off"
            onFocus={(e) => e.target.select()}
          />
          <Tool label={visible ? "隐藏凭据" : "显示凭据"} onClick={() => show(!visible)}>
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
            {copy === "done" ? "已复制" : credential?.token ? "复制令牌" : "复制密码"}
          </Button>
        </div>
        {copy === "manual" && (
          <small role="alert" className="bad">
            剪贴板不可用，请先显示凭据，再手动复制。
          </small>
        )}
        <small>请通过安全渠道交付。接入凭据不能登录工作台或启用控制。</small>
        {warning && (
          <p className="warn" role="alert">
            请先保存凭据，再点击“我已保存”。关闭后无法再次查看。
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
            下载私密凭据
          </Button>
          <Button variant="primary" icon={<Check />} onClick={close}>
            我已保存
          </Button>
        </div>
      </div>
    </Modal>
  )
}

const names: Record<string, string> = { ...channelNames, "openapi.json": "接口规范" }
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
              <b>{names[k]}</b>
              <AntTag theme={locked ? "default" : write ? "blue" : "default"}>
                {http ? (write ? "POST" : "GET") : write ? "发布" : "订阅"}
              </AntTag>
            </div>
            <Topic value={(http ? location : "") + links[k]} />
            <small>
              {locked
                ? capture
                  ? "仅采集 · 停用"
                  : "仅观察 · 停用"
                : http
                  ? k === "observation"
                    ? capture
                      ? "返回接收状态"
                      : "同步返回结果"
                    : k === "control"
                      ? "只允许暂停"
                      : k === "status"
                        ? "先读取会话"
                        : k === "ack"
                          ? "由执行端确认"
                          : "OpenAPI"
                  : k === "status"
                    ? "QoS 1 · 保留"
                    : "QoS 1 · 不保留"}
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
    k === "" ? "首次接入" : k === "ack" ? "执行回执" : k === "observation" ? "观测输入" : "远程暂停",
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
        <h2>接入示例</h2>
        <div className="row wrap">
          <Choice label="示例类型" options={names} index={index} onChange={change} />
          <CopyButton value={text} label="复制示例" />
        </div>
      </div>
      <small>
        {index === 0
          ? http
            ? "先将接入令牌放入环境变量 SCOPE_TOKEN。准备 observation.json，替换会话、序号、时间戳和实际测点值后再提交。"
            : "请使用同一客户端订阅和发布。先读在线状态，重连后重新获取 session。"
          : index === 1
            ? "示例数值仅占位。session 和 seq 取自最新 status 的 session 和 next_seq，每拍更新 request_id 和 Unix 毫秒时间戳。"
            : key === "ack"
              ? "按 command_id 去重，应用后回传实际工程值和执行时刻。拒绝时把 status 改为 rejected，用 reason 替代 setpoints。"
              : "control 只接受 disarm。恢复下发需操作员在工作台重新授权。"}
      </small>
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
  const [error, fail] = useState("")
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
  const name = p.site + "-" + p.unit
  const [format, select] = useState(0)
  const documents = ["接入资料", http ? "OpenAPI" : "AsyncAPI"]
  const attachment = format ? setup?.spec : setup
  const suffix = (format ? " " : "") + documents[format]
  const json = useMemo(() => (attachment ? JSON.stringify(attachment, null, 2) + "\n" : ""), [attachment])
  const points = useMemo(() => pointJSON(initial(p)), [p])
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
        else fail("接口配置已变化，请重新读取接入资料。")
      })
      .catch(() => {
        if (!stale) fail("暂时无法读取接入资料。请检查服务和公钥证书。")
      })
    return () => {
      stale = true
    }
  }, [p.id, tries, load])
  const status = feed.error
    ? "状态未知"
    : job.phase === "failed"
      ? "启动失败"
      : job.phase === "loading" || job.phase === "starting"
        ? "正在启动"
        : job.phase === "stopping"
          ? "正在关闭"
          : !active
            ? "尚未启动"
            : !link?.online
              ? "连接中"
              : stale
                ? p.origin === "replay"
                  ? "等待回放输入"
                  : "输入已过期"
                : !job.steps
                  ? "等待首拍"
                  : capture
                    ? "采集中"
                    : "已接入"
  return (
    <>
      <header className="row between wrap">
        <div className="identity">
          <div className="row wrap">
            <h1>模型接口</h1>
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
                ? "本机历史回放"
                : p.managed
                  ? http
                    ? "Scope HTTP 服务"
                    : "Scope 托管 MQTT"
                  : "外部 MQTT Broker"}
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
              <Button variant="outline" icon={<Settings2 />} onClick={() => edit(false)}>
                编辑接口
              </Button>
              <Button variant="outline" icon={<Plus />} onClick={() => edit(true)}>
                新建接口
              </Button>
            </>
          )}
          <Button icon={active ? <ArrowLeft /> : <Play />} onClick={back}>
            {active ? "查看运行" : "现场运行"}
          </Button>
        </div>
      </header>
      {error && (
        <div className="row">
          <p role="alert" className="bad">
            {error}
          </p>
          <Button variant="outline" onClick={() => retry(tries + 1)}>
            重试
          </Button>
        </div>
      )}
      {job.phase === "failed" && (
        <p role="alert" className="bad">
          {job.error}
        </p>
      )}
      <Panel>
        <div className="row between wrap">
          <h2>接入端收发清单</h2>
          <div className="row wrap">
            <Choice label="接入资料类型" options={documents} index={format} onChange={select} />
            <div className="row">
              <CopyButton label={"复制" + suffix} value={json} />
              <Tool
                label={"下载" + suffix}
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
            {issue}
          </p>
        )}
        <div className="row wrap">
          <Topic value={loc} />
          <AntTag theme="default">{p.broker.tls ? "TLS" : "仅本机"}</AntTag>
          <AntTag theme={link?.armed ? "warning" : "default"}>
            {capture
              ? "仅采集"
              : link?.armed
                ? "已授权下发"
                : p.delivery === "observe"
                  ? "下发已锁定"
                  : "需单独授权"}
          </AntTag>
        </div>
        <p>
          {!link?.online
            ? !active
              ? "启动后接口生效。"
              : "正在等待服务就绪。"
            : job.steps
              ? "已收到 " + job.steps + " 拍。"
              : "等接入端发送第一拍。"}
          {capture
            ? (http ? "先 GET status，再 POST observation。" : "先订阅 status，再发布 observation。") +
              "仅采集原始观测，不运行模型。"
            : http
              ? "先 GET status，再 POST observation。模型建议在 decision 中，只有 command 是控制指令。"
              : "先订阅 status 读取在线会话，再发布 observation。decision 仅为建议，执行端只处理有效 command。"}
        </p>
        {link?.reason &&
          reasons[link.reason] &&
          !["waiting", "enabled", "connecting"].includes(link.reason) && (
            <p className="warn">{reasons[link.reason]}</p>
          )}
        <Directory profile={p} capture={capture} />
        <small>
          输入时效 {p.max_age_ms} ms。
          {!capture && p.delivery !== "observe" && (
            <>
              每条 command 都包含所有 MV 的绝对设定值和单位。指令最长有效 {p.command_ttl_ms} ms，回执时限{" "}
              {p.ack_timeout_ms} ms。
            </>
          )}
        </small>
      </Panel>
      {state.siteEditable && p.origin !== "replay" && (
        <Panel>
          <div className="row between wrap">
            <h2>服务重启后</h2>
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
              {state.automatic || state.bootError ? "取消自动启动" : "设为自动启动"}
            </Button>
          </div>
          {state.bootError && (
            <p role="alert" className="bad">
              {state.bootError}
            </p>
          )}
          <p>
            {state.automatic
              ? "已固定当前" + (capture ? "采集配置" : "接口、权重和推理设备") + "。重启后自动接入，仅观察。"
              : "启动并核对在线接口后，可设置 Scope 重启时恢复本次运行。"}
          </p>
          <small>不会恢复下发权限。配置或权重变化时拒绝恢复，手动停止服务会取消自动启动。</small>
        </Panel>
      )}
      <Panel>
        <div className="row between wrap">
          <h2>认证与信任</h2>
          {setup?.certificate && (
            <Button
              variant="outline"
              icon={<Download />}
              onClick={() => downloadBlob(new Blob([setup.certificate!.pem]), "scope.crt")}
            >
              服务公钥证书
            </Button>
          )}
        </div>
        <p>
          {http
            ? "将接口令牌放入 Authorization: Bearer 请求头。"
            : p.managed
              ? "使用接入账号 dcs 和独立密码。一个接口同时允许一个执行端连接。"
              : "接入账号由 Broker 管理员提供。请按上方方向设置逐条 ACL，使用与 Scope 不同的客户端 ID。"}
          {p.managed ? "接入资料不含密钥。凭据遗失时可在编辑接口中重新签发。" : "请勿共享 Scope 连接凭据。"}
        </p>
        {setup?.certificate && (
          <div className="row wrap">
            <small>证书 SHA-256</small>
            <Topic value={setup.certificate.sha256} />
            {setup.certificate.expires_ms && (
              <small
                className={setup.certificate.expires_ms < Date.now() + 30 * 86400000 ? "warn" : undefined}
              >
                有效期至 {new Date(setup.certificate.expires_ms).toLocaleString("zh-CN", { hour12: false })}
                {setup.certificate.expires_ms < Date.now() + 30 * 86400000 && " · 请安排停机换证"}
              </small>
            )}
          </div>
        )}
        <div className="row wrap">
          <small>接口 SHA-256</small>
          <Topic value={p.id} />
        </div>
        {p.model && (
          <div className="row wrap">
            <small>限定模型指纹</small>
            <Topic value={p.model} />
          </div>
        )}
      </Panel>
      {setup && <Examples key={String(capture)} setup={setup} capture={capture} />}
      <Panel>
        <div className="row between wrap">
          <h2>点表与配对</h2>
          <div className="row wrap">
            <div className="row">
              <CopyButton label="复制点表 JSON" value={points} />
              <Tool
                label="下载点表 JSON"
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
                  saveTable(initial(p))
                  setCsvIssue("")
                } catch (e) {
                  setCsvIssue((e as Error).message)
                }
              }}
            >
              点表 CSV
            </Button>
          </div>
        </div>
        {csvIssue && (
          <p role="alert" className="bad">
            {csvIssue}
          </p>
        )}
        <Grid
          headers={["CV", "单位", "角色", "下限", "上限", "期望控制精度", "target", "关联 MV"]}
          rows={p.cv.map((r, i) => [
            r.id,
            r.unit,
            { track: "跟踪", dv: "扰动", zone: "区间" }[r.role],
            r.min,
            r.max,
            r.role === "track" ? "±" + (r.tol ?? r.scale) : "—",
            r.role === "track" ? "每拍目标值" : (r.min + r.max) / 2,
            p.mv
              .filter((_, j) => p.pairing[i][j])
              .map((m) => m.id)
              .join(" · ") || "—",
          ])}
        />
        <small>跟踪点每拍提供目标值。区间和扰动点的 target 按上下限中点填写。</small>
        <Grid
          headers={["MV", "单位", "下限", "上限", "每拍最大变化量", "方向"]}
          rows={p.mv.map((r, i) => [
            r.id,
            r.unit,
            r.min,
            r.max,
            r.slew,
            ["反向", "未知", "正向"][p.gain_sign[i] + 1],
          ])}
        />
        <details>
          <summary>高级参数</summary>
          <Grid
            headers={["CV", "标度", "容差", "优先级"]}
            rows={p.cv.map((r) => [r.id, r.scale, r.tol ?? r.scale, r.priority])}
          />
        </details>
      </Panel>
    </>
  )
}
