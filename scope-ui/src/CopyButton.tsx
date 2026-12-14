import { tr } from "./i18n"
import { useEffect, useState } from "react"
import { Check, Copy } from "lucide-react"
import { Textarea } from "@tier0/ui/textarea"
import { Button, Modal } from "./ui"

// For shareable text only. A blocked clipboard must not prevent a manual copy.
export function CopyButton({ value, label }: { value: string; label: string }) {
  const [done, mark] = useState(false)
  const [manual, show] = useState(false)
  useEffect(() => {
    mark(false)
    show(false)
  }, [value])
  useEffect(() => {
    if (!done) return
    const timer = window.setTimeout(() => mark(false), 1500)
    return () => window.clearTimeout(timer)
  }, [done])
  return (
    <>
      <Button
        icon={done ? <Check /> : <Copy />}
        variant="outline"
        disabled={!value}
        aria-label={label}
        onClick={async () => {
          try {
            await navigator.clipboard.writeText(value)
            mark(true)
          } catch {
            show(true)
          }
        }}
      >
        <span aria-live="polite">{done ? tr("已复制", "Copied") : label}</span>
      </Button>
      {manual && (
        <Modal
          title={tr("剪贴板不可用，请手动复制", "Clipboard unavailable. Copy the text manually.")}
          close={() => show(false)}
        >
          <Textarea
            className="code-area"
            aria-label={label}
            readOnly
            autoFocus
            spellCheck={false}
            value={value}
            onFocus={(e) => e.currentTarget.select()}
          />
          <div className="row end">
            <Button variant="primary" onClick={() => show(false)}>
              {tr("完成", "Done")}
            </Button>
          </div>
        </Modal>
      )}
    </>
  )
}
