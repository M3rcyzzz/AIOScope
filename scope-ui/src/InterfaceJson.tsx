import { useRef, useState } from "react"
import { Check, Download, FileDown, FileUp } from "lucide-react"
import { Textarea } from "@tier0/ui/textarea"
import CnTabs from "@tier0/components/cn-tabs"
import { CopyButton } from "./CopyButton"
import { Button, Modal } from "./ui"
import { downloadBlob } from "./data"
import { baseAddress, checkLink, checkTable, initial, isLocal, payload, type Draft } from "./interfaceModel"
import type { Profile } from "./Mqtt"

const maxProfile = 384 * 1024
// A full handoff can also include a generated API schema and examples for every channel.
const maxHandoff = 4 * 1024 * 1024
const profileFields = [
  "v",
  "environment",
  "site",
  "unit",
  "broker",
  "transport",
  "managed",
  "prefix",
  "delivery",
  "origin",
  "source_label",
  "model",
  "period_ms",
  "max_age_ms",
  "command_ttl_ms",
  "ack_timeout_ms",
  "cv",
  "mv",
  "pairing",
  "gain_sign",
  "id",
  "topics",
  "endpoints",
]
const privateFields = "接口 JSON 不能包含账号、密码、密钥或本机文件路径。请使用脱敏的接入资料。"

function fields(value: unknown, label: string, allowed: string[]): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value)) throw new Error(label + " 应为 JSON 对象")
  const extra = Object.keys(value).find((key) => !allowed.includes(key))
  if (extra !== undefined) {
    if (/user|pass|key|secret|token|credential|verifier|path|file|cert|auth/i.test(extra))
      throw new Error(privateFields)
    throw new Error(label + " 包含不支持的字段，请对照接口 JSON 模板")
  }
}

function checkAddress(host: string) {
  if (!/^[a-z0-9.:-]{1,253}$/i.test(host)) throw new Error("地址只填主机名或 IP，不含协议、账号、端口或路径")
  if (!host.includes(":") && !host.split(".").every((x) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(x)))
    throw new Error("请核对 Broker 主机名或 IP 地址")
  if (host.includes(":")) {
    try {
      new URL("http://[" + host + "]")
    } catch {
      throw new Error("请核对 Broker 的 IPv6 地址")
    }
  }
}

function localPath(value: string) {
  return /(?:^|[\s=：:])(?:[a-z]:\/|\.{1,2}\/|~\/|\/(?:[^/]+)\/|file:\/)|\\|-----BEGIN .*PRIVATE KEY/i.test(
    value,
  )
}

