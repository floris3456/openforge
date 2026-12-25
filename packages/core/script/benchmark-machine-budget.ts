// The budgets of a machine reached by a command (spec remote-machines, section 6), each against the same work done
// locally: reading and editing a 100 KB file (at most 10 ms more), starting a shell command (at most 20 ms more), grep
// over a repository there (at most 1.5 times as long as rg run there), and the idle worker (at most 60 MB and under
// 0.1 % of a core). Prints a table and writes JSON; fails over a budget.
//   bun run script/benchmark-machine-budget.ts --command "ssh host docker exec -i box" --worker <release binary>
//     --version <its version> [--grep /path/on/machine] [--rounds 40] [--idle 20] [--out result.json]
//   bun run script/benchmark-machine-budget.ts --test-machine   (a container started here, worker from this checkout)
import { mkdtemp, rm, writeFile } from "node:fs/promises"
import os from "node:os"
import path from "node:path"
import { Effect, Layer, Logger } from "effect"
import { ChildProcess, ChildProcessSpawner } from "effect/process"
import { CrossSpawnSpawner } from "@opencode/util/cross-spawn-spawner"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Database } from "../src/database/database"
import { AppNodeBuilder } from "../src/effect/app-node-builder"
import { Environment } from "../src/environment/index"
import { MachineCommand } from "../src/machine/command"
import { Machines } from "../src/machine/machines"
import { RipgrepBinary } from "../src/ripgrep/binary"
import * as TestMachine from "../test/fixture/test-machine"

const args = process.argv.slice(2)
const option = (name: string) => {
  const index = args.indexOf(name)
  return index === -1 ? undefined : args[index + 1]
}
const rounds = Number(option("--rounds") ?? 40)
const idleSeconds = Number(option("--idle") ?? 20)
// Quiet time before the idle samples, so the work just measured (its garbage collection) has settled.
const settleSeconds = Number(option("--settle") ?? 15)
const testMachine = args.includes("--test-machine")

const root = await mkdtemp(path.join(process.env.TMPDIR ?? os.tmpdir(), "machine-budget-"))
const container = testMachine ? await TestMachine.start() : undefined
// `--exec-env K=V` (a test machine's only): a variable the worker runs with, to compare settings.
const execEnv = args.flatMap((value, index) => (args[index - 1] === "--exec-env" ? ["-e", value] : []))
const command = container
  ? [...container.command.slice(0, -1), ...execEnv, container.command.at(-1)!]
  : MachineCommand.split(option("--command") ?? fail("--command or --test-machine is required"))
const worker = option("--worker")
  ? { file: option("--worker")!, version: option("--version") ?? fail("--version is required") }
  : container
    ? undefined
    : fail("--worker is required")
const version = worker?.version ?? "budget-test"
const grepDirectory = option("--grep")
// The ripgrep brought to a machine that has none, when it is of this computer's system.
const ripgrep = option("--rg") ?? (await TestMachine.ripgrep())

if (container)
  await container.sh(
    // A repository to grep: this checkout's sources, as the machine sees them.
    `mkdir -p /work && cp -r ${path.resolve(import.meta.dir, "../src")} /work/repo`,
  )

const layer = AppNodeBuilder.build(LayerNode.group([Machines.node, MachineCommand.node, CrossSpawnSpawner.node]), [
  Global.node.replace(
    Global.layerWith({
      data: path.join(root, "data"),
      cache: path.join(root, "cache"),
      config: path.join(root, "config"),
      state: path.join(root, "state"),
      tmp: path.join(root, "tmp"),
      bin: path.join(root, "cache", "bin"),
      log: path.join(root, "data", "log"),
      repos: path.join(root, "data", "repos"),
    }),
  ),
  Database.node.replace(Database.configured({ path: path.join(root, "openforge.db") })),
  ...(worker
    ? [
        MachineCommand.node.replace(MachineCommand.configured({ worker })),
        ...(ripgrep
          ? [
              RipgrepBinary.node.replace(
                Layer.succeed(
                  RipgrepBinary.Service,
                  RipgrepBinary.Service.of({ filepath: Effect.succeed(ripgrep), installed: Effect.succeed(ripgrep) }),
                ),
              ),
            ]
          : []),
      ]
    : TestMachine.service(root, { version, rg: ripgrep })),
])

const median = (values: number[]) => values.toSorted((a, b) => a - b)[Math.floor(values.length / 2)]!
const time = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const started = performance.now()
    const value = yield* effect
    return { ms: performance.now() - started, value }
  })
