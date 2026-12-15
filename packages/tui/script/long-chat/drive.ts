// Drives the TUI of a home made by home.sh in a terminal of its own and times it: how long a typed key takes to
// reach the screen, idle and while the chat streams, and how long the gaps between screen writes get while it
// streams. With --all it first loads the whole transcript (the "First message" key, then End), as a TUI that has
// been open for the whole chat holds it. Writes <out>/result.json, <out>/keys.jsonl and the TUI's stall log
// (lag.jsonl); with PROF=1 in the environment also <out>/tui.cpuprofile.
// Usage: bun drive.ts <root> <name> <port> <out> [--all] [--steps N] [--keys N]
import { appendFileSync, mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"

const [root, name, port, out] = process.argv.slice(2) as [string, string, string, string]
const flag = (key: string, fallback: number) => {
  const index = process.argv.indexOf(key)
  return index === -1 ? fallback : Number(process.argv[index + 1])
}
const all = process.argv.includes("--all")
const steps = flag("--steps", 6)
const keyCount = flag("--keys", 20)
mkdirSync(out, { recursive: true })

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
      const text = decoder.decode(chunk, { stream: true })
      screen = (screen + text).slice(-20000)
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
    const last = writes.at(-1) ?? 0
    if (performance.now() - last >= ms) return
    await sleep(50)
  }
}
const phases: Record<string, number> = {}
const mark = (phase: string) => (phases[phase] = Date.now())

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

await sleep(8000)
await quiet(1500, 30000)
mark("ready")
if (all) {
  write("\x07") // ctrl+g: the first message, which loads the whole transcript
  await sleep(2000)
  await quiet(3000, 120000)
  write("\x1b[F") // End: back to the latest message
  await sleep(1000)
  await quiet(2000, 30000)
}
mark("loaded")
await typeKeys("idle", keyCount, 300)
mark("prompt")
const streamStart = writes.length
write(`[steps ${steps}] go`)
await sleep(300)
write("\r")
await sleep(1500)
mark("streaming")
await typeKeys("streaming", keyCount, 400)
// Each step streams about 2.6 s; wait out the rest of the turn.
await sleep(Math.max(0, steps * 2700 - (Date.now() - phases.prompt!)))
await quiet(3000, 60000)
mark("streamed")
const streamWrites = writes.slice(streamStart)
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
const lag = (
  await Bun.file(path.join(out, "lag.jsonl"))
    .text()
    .catch(() => "")
)
  .split("\n")
  .filter(Boolean)
  .map((line) => JSON.parse(line) as { at: number; held: number })
const lagIn = (from: number, to: number) => {
  const held = lag.filter((item) => item.at >= from && item.at <= to).map((item) => item.held)
  return {
    stalls: held.length,
    over100: held.filter((ms) => ms >= 100).length,
    total: held.reduce((a, b) => a + b, 0),
    ...stats(held),
  }
}
const result = {
  name,
  all,
  steps,
  started,
  phases,
  keys: { idle: keyStats("idle"), streaming: keyStats("streaming") },
  writeGaps: { ...stats(gaps), over100: gaps.filter((gap) => gap >= 100).length },
  stalls: {
    loading: lagIn(phases.ready!, phases.loaded!),
    idle: lagIn(phases.loaded!, phases.prompt!),
    streaming: lagIn(phases.prompt!, phases.streamed!),
  },
}
writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 2))
console.log(JSON.stringify(result))
process.exit(0)