function readProfile(raw: string): Draft {
  let parsed: unknown
  try {
    parsed = JSON.parse(raw.replace(/^\uFEFF/, ""))
  } catch {
    throw new Error("JSON 格式不正确，请检查双引号、逗号和括号")
  }
  if (parsed && typeof parsed === "object" && Object.hasOwn(parsed, "profile")) {
    fields(parsed, "接入资料", ["profile", "spec", "certificate", "examples"])
    // Only the public profile goes into the draft. Never apply embedded endpoints or schemas.
    parsed = parsed.profile
  }
  fields(parsed, "接口配置", profileFields)
  const p = parsed
  if (p.v !== 1 || p.environment !== "field")
    throw new Error("请使用 v1 现场接口配置或完整接入资料。单独的点表请在第二步导入。")
  if (new TextEncoder().encode(JSON.stringify(p)).length > maxProfile)
    throw new Error("接口配置不能超过 384 KiB")
  fields(p.broker, "broker", ["host", "port", "tls"])
  const b = p.broker
  if (typeof b.host !== "string" || !Number.isInteger(b.port) || typeof b.tls !== "boolean")
    throw new Error("broker 需要地址 host、整数端口 port 和布尔值 tls")
  checkAddress(b.host)
  if (
    typeof p.site !== "string" ||
    typeof p.unit !== "string" ||
    p.site === "bench" ||
    (p.prefix !== undefined && typeof p.prefix !== "string") ||
    (p.model !== undefined && (typeof p.model !== "string" || !p.model))
  )
    throw new Error("请核对站点、装置、前缀和模型指纹。现场站点不能使用 bench。")
  if (
    (p.transport !== undefined && p.transport !== "http" && p.transport !== "mqtt") ||
    (p.managed !== undefined && typeof p.managed !== "boolean") ||
    (p.transport === "http" && !p.managed) ||
    (p.managed && !p.transport)
  )
    throw new Error("请核对 transport 和 managed，HTTP 接口必须由 Scope 托管")
  if (
    (p.delivery !== undefined && p.delivery !== "observe" && p.delivery !== "gated") ||
    (p.origin !== undefined && p.origin !== "live" && p.origin !== "replay")
  )
    throw new Error("请核对控制权限 delivery 和数据来源 origin")
  if (p.origin === "replay" && !isLocal(b.host)) throw new Error("历史回放只能使用本机回环地址")
  if (typeof p.source_label === "string" && (localPath(p.source_label) || p.source_label.startsWith("/")))
    throw new Error(privateFields)
  if (
    p.source_label !== undefined &&
    (p.origin !== "replay" ||
      typeof p.source_label !== "string" ||
      !p.source_label ||
      p.source_label !== p.source_label.trim() ||
      [...p.source_label].length > 120 ||
      /\p{C}/u.test(p.source_label))
  )
    throw new Error("回放来源说明限回放模式使用，最多 120 字，首尾不留空格")
  if (![p.period_ms, p.max_age_ms, p.command_ttl_ms, p.ack_timeout_ms].every(Number.isInteger))
    throw new Error("请用整数填写采样周期、输入时效、指令有效期和回执时限，单位为毫秒")
  const { cv, mv, gain_sign: signs, pairing } = p
  if (
    !Array.isArray(cv) ||
    !Array.isArray(mv) ||
    !cv.length ||
    !mv.length ||
    cv.length > 256 ||
    mv.length > 128 ||
    cv.length * mv.length > 8192
  )
    throw new Error("需要 1–256 个 CV、1–128 个 MV，配对矩阵最多 8192 项")
  if (!Array.isArray(signs) || signs.length !== mv.length || !signs.every((n) => [-1, 0, 1].includes(n)))
    throw new Error("gain_sign 须为每个 MV 按顺序提供 -1、0 或 1")
  if (
    !Array.isArray(pairing) ||
    pairing.length !== cv.length ||
    !pairing.every(
      (row) => Array.isArray(row) && row.length === mv.length && row.every((v) => v === 0 || v === 1),
    )
  )
    throw new Error("pairing 须按 CV 行、MV 列填写 " + cv.length + " × " + mv.length + " 个 0 或 1")
  for (const [kind, rows] of [
    ["CV", cv],
    ["MV", mv],
  ] as const) {
    rows.forEach((row: unknown, i) => {
      const name = kind + " " + (i + 1)
      const numeric = kind === "CV" ? ["min", "max", "scale", "priority"] : ["min", "max", "slew"]
      fields(row, name, ["id", "unit", ...numeric, ...(kind === "CV" ? ["role", "tol"] : [])])
      if (typeof row.id !== "string" || typeof row.unit !== "string")
        throw new Error(name + " 点名和单位应为字符串")
      if (localPath(row.unit)) throw new Error(privateFields)
      if (kind === "CV" && row.role !== "track" && row.role !== "zone" && row.role !== "dv")
        throw new Error(name + " 角色应为 track、zone 或 dv")
      if (row.tol !== undefined) numeric.push("tol")
      for (const key of numeric) {
        if (!Number.isFinite(row[key])) throw new Error(name + " 的 " + key + " 需要填写有效数字")
      }
    })
  }
  const draft = initial(p as Profile)
  // Reconsider control permission and credentials on this machine, even for an identical endpoint.
  const problem = checkLink({ ...draft, keep: true }) || checkTable(draft)
  if (problem) throw new Error(problem)
  return { ...draft, observe: true, keep: false, username: "", password: "" }
}

