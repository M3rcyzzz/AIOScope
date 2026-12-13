import { useCallback, useEffect, useState } from "react"
import type { Frame, State } from "./data"
import type { Profile } from "./Mqtt"

const unauthorized = Symbol()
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
type ResponseState = { info?: State; frames: Frame[]; error?: string; locked?: boolean; switching?: boolean }
export function useFeed() {
  const [run, select] = useState("")
  const [token, auth] = useState("")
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
        setData({ frames: [], error: "未找到内嵌记录，请打开完整的 Scope 离线文件。" })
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
          headers: token ? { Authorization: "Bearer " + token } : {},
          signal: timeout.signal,
          cache: "no-store",
          redirect: "error",
        })
        if (res.status === 401) throw unauthorized
        if (!res.ok) throw new Error("服务返回 HTTP " + res.status)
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
            error: info.warning || "当前运行已离开缓存。正等待恢复，也可在侧栏切换实例。",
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
        if (e === unauthorized) {
          setData({ frames: [], locked: true, error: token ? "令牌无效或已更换。" : undefined })
          return
        }
        setData((d) => ({
          ...d,
          error:
            e instanceof Error && e.message.startsWith("服务")
              ? e.message
              : "与观测服务的连接中断，正在重连。",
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
  }, [run, token, retry])
  const trend = useCallback(
    async (episode: string, cv: number, mv: number, signal: AbortSignal) => {
      const query = new URLSearchParams({ episode, cv: String(cv), mv: String(mv) })
      const response = await fetch("/api/launcher/trend?" + query, {
        headers: { Authorization: "Bearer " + token },
        signal,
        redirect: "error",
        cache: "no-store",
      })
      if (!response.ok) throw new Error("趋势暂不可用")
      return (await response.json()).rows as TrendRow[]
    },
    [token],
  )
  return {
    ...data,
    trend,
    contract: useCallback(async (): Promise<import("./interfaceModel").Setup> => {
      const response = await fetch("/api/launcher/contract", {
        headers: { Authorization: "Bearer " + token },
        cache: "no-store",
        redirect: "error",
        signal: AbortSignal.timeout(12000),
      })
      if (!response.ok) throw new Error("无法取得接入资料，请检查当前接口和证书")
      return response.json()
    }, [token]),
    configure: async (
      body: object,
      revision: string,
      preview: boolean,
    ): Promise<import("./interfaceModel").Reply> => {
      if (!token || !data.info?.launcher?.siteEditable) throw new Error("当前不能修改接口")
      try {
        const response = await fetch("/api/launcher/site/" + (preview ? "plan" : "apply"), {
          method: "POST",
          headers: {
            Authorization: "Bearer " + token,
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
        if (!response.ok) throw new Error(result.error || "请核对接口配置")
        return result
      } catch (e) {
        if (e instanceof TypeError || e instanceof SyntaxError || e instanceof DOMException)
          throw new Error("没有收到结果。请先检查服务状态，凭据未保存时可在编辑接口中重新签发。")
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
      if (!data.info?.launcher || !token) throw new Error("请先连接模型启动器")
      const upload = action instanceof File
      const headers: Record<string, string> = {
        Authorization: "Bearer " + token,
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
        if (!response.ok) throw new Error(result.error || "请刷新后重试")
        return result
      } catch (e) {
        if (e instanceof TypeError || e instanceof DOMException || e instanceof SyntaxError)
          throw new Error("未收到操作结果，请核对进程状态后再操作")
        throw e
      } finally {
        clearTimeout(timer)
        if (!preview) setRetry((n) => n + 1)
      }
    },
    bundle: async (episode: string) => {
      if (!data.info?.launcher || !token || !/^[0-9a-f]{32}$/.test(episode))
        throw new Error("请选择已记录的会话")
      const response = await fetch("/api/launcher/bundle", {
        method: "POST",
        headers: {
          Authorization: "Bearer " + token,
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
            ? "另一个数据包正在生成。"
            : response.status === 413 || response.status === 504
              ? "会话超过浏览器打包限制，请在推理机上用 bundle 导出。"
              : "无法打包，请检查记录、依赖和剩余空间。",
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
      if (!data.info?.launcher || !token || !/^[0-9a-f]{32}$/.test(episode))
        throw new Error("请选择有 MQTT 记录的会话")
      const response = await fetch("/api/launcher/journal/" + episode, {
        headers: { Authorization: "Bearer " + token },
        redirect: "error",
        cache: "no-store",
      })
      if (!response.ok)
        throw new Error(
          response.status === 413
            ? "日志超过 128 MiB，请从工作目录下的 mqtt 文件夹取出完整文件。"
            : "无法读取此会话的 MQTT 记录。",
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
            headers: { Authorization: "Bearer " + token },
            signal: controller.signal,
            cache: "no-store",
            redirect: "error",
          },
        )
        if (!res.ok)
          throw new Error(
            res.status === 413
              ? "原始数据量过大，请缩小范围。"
              : res.status === 429
                ? "正在生成另一个诊断包，请稍后重试。"
                : res.status === 400
                  ? "该区间已离开窗口、含多样本或异常调用。请使用本机 pack 命令。"
                  : "打包失败，请检查连接、授权和存储空间。",
          )
        return await res.blob()
      } finally {
        clearTimeout(timer)
      }
    },
    selected: data.frames[0]?.run || run || data.info?.runs[0]?.run,
    reconnect: () => setRetry((n) => n + 1),
    unlock: (value: string) => {
      auth(value)
      setRetry((n) => n + 1)
    },
    switchRun: (id: string) => {
      if (id !== data.frames[0]?.run) {
        setData({ info: data.info, frames: [], switching: true })
        select(id)
        setRetry((n) => n + 1)
      }
    },
  }
}
