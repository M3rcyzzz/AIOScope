import { type CSSProperties, type ReactNode, useEffect, useRef } from "react"
import { Menu } from "lucide-react"
import { SidebarHeader, SidebarProvider, SidebarTrigger, useSidebar } from "@tier0/ui/sidebar"

import { tr, switchLanguage } from "./i18n"
import { Button, Tool } from "./ui"

const sizes = {
  "--sidebar-width": "var(--ds-shell-sidebar)",
  "--sidebar-width-icon": "var(--ds-shell-sidebar-collapsed)",
} as CSSProperties

export function ShellProvider({ children }: { children: ReactNode }) {
  return (
    <SidebarProvider defaultOpen={!window.matchMedia("(max-width: 1023px)").matches} style={sizes}>
      {children}
    </SidebarProvider>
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
          <Button
            variant="ghost"
            size="sm"
            className="size-8 p-0"
            title={tr("Switch to English", "切换到中文")}
            aria-label={tr("Switch to English", "切换到中文")}
            onClick={switchLanguage}
          >
            {tr("EN", "中文")}
          </Button>
        </>
      )}
      <SidebarTrigger className="size-8" title={tr("展开或收起导航", "Toggle navigation")} />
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
      <Tool
        ref={trigger}
        label={tr("打开导航", "Open navigation")}
        aria-expanded={openMobile}
        onClick={toggleSidebar}
      >
        <Menu />
      </Tool>
      AIO Scope<span>{page}</span>
    </div>
  )
}