function template(kind: Draft["kind"]) {
  const d = initial()
  const connection =
    kind === "external" ? { host: "", port: "8883", tls: true } : kind === "managed" ? { port: "1883" } : {}
  const p = payload({ ...d, kind, ...connection, keep: true })
  return {
    ...p,
    cv: [{ id: "", unit: "", min: null, max: null, role: "track", scale: null, priority: 1 }],
    mv: [{ id: "", unit: "", min: null, max: null, slew: null }],
  }
}

function exportCurrent(d: Draft) {
  // Avoid serializing the editable draft, even temporarily. Keep credentials and free text off the clipboard.
  const clean = { ...d, observe: true, keep: true, username: "", password: "", note: "" }
  const issue = checkLink(clean) || checkTable(clean)
  if (issue) throw new Error(issue)
  checkAddress(clean.host)
  if ([...d.cv, ...d.mv].some((row) => localPath(row.unit))) throw new Error(privateFields)
  if (d.replay && !isLocal(clean.host)) throw new Error("历史回放只能使用本机回环地址")
  const p = payload(clean)
  return { ...p, broker: { host: clean.host, port: +clean.port, tls: clean.tls } }
}

type Preview = { raw: string; draft?: Draft; error?: string }

function preview(raw: string): Preview {
  if (new TextEncoder().encode(raw).length > maxHandoff) return { raw: "", error: "接入资料不能超过 4 MiB" }
  if (!raw.trim()) return { raw }
  try {
    return { raw, draft: readProfile(raw) }
  } catch (error) {
    const issue = (error as Error).message
    return { raw: issue === privateFields ? "" : raw, error: issue }
  }
}

function ImportPanel({
  input,
  set,
  apply,
  close,
}: {
  input: Preview
  set: (next: Preview) => void
  apply: (draft: Draft) => void
  close: () => void
}) {
  const picker = useRef<HTMLInputElement>(null)
  const [loading, wait] = useState(false)
  const { raw, error: issue, draft: d } = input
  async function load(file: File) {
    set({ raw: "" })
    if (file.size > maxHandoff) {
      set({ raw: "", error: "接入资料不能超过 4 MiB" })
      return
    }
    wait(true)
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer())
      if (picker.current) set(preview(text))
    } catch {
      if (picker.current) set({ raw: "", error: "文件读取失败，请选择 UTF-8 编码的 JSON 文件" })
    } finally {
      wait(false)
    }
  }
  return (
    <div className="stack">
      <div className="row between wrap">
        <label htmlFor="scope-interface-json">粘贴接口 JSON</label>
        <Button variant="outline" loading={loading} icon={<FileUp />} onClick={() => picker.current?.click()}>
          选择文件
        </Button>
        <input
          hidden
          ref={picker}
          type="file"
          accept=".json,application/json"
          aria-label="选择接口 JSON"
          onChange={(e) => {
            const file = e.currentTarget.files?.[0]
            e.currentTarget.value = ""
            if (file) void load(file)
          }}
        />
      </div>
      <Textarea
        id="scope-interface-json"
        className="code-area"
        placeholder="粘贴 v1 现场接口配置，或包含 profile 的接入资料"
        value={raw}
        spellCheck={false}
        disabled={loading}
        aria-invalid={!!issue}
        aria-describedby={issue ? "scope-import-error" : undefined}
        onChange={(e) => set(preview(e.currentTarget.value))}
      />
      {issue ? (
        <p className="bad" role="alert" id="scope-import-error">
          {issue}
        </p>
      ) : d ? (
        <div className="stack" role="status">
          <div className="row wrap">
            <b className="min-w-0 wrap-anywhere">
              {d.site} / {d.unit}
            </b>
            <span>{d.kind === "http" ? "HTTP" : d.kind === "managed" ? "托管 MQTT" : "已有 MQTT"}</span>
            <span>{d.replay ? "本机回放" : "在线接入"}</span>
            <span>{d.period} ms</span>
          </div>
          <p>
            {baseAddress(d)} · {d.prefix} · {d.cv.length} CV · {d.mv.length} MV ·{" "}
            {d.pairs.flat().filter(Boolean).length} 组配对
          </p>
          <p>
            将替换当前草稿的连接、点表和配对，仅观察，锁定下发。
            {d.kind === "external" ? "请在页面上另填 Broker 账号和密码。" : "保存前请核对接入凭据。"}
          </p>
        </div>
      ) : (
        <small>仅导入公开配置。请移除账号、密码、密钥和本机文件路径。</small>
      )}
      <div className="row wrap end">
        <Button variant="outline" onClick={close}>
          取消
        </Button>
        <Button
          variant="primary"
          icon={<Check />}
          disabled={!d || loading}
          onClick={() => {
            if (d) {
              apply(d)
              close()
            }
          }}
        >
          替换接口草稿
        </Button>
      </div>
    </div>
  )
}

