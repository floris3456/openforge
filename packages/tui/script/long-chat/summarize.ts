// Sums up a series.sh folder: per home, the median over its rounds of each figure drive.ts measured, as a Markdown
// table, to stdout.
// Usage: bun summarize.ts <series dir> [name=label ...]
import { readdirSync } from "node:fs"
import path from "node:path"

const dir = process.argv[2]!
const labels = new Map(process.argv.slice(3).map((item) => item.split("=") as [string, string]))
type Stats = {
  median: number | null
  p90: number | null
  max: number | null
  over100?: number
  total?: number
  stalls?: number
}
type Result = {
  name: string
  keys: { idle: Stats; streaming: Stats }
  writeGaps: Stats
  stalls: { idle: Stats; streaming: Stats }
}
const results = readdirSync(dir, { withFileTypes: true })
  .filter((entry) => entry.isDirectory())
  .map((entry) => path.join(dir, entry.name, "result.json"))
const loaded = (
  await Promise.all(
    results.map((file) =>
      Bun.file(file)
        .json()
        .catch(() => undefined),
    ),
  )
).filter((item): item is Result => item !== undefined)
const median = (values: (number | null | undefined)[]) => {
  const sorted = values.filter((value): value is number => typeof value === "number").toSorted((a, b) => a - b)
  return sorted.length ? sorted[Math.floor(sorted.length / 2)]! : NaN
}
const names = [...new Set(loaded.map((item) => item.name))]
const order = labels.size ? [...labels.keys()].filter((name) => names.includes(name)) : names
const rows = order.map((name) => {
  const runs = loaded.filter((item) => item.name === name)
  const pick = (read: (item: Result) => number | null | undefined) => median(runs.map(read))
  return [
    labels.get(name) ?? name,
    runs.length,
    pick((item) => item.keys.idle.median),
    pick((item) => item.keys.streaming.median),
    pick((item) => item.keys.streaming.p90),
    pick((item) => item.keys.streaming.max),
    pick((item) => item.writeGaps.over100),
    pick((item) => item.writeGaps.max),
    pick((item) => item.stalls.streaming.total),
    pick((item) => item.stalls.streaming.over100),
    pick((item) => item.stalls.streaming.max),
  ]
})
const header = [
  "Chat",
  "Rounds",
  "Key, idle: median ms",
  "Key, streaming: median ms",
  "p90 ms",
  "max ms",
  "Screen gaps ≥ 100 ms",
  "Longest gap ms",
  "Main thread held, ms",
  "Holds ≥ 100 ms",
  "Longest hold ms",
]
console.log(`| ${header.join(" | ")} |\n|${header.map(() => "---").join("|")}|`)
rows.forEach((row) =>
  console.log(`| ${row.map((value) => (typeof value === "number" ? Math.round(value) : value)).join(" | ")} |`),
)
