// Measures what a person feels in the TUI of a home made by home.sh, from outside the process, so a release binary and
// a source tree are measured alike:
// - a key to its letter on screen: idle, and while a reply streams with tool calls;
// - Enter to the prompt drawn in the transcript, and to its request arriving at the fake model (its log), idle;
// - Enter to the prompt drawn while a reply streams (a steer);
// - the running animation: the gaps between the frames that draw its blocks, while a reply streams and nothing is
//   typed;
// - the TUI's main thread: how much of each 250 ms it ran, from its schedstat, over the same streaming turn.
// Writes every sample to <out>/samples.jsonl, and <out>/result.json: n, median, p95 and worst of each, with the load.
// Linux only. fake-model.ts must write its log to <model log>.
// Usage: bun feel.ts <root> <name> <port> <out> <model log> [--all] [--prompts N] [--keys N] [--steps N]
import { appendFileSync, mkdirSync, readFileSync, writeFileSync } from "node:fs"
import path from "node:path"

const [root, name, port, out, modelLog] = process.argv.slice(2) as [string, string, string, string, string]
const flag = (key: string, fallback: number) => {
  const index = process.argv.indexOf(key)
  return index === -1 ? fallback : Number(process.argv[index + 1])
}
const all = process.argv.includes("--all")
const prompts = flag("--prompts", 20)
const keyCount = flag("--keys", 40)
const steps = flag("--steps", 15)
mkdirSync(out, { recursive: true })
const log = path.join(out, "samples.jsonl")
writeFileSync(log, "")
const samples: Record<string, (number | null)[]> = {}
const sample = (kind: string, ms: number | null) => {
  const value = ms === null ? null : Math.round(ms * 10) / 10
  ;(samples[kind] ??= []).push(value)
  appendFileSync(log, JSON.stringify({ kind, at: Date.now(), ms: value }) + "\n")
}

const writes: { at: number; blocks: boolean }[] = []
let screen = ""
let waiter: { bytes: string; resolve: (at: number) => void } | undefined
const decoder = new TextDecoder()
const tui = Bun.spawn([path.join(root, "lc/tui.sh"), root, name, port, out], {
  env: { ...process.env },
  terminal: {
    cols: 160,
    rows: 45,
    data(_terminal, chunk) {
      const at = performance.timeOrigin + performance.now()
      const text = decoder.decode(chunk, { stream: true })
      writes.push({ at, blocks: text.includes("■") || text.includes("⬝") })
      screen = (screen + text).slice(-200000)
      if (waiter && screen.includes(waiter.bytes)) {
        const current = waiter
        waiter = undefined
        current.resolve(at)
      }
    },
  },
})
const now = () => performance.timeOrigin + performance.now()
const write = (value: string) => tui.terminal!.write(value)
const quiet = async (ms: number, limit: number) => {
  const until = now() + limit
  while (now() < until) {
    if (now() - (writes.at(-1)?.at ?? 0) >= ms) return true
    await Bun.sleep(25)
  }
  return false
}
// Sends <keys> and gives the time until <bytes> is drawn after it.
const drawn = async (keys: string, bytes: string, limit = 15000) => {
  screen = ""
  const seen = new Promise<number>((resolve) => (waiter = { bytes, resolve }))
  const sent = now()
  write(keys)
  const at = await Promise.race([seen, Bun.sleep(limit).then(() => null)])
  waiter = undefined
  return { sent, ms: at === null ? null : at - sent }
}
// Cyrillic letters: none of them appears in the chat's text or the TUI's chrome.
const letters = [..."бвгджзийклмнпрстфхцчшщыэюя"]
const typeKeys = async (kind: string, count: number) => {
  for (let i = 0; i < count; i++) {
    sample(kind, (await drawn(letters[i % letters.length]!, letters[i % letters.length]!, 5000)).ms)
    // A step that shares no factor with the animation's or the stream's.
    await Bun.sleep(170 + ((i * 37) % 90))
    write("\x7f")
    await Bun.sleep(130)
  }
}
// The terminal is sent only the cells that changed, so a word drawn over one that shares a letter in the same column
// arrives in pieces: any 26 words in a row differ in every column.
const word = (i: number) =>
  Array.from({ length: 8 }, (_, column) => letters[(i + column * 3) % letters.length]).join("")
const received = (token: string, sent: number) =>
  readFileSync(modelLog, "utf8")
    .split("\n")
    .filter((line) => line.includes(token) && line.includes('"stream":true'))
    .map((line) => (JSON.parse(line) as { received: number }).received)
    .find((at) => at > sent)
