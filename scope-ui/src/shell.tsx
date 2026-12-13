import {
  type CSSProperties,
  type ReactNode,
  createContext,
  useContext,
  useEffect,
  useLayoutEffect,
  useRef,
  useState,
} from "react"
import { Menu, Moon, Sun } from "lucide-react"
import {
  SidebarHeader,
  SidebarMenuButton,
  SidebarMenuItem,
  SidebarProvider,
  SidebarTrigger,
  useSidebar,
} from "@tier0/ui/sidebar"

import { Tool } from "./ui"

const sizes = {
  "--sidebar-width": "var(--ds-shell-sidebar)",
  "--sidebar-width-icon": "var(--ds-shell-sidebar-collapsed)",
} as CSSProperties

const Theme = createContext({ dark: false, toggle: () => {} })

export function ShellProvider({ children }: { children: ReactNode }) {
  const [dark, setDark] = useState(() => {
    const preferred = window.matchMedia("(prefers-color-scheme: dark)").matches
    try {
      return (localStorage.getItem("aio-scope-theme") ?? (preferred ? "dark" : "light")) === "dark"
    } catch {
      return preferred
    }
  })
  useLayoutEffect(() => {
    document.documentElement.classList.toggle("dark", dark)
  }, [dark])
  function change() {
    setDark(!dark)
    try {
      localStorage.setItem("aio-scope-theme", dark ? "light" : "dark")
    } catch {
      // File viewers can disallow persistent storage.
    }
  }
  return (
    <Theme.Provider value={{ dark, toggle: change }}>
      <SidebarProvider defaultOpen={!window.matchMedia("(max-width: 1023px)").matches} style={sizes}>
        {children}
      </SidebarProvider>
    </Theme.Provider>
  )
}

export function WorkspaceHeader() {
  const { isMobile, state } = useSidebar()
  return (
    <SidebarHeader className="brand">
      {(state !== "collapsed" || isMobile) && (
        <>
          <img
            src={document.querySelector<HTMLLinkElement>('link[rel="icon"]')?.href}
            width={24}
            height={24}
            alt=""
          />
          <strong>AIO Scope</strong>
        </>
      )}
      <SidebarTrigger className="size-8" title="展开或收起导航" />
    </SidebarHeader>
  )
}

export function MobileBar({ page }: { page: string }) {
  const { openMobile, toggleSidebar } = useSidebar()
  const trigger = useRef<HTMLButtonElement>(null)
  const wasOpen = useRef(false)
  useEffect(() => {
    const closed = wasOpen.current && !openMobile
    wasOpen.current = openMobile
    if (!closed) return
    const id = requestAnimationFrame(() => {
      if (!document.querySelector('[role="dialog"]:not([data-mobile])'))
        trigger.current?.focus({ preventScroll: true })
    })
    return () => cancelAnimationFrame(id)
  }, [openMobile])
  return (
    <div className="mobilebar">
      <Tool ref={trigger} label="打开导航" aria-expanded={openMobile} onClick={toggleSidebar}>
        <Menu />
      </Tool>
      AIO Scope<span>{page}</span>
    </div>
  )
}

export function ThemeItem() {
  const { setOpenMobile } = useSidebar()
  const { dark, toggle } = useContext(Theme)
  const change = () => {
    toggle()
    setOpenMobile(false)
  }
  const label = dark ? "浅色模式" : "深色模式"
  return (
    <SidebarMenuItem>
      <SidebarMenuButton tooltip={label} title={label} aria-label="切换主题" onClick={change}>
        {dark ? <Sun /> : <Moon />}
        <span>{label}</span>
      </SidebarMenuButton>
    </SidebarMenuItem>
  )
}