function ExportPanel({ draft, blank }: { draft: Draft; blank: boolean }) {
  let text: string
  try {
    text = JSON.stringify(blank ? template(draft.kind) : exportCurrent(draft), null, 2)
  } catch (e) {
    return (
      <p role="alert" className="bad">
        {(e as Error).message.replace(/。$/, "")}。补齐后可复制当前配置，也可先使用空白模板。
      </p>
    )
  }
  const name = blank ? "接口 JSON 模板" : "当前配置"
  return (
    <div className="stack">
      <small>
        {blank
          ? "模板沿用所选协议。请补齐空字符串和 null。跟踪点的 tol 为单侧精度。若与 scale 相同，可省略 tol。"
          : "只包含连接参数、点表和配对，权限重置为仅观察。账号、密码和回放备注均已移除。"}
      </small>
      <Textarea
        className="code-area"
        aria-label={blank ? name : "当前配置 JSON"}
        value={text}
        spellCheck={false}
        readOnly
      />
      <div className="row end wrap">
        <Button
          variant="outline"
          icon={<Download />}
          onClick={() =>
            downloadBlob(
              new Blob([text], { type: "application/json" }),
              blank ? "interface-template.json" : "interface.json",
            )
          }
        >
          下载{name}
        </Button>
        <CopyButton value={text} label={"复制" + name} />
      </div>
    </div>
  )
}

export function InterfaceJson({ draft, apply }: { draft: Draft; apply: (d: Draft) => void }) {
  const [tab, open] = useState("")
  const [input, set] = useState<Preview>({ raw: "" })
  const close = () => {
    set({ raw: "" })
    open("")
  }
  return (
    <div className="row wrap">
      <Button variant="outline" icon={<FileUp />} onClick={() => open("import")}>
        导入接口 JSON
      </Button>
      <Button variant="outline" icon={<FileDown />} onClick={() => open("template")}>
        导出 JSON
      </Button>
      {tab && (
        <Modal wide title="接口 JSON" description="导入只修改草稿，不会发布或启动服务。" close={close}>
          <CnTabs
            className="interface gap-4"
            value={tab}
            onValueChange={open}
            items={[
              {
                key: "import",
                label: "粘贴或导入",
                children: <ImportPanel input={input} set={set} apply={apply} close={close} />,
              },
              { key: "template", label: "空白模板", children: <ExportPanel draft={draft} blank /> },
              { key: "current", label: "当前配置", children: <ExportPanel draft={draft} blank={false} /> },
            ]}
          />
        </Modal>
      )}
    </div>
  )
}
