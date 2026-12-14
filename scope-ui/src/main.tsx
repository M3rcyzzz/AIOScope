import { createRoot } from "react-dom/client"
import "@fontsource/ibm-plex-sans/latin-400.css"
import "@fontsource/ibm-plex-sans/latin-500.css"
import "@fontsource/ibm-plex-sans/latin-600.css"
import "@fontsource/ibm-plex-mono/latin-400.css"
import "./theme.scss"
import "./style.css"
import "./report.css"
import App from "./App"
import Report from "./Report"

import { useSyncExternalStore, useLayoutEffect } from "react"
import { locale, subscribe, tr } from "./i18n"

function Root() {
  const language = useSyncExternalStore(subscribe, locale)
  useLayoutEffect(() => {
    document.documentElement.lang = language
    document.title =
      "AIO Scope · " +
      (document.body.dataset.view === "flight"
        ? tr("推理报告", "Inference report")
        : tr("推理观测", "Inference monitor"))
  }, [language])
  return document.body.dataset.view === "flight" ? <Report /> : <App />
}

createRoot(document.getElementById("root")!).render(<Root />)
