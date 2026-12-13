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

createRoot(document.getElementById("root")!).render(
  document.body.dataset.view === "flight" ? <Report /> : <App />,
)
