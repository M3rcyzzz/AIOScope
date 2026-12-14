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

const groups: [string, string[]][] = [
  ["常用", ["1", "%", "°C", "℃", "kPa", "MPa", "m³/h", "m3/h", "t/h", "mm"]],
  ["温度与压力", ["K", "°F", "Pa", "hPa", "bar", "mbar", "psi", "kgf/cm²", "mmH₂O"]],
  ["流量", ["Nm³/h", "Nm3/h", "m³/s", "m³/min", "L/h", "L/min", "kg/h", "kg/min", "kg/s", "t/d"]],
  ["长度、质量与体积", ["cm", "m", "g", "kg", "t", "L", "m³", "m3"]],
  ["成分与物性", ["pH", "ppm", "ppb", "mg/L", "g/L", "kg/m³", "µS/cm", "mS/cm", "NTU"]],
  ["转速与电气", ["rpm", "r/min", "Hz", "A", "mA", "V", "kV", "W", "kW", "MW", "kWh"]],
  ["时间", ["ms", "s", "min", "h"]],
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
                  ? "（无量纲）"
                  : unit === "°C"
                    ? "（双字符）"
                    : unit === "℃"
                      ? "（单字符）"
                      : ""}
              </span>
              {unit === value && <Check aria-hidden className="absolute right-2" />}
            </SelectItem>
          ))}
        </SelectGroup>
      )
    }
    const site = group("现场单位", options)
    const common = groups.map(([title, units]) => group(title, units))
    const current = group("当前单位", [value])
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
        <SelectItem value="custom" textValue="自定义单位">
          <Pencil aria-hidden />
          自定义单位…
        </SelectItem>
        {value && <SelectItem value="clear">清空单位</SelectItem>}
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
          <SelectValue placeholder="请选择">
            <span className="min-w-0 truncate whitespace-pre">{value}</span>
          </SelectValue>
        </SelectTrigger>
        {open && menu()}
      </Select>
      {draft !== null && (
        <Modal title="自定义单位" close={() => setDraft(null)}>
          <div className="grid gap-2">
            <label htmlFor={id + "-custom"}>{label}</label>
            <Input
              id={id + "-custom"}
              autoFocus
              autoComplete="off"
              spellCheck={false}
              value={draft}
              aria-invalid={!!draft && problem}
              placeholder="报文中的单位"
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
                最多 32 个可打印字符，首尾不留空格。
              </small>
            )}
          </div>
          <div className="row end">
            <Button type="button" variant="outline" onClick={() => setDraft(null)}>
              取消
            </Button>
            <Button type="button" variant="primary" disabled={problem} onClick={confirm}>
              使用此单位
            </Button>
          </div>
        </Modal>
      )}
    </>
  )
}
