// Stage only the Tier0 components used here. UI sources stay outside the Python distribution.
import { existsSync, mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs"
import { resolve, dirname } from "node:path"
import subsetFont from "subset-font"
import { writeTokens } from "./tier0.mjs"
const root = resolve(process.env.TIER0_DESIGN_ROOT || "../../Tier0-Design-System")
const from = resolve(root, "02-components/packages")
function copy(file) {
  const dest = resolve("build", file)
  // Replacing a mounted React context during another build breaks live consumers.
  const source = readFileSync(resolve(from, file))
  if (existsSync(dest) && source.equals(readFileSync(dest))) return
  mkdirSync(dirname(dest), { recursive: true })
  writeFileSync(dest, source)
}
for (const name of [
  "alert",
  "sidebar",
  "sheet",
  "dialog",
  "table",
  "tooltip",
  "skeleton",
  "input",
  "textarea",
  "button",
  "card",
  "progress",
  "select",
  "slider",
  "tabs",
  "separator",
]) {
  copy("ui/components/ui/" + name + ".tsx")
}
for (const file of ["cn-tabs.tsx", "ant-tag/index.tsx", "ant-tag/style.module.scss"])
  copy("ui/components/" + file)
for (const name of ["variables.scss", "themes.scss", "tailwind.css"]) copy("theme/src/" + name)
copy("utils/src/shadcn.ts")
copy("hooks/src/use-mobile.ts")
writeTokens(root)
const fonts = [
  "@fontsource-variable/inter/LICENSE",
  "@fontsource/ibm-plex-mono/LICENSE",
  "@fontsource/ibm-plex-sans/LICENSE",
  "@ibm/plex-sans-sc/LICENSE.txt",
]
writeFileSync(
  "build/fonts.txt",
  fonts.map((f) => f + "\n" + readFileSync("node_modules/" + f, "utf8")).join("\n"),
)

// Subset the heavier weights to the actual UI and bundled examples. Regular
// has full SC coverage for arbitrary user-supplied industrial channel names.
const copyText =
  readdirSync("src", { recursive: true })
    .filter((f) => /\.tsx?$/.test(f))
    .map((f) => readFileSync("src/" + f, "utf8"))
    .join("") +
  readFileSync("../aio/flight/report.py", "utf8")
for (const face of ["Medium", "SemiBold"]) {
  const font = readFileSync(
    "node_modules/@ibm/plex-sans-sc/fonts/complete/woff2/hinted/IBMPlexSansSC-" + face + ".woff2",
  )
  const text = copyText.replace(/[\u0000-\u00ff]/g, "")
  writeFileSync("build/" + face + ".woff2", await subsetFont(font, text, { targetFormat: "woff2" }))
}
