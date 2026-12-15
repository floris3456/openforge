// The long-chat benchmark: TUIs from source trees, measured on the same copies of a chat in alternating rounds, and
// each judged against budgets set from the same tree's short chat. It passes when every tree named with --expect
// pass passes, and every tree named with --expect fail fails.
//
// Each round, for each tree:
// - short: the short copy, whole transcript loaded, one measured turn (drive.ts --all): the reference;
// - bottom: the full copy, whole transcript loaded, back at the bottom, one measured turn;
// - top: the full copy, whole transcript loaded and the reader left at the top, one measured turn;
// - long: a fresh home with the full copy, whole transcript loaded, back at the bottom, then a turn of --long quick
//   steps, then one measured turn; its memory is read after a full collection.
//
// Budgets for bottom, top and long, against the tree's short runs (medians over the rounds):
// - a key typed while the turn streams reaches the screen within max(1.5 × short's p90, short's p90 + 20 ms);
// - at most 1 hold of the main thread of 100 ms or more per turn;
// - the turn's CPU time at most 1.5 × short's;
// - long only: the JS heap after a full collection at most 60 MB over a fresh window's.
//
// Usage: bun bench.ts <root> <out> --tree <label>=<source tree>=<pass|fail> ... [--rounds N] [--long N]
//   homes "short" and "full" (home.sh) must exist with their services on 47640 and 47610; the fake model on 47611.
import { mkdirSync, writeFileSync } from "node:fs"
import path from "node:path"

const [root, out] = process.argv.slice(2) as [string, string]
const option = (key: string) => {
  const index = process.argv.indexOf(key)
  return index === -1 ? undefined : process.argv[index + 1]
}
const trees = process.argv.flatMap((arg, i) => {
  if (process.argv[i - 1] !== "--tree") return []
  const [label, source, expect] = arg.split("=") as [string, string, "pass" | "fail"]
  return [{ label, source, expect }]
})
const rounds = Number(option("--rounds") ?? 3)
const long = Number(option("--long") ?? 300)
mkdirSync(out, { recursive: true })

type Stats = { median: number | null; p90: number | null; max: number | null; over100?: number; total?: number }
type Memory = { rssBefore?: number; rss: number; heap: number }
type Result = {
  keys: { idle: Stats; streaming: Stats }
  writeGaps: Stats
  stalls: { streaming: Stats }
  cpu: { turn: number | null }
  memory: { fresh?: Memory; loaded?: Memory; after?: Memory }
}

const bun = path.join(root, "tools/bun-darwin-aarch64/bun")
const run = async (cmd: string[], env: Record<string, string> = {}) => {
  const proc = Bun.spawn(cmd, { env: { ...process.env, ...env }, stdout: "pipe", stderr: "pipe" })
  const text = await new Response(proc.stdout).text()
  await proc.exited
  return text
}
const drive = async (tree: (typeof trees)[number], name: string, port: number, dir: string, args: string[]) => {
  await run([bun, path.join(root, "lc/drive.ts"), root, name, String(port), dir, ...args], { TUI_SRC: tree.source })
  return (await Bun.file(path.join(dir, "result.json")).json()) as Result
}

let nextPort = 47700
const results: Record<string, Record<string, Result[]>> = {}
for (let round = 1; round <= rounds; round++) {
  for (const tree of trees) {
    const mine = (results[tree.label] ??= {})
    const at = (scenario: string) => path.join(out, `${tree.label}-${scenario}-${round}`)
    ;(mine.short ??= []).push(await drive(tree, "short", 47640, at("short"), ["--all"]))
    ;(mine.bottom ??= []).push(await drive(tree, "full", 47610, at("bottom"), ["--all"]))
    ;(mine.top ??= []).push(await drive(tree, "full", 47610, at("top"), ["--all", "--stay"]))
    // A home of its own: the long turn adds hundreds of messages to the chat.
    const name = `long-${tree.label}-${round}-${Date.now()}`
    const port = nextPort++
    await run([
      path.join(root, "lc/home.sh"),
      root,
      name,
      path.join(root, "rel/0.0.131/openforge"),
      String(port),
      "47611",
      path.join(root, "data/chat-1.json"),
    ])
    ;(mine.long ??= []).push(await drive(tree, name, port, at("long"), ["--all", "--long", String(long)]))
    await run([
      path.join(root, "iso"),
      path.join(root, "homes", name),
      path.join(root, "rel/0.0.131/openforge"),
      "service",
      "stop",
    ])
    console.log(`round ${round} ${tree.label}: ${JSON.stringify(summary(tree.label))}`)
  }
}

