// Tier0 01-tokens / color / base → auxiliary. Reserved for multi-series plots.
export const palette = [
  "var(--series-blue)",
  "var(--series-orange)",
  "var(--series-cyan)",
  "var(--series-violet)",
]

// Preserve the ordering of the endpoints even when multiple action traces
// coincide. Keep the short leader lines and labels inside the plot.
export function labelPositions(points: { index: number; y: number }[], top: number, bottom: number) {
  const rows = [...points].sort((a, b) => a.y - b.y)
  const gap = Math.min(16, (bottom - top) / Math.max(1, rows.length - 1))
  let last = top - gap
  return rows.map((p, i) => {
    last = Math.min(bottom - gap * (rows.length - 1 - i), Math.max(p.y, last + gap))
    return { ...p, labelY: last }
  })
}