const repeat = <A, E, R>(times: number, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    yield* effect
    const samples: number[] = []
    for (let index = 0; index < times; index++) samples.push((yield* time(effect)).ms)
    return median(samples)
  })

const program = Effect.gen(function* () {
  const machines = yield* Machines.Service
  const commands = yield* MachineCommand.Service
  const spawner = yield* ChildProcessSpawner.ChildProcessSpawner
  const id = yield* machines.add("budget")
  yield* commands.set(id, command)
  const connected = yield* time(commands.ready(id))
  const remote = (yield* commands.environment(id)) ?? fail("the machine has no environment")
  const local = Environment.local(spawner)

  const text = new TextEncoder().encode("x".repeat(99) + "\n").buffer
  const bytes = new Uint8Array(100 * 1024).map((_, index) => new Uint8Array(text)[index % 100]!)
  const remoteFile = "/tmp/openforge-budget/file.txt"
  const localFile = path.join(root, "file.txt")
  yield* remote.files.mkdir("/tmp/openforge-budget")
  yield* remote.files.write(remoteFile, bytes)
  yield* local.files.write(localFile, bytes)
  const edit = (environment: Environment.Interface, file: string) =>
    environment.files.read(file).pipe(
      Effect.flatMap((read) => {
        const changed = new Uint8Array(read.bytes)
        changed[0] = changed[0] === 120 ? 121 : 120
        return environment.files.write(file, changed)
      }),
    )
  const start = (environment: Environment.Interface) =>
    environment.spawner.exitCode(ChildProcess.make("sh", ["-c", "true"], { cwd: "/tmp" }))

  const results = {
    read: {
      remote: yield* repeat(rounds, remote.files.read(remoteFile)),
      local: yield* repeat(rounds, local.files.read(localFile)),
    },
    edit: {
      remote: yield* repeat(rounds, edit(remote, remoteFile)),
      local: yield* repeat(rounds, edit(local, localFile)),
    },
    start: { remote: yield* repeat(rounds, start(remote)), local: yield* repeat(rounds, start(local)) },
  }

  // Grep: ripgrep through the link, against the same ripgrep timed on the machine itself.
  const grepRoot = grepDirectory ?? (container ? "/work/repo" : undefined)
  const rg = remote.rg ? yield* remote.rg : undefined
  const grep =
    grepRoot && rg
      ? yield* Effect.gen(function* () {
          const search = ChildProcess.make(rg, ["-n", "--no-messages", "function", grepRoot], { cwd: grepRoot })
          const there = ChildProcess.make(
            "sh",
            [
              "-c",
              `a=$(date +%s%N); "$0" -n --no-messages function "$1" >/dev/null; b=$(date +%s%N); echo $((b-a))`,
              rg,
              grepRoot,
            ],
            { cwd: grepRoot },
          )
          yield* remote.spawner.string(search)
          const through: number[] = []
          const inner: number[] = []
          for (let index = 0; index < 5; index++) {
            through.push((yield* time(remote.spawner.string(search))).ms)
            inner.push(Number((yield* remote.spawner.string(there)).trim()) / 1e6)
          }
          return { remote: median(through), local: median(inner), root: grepRoot }
        })
      : undefined

  // The idle worker: its daemon and this link's relay, by proportional set size, and their CPU over a quiet spell.
  // Read over a command of its own (the machine's command, a script on its stdin), so the worker does nothing for it.
  const sh = (script: string) =>
    Effect.promise(async () => {
      const child = Bun.spawn([...command, "sh"], { stdin: new TextEncoder().encode(script), stdout: "pipe" })
      const output = await new Response(child.stdout).text()
      await child.exited
      return output
    })
  const pids = (yield* sh(
    `for p in /proc/[0-9]*; do a=$(tr '\\0' ' ' < $p/cmdline 2>/dev/null); case "$a" in *" worker serve"*|*" worker stdio"*|*"worker serve"*) echo "\${p#/proc/} $a";; esac; done`,
  ))
    .trim()
    .split("\n")
    .filter(Boolean)
    .map((line) => ({ pid: line.split(" ")[0]!, args: line.slice(line.indexOf(" ") + 1) }))
    .filter((entry) => !entry.args.startsWith("sh -c "))
  const ticks = (output: string) =>
    output
      .trim()
      .split("\n")
      .filter(Boolean)
      .reduce((sum, line) => {
        const fields = line.slice(line.lastIndexOf(")") + 2).split(" ")
        return sum + Number(fields[11]) + Number(fields[12])
      }, 0)
  const stat = pids.map((entry) => `cat /proc/${entry.pid}/stat`).join("; ") || "true"
  const [before = "", after = ""] = (yield* sh(
    `sleep ${settleSeconds}; ${stat}; echo ---; sleep ${idleSeconds}; ${stat}`,
  )).split("---")
  const hertz = Number((yield* sh("getconf CLK_TCK")).trim()) || 100
  const cpu = ((ticks(after) - ticks(before)) / hertz / idleSeconds) * 100
  const each = (output: string) =>
    new Map(
      output
        .trim()
        .split("\n")
        .filter(Boolean)
        .map((line) => [line.split(" ")[0]!, ticks(line)] as const),
    )
  const first = each(before)
  const second = each(after)
  // Read once the quiet spell is over, as an idle worker is.
  const memory = (yield* sh(
    pids
      .map(
        (entry) =>
          `awk '/^Pss:|^Rss:|^Pss_Anon:|^Pss_File:/ {print "${entry.pid}", $1, $2}' /proc/${entry.pid}/smaps_rollup`,
      )
      .join("; ") || "true",
  ))
    .trim()
    .split("\n")
    .filter(Boolean)
  const pss =
    memory.filter((line) => line.includes("Pss:")).reduce((sum, line) => sum + Number(line.split(" ")[2]), 0) / 1024
  const rss =
    memory.filter((line) => line.includes("Rss:")).reduce((sum, line) => sum + Number(line.split(" ")[2]), 0) / 1024
  const processes = pids.map((entry) => ({
    ...entry,
    memory: memory
      .filter((line) => line.startsWith(`${entry.pid} `))
      .map((line) => `${line.split(" ")[1]} ${(Number(line.split(" ")[2]) / 1024).toFixed(1)} MB`)
      .join(", "),
    cpu: (((second.get(entry.pid) ?? 0) - (first.get(entry.pid) ?? 0)) / hertz / idleSeconds) * 100,
  }))

  const budgets = [
    {
      name: "read a 100 KB file",
      remote: results.read.remote,
      local: results.read.local,
      limit: "≤ 10 ms more",
      pass: results.read.remote - results.read.local <= 10,
    },
    {
      name: "edit a 100 KB file",
      remote: results.edit.remote,
      local: results.edit.local,
      limit: "≤ 10 ms more",
      pass: results.edit.remote - results.edit.local <= 10,
    },
    {
      name: "start a shell command",
      remote: results.start.remote,
      local: results.start.local,
      limit: "≤ 20 ms more",
      pass: results.start.remote - results.start.local <= 20,
    },
    ...(grep
      ? [
          {
            name: `grep ${grep.root}`,
            remote: grep.remote,
            local: grep.local,
            limit: "≤ 1.5×",
            pass: grep.remote <= grep.local * 1.5,
          },
        ]
      : []),
  ]
  const idle = { pss, rss, cpu, processes, pass: pss <= 60 && cpu < 0.1 }
  return { connectMs: connected.ms, budgets, idle, rounds, idleSeconds, command, worker: version }
})

