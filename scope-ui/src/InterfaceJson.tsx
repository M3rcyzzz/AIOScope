import { locale, tr } from "./i18n"
import { useMemo, useRef, useState } from "react"
import { Check, Download, FileDown, FileUp } from "lucide-react"
import { Textarea } from "@tier0/ui/textarea"
import CnTabs from "@tier0/components/cn-tabs"
import { CopyButton } from "./CopyButton"
import { Button, Modal } from "./ui"
import { downloadBlob } from "./data"
import {
  baseAddress,
  checkLink,
  checkTable,
  initial,
  isLocal,
  payload,
  validateCVInput,
  type Draft,
} from "./interfaceModel"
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
const privateFields = () =>
  tr(
    "接口 JSON 不能包含账号、密码、密钥或本机文件路径。请使用脱敏的接入资料。",
    "Remove usernames, passwords, keys and local file paths before importing interface JSON.",
  )

function record(
  value: unknown,
  label: string,
  allowed: string[] = [],
): asserts value is Record<string, unknown> {
  if (!value || typeof value !== "object" || Array.isArray(value))
    throw new Error(tr(`${label} 应为 JSON 对象`, `${label} must be a JSON object.`))
  if (
    Object.keys(value).some(
      (key) =>
        !allowed.includes(key) &&
        /user|pass|key|secret|token|credential|verifier|path|file|cert|auth/i.test(key),
    )
  )
    throw new Error(privateFields())
}

function fields(value: unknown, label: string, allowed: string[]): asserts value is Record<string, unknown> {
  record(value, label, allowed)
  if (Object.keys(value).some((key) => !allowed.includes(key)))
    throw new Error(
      tr(
        `${label} 包含不支持的字段，请对照接口 JSON 模板`,
        `${label} has unsupported fields. Check the interface JSON template.`,
      ),
    )
}

