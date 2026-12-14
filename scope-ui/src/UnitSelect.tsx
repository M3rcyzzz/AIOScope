import { tr } from "./i18n"
import { useRef, useState } from "react"
import { Check, Pencil } from "lucide-react"
import {
  Select,
  SelectContent,
  SelectGroup,
  SelectItem,
  SelectLabel,
  SelectSeparator,
  SelectTrigger,
  SelectValue,
} from "@tier0/ui/select"
import { Button, Input, Modal } from "./ui"
import { validUnit } from "./interfaceModel"

const groups = (): [string, string[]][] => [
  [tr("常用", "Common"), ["1", "%", "°C", "℃", "kPa", "MPa", "m³/h", "m3/h", "t/h", "mm"]],
  [
    tr("温度与压力", "Temperature and pressure"),
    ["K", "°F", "Pa", "hPa", "bar", "mbar", "psi", "kgf/cm²", "mmH₂O"],
  ],
  [tr("流量", "Flow"), ["Nm³/h", "Nm3/h", "m³/s", "m³/min", "L/h", "L/min", "kg/h", "kg/min", "kg/s", "t/d"]],
  [tr("长度、质量与体积", "Length, mass and volume"), ["cm", "m", "g", "kg", "t", "L", "m³", "m3"]],
  [
    tr("成分与物性", "Composition and properties"),
    ["pH", "ppm", "ppb", "mg/L", "g/L", "kg/m³", "µS/cm", "mS/cm", "NTU"],
  ],
  [
    tr("转速与电气", "Speed and electrical units"),
    ["rpm", "r/min", "Hz", "A", "mA", "V", "kV", "W", "kW", "MW", "kWh"],
  ],
  [tr("时间", "Time"), ["ms", "s", "min", "h"]],
]

type Props = {
  id: string
  label: string
  value: string
  options: string[]
  invalid: boolean
  describedBy?: string
  onChange: (value: string) => void
}

export function UnitSelect({ id, label, value, options, invalid, describedBy, onChange }: Props) {
  const [open, setOpen] = useState(false)
  const [draft, setDraft] = useState<string | null>(null)
  const edit = useRef(false)
  const problem = draft !== null && !validUnit(draft)

  function confirm() {
    if (draft === null || !validUnit(draft)) return
    onChange(draft)
    setDraft(null)
  }

  // Build the full list only for the open picker. A point table may contain hundreds of rows.
  function menu() {
    const seen = new Set<string>()
    function group(title: string, units: string[]) {
      const items = units.filter((unit) => {
        if (!validUnit(unit) || seen.has(unit)) return false
        seen.add(unit)
        return true
      })
      if (!items.length) return null
      return (
        <SelectGroup key={title}>
          <SelectLabel>{title}</SelectLabel>
          {items.map((unit) => (
            <SelectItem key={unit} value={"unit:" + unit} title={unit} textValue={unit}>
              <span className="whitespace-pre-wrap">
                {unit}
                {unit === "1"
                  ? tr("（无量纲）", " (dimensionless)")
                  : unit === "°C"
                    ? tr("（双字符）", " (two characters)")
                    : unit === "℃"
                      ? tr("（单字符）", " (one character)")
                      : ""}
              </span>
              {unit === value && <Check aria-hidden className="absolute right-2" />}
            </SelectItem>
          ))}
        </SelectGroup>
      )
    }
    const site = group(tr("现场单位", "Site units"), options)
    const common = groups().map(([title, units]) => group(title, units))
    const current = group(tr("当前单位", "Current unit"), [value])
    return (
      <SelectContent
        className="min-w-44"
        onCloseAutoFocus={(e) => {
          // Let the dialog take focus after the Radix dropdown has closed.
          if (!edit.current) return
          edit.current = false
          e.preventDefault()
          document.getElementById(id)?.focus({ preventScroll: true })
          setDraft(value)
        }}
      >
        {site}
        {current}
        <SelectItem value="custom" textValue={tr("自定义单位", "Custom unit")}>
          <Pencil aria-hidden />
          {tr("自定义单位…", "Custom unit…")}
        </SelectItem>
        {value && <SelectItem value="clear">{tr("清空单位", "Clear unit")}</SelectItem>}
        <SelectSeparator />
        {common}
      </SelectContent>
    )
  }

  return (
    <>
      <Select
        open={open}
        onOpenChange={setOpen}
        value={value ? "unit:" + value : ""}
        onValueChange={(next) => {
          if (next === "custom") edit.current = true
          else if (next === "clear") onChange("")
          else if (next.startsWith("unit:")) onChange(next.slice(5))
        }}
      >
        <SelectTrigger
          id={id}
          aria-label={label}
          aria-required="true"
          aria-invalid={invalid}
          aria-describedby={describedBy}
          title={value || label}
          className="w-full min-w-0 px-2"
        >
          <SelectValue placeholder={tr("请选择", "Select")}>
            <span className="min-w-0 truncate whitespace-pre">{value}</span>
          </SelectValue>
        </SelectTrigger>
        {open && menu()}
      </Select>
      {draft !== null && (
        <Modal title={tr("自定义单位", "Custom unit")} close={() => setDraft(null)}>
          <div className="grid gap-2">
            <label htmlFor={id + "-custom"}>{label}</label>
            <Input
              id={id + "-custom"}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              value={draft}
              aria-invalid={!!draft && problem}
              placeholder={tr("报文中的单位", "Unit in the payload")}
              aria-describedby={draft && problem ? id + "-hint" : undefined}
              onFocus={(e) => e.target.select()}
              onChange={(e) => setDraft(e.target.value)}
              onKeyDown={(e) => {
                if (e.key === "Enter" && !e.nativeEvent.isComposing) {
                  e.preventDefault()
                  confirm()
                }
              }}
            />
            {draft && problem && (
              <small id={id + "-hint"} className="bad" role="alert">
                {tr(
                  "最多 32 个可打印字符，首尾不留空格。",
                  "Use up to 32 printable characters with no leading or trailing spaces.",
                )}
              </small>
            )}
          </div>
          <div className="row end">
            <Button type="button" variant="outline" onClick={() => setDraft(null)}>
              {tr("取消", "Cancel")}
            </Button>
            <Button type="button" variant="primary" disabled={problem} onClick={confirm}>
              {tr("使用此单位", "Use unit")}
            </Button>
          </div>
        </Modal>
      )}
    </>
  )
}
