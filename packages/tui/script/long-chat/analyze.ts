// Reads a Bun CPU profile (--cpu-prof) and names where the main thread's time went in a window of wall-clock time:
// the functions with the most self time and the most total time, and the bursts (runs of samples with gaps under
// 3 ms) of at least --burst ms with the frames each spent most in.
// Usage: bun analyze.ts <tui.cpuprofile> [--from <epoch ms>] [--to <epoch ms>] [--top N] [--burst ms] [--src <prefix>]
type Node = {
  id: number
  callFrame: { functionName: string; url: string; lineNumber: number; columnNumber: number }
  children?: number[]
}
type Profile = { nodes: Node[]; startTime: number; samples: number[]; timeDeltas: number[] }

const file = process.argv[2]!
const option = (key: string) => {
  const index = process.argv.indexOf(key)
  return index === -1 ? undefined : process.argv[index + 1]
}
const from = Number(option("--from") ?? 0)
const to = Number(option("--to") ?? Infinity)
const top = Number(option("--top") ?? 30)
const burstMs = Number(option("--burst") ?? 100)
const prefix = option("--src") ?? ""
const profile = (await Bun.file(file).json()) as Profile

const byId = new Map(profile.nodes.map((node) => [node.id, node]))
const parent = new Map<number, number>()
profile.nodes.forEach((node) => node.children?.forEach((child) => parent.set(child, node.id)))
const label = (node: Node) => {
  const frame = node.callFrame
  const url = frame.url.startsWith(prefix) ? frame.url.slice(prefix.length) : frame.url
  return `${frame.functionName || "(anonymous)"} ${url}:${frame.lineNumber + 1}`
}
const stacks = new Map<number, string[]>()
const stack = (id: number) => {
  const known = stacks.get(id)
  if (known) return known
  const frames: string[] = []
  for (let current: number | undefined = id; current !== undefined; current = parent.get(current)) {
    const node = byId.get(current)!
    if (node.callFrame.functionName !== "(root)") frames.push(label(node))
  }
  stacks.set(id, frames)
  return frames
}

// Sample times in epoch ms; each sample stands for the time until the next one, at most 2 ms.
const times: number[] = []
profile.timeDeltas.reduce((time, delta) => (times.push((time + delta) / 1000), time + delta), profile.startTime)
const picked = profile.samples.flatMap((id, i) => {
  const at = times[i]!
  if (at < from || at > to) return []
  const weight = Math.min(2, Math.max(0, (times[i + 1] ?? at + 0.5) - at))
  return [{ id, at, weight }]
})
const idle = (frames: string[]) =>
  frames.length === 0 || frames[0]!.startsWith("(idle)") || frames[0]!.startsWith("(program)")

const summarize = (samples: typeof picked) => {
  const self = new Map<string, number>()
  const total = new Map<string, number>()
  samples.forEach((sample) => {
    const frames = stack(sample.id)
    if (idle(frames)) return
    self.set(frames[0]!, (self.get(frames[0]!) ?? 0) + sample.weight)
    new Set(frames).forEach((frame) => total.set(frame, (total.get(frame) ?? 0) + sample.weight))
  })
  const ranked = (map: Map<string, number>, count: number) =>
    [...map]
      .toSorted((a, b) => b[1] - a[1])
      .slice(0, count)
      .map(([frame, ms]) => `${ms.toFixed(0).padStart(7)} ms  ${frame}`)
  return { self: ranked(self, top), total: ranked(total, top) }
}

const busy = picked.filter((sample) => !idle(stack(sample.id)))
const bursts: (typeof picked)[] = []
busy.forEach((sample) => {
  const last = bursts.at(-1)?.at(-1)
  if (last && sample.at - last.at < 3) bursts.at(-1)!.push(sample)
  else bursts.push([sample])
})
const long = bursts.filter((burst) => burst.at(-1)!.at - burst[0]!.at >= burstMs)
const busyMs = busy.reduce((sum, sample) => sum + sample.weight, 0)
const windowMs = (picked.at(-1)?.at ?? 0) - (picked[0]?.at ?? 0)

console.log(
  `window ${windowMs.toFixed(0)} ms, busy ${busyMs.toFixed(0)} ms, ${long.length} bursts of ${burstMs} ms or more`,
)
// --bucket label=text (repeatable): each busy sample goes to the first label whose text is in its stack, read from the
// innermost frame outward; the rest is "other".
const buckets = process.argv.flatMap((arg, i) =>
  process.argv[i - 1] === "--bucket" ? [arg.split("=") as [string, string]] : [],
)
if (buckets.length) {
  const sums = new Map<string, number>()
  busy.forEach((sample) => {
    const frames = stack(sample.id)
    const hit =
      frames.flatMap((frame) => buckets.filter(([, text]) => frame.includes(text)).map(([label]) => label))[0] ??
      "other"
    sums.set(hit, (sums.get(hit) ?? 0) + sample.weight)
  })
  console.log("\n## Buckets")
  ;[...sums]
    .toSorted((a, b) => b[1] - a[1])
    .forEach(([label, ms]) => console.log(`| ${label} | ${ms.toFixed(0)} | ${((100 * ms) / busyMs).toFixed(0)} % |`))
}
// --callers <text> [--depth N]: who calls the frames holding <text>, as chains of N callers, by time.
const callers = option("--callers")
if (callers) {
  const depth = Number(option("--depth") ?? 6)
  const chains = new Map<string, number>()
  busy.forEach((sample) => {
    const frames = stack(sample.id)
    const index = frames.findLastIndex((frame) => frame.includes(callers))
    if (index === -1) return
    const chain = frames.slice(index, index + depth + 1).join("\n      <- ")
    chains.set(chain, (chains.get(chain) ?? 0) + sample.weight)
  })
  console.log(`\n## Callers of ${callers}`)
  ;[...chains]
    .toSorted((a, b) => b[1] - a[1])
    .slice(0, top)
    .forEach(([chain, ms]) => console.log(`${ms.toFixed(0).padStart(7)} ms  ${chain}`))
  process.exit(0)
}
const whole = summarize(picked)
console.log("\n## Self time\n" + whole.self.join("\n"))
console.log("\n## Total time\n" + whole.total.join("\n"))
long.forEach((burst) => {
  const summary = summarize(burst)
  console.log(
    `\n## Burst at ${new Date(burst[0]!.at).toISOString()} (${(burst.at(-1)!.at - burst[0]!.at).toFixed(0)} ms)\n` +
      summary.total.slice(0, 25).join("\n"),
  )
})