function checkAddress(host: string) {
  if (!/^[a-z0-9.:-]{1,253}$/i.test(host))
    throw new Error(
      tr(
        "地址只填主机名或 IP，不含协议、账号、端口或路径",
        "Enter only the hostname or IP address. Omit the protocol, credentials, port and path.",
      ),
    )
  if (!host.includes(":") && !host.split(".").every((x) => /^[a-z0-9](?:[a-z0-9-]{0,61}[a-z0-9])?$/i.test(x)))
    throw new Error(tr("请核对 Broker 主机名或 IP 地址", "Check the broker hostname or IP address."))
  if (host.includes(":")) {
    try {
      new URL("http://[" + host + "]")
    } catch {
      throw new Error(tr("请核对 Broker 的 IPv6 地址", "Check the broker IPv6 address."))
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
    throw new Error(
      tr(
        "JSON 格式不正确，请检查双引号、逗号和括号",
        "Invalid JSON. Check double quotes, commas and brackets.",
      ),
    )
  }
  if (parsed && typeof parsed === "object" && Object.hasOwn(parsed, "profile")) {
    fields(parsed, tr("接入资料", "Connection details"), ["profile", "spec", "certificate", "examples"])
    // Only the public profile goes into the draft. Never apply embedded endpoints or schemas.
    parsed = parsed.profile
  }
  fields(parsed, tr("接口配置", "Interface settings"), profileFields)
  const p = parsed
  if (p.v !== 1 || p.environment !== "field")
    throw new Error(
      tr(
        "请使用 v1 现场接口配置或完整接入资料。单独的点表请在第二步导入。",
        "Use a v1 field profile or the full connection details. Import tag lists in step 2.",
      ),
    )
  if (new TextEncoder().encode(JSON.stringify(p)).length > maxProfile)
    throw new Error(tr("接口配置不能超过 384 KiB", "Interface settings must be 384 KiB or smaller."))
  fields(p.broker, "broker", ["host", "port", "tls"])
  const b = p.broker
  if (typeof b.host !== "string" || !Number.isInteger(b.port) || typeof b.tls !== "boolean")
    throw new Error(
      tr(
        "broker 需要地址 host、整数端口 port 和布尔值 tls",
        "Set broker.host to a hostname or IP, port to an integer and tls to true or false.",
      ),
    )
  checkAddress(b.host)
  if (
    typeof p.site !== "string" ||
    typeof p.unit !== "string" ||
    p.site === "bench" ||
    (p.prefix !== undefined && typeof p.prefix !== "string") ||
    (p.model !== undefined && (typeof p.model !== "string" || !p.model))
  )
    throw new Error(
      tr(
        "请核对站点、装置、前缀和模型指纹。现场站点不能使用 bench。",
        "Check the site ID, unit ID, prefix and model fingerprint. The site ID bench is reserved for testing.",
      ),
    )
  if (
    (p.transport !== undefined && p.transport !== "http" && p.transport !== "mqtt") ||
    (p.managed !== undefined && typeof p.managed !== "boolean") ||
    (p.transport === "http" && !p.managed) ||
    (p.managed && !p.transport)
  )
    throw new Error(
      tr(
        "请核对 transport 和 managed，HTTP 接口必须由 Scope 托管",
        "Check transport and managed. Scope must manage HTTP interfaces.",
      ),
    )
  if (
    (p.delivery !== undefined && p.delivery !== "observe" && p.delivery !== "gated") ||
    (p.origin !== undefined && p.origin !== "live" && p.origin !== "replay")
  )
    throw new Error(
      tr(
        "请核对控制权限 delivery 和数据来源 origin",
        "Check delivery permissions and the data source (origin).",
      ),
    )
  if (p.origin === "replay" && !isLocal(b.host))
    throw new Error(tr("历史回放只能使用本机回环地址", "Replay requires a loopback address."))
  if (typeof p.source_label === "string" && (localPath(p.source_label) || p.source_label.startsWith("/")))
    throw new Error(privateFields())
  if (
    p.source_label !== undefined &&
    (p.origin !== "replay" ||
      typeof p.source_label !== "string" ||
      !p.source_label ||
      p.source_label !== p.source_label.trim() ||
      [...p.source_label].length > 120 ||
      /\p{C}/u.test(p.source_label))
  )
    throw new Error(
      tr(
        "回放来源说明限回放模式使用，最多 120 字，首尾不留空格",
        "Source notes apply only to replay. Use up to 120 characters with no leading or trailing spaces.",
      ),
    )
  if (![p.period_ms, p.max_age_ms, p.command_ttl_ms, p.ack_timeout_ms].every(Number.isInteger))
    throw new Error(
      tr(
        "请用整数填写采样周期、输入时效、指令有效期和回执时限，单位为毫秒",
        "Use whole milliseconds for the sample interval, input age, command lifetime and ACK timeout.",
      ),
    )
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
    throw new Error(
      tr(
        "需要 1–256 个 CV、1–128 个 MV，配对矩阵最多 8192 项",
        "Use 1–256 CVs, 1–128 MVs and up to 8,192 pairing cells.",
      ),
    )
  if (!Array.isArray(signs) || signs.length !== mv.length || !signs.every((n) => [-1, 0, 1].includes(n)))
    throw new Error(
      tr("gain_sign 须为每个 MV 按顺序提供 -1、0 或 1", "Set gain_sign to −1, 0 or 1 for each MV in order."),
    )
  if (
    !Array.isArray(pairing) ||
    pairing.length !== cv.length ||
    !pairing.every(
      (row) => Array.isArray(row) && row.length === mv.length && row.every((v) => v === 0 || v === 1),
    )
  )
    throw new Error(
      tr(
        `pairing 须按 CV 行、MV 列填写 ${cv.length} × ${mv.length} 个 0 或 1`,
        `pairing needs ${cv.length} CV rows and ${mv.length} MV columns. Use 0 or 1 in each cell.`,
      ),
    )
  for (const [kind, rows] of [
    ["CV", cv],
    ["MV", mv],
  ] as const) {
    rows.forEach((row: unknown, i) => {
      const name = kind + " " + (i + 1)
      if (kind === "CV") {
        record(row, name)
        validateCVInput(row, name)
      } else {
        fields(row, name, ["id", "unit", "min", "max", "slew"])
        if (typeof row.id !== "string" || typeof row.unit !== "string")
          throw new Error(tr(`${name} 点名和单位应为字符串`, `${name} needs strings for id and unit.`))
        for (const key of ["min", "max", "slew"]) {
          if (!Number.isFinite(row[key]))
            throw new Error(
              tr(`${name} 的 ${key} 需要填写有效数字`, `${name} needs a valid number for ${key}.`),
            )
        }
      }
      if (typeof row.unit === "string" && localPath(row.unit)) throw new Error(privateFields())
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
    cv: [{ id: "", unit: "", min: null, max: null, role: "track", precision: null }],
    mv: [{ id: "", unit: "", min: null, max: null, slew: null }],
  }
}

function exportCurrent(d: Draft) {
  // Avoid serializing the editable draft, even temporarily. Keep credentials and free text off the clipboard.
  const clean = { ...d, observe: true, keep: true, username: "", password: "", note: "" }
  const issue = checkLink(clean) || checkTable(clean)
  if (issue) throw new Error(issue)
  checkAddress(clean.host)
  if ([...d.cv, ...d.mv].some((row) => localPath(row.unit))) throw new Error(privateFields())
  if (d.replay && !isLocal(clean.host))
    throw new Error(tr("历史回放只能使用本机回环地址", "Replay requires a loopback address."))
  const p = payload(clean)
  return { ...p, broker: { host: clean.host, port: +clean.port, tls: clean.tls } }
}

type Preview = { raw: string; draft?: Draft; error?: () => string }

function preview(raw: string): Preview {
  if (new TextEncoder().encode(raw).length > maxHandoff)
    return {
      raw: "",
      error: () => tr("接入资料不能超过 4 MiB", "Connection details must be 4 MiB or smaller."),
    }
  if (!raw.trim()) return { raw }
  try {
    return { raw, draft: readProfile(raw) }
  } catch (error) {
    const issue = (error as Error).message
    if (issue === privateFields()) return { raw: "", error: privateFields }
    const language = locale()
    return {
      raw,
      error: () => {
        if (language === locale()) return issue
        try {
          readProfile(raw)
        } catch (e) {
          return (e as Error).message
        }
        return ""
      },
    }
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
  const { raw, draft: d } = input
  const language = locale()
  const issue = useMemo(() => input.error?.(), [input, language])
  async function load(file: File) {
    set({ raw: "" })
    if (file.size > maxHandoff) {
      set({
        raw: "",
        error: () => tr("接入资料不能超过 4 MiB", "Connection details must be 4 MiB or smaller."),
      })
      return
    }
    wait(true)
    try {
      const text = new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer())
      if (picker.current) set(preview(text))
    } catch {
      if (picker.current)
        set({
          raw: "",
          error: () =>
            tr(
              "文件读取失败，请选择 UTF-8 编码的 JSON 文件",
              "Could not read the file. Select a UTF-8 JSON file.",
            ),
        })
    } finally {
      wait(false)
    }
  }
  return (
    <div className="stack">
      <div className="row between wrap">
        <label htmlFor="scope-interface-json">{tr("粘贴接口 JSON", "Paste interface JSON")}</label>
        <Button variant="outline" loading={loading} icon={<FileUp />} onClick={() => picker.current?.click()}>
          {tr("选择文件", "Choose file")}
        </Button>
        <input
          hidden
          ref={picker}
          type="file"
          accept=".json,application/json"
          aria-label={tr("选择接口 JSON", "Select interface JSON")}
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
        placeholder={tr(
          "脱敏 v1 接口 JSON 或含 profile 的接入资料",
          "Sanitized v1 interface JSON or connection details containing profile",
        )}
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
            <span>
              {d.kind === "http"
                ? "HTTP"
                : d.kind === "managed"
                  ? tr("托管 MQTT", "Managed MQTT")
                  : tr("已有 MQTT", "Existing MQTT")}
            </span>
            <span>{d.replay ? tr("本机回放", "Local replay") : tr("在线接入", "Live")}</span>
            <span>{d.period} ms</span>
          </div>
          <p>
            {baseAddress(d)} · {d.prefix} · {d.cv.length} CV · {d.mv.length} MV ·{" "}
            {tr(
              `${d.pairs.flat().filter(Boolean).length} 组配对`,
              `Pairs ${d.pairs.flat().filter(Boolean).length}`,
            )}
          </p>
          <p className="warn">
            {tr(
              "连接、点表和配对将被替换，权限重置为只读接入。",
              "This replaces the connection, tags and pairs and resets access to read-only.",
            )}
            {d.kind === "external" && tr("需重新填写 Broker 凭据。", " Re-enter the broker credentials.")}
          </p>
        </div>
      ) : null}
      <div className="row wrap end">
        <Button variant="outline" onClick={close}>
          {tr("取消", "Cancel")}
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
          {tr("替换接口草稿", "Replace interface draft")}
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
        {(e as Error).message}
      </p>
    )
  }
  const name = blank ? tr("接口 JSON 模板", "interface JSON template") : tr("当前配置", "current settings")
  return (
    <div className="stack">
      {!blank && (
        <span>{tr("只读接入 · 不含凭据和回放备注", "Read-only · Credentials and replay notes omitted")}</span>
      )}
      <Textarea
        className="code-area"
        aria-label={blank ? name : tr("当前配置 JSON", "Current settings JSON")}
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
          {tr(`下载${name}`, `Download ${name}`)}
        </Button>
        <CopyButton value={text} label={tr(`复制${name}`, `Copy ${name}`)} />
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
        {tr("导入接口 JSON", "Import interface JSON")}
      </Button>
      <Button variant="outline" icon={<FileDown />} onClick={() => open("template")}>
        {tr("导出 JSON", "Export JSON")}
      </Button>
      {tab && (
        <Modal wide title={tr("接口 JSON", "Interface JSON")} close={close}>
          <CnTabs
            className="interface gap-4"
            value={tab}
            onValueChange={open}
            items={[
              {
                key: "import",
                label: tr("粘贴或导入", "Paste or import"),
                children: <ImportPanel input={input} set={set} apply={apply} close={close} />,
              },
              {
                key: "template",
                label: tr("空白模板", "Blank template"),
                children: <ExportPanel draft={draft} blank />,
              },
              {
                key: "current",
                label: tr("当前配置", "Current settings"),
                children: <ExportPanel draft={draft} blank={false} />,
              },
            ]}
          />
        </Modal>
      )}
    </div>
  )
}