const result = await Effect.runPromise(
  program.pipe(Effect.provide(layer), Effect.scoped, Effect.provide(Logger.layer([]))),
).finally(async () => {
  await container?.stop()
  await rm(root, { recursive: true, force: true })
})

const ms = (value: number) => `${value.toFixed(2)} ms`
console.log(`connected in ${ms(result.connectMs)} (${result.command.join(" ")}, worker ${result.worker})`)
console.log("| budget | through the link | locally | limit | |")
console.log("| --- | --- | --- | --- | --- |")
for (const budget of result.budgets)
  console.log(
    `| ${budget.name} | ${ms(budget.remote)} | ${ms(budget.local)} | ${budget.limit} | ${budget.pass ? "pass" : "FAIL"} |`,
  )
console.log(
  `| idle worker | ${result.idle.pss.toFixed(1)} MB PSS (${result.idle.rss.toFixed(1)} MB RSS), ${result.idle.cpu.toFixed(3)} % of a core over ${result.idleSeconds} s | | ≤ 60 MB, < 0.1 % | ${result.idle.pass ? "pass" : "FAIL"} |`,
)
for (const entry of result.idle.processes)
  console.log(`  ${entry.pid} ${entry.args}: ${entry.cpu.toFixed(3)} % of a core; ${entry.memory}`)
const out = option("--out")
if (out) await writeFile(out, JSON.stringify(result, null, 2) + "\n")
if (!result.budgets.every((budget) => budget.pass) || !result.idle.pass) process.exitCode = 1

function fail(message: string): never {
  throw new Error(message)
}
