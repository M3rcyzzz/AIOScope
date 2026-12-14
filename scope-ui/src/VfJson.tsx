import { useRef, useState } from "react"
import { Braces, Check, Download, FileUp } from "lucide-react"
import CnTabs from "@tier0/components/cn-tabs"
import { Textarea } from "@tier0/ui/textarea"
import { Button, Modal } from "./ui"
import { CopyButton } from "./CopyButton"
import { downloadBlob } from "./data"
import { serverText, tr } from "./i18n"

const template = JSON.stringify(
  {
    v: 1,
    source: "vfsdk",
    period_ms: 1000,
    cv: [{ id: "", unit: "", role: "track", min: null, max: null, precision: null }],
    mv: [{ id: "", unit: "", min: null, max: null, slew: null }],
    pairing: [[0]],
    gain_sign: [0],
    bindings: [
      { id: "", read: "", sp: "" },
      { id: "", read: "" },
    ],
  },
  null,
  2,
)

type Props = { value: string | undefined; onImport: (text: string) => void }

// Guard against selecting a connection or credentials file instead of an offline draft.
const privateFields =
  /"(?:broker|credentials?|username|password|token|authorization|verifier|private_key)"\s*:/i

function ExportPanel({ text, blank = false }: { text: string; blank?: boolean }) {
  const name = blank ? tr("空白模板", "template") : tr("当前草稿", "draft")
  return (
    <div className="stack">
      <Textarea className="code-area" aria-label={"VFSDK " + name} readOnly spellCheck={false} value={text} />
      <div className="row end wrap">
        <Button
          type="button"
          variant="outline"
          icon={<Download />}
          onClick={() =>
            downloadBlob(
              new Blob([text], { type: "application/json" }),
              blank ? "vfsdk-template.json" : "vfsdk-draft.json",
            )
          }
        >
          {tr("下载" + name, "Download " + name)}
        </Button>
        <CopyButton value={text} label={tr("复制" + name, "Copy " + name)} />
      </div>
    </div>
  )
}

function DraftDialog({ value, onImport, close }: Props & { close: () => void }) {
  const [tab, select] = useState("import")
  const [raw, setRaw] = useState("")
  const [issue, fail] = useState("")
  const [loading, wait] = useState(false)
  const picker = useRef<HTMLInputElement>(null)
  const ready = !loading && !issue && !!raw.trim()

  function update(text: string) {
    if (privateFields.test(text)) {
      setRaw("")
      fail(
        tr("请移除连接信息和凭据后再导入。", "Remove connection details and credentials before importing."),
      )
      return
    }
    if (new TextEncoder().encode(text).length > 4 * 1024 * 1024) {
      setRaw("")
      fail(tr("JSON 不能超过 4 MiB。", "JSON must be 4 MiB or smaller."))
      return
    }
    setRaw(text.replace(/^\uFEFF/, ""))
    fail("")
  }

  async function load(file: File) {
    setRaw("")
    fail("")
    if (file.size > 4 * 1024 * 1024) {
      fail(tr("JSON 文件不能超过 4 MiB。", "The JSON file must be 4 MiB or smaller."))
      return
    }
    wait(true)
    try {
      update(new TextDecoder("utf-8", { fatal: true }).decode(await file.arrayBuffer()))
    } catch {
      fail(tr("请选择 UTF-8 编码的 JSON 文件。", "Choose a UTF-8 JSON file."))
    } finally {
      wait(false)
    }
  }

  function apply() {
    try {
      onImport(raw)
    } catch (error) {
      fail(
        error instanceof Error && error.message
          ? error.message
          : tr("无法导入草稿。", "Could not import draft."),
      )
      return
    }
    close()
  }

  return (
    <Modal wide title={tr("VFSDK 草稿 JSON", "VFSDK draft JSON")} close={close}>
      <CnTabs
        className="interface gap-4"
        value={tab === "export" && !value ? "import" : tab}
        onValueChange={select}
        items={[
          {
            key: "import",
            label: tr("导入", "Import"),
            children: (
              <div className="stack">
                <div className="row between wrap">
                  <label htmlFor="vf-draft-json">{tr("粘贴草稿 JSON", "Paste draft JSON")}</label>
                  <Button
                    type="button"
                    variant="outline"
                    icon={<FileUp />}
                    loading={loading}
                    onClick={() => picker.current?.click()}
                  >
                    {tr("选择文件", "Choose file")}
                  </Button>
                  <input
                    hidden
                    type="file"
                    ref={picker}
                    accept=".json,application/json"
                    aria-label={tr("选择 VFSDK 草稿文件", "Choose a VFSDK draft file")}
                    onChange={(e) => {
                      const file = e.currentTarget.files?.[0]
                      e.currentTarget.value = ""
                      if (file) void load(file)
                    }}
                  />
                </div>
                <Textarea
                  className="code-area"
                  id="vf-draft-json"
                  placeholder={tr("粘贴 Scope 操作员站草稿", "Paste a Scope operator station draft")}
                  value={raw}
                  spellCheck={false}
                  autoComplete="off"
                  disabled={loading}
                  aria-invalid={!!issue}
                  aria-describedby={issue ? "vf-draft-error" : ready ? "vf-draft-warning" : undefined}
                  onChange={(e) => update(e.currentTarget.value)}
                />
                {issue ? (
                  <p id="vf-draft-error" className="bad" role="alert">
                    {serverText(issue)}
                  </p>
                ) : (
                  ready && (
                    <p id="vf-draft-warning" className="warn">
                      {tr(
                        "将替换当前编辑内容，不会自动保存。",
                        "This replaces your current edits without saving.",
                      )}
                    </p>
                  )
                )}
                <div className="row end wrap">
                  <Button type="button" variant="outline" onClick={close}>
                    {tr("取消", "Cancel")}
                  </Button>
                  <Button type="button" icon={<Check />} disabled={!ready} onClick={apply}>
                    {tr("替换草稿", "Replace draft")}
                  </Button>
                </div>
              </div>
            ),
          },
          {
            key: "template",
            label: tr("空白模板", "Template"),
            children: <ExportPanel text={template} blank />,
          },
          {
            key: "export",
            label: tr("导出草稿", "Export"),
            disabled: !value,
            children: value ? <ExportPanel text={value} /> : null,
          },
        ]}
      />
    </Modal>
  )
}

export function VfJson({ value, onImport }: Props) {
  const [open, show] = useState(false)
  return (
    <>
      <Button type="button" variant="outline" icon={<Braces />} onClick={() => show(true)}>
        {tr("导入 / 导出 JSON", "Import / export JSON")}
      </Button>
      {open && (
        <DraftDialog
          value={value && !privateFields.test(value) ? value : undefined}
          onImport={onImport}
          close={() => show(false)}
        />
      )}
    </>
  )
}
