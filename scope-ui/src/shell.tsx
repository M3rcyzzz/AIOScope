import { type CSSProperties, type ReactNode, useEffect, useRef } from "react"
import { Menu } from "lucide-react"
import { SidebarHeader, SidebarProvider, SidebarTrigger, useSidebar } from "@tier0/ui/sidebar"

import { Tool } from "./ui"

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
