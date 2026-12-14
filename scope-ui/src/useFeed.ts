import { tr, serverText } from "./i18n"
import { useCallback, useEffect, useState } from "react"
import type { Frame, State } from "./data"
import type { Profile } from "./Mqtt"

const viewHeaders = { "X-Scope-View": location.pathname === "/monitor" ? "monitor" : "workbench" }
const unavailable = Symbol()
export type TrendRow = [
  number,
  number,
  number | null,
  number | null,
  number,
  number | null,
  number | null,
  number | null,
]
type ResponseState = { info?: State; frames: Frame[]; error?: string; switching?: boolean }
export function useFeed() {
  const [run, select] = useState("")
  const [retry, setRetry] = useState(0)
  const [data, setData] = useState<ResponseState>({ frames: [] })
  useEffect(() => {
    // Only explicit single-file exports read embedded data. Never fall back to a server.
    if (location.protocol === "file:") {
      try {
        const demo = document.getElementById("scope-demo")
        const recording = JSON.parse((demo ?? document.getElementById("scope-clip"))?.textContent || "")
        const sets: Frame[][] = demo
          ? [recording.m3, recording.legacy].filter((f) => f?.length)
          : [recording.frames]
        const frames = sets.find((row) => row[0].run === run) || sets[0]
        if (!frames?.length) throw new Error("empty")
        const runs = sets.map((row) => ({
          ...row[row.length - 1],
          count: row.length,
          first: row[0].seq,
          age: 0,
        }))
        setData({
          frames,
          info: {
            demo: !!demo,
            replay: !demo,
            rejected: 0,
            runs,
            source: demo ? "simulation" : recording.source,
            notes: demo ? [] : recording.notes,
          },
        })
      } catch {
        setData({
          frames: [],
          error: tr(
            "未找到内嵌记录，请打开完整的 Scope 离线文件。",
            "Missing recording. Open the complete Scope offline file.",
          ),
        })
      }
      return
    }
    let ended = false
    let timer = 0
    const controller = new AbortController()
    const read = async <T>(path: string): Promise<T> => {
      const timeout = new AbortController()
      const abort = () => timeout.abort()
      controller.signal.addEventListener("abort", abort)
      const id = setTimeout(abort, 5000)
      try {
        const res = await fetch("/api/" + path, {
          headers: viewHeaders,
          signal: timeout.signal,
          cache: "no-store",
          redirect: "error",
        })
        if (res.status === 401 || res.status === 403) throw unavailable
        if (!res.ok) throw new Error("HTTP " + res.status)
        return await res.json()
      } finally {
        clearTimeout(id)
        controller.signal.removeEventListener("abort", abort)
      }
    }
    let selected = run
    let revision: string | undefined
    let first: number | undefined
    let frames: Frame[] = []
    let source = ""
    async function poll() {
      let delay = 1000
      try {
        const info = await read<State>("runs")
        if (ended) return
        const mode = info.launcher?.monitor
          ? "monitor"
          : info.demo
            ? "demo"
            : info.replay
              ? "file"
              : info.flight
                ? "journal"
                : "live"
        if (source && mode !== source) {
          frames = []
          selected = ""
        }
        source = mode
        if (!selected) selected = info.runs[0]?.run || ""
        const current = info.runs.find((r) => r.run === selected)
        if (!current && selected) {
          // Keep the last window visible. Never switch to another process without the viewer's choice.
          setData({
            info,
            frames,
            error:
              serverText(info.warning || "") ||
              tr(
                "当前运行已离开缓存。正等待恢复，也可在侧栏切换实例。",
                "Session no longer cached. Waiting for data. You can select another session.",
              ),
          })
          timer = window.setTimeout(poll, 1000)
          return
        }
        if (current && current.seq > 0) {
          const last = frames.at(-1)
          if (!last || last.seq !== current.seq || current.first !== first || revision !== current.revision) {
            // Walk bounded pages backwards for large frames. No stale data is joined across runs.
            let after =
              last && last.seq <= current.seq && first != null && current.first >= first ? last.seq : 0
            if (revision !== current.revision)
              after =
                revision && revision === current.previousRevision && current.revisedFrom
                  ? Math.min(after, current.revisedFrom - 1)
                  : 0
            let page: Frame[] = []
            let before = "&before=" + (current.seq + 1)
            do {
              const part = await read<{ frames: Frame[] }>(
                "frames?limit=1200&run=" + current.run + "&after=" + after + before,
              )
              if (ended) return
              if (!part.frames.length) break
              page = part.frames.concat(page)
              before = "&before=" + page[0].seq
            } while (page[0].seq > Math.max(current.first, after + 1) && page.length < 1200)
            frames = (after ? frames.filter((f) => f.seq >= current.first && f.seq <= after) : [])
              .concat(page)
              .slice(-1200)
            revision = current.revision
            first = current.first
          }
          delay = Math.max(250, Math.min(1000, current.period * 500))
        } else frames = []
        if (
          info.launcher &&
          (["loading", "starting", "stopping"].includes(info.launcher.job.phase) ||
            (["mqtt", "http", "acquire"].includes(info.launcher.job.mode || "") &&
              info.launcher.job.phase === "running"))
        )
          delay = 350
        setData({ info, frames })
        if (info.demo || info.replay) return
      } catch (e) {
        if (ended) return
        if (e === unavailable) {
          setData({
            frames: [],
            error: tr("请从本机工作台地址打开 Scope。", "Open Scope from its local workbench URL."),
          })
          return
        }
        setData((d) => ({
          ...d,
          error:
            e instanceof Error && e.message.startsWith("HTTP ")
              ? e.message
              : tr("与观测服务的连接中断，正在重连。", "Connection lost. Reconnecting…"),
        }))
        delay = 2000
      }
      if (!ended) timer = window.setTimeout(poll, delay)
    }
    poll()
    return () => {
      ended = true
      controller.abort()
      clearTimeout(timer)
    }
  }, [run, retry])
  const trend = useCallback(async (episode: string, cv: number, mv: number, signal: AbortSignal) => {
    const query = new URLSearchParams({ episode, cv: String(cv), mv: String(mv) })
    const response = await fetch("/api/launcher/trend?" + query, {
      headers: viewHeaders,
      signal,
      redirect: "error",
      cache: "no-store",
    })
    if (!response.ok) throw new Error(tr("趋势暂不可用", "Trend unavailable"))
    return (await response.json()).rows as TrendRow[]
  }, [])
  return {
    ...data,
    trend,
    contract: useCallback(async (): Promise<import("./interfaceModel").Setup> => {
      const response = await fetch("/api/launcher/contract", {
        headers: viewHeaders,
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(12000),
      })
      if (!response.ok)
        throw new Error(
          tr(
            "无法取得接入资料，请检查当前接口和证书",
            "Connection details unavailable. Check the interface and certificate.",
          ),
        )
      return response.json()
    }, []),
    vfDraft: useCallback(
      async (revision?: string, body?: string): Promise<{ revision: string; draft: unknown }> => {
        const response = await fetch("/api/launcher/vfsdk", {
          method: body ? "POST" : "GET",
          headers:
            body && revision
              ? {
                  ...viewHeaders,
                  "X-Scope-Action": "launcher",
                  "X-Scope-Revision": revision,
                  "Content-Type": "application/json",
                }
              : viewHeaders,
          body,
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(12000),
        })
        if (response.status === 409)
          throw new Error(
            tr(
              "草稿已在其他页面更新。请先导出当前修改，再重新读取。",
              "This draft changed elsewhere. Export your edits before reloading.",
            ),
          )
        const result = await response.json()
        if (!response.ok)
          throw new Error(serverText(result.error || "") || tr("请核对离线草稿", "Check the offline draft."))
        return result
      },
      [],
    ),
    configure: async (
      body: object,
      revision: string,
      preview: boolean,
    ): Promise<import("./interfaceModel").Reply> => {
      if (!data.info?.launcher?.siteEditable)
        throw new Error(tr("当前不能修改接口", "The interface is currently locked."))
      try {
        const response = await fetch("/api/launcher/site/" + (preview ? "plan" : "apply"), {
          method: "POST",
          headers: {
            ...viewHeaders,
            "X-Scope-Action": "launcher",
            "X-Scope-Revision": revision,
            "Content-Type": "application/json",
          },
          body: JSON.stringify(body),
          cache: "no-store",
          redirect: "error",
          signal: AbortSignal.timeout(30000),
        })
        const result = await response.json()
        if (!response.ok)
          throw new Error(
            serverText(result.error || "") || tr("请核对接口配置", "Check the interface configuration."),
          )
        return result
      } catch (e) {
        if (e instanceof TypeError || e instanceof SyntaxError || e instanceof DOMException)
          throw new Error(
            tr(
              "没有收到结果。请先检查服务状态，凭据未保存时可在编辑接口中重新签发。",
              "No response. Check service status. Reissue credentials in the interface editor if needed.",
            ),
          )
        throw e
      } finally {
        if (!preview) setRetry((n) => n + 1)
      }
    },
    launch: async (
      action: Record<string, unknown> | File,
      profileRevision?: string,
      preview = false,
    ): Promise<{ id?: string; site?: Profile }> => {
      if (!data.info?.launcher)
        throw new Error(tr("请先连接模型启动器", "Connect to the model launcher first."))
      const upload = action instanceof File
      const headers: Record<string, string> = {
        ...viewHeaders,
        "X-Scope-Action": "launcher",
        "Content-Type": upload && !profileRevision ? "application/octet-stream" : "application/json",
      }
      if (profileRevision) headers["X-Scope-Revision"] = profileRevision
      else if (upload) headers["X-Scope-Name"] = encodeURIComponent(action.name)
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), upload && !profileRevision ? 600000 : 10000)
      try {
        const response = await fetch(
          profileRevision
            ? preview
              ? "/api/launcher/site/preview"
              : "/api/launcher/site"
            : upload
              ? "/api/launcher/import"
              : "/api/launcher",
          {
            method: "POST",
            headers,
            redirect: "error",
            signal: controller.signal,
            cache: "no-store",
            body: upload ? action : JSON.stringify({ revision: data.info.launcher.revision, ...action }),
          },
        )
        const result = await response.json()
        if (!response.ok)
          throw new Error(serverText(result.error || "") || tr("请刷新后重试", "Refresh and try again."))
        return result
      } catch (e) {
        if (e instanceof TypeError || e instanceof DOMException || e instanceof SyntaxError)
          throw new Error(
            tr(
              "未收到操作结果，请核对进程状态后再操作",
              "No response. Check the process status before retrying.",
            ),
          )
        throw e
      } finally {
        clearTimeout(timer)
        if (!preview) setRetry((n) => n + 1)
      }
    },
    bundle: async (episode: string) => {
      if (!data.info?.launcher || !/^[0-9a-f]{32}$/.test(episode))
        throw new Error(tr("请选择已记录的会话", "Select a recorded session."))
      const response = await fetch("/api/launcher/bundle", {
        method: "POST",
        headers: {
          ...viewHeaders,
          "X-Scope-Action": "launcher",
          "Content-Type": "application/json",
        },
        body: JSON.stringify({ episode }),
        redirect: "error",
        cache: "no-store",
      })
      if (!response.ok)
        throw new Error(
          response.status === 429
            ? tr("另一个数据包正在生成。", "Another export is in progress.")
            : response.status === 413 || response.status === 504
              ? tr(
                  "会话超过浏览器打包限制，请在推理机上用 bundle 导出。",
                  "Session too large for the browser. Use bundle on the inference host.",
                )
              : tr(
                  "无法打包，请检查记录、依赖和剩余空间。",
                  "Export failed. Check records, dependencies and free space.",
                ),
        )
      return {
        blob: await response.blob(),
        actions: response.headers.get("X-Scope-Actions"),
        steps: Number(response.headers.get("X-Scope-Steps") || 0),
        protocol: response.headers.get("X-Scope-Protocol"),
        active: response.headers.get("X-Scope-Open") === "1",
      }
    },
    journal: async (episode: string) => {
      if (!data.info?.launcher || !/^[0-9a-f]{32}$/.test(episode))
        throw new Error(tr("请选择有 MQTT 记录的会话", "Select a session with MQTT records."))
      const response = await fetch("/api/launcher/journal/" + episode, {
        headers: viewHeaders,
        redirect: "error",
        cache: "no-store",
      })
      if (!response.ok)
        throw new Error(
          response.status === 413
            ? tr(
                "日志超过 128 MiB，请从工作目录下的 mqtt 文件夹取出完整文件。",
                "Log exceeds 128 MiB. Get the full file from the mqtt working folder.",
              )
            : tr("无法读取此会话的 MQTT 记录。", "Cannot read MQTT records for this session."),
        )
      return response.blob()
    },
    incident: async (frames: Frame[]) => {
      const first = frames[0],
        last = frames.at(-1)!
      const controller = new AbortController()
      const timer = setTimeout(() => controller.abort(), 30000)
      try {
        const res = await fetch(
          "/api/pack?run=" + first.run + "&after=" + (first.seq - 1) + "&before=" + (last.seq + 1),
          {
            headers: viewHeaders,
            signal: controller.signal,
            cache: "no-store",
            redirect: "error",
          },
        )
        if (!res.ok)
          throw new Error(
            res.status === 413
              ? tr("原始数据量过大，请缩小范围。", "Too much raw data. Select a shorter range.")
              : res.status === 429
                ? tr(
                    "正在生成另一个诊断包，请稍后重试。",
                    "Another diagnostic export is in progress. Try again later.",
                  )
                : res.status === 400
                  ? tr(
                      "该区间已离开窗口、含多样本或异常调用。请使用本机 pack 命令。",
                      "Range expired, batched or contains failed calls. Use the local pack command.",
                    )
                  : tr(
                      "打包失败，请检查连接、授权和存储空间。",
                      "Export failed. Check the connection, permissions and free space.",
                    ),
          )
        return await res.blob()
      } finally {
        clearTimeout(timer)
      }
    },
    selected: data.frames[0]?.run || run || data.info?.runs[0]?.run,
    reconnect: () => setRetry((n) => n + 1),
    switchRun: (id: string) => {
      if (id !== data.frames[0]?.run) {
        setData({ info: data.info, frames: [], switching: true })
        select(id)
        setRetry((n) => n + 1)
      }
    },
  }
}