function median(values: (number | null | undefined)[]) {
  const sorted = values.filter((value): value is number => typeof value === "number").toSorted((a, b) => a - b)
  return sorted.length ? sorted[Math.floor(sorted.length / 2)]! : NaN
}
function figures(list: Result[]) {
  return {
    keyP90: median(list.map((item) => item.keys.streaming.p90)),
    keyMax: median(list.map((item) => item.keys.streaming.max)),
    holds100: median(list.map((item) => item.stalls.streaming.over100)),
    held: median(list.map((item) => item.stalls.streaming.total)),
    gaps100: median(list.map((item) => item.writeGaps.over100)),
    cpu: median(list.map((item) => item.cpu.turn)),
    heapFresh: median(list.map((item) => item.memory.fresh?.heap)),
    heapLoaded: median(list.map((item) => item.memory.loaded?.heap)),
    heapAfter: median(list.map((item) => item.memory.after?.heap)),
    rssFresh: median(list.map((item) => item.memory.fresh?.rssBefore)),
    rssLoaded: median(list.map((item) => item.memory.loaded?.rssBefore)),
    rssAfter: median(list.map((item) => item.memory.after?.rssBefore)),
  }
}
function summary(label: string) {
  return Object.fromEntries(Object.entries(results[label] ?? {}).map(([scenario, list]) => [scenario, figures(list)]))
}

const verdicts = trees.map((tree) => {
  const all = summary(tree.label)
  const short = all.short!
  const typingBudget = Math.max(1.5 * short.keyP90, short.keyP90 + 20) // gitleaks:allow (a budget, no key)
  const cpuBudget = 1.5 * short.cpu
  const checks = ["bottom", "top", "long"].flatMap((scenario) => {
    const figure = all[scenario]!
    return [
      { scenario, check: "key p90 ms", value: figure.keyP90, budget: typingBudget },
      { scenario, check: "holds ≥ 100 ms", value: figure.holds100, budget: 1 },
      { scenario, check: "CPU ms per turn", value: figure.cpu, budget: cpuBudget },
      ...(scenario === "long"
        ? [{ scenario, check: "heap MB after", value: figure.heapAfter, budget: figure.heapFresh + 60 }]
        : []),
    ].map((item) => ({ ...item, ok: item.value <= item.budget }))
  })
  const passed = checks.every((item) => item.ok)
  return {
    tree: tree.label,
    expect: tree.expect,
    passed,
    met: passed === (tree.expect === "pass"),
    checks,
    figures: all,
  }
})
writeFileSync(path.join(out, "verdict.json"), JSON.stringify(verdicts, null, 2))
for (const verdict of verdicts) {
  console.log(`\n${verdict.tree}: ${verdict.passed ? "PASSES" : "FAILS"} its budgets (expected to ${verdict.expect})`)
  for (const item of verdict.checks)
    console.log(
      `  ${item.ok ? "ok  " : "OVER"} ${item.scenario.padEnd(6)} ${item.check.padEnd(16)} ${Math.round(item.value)} (budget ${Math.round(item.budget)})`,
    )
}
process.exit(verdicts.every((verdict) => verdict.met) ? 0 : 1)