const sendPrompt = async (kind: string, i: number, text: string, request: boolean) => {
  const token = word(i)
  write(`${text} ${token}`)
  await Bun.sleep(400)
  const shown = await drawn("\r", token)
  sample(`${kind}: Enter to shown`, shown.ms)
  if (!request) return
  const until = now() + 20000
  while (!received(token, shown.sent) && now() < until) await Bun.sleep(20)
  const at = received(token, shown.sent)
  sample(`${kind}: Enter to request`, at === undefined ? null : at - shown.sent)
}
const machine = () => ({
  at: new Date().toString(),
  load: readFileSync("/proc/loadavg", "utf8").trim(),
  cpuPressure: readFileSync("/proc/pressure/cpu", "utf8").split("\n")[0],
  memoryPressure: readFileSync("/proc/pressure/memory", "utf8").split("\n")[0],
})
const ran = () => Number(readFileSync(`/proc/${tui.pid}/task/${tui.pid}/schedstat`, "utf8").split(" ")[0]) / 1e6
// All of the process's threads, in ms, at the kernel's 10 ms resolution.
const spent = () => {
  const fields = readFileSync(`/proc/${tui.pid}/stat`, "utf8").split(") ")[1]!.split(" ")
  return (Number(fields[11]) + Number(fields[12])) * 10
}
const resident = () =>
  Math.round(Number(/VmRSS:\s+(\d+)/.exec(readFileSync(`/proc/${tui.pid}/status`, "utf8"))![1]) / 1024)

await Bun.sleep(6000)
await quiet(1500, 30000)
const before = machine()
const memory: Record<string, number> = { opened: resident() }
if (all) {
  // ctrl+g: the first message, which loads the whole transcript. A run that hasn't loaded it measures nothing.
  const first = await drawn("\x07", "ΞΨΩΦΛΔ", 180000)
  if (first.ms === null) {
    console.error("the chat's first message never showed: the whole transcript isn't loaded")
    tui.kill()
    process.exit(1)
  }
  sample("load the whole chat", first.ms)
  await quiet(2000, 30000)
  memory.whole = resident()
  write("\x1b[F") // End
  await Bun.sleep(1500)
  await quiet(2500, 30000)
}
await typeKeys("key, idle", keyCount)
for (let i = 0; i < prompts; i++) {
  await sendPrompt("prompt, idle", i, "[fast] [steps 1]", true)
  await Bun.sleep(700)
  await quiet(500, 10000)
}

// A turn watched only.
await sendPrompt("prompt, idle", prompts, `[lines 80] [steps ${steps}]`, true)
await Bun.sleep(1000)
const from = now()
const until = from + steps * 2300 - 2000
let cpu = ran()
const spentFrom = spent()
let last = now()
while (now() < until) {
  await Bun.sleep(250)
  const cpuNow = ran()
  const at = now()
  sample("main thread, % of a core per 250 ms", (100 * (cpuNow - cpu)) / (at - last))
  cpu = cpuNow
  last = at
}
const turnCpu = Math.round((100 * (spent() - spentFrom)) / (now() - from))
const streamed = writes.filter((item) => item.at >= from && item.at <= until)
const blocks = streamed.filter((item) => item.blocks)
blocks.slice(1).forEach((item, i) => sample("animation frame gap", item.at - blocks[i]!.at))
streamed.slice(1).forEach((item, i) => sample("any frame gap", item.at - streamed[i]!.at))
await Bun.sleep(4000)
await quiet(1500, 60000)

// A turn typed into, then steered.
await sendPrompt("prompt, idle", prompts + 1, `[lines 80] [steps ${steps + 8}]`, true)
await Bun.sleep(1000)
await typeKeys("key, streaming", keyCount)
for (let i = 0; i < 12; i++) {
  await sendPrompt("prompt, streaming", prompts + 2 + i, `[lines 80] [steps 4]`, false)
  await Bun.sleep(1100)
}
memory.end = resident()
write("\x1b")
await Bun.sleep(300)
write("\x1b")
await quiet(2000, 30000)
const after = machine()
write("/exit")
await Bun.sleep(500)
write("\r")
if ((await Promise.race([tui.exited, Bun.sleep(15000).then(() => "timeout")])) === "timeout") tui.kill()

export const stats = (values: (number | null)[]) => {
  const sorted = values.filter((value): value is number => value !== null).toSorted((a, b) => a - b)
  const at = (q: number) => sorted[Math.max(0, Math.ceil(q * sorted.length) - 1)] ?? null
  return {
    n: sorted.length,
    median: at(0.5),
    p95: at(0.95),
    worst: sorted.at(-1) ?? null,
    lost: values.length - sorted.length,
  }
}
const result = {
  name,
  all,
  before,
  after,
  memory,
  turnCpuPercent: turnCpu,
  stats: Object.fromEntries(Object.entries(samples).map(([kind, values]) => [kind, stats(values)])),
}
writeFileSync(path.join(out, "result.json"), JSON.stringify(result, null, 2))
console.log(JSON.stringify(result, null, 1))
process.exit(0)
