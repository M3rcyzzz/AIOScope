// Resolve the design system's DTCG references once at build time. No palette is
// maintained in Scope. The installed app and every offline document share this CSS.
import { mkdirSync, readFileSync, writeFileSync, readdirSync } from "node:fs"
import { resolve } from "node:path"

export function writeTokens(root) {
  const read = (name) => JSON.parse(readFileSync(resolve(root, "01-tokens", name + ".json"), "utf8"))
  const base = Object.assign(
    {},
    ...["color/base", "typography", "spacing", "layout", "radius", "shadow", "motion"].map(read),
  )
  const entries = (group) => Object.entries(group).filter(([key]) => !key.startsWith("$"))
  function value(raw) {
    if (typeof raw !== "string" || !raw.startsWith("{")) return raw
    const token = raw
      .slice(1, -1)
      .split(".")
      .reduce((o, key) => o?.[key], base)
    if (token?.$value == null) throw new Error("Unresolved design token " + raw)
    return value(token.$value)
  }
  function vars(group, prefix = "") {
    return entries(group)
      .map(([key, token]) => "  --" + prefix + key + ": " + value(token.$value) + ";")
      .join("\n")
  }
  const css = []
  for (const mode of ["light", "dark"]) {
    const { surface, brand, status, extended } = read("color/" + mode).color
    css.push(mode === "light" ? ":root {" : ":root.dark {", "  color-scheme: " + mode + ";")
    css.push(vars(surface), vars(brand), vars(status))
    for (const key of ["text-secondary", "text-tertiary", "bg-tertiary", "bg-accent", "text-placeholder"])
      css.push("  --tier0-" + key + ": " + value(extended[key].$value) + ";")
    css.push("}")
  }
  css.push(":root {")
  for (const [name, group] of entries(base.color.auxiliary))
    css.push("  --series-" + name + ": " + value(group[500].$value) + ";")
  for (const key of ["space", "radius", "shadow", "width", "shell", "duration"])
    css.push(vars(base[key], "ds-" + key + "-"))
  css.push(vars(base.size, "ds-"), vars(base.semantic, "ds-"))
  for (const family of ["display", "sans", "mono"]) {
    const stack = base.font.family[family].$value.map((name) =>
      name.includes(" ") ? JSON.stringify(name) : name,
    )
    css.push("  --ds-" + family + ": " + stack.join(", ") + ";")
  }
  for (const [key, token] of entries(base.typography.product)) {
    const t = token.$value,
      face = t.fontFamily.slice(13, -1)
    css.push(
      "  --ds-" +
        key +
        ": " +
        value(t.fontWeight) +
        " " +
        t.fontSize +
        "/" +
        t.lineHeight +
        " var(--ds-" +
        face +
        ");",
    )
  }
  for (const kind of ["hover", "disclosure", "panel", "data"]) {
    const rule = base.surface[kind].$value
    const key = "--ds-" + kind
    css.push("  " + key + "-duration: " + value(rule.duration) + ";")
    for (const phase of ["enter", "exit"]) {
      css.push("  " + key + "-" + phase + ": cubic-bezier(" + value(rule[phase]).join(",") + ");")
    }
    if (rule.exitDuration) css.push("  " + key + "-exit-duration: " + value(rule.exitDuration) + ";")
  }
  css.push("}")
  writeFileSync("build/tokens.css", css.join("\n") + "\n")

  // AIO's existing mark has a fixed identity, including on dark surfaces.
  // Bake the same colour tokens into the external SVG and the offline data URL.
  const svg = readFileSync("public/icon.svg", "utf8")
  const mark = svg.replace(/\{color\.brand\.[a-z0-9-]+\}/g, (name) => value(name))
  if (!/^(?:[^{}]*)$/.test(mark) || /(?:fill|stroke)="(?!\{color\.brand\.)/.test(svg)) {
    throw new Error("Use a Tier0 brand reference in public/icon.svg")
  }
  mkdirSync("build/public", { recursive: true })
  writeFileSync("build/public/icon.svg", mark)
  checkPaints()
}

// Check owned sources, excluding generated tokens and upstream components.
function checkPaints() {
  const literal = /#[\da-f]{3,8}\b|\b(?:rgba?|hsla?|hwb|oklch|oklab|lch|lab|color|color-mix|light-dark)\s*\(/i
  const named =
    /(?:color|background|stroke|fill)\s*[:=]\s*["']?(?!var\(|transparent\b|currentcolor\b|none\b|inherit\b|initial\b|unset\b|revert\b)[a-z]+(?=\s*(?:!important\s*)?[;}"'])/i
  const utility =
    /\b(?:text|bg|border|fill|stroke|ring|outline|shadow|accent|caret|from|to|via|decoration)-(?:white\b|black\b|[a-z]+-\d{2,3}\b)|\bdark:(?:bg-|text-|border-|shadow-|fill-|stroke-)/i
  const paths = readdirSync("src", { recursive: true }).filter((f) => /\.(?:[cm]?[jt]sx?|s?css|svg)$/.test(f))
  for (const path of ["index.html", ...paths.map((p) => "src/" + p)]) {
    const source = readFileSync(path, "utf8")
    const violation = source.match(literal) || source.match(named) || source.match(utility)
    if (violation) {
      const line = source.slice(0, violation.index).split("\n").length
      throw new Error(path + ":" + line + " use a Tier0 semantic token instead of " + violation[0])
    }
  }
}
