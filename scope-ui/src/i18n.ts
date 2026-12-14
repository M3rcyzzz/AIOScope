import { messages } from "./serverMessages"

type Language = "zh-CN" | "en"
const key = "aio-scope.language"
const listeners = new Set<() => void>()
function preferred(): Language {
  try {
    const saved = localStorage.getItem(key)
    if (saved === "en" || saved === "zh-CN") return saved
  } catch {
    // Single-file reports can run without browser storage.
  }
  return typeof navigator !== "undefined" && /^en(?:-|$)/i.test(navigator.language) ? "en" : "zh-CN"
}

let language = preferred()
export const locale = () => language
export const tr = (zh: string, en: string) => (language === "en" ? en : zh)

export function subscribe(listener: () => void) {
  listeners.add(listener)
  return () => listeners.delete(listener)
}

export function switchLanguage() {
  language = language === "en" ? "zh-CN" : "en"
  try {
    localStorage.setItem(key, language)
  } catch {
    // Keep the current tab usable even when persistence is disabled.
  }
  for (const listener of listeners) listener()
}

// Only localize recognized service messages. Never rewrite process data or operator text.
export function serverText(text: string): string {
  if (language !== "en" || !text) return text
  if (Object.hasOwn(messages, text)) return messages[text]
  return text
    .replace(
      /^启动器当前 Python 环境缺少 (.+)$/,
      (_, names) => "Missing Python dependencies: " + names.split("、").join(", "),
    )
    .replace(
      /^推理进程异常退出（(-?\d+)），请核对内存与模型环境$/,
      "Inference exited ($1). Check memory and dependencies.",
    )
    .replace(
      /^不支持此模型的 (.+) 配置，请核对 M2 或 M3 结构$/,
      "Unsupported $1 setting. Check the model architecture.",
    )
    .replace(
      /^无法导入 (.+)，请检查启动器使用的 Python 环境$/,
      "Cannot import $1. Check the launcher Python environment.",
    )
    .replace(
      /^模型进程遇到 (.+)，请检查权重、设备和本机服务配置$/,
      "Model error ($1). Check weights, device and services.",
    )
    .replace(/^SP 范围 (\S+) 至 (\S+) (.+)$/, "SP range $1 to $2 $3")
    .replace(/^采集暂停，/, "Capture paused · ")
    .replace(
      /^步骤 (\d+) 无法展示，(.+)$/,
      (_, step, error) => "Cannot display step " + step + " · " + serverText(error),
    )
    .replace(
      /^会话 (\w+) 无法读取，(.+)$/,
      (_, id, error) => "Cannot read session " + id + " · " + serverText(error),
    )
}
