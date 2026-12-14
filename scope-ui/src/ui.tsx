import { tr } from "./i18n"
import { Button } from "@tier0/ui/button"
import { Card } from "@tier0/ui/card"
import { Select, SelectContent, SelectItem, SelectTrigger, SelectValue } from "@tier0/ui/select"
import { AntTag } from "@tier0/components/ant-tag"
import { Dialog, DialogContent, DialogDescription, DialogTitle } from "@tier0/ui/dialog"
import { type ComponentProps, type ReactNode, useState } from "react"
import { Table, TableBody, TableCell, TableHead, TableHeader, TableRow } from "@tier0/ui/table"
import { Check, CircleAlert, Inbox } from "lucide-react"
export { AntTag, Button }
export { Input } from "@tier0/ui/input"

export function Panel({ className = "", ...props }: ComponentProps<typeof Card>) {
  return <Card className={"panel border-border rounded-md border shadow-none " + className} {...props} />
}

// Radix reserves an empty value for the placeholder. Use indices internally so
// an empty engineering unit and a channel named "0" remain valid selections.
export function Choice({
  label,
  options,
  index,
  onChange,
  id,
  renderOption,
  disabled = false,
}: {
  label: string
  options: string[]
  index: number
  onChange: (index: number) => void
  id?: string
  renderOption?: (index: number) => ReactNode
  disabled?: boolean
}) {
  return (
    <Select
      disabled={disabled || !options.length}
      value={options.length ? String(index) : ""}
      onValueChange={(v) => v && onChange(+v)}
    >
      <SelectTrigger aria-label={label} title={options[index] || label} id={id}>
        <SelectValue placeholder={tr("暂无通道", "No channels")}>{options[index]}</SelectValue>
      </SelectTrigger>
      <SelectContent>
        {options.map((name, i) => (
          <SelectItem key={i} value={String(i)} textValue={name} title={name}>
            {renderOption ? renderOption(i) : name}
            {index === i && <Check aria-hidden className="absolute right-2" />}
          </SelectItem>
        ))}
      </SelectContent>
    </Select>
  )
}

export function Empty({
  title,
  detail,
  retry,
  action,
  children,
}: {
  title: string
  detail?: string
  retry?: () => void
  action?: string
  children?: ReactNode
}) {
  return (
    <div className="empty state" role={retry ? "alert" : "status"}>
      <span>{retry ? <CircleAlert className="bad" /> : <Inbox />}</span>
      <b>{title}</b>
      {detail && <p>{detail}</p>}
      {retry && (
        <Button onClick={retry} variant="outline">
          {action || tr("重试", "Retry")}
        </Button>
      )}
      {children}
    </div>
  )
}

export function Tool({ label, children, ...props }: ComponentProps<typeof Button> & { label: string }) {
  return (
    <Button variant="ghost" aria-label={label} title={label} className="tool" {...props}>
      {children}
    </Button>
  )
}
export function Modal({
  title,
  description,
  close,
  children,
  wide,
}: {
  title: string
  description?: string
  close: () => void
  children: ReactNode
  wide?: boolean
}) {
  // These controlled dialogs can be opened from several buttons or by a
  // shortcut. Capture the actual trigger before Radix moves focus inside.
  const [opener] = useState(() => document.activeElement)
  return (
    <Dialog
      open
      onOpenChange={(open) => {
        if (!open) close()
      }}
    >
      <DialogContent
        {...(!description && { "aria-describedby": undefined })}
        className={wide ? "modal wide" : "modal"}
        onCloseAutoFocus={(event) => {
          event.preventDefault()
          const trigger =
            opener instanceof HTMLElement && opener.isConnected && opener !== document.body
              ? opener
              : document.querySelector<HTMLElement>(".mobilebar button")
          trigger?.focus({ preventScroll: true })
        }}
      >
        <div>
          <DialogTitle>{title}</DialogTitle>
          {description && <DialogDescription>{description}</DialogDescription>}
        </div>
        {children}
      </DialogContent>
    </Dialog>
  )
}
export function Grid({ headers, rows }: { headers: string[]; rows: ReactNode[][] }) {
  return (
    <div className="table-scroll">
      <Table>
        <TableHeader>
          <TableRow>
            {headers.map((h) => (
              <TableHead key={h}>{h}</TableHead>
            ))}
          </TableRow>
        </TableHeader>
        <TableBody>
          {rows.map((r, i) => (
            <TableRow key={i}>
              {r.map((cell, j) => (
                <TableCell
                  key={j}
                  data-label={headers[j]}
                  title={typeof cell === "string" ? cell : undefined}
                >
                  {cell}
                </TableCell>
              ))}
            </TableRow>
          ))}
        </TableBody>
      </Table>
    </div>
  )
}
