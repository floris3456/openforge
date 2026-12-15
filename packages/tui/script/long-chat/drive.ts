// Drives the TUI of a home made by home.sh in a terminal of its own and measures it. Phases, each optional before the
// measured turn:
// - --all: load the whole transcript (the "First message" key), then End back to the latest message, as a window
//   open on the chat for its whole life holds it; with --stay it stays at the top instead;
// - --long N: one turn of N quick steps, each with about 30 KB of command output (the fake model's [fast]), as a
//   window open for days has streamed;
// then 20 keys typed idle, and a measured turn of --steps steps (6) with 20 keys typed while it streams.
// Measures: how long a key takes to reach the screen, the gaps between screen writes while the turn streams, the
// main thread's holds of 20 ms or more and its CPU time during the turn, and its memory after a full collection,
// before and after the turn (lag.ts). Writes <out>/result.json, keys.jsonl and lag.jsonl; with PROF=1 in the
// environment also <out>/tui.cpuprofile.
// Usage: bun drive.ts <root> <name> <port> <out> [--all [--stay]] [--long N] [--steps N] [--keys N]
import { appendFileSync, existsSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"

const [root, name, port, out] = process.argv.slice(2) as [string, string, string, string]
const flag = (key: string, fallback: number) => {
  const index = process.argv.indexOf(key)
  return index === -1 ? fallback : Number(process.argv[index + 1])
}
const all = process.argv.includes("--all")
const stay = process.argv.includes("--stay")
const long = flag("--long", 0)
const steps = flag("--steps", 6)
const keyCount = flag("--keys", 20)
mkdirSync(out, { recursive: true })
const lagLog = path.join(out, "lag.jsonl")

const started = Date.now()
const writes: number[] = []
let screen = ""
let waiter: { bytes: string; resolve: (at: number) => void } | undefined
const decoder = new TextDecoder()
const tui = Bun.spawn([path.join(root, "lc/tui.sh"), root, name, port, out], {
  env: { ...process.env },
  terminal: {
    cols: 160,
    rows: 45,
    data(_terminal, chunk) {
      const at = performance.now()
      writes.push(at)
      screen = (screen + decoder.decode(chunk, { stream: true })).slice(-20000)
      if (waiter && screen.includes(waiter.bytes)) {
        const current = waiter
        waiter = undefined
        current.resolve(at)
      }
    },
  },
})
const write = (value: string) => tui.terminal!.write(value)
const sleep = (ms: number) => Bun.sleep(ms)
const quiet = async (ms: number, limit: number) => {
  const until = performance.now() + limit
  while (performance.now() < until) {
    if (performance.now() - (writes.at(-1) ?? 0) >= ms) return
    await sleep(50)
  }
}
const phases: Record<string, number> = {}
const mark = (phase: string) => (phases[phase] = Date.now())

type LagLine = { at?: number; held?: number; sample?: number; cpu?: number; gc?: number; rss?: number; heap?: number }
const lagLines = async () =>
  (
    await Bun.file(lagLog)
      .text()
      .catch(() => "")
  )
    .split("\n")
    .filter(Boolean)
    .map((line) => JSON.parse(line) as LagLine)
// A full collection in the TUI, then its memory (lag.ts).
const collected = async () => {
  const lines = await lagLines()
  const before = lines.filter((line) => line.gc).length
  const sampled = lines.findLast((line) => line.sample)
  writeFileSync(`${lagLog}.gc`, "")
  for (let i = 0; i < 300 && existsSync(`${lagLog}.gc`); i++) await sleep(100)
  await sleep(200)
  const line = (await lagLines()).filter((item) => item.gc)[before]
  // Resident memory as the process had it, and after a full collection.
  return line ? { rssBefore: sampled?.rss, rss: line.rss, heap: line.heap } : undefined
}

// Cyrillic letters: none of them appears in the fake model's text or the TUI's chrome.
const letters = [..."бвгджзийклмнпрстфхцчшщыэюя"]
const keys: { phase: string; ms: number | null }[] = []
const typeKeys = async (phase: string, count: number, gap: number) => {
  for (let i = 0; i < count; i++) {
    const letter = letters[i % letters.length]!
    screen = ""
    const seen = new Promise<number>((resolve) => (waiter = { bytes: letter, resolve }))
    const sent = performance.now()
    write(letter)
    const at = await Promise.race([seen, sleep(5000).then(() => null)])
    waiter = undefined
    const ms = at === null ? null : Math.round((at - sent) * 10) / 10
    keys.push({ phase, ms })
    appendFileSync(path.join(out, "keys.jsonl"), JSON.stringify({ phase, at: Date.now(), ms }) + "\n")
    await sleep(gap / 2)
    write("\x7f")
    await sleep(gap / 2)
  }
}
const send = async (prompt: string) => {
  write(prompt)
  await sleep(300)
  write("\r")
}

await sleep(8000)
await quiet(1500, 30000)
mark("ready")
const fresh = await collected()
if (all) {
  write("\x07") // ctrl+g: the first message, which loads the whole transcript
  await sleep(2000)
  await quiet(3000, 120000)
  if (!stay) {
    write("\x1b[F") // End: back to the latest message
    await sleep(1000)
    await quiet(2000, 30000)
  }
}
if (long) {
  mark("long")
  await send(`[fast] [steps ${long}] go`)
  // The spinner keeps writing while the turn runs.
  await sleep(5000)
  await quiet(5000, long * 2000)
  // Lets a trim after the turn's last message land.
  await sleep(3000)
}
mark("loaded")
const loaded = await collected()
await typeKeys("idle", keyCount, 300)
mark("prompt")
const streamStart = writes.length
await send(`[steps ${steps}] go`)
await sleep(1500)
mark("streaming")
await typeKeys("streaming", keyCount, 400)
// Each step streams about 2.6 s; wait out the rest of the turn.
await sleep(Math.max(0, steps * 2700 - (Date.now() - phases.prompt!)))
await quiet(3000, 60000)
mark("streamed")
const streamWrites = writes.slice(streamStart)
const after = await collected()
const lines = await lagLines()
write("/exit")
await sleep(500)
write("\r")
const exited = await Promise.race([tui.exited, sleep(30000).then(() => "timeout")])
if (exited === "timeout") tui.kill()

const stats = (values: number[]) => {
  const sorted = values.toSorted((a, b) => a - b)
  const at = (q: number) => sorted[Math.min(sorted.length - 1, Math.floor(q * sorted.length))] ?? null
  return { n: sorted.length, median: at(0.5), p90: at(0.9), max: sorted.at(-1) ?? null }
}
const keyStats = (phase: string) => {
  const values = keys.filter((key) => key.phase === phase)
  return {
    ...stats(values.flatMap((key) => (key.ms === null ? [] : [key.ms]))),
    lost: values.filter((key) => key.ms === null).length,
  }
}
const gaps = streamWrites.slice(1).map((at, i) => Math.round(at - streamWrites[i]!))
const holdsIn = (from: number, to: number) => {
  const held = lines.flatMap((line) => (line.at && line.held && line.at >= from && line.at <= to ? [line.held] : []))
  return {
    stalls: held.length,
    over100: held.filter((ms) => ms >= 100).length,
    total: held.reduce((a, b) => a + b, 0),
    ...stats(held),
  }
}
// CPU time between two moments, from the per-second samples nearest after each.
const cpuAt = (at: number) => lines.find((line) => line.sample && line.sample >= at)?.cpu
const cpuBetween = (from: number, to: number) => {
  const start = cpuAt(from)
  const end = cpuAt(to) ?? lines.findLast((line) => line.sample)?.cpu
  return start === undefined || end === undefined ? null : end - start
}
const result = {
  name,
  all,
  stay,
  long,
  steps,
  started,
  phases,
  keys: { idle: keyStats("idle"), streaming: keyStats("streaming") },
  writeGaps: { ...stats(gaps), over100: gaps.filter((gap) => gap >= 100).length },
  stalls: {
    loading: holdsIn(phases.ready!, phases.loaded!),
    idle: holdsIn(phases.loaded!, phases.prompt!),
    streaming: holdsIn(phases.prompt!, phases.streamed!),
  },
  cpu: { turn: cpuBetween(phases.prompt!, phases.streamed!), loading: cpuBetween(phases.ready!, phases.loaded!) },
  memory: { fresh, loaded, after },
}
writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 2))
console.log(JSON.stringify(result))
process.exit(0)
