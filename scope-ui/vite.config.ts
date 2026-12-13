import { defineConfig } from "vite"
import react from "@vitejs/plugin-react"
import tailwindcss from "@tailwindcss/vite"
import { resolve } from "node:path"
import { copyFileSync, readFileSync, writeFileSync } from "node:fs"

const out = resolve("../aio_scope/static")
const apiPort = process.env.AIO_SCOPE_API_PORT || "8765"
if (!/^\d{1,5}$/.test(apiPort) || +apiPort < 1 || +apiPort > 65535) throw new Error("Invalid Scope port")
// Preserve the browser Host so the loopback service can verify Origin on mutations.
const api = { target: "http://127.0.0.1:" + apiPort, changeOrigin: false }
export default defineConfig({
  publicDir: "build/public",
  plugins: [
    react(),
    tailwindcss(),
    {
      name: "offline-licenses",
      apply: "build",
      closeBundle() {
        // Keep generated notices stable across git checkouts (the repository
        // uses LF even when a dependency ships a mix of LF and CRLF).
        for (const name of ["fonts.txt", "licenses.txt"]) {
          const target = resolve(out, name)
          const source = name === "fonts.txt" ? "build/fonts.txt" : target
          const text = readFileSync(source, "utf8")
            .replace(/\r\n?/g, "\n")
            .replace(/[ \t]+$/gm, "")
          writeFileSync(target, text.trimEnd() + "\n")
        }
        copyFileSync("../LICENSE", resolve(out, "LICENSE.txt"))
      },
    },
  ],
  resolve: {
    alias: {
      "@tier0/ui": resolve("build/ui/components/ui"),
      "@tier0/components": resolve("build/ui/components"),
      "@tier0/hooks": resolve("build/hooks/src/use-mobile.ts"),
      "@tier0/utils": resolve("build/utils/src/shadcn.ts"),
      "next-intl": resolve("src/translate.ts"),
    },
  },
  server: { proxy: { "/api": api, "/replay-assets.txt": api } },
  build: { outDir: out, emptyOutDir: true, license: { fileName: "licenses.txt" } },
})
