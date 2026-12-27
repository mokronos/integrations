/**
 * Draws stacked cost bars from `analyze.ts --json` output, one group per file or task.
 *
 *   bun run bench/chart.ts <out.svg> <title> <group label>=<summary.json>[:<task>] …
 */
import { readFileSync, writeFileSync } from "node:fs"
import { Schema } from "effect"
import { mean, Phase } from "./cost.ts"
import { Mode, TaskId } from "./tasks.ts"

const Summary = Schema.fromJsonString(
  Schema.Array(
    Schema.Struct({
      task: TaskId,
      mode: Mode,
      totals: Schema.Array(Schema.Struct({ dollars: Schema.Number })),
      phases: Schema.Array(Schema.Struct({ phase: Phase, dollars: Schema.Number }))
    })
  )
)

const modeNames = {
  native: "Native tool calling",
  search: "Tool search",
  code: "Code mode",
  cli: "CLI",
  gateway: "Gateway, i CLI",
  "gateway-search": "Gateway, tool search",
  "gateway-code": "Gateway, code mode"
} as const satisfies Record<Mode, string>

const parts = [
  { name: "Tool definitions up front", color: "#257de0", phases: ["start"] },
  { name: "Learning the tool", color: "#f47230", phases: ["learn"] },
  { name: "Using it and answering", color: "#00b894", phases: ["failed", "work", "answer"] }
] as const satisfies ReadonlyArray<{ name: string; color: string; phases: ReadonlyArray<Phase> }>

const [target, title, ...sources] = process.argv.slice(2)
if (target === undefined || title === undefined || sources.length === 0)
  throw new Error("usage: chart.ts <out.svg> <title> <label>=<summary.json>[:<task>] …")

const groups = sources.map((source) => {
  const [label = "", place = ""] = source.split("=")
  const [file = "", task] = place.split(":")
  const rows = Schema.decodeUnknownSync(Summary)(readFileSync(file, "utf8"))
  return { label, rows: rows.filter((row) => task === undefined || row.task === task) }
})

const width = 820
const labels = 190
const plot = width - labels - 80
const bar = 16
const step = 24
const cents = (dollars: number) => dollars * 100
const largest = Math.max(
  ...groups.flatMap(({ rows }) => rows.map((row) => cents(mean(row.totals.map((total) => total.dollars)))))
)
const tick = largest > 12 ? 5 : largest > 5 ? 2 : 1
const scale = (value: number) => (value / largest) * plot
const escape = (text: string) => text.replaceAll("&", "&amp;").replaceAll("<", "&lt;")

let y = 84
const drawn = groups.map(({ label, rows }) => {
  const heading = `<text x="20" y="${y}" class="group">${escape(label)}</text>`
  y += 12
  const bars = rows.map((row) => {
    let x = labels
    const segments = parts.map((part) => {
      const phases: ReadonlyArray<Phase> = part.phases
      const value = row.phases
        .filter(({ phase }) => phases.includes(phase))
        .reduce((sum, { dollars }) => sum + cents(dollars), 0)
      const size = scale(value)
      const segment =
        size < 2.5
          ? ""
          : `<rect x="${x.toFixed(1)}" y="${y}" width="${(size - 2).toFixed(1)}" height="${bar}" fill="${part.color}"/>`
      x += size
      return segment
    })
    const total = cents(mean(row.totals.map(({ dollars }) => dollars)))
    const line =
      `<text x="${labels - 10}" y="${y + 12}" class="row">${modeNames[row.mode]}</text>${segments.join("")}` +
      `<text x="${(x + 6).toFixed(1)}" y="${y + 12}" class="value">${total.toFixed(1)}¢</text>`
    y += step
    return line
  })
  y += 26
  return heading + bars.join("")
})
const bottom = y - 26
const grid = Array.from({ length: Math.floor(largest / tick) + 1 }, (_, index) => index * tick).map(
  (value) =>
    `<line x1="${labels + scale(value)}" x2="${labels + scale(value)}" y1="70" y2="${bottom}" stroke="#e5e5e5"/>` +
    `<text x="${labels + scale(value)}" y="${bottom + 16}" class="tick">${value}¢</text>`
)
let legendAt = 20
const legend = parts.map((part) => {
  const entry =
    `<rect x="${legendAt}" y="42" width="10" height="10" rx="2" fill="${part.color}"/>` +
    `<text x="${legendAt + 16}" y="51" class="legend">${part.name}</text>`
  legendAt += 40 + part.name.length * 6.6
  return entry
})

writeFileSync(
  target,
  `<svg xmlns="http://www.w3.org/2000/svg" viewBox="0 0 ${width} ${bottom + 30}" width="${width}" font-family="system-ui, sans-serif">
<style>text{fill:#191919;font-size:12px}.title{font-size:16px;font-weight:600}.group{font-weight:600;font-size:13px}.row{text-anchor:end;fill:#666}.value{font-variant-numeric:tabular-nums}.tick{text-anchor:middle;fill:#666;font-size:11px}.legend{fill:#666}</style>
<rect width="100%" height="100%" fill="#ffffff"/>
<text x="20" y="26" class="title">${escape(title)}</text>
${legend.join("")}
${grid.join("")}
${drawn.join("\n")}
</svg>
`
)
