import { describe, expect, spyOn, test } from "bun:test"
import fs from "node:fs"
import os from "node:os"
import path from "node:path"
import { Effect, Stream } from "effect"
import { RunnerClient } from "../src/client.js"
import { RunnerLimits } from "../src/limits.js"
import { RunnerProtocol } from "../src/protocol.js"
import { command, run, served, until } from "./fixture/runner.js"

const limited = (directory: string, runner: string, script: string, limits?: RunnerProtocol.Limits) =>
  run(
    Effect.gen(function* () {
      const connection = yield* RunnerClient.connect(runner)
      const input = command(directory, script, limits ? { limits } : {})
      yield* connection.start(input)
      const events = yield* connection.watch(input.id, { offset: 0, output: true }).pipe(Stream.runCollect)
      const last = events.at(-1)
      if (last?.type !== "exit") throw new Error("the watch did not end with the exit")
      const output = Buffer.concat(events.flatMap((event) => (event.type === "output" ? [event.data] : []))).toString()
      return { output: output.trim().split("\n"), exit: last.exit }
    }),
  )

const numbers = (list: string) =>
  list.split(",").flatMap((range) => {
    const [first, last = first] = range.split("-").map(Number)
    return Array.from({ length: last - first + 1 }, (_, index) => first + index)
  })

/** What the kernel has for a process now: its CPUs, nice, scheduling policy (5 is idle) and, for a command, disk class. */
const of = (pid: number | "self") => {
  const stat = fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ").at(-1)!.split(" ")
  return {
    cpus: numbers(fs.readFileSync(`/proc/${pid}/status`, "utf8").match(/Cpus_allowed_list:\s*(\S+)/)![1]),
    nice: Number(stat[16]),
    policy: Number(stat[38]),
  }
}
const all = (pids: number[]) => {
  const has = pids.map(of)
  return has.map((one, index) => ({
    ...one,
    disk: Bun.spawnSync(["ionice", "-p", String(pids[index])])
      .stdout.toString()
      .trim(),
  }))
}
type Has = ReturnType<typeof all>[number]

/** Runs a command that starts another: what it has at once, and what both have as soon as the other is there. */
async function look(directory: string, runner: string, limits: RunnerProtocol.Limits) {
  const folder = fs.mkdtempSync(path.join(directory, "look-"))
  const hold = path.join(folder, "hold")
  const started = path.join(folder, "started")
  Bun.spawnSync(["mkfifo", hold])
  // Open for reading too, so that neither end waits for the other.
  const gate = fs.openSync(hold, "r+")
  try {
    return await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(runner)
        const input = command(folder, "sh -c 'echo $$ > started; read _ < hold'; exit 3", { limits })
        const { command: parent } = yield* connection.start(input)
        const [first] = all([parent.pid])
        const written = () => fs.existsSync(started) && fs.readFileSync(started, "utf8").endsWith("\n")
        yield* Effect.promise(() => until(written, "the command's own command", 60_000))
        const [then, child] = all([parent.pid, Number(fs.readFileSync(started, "utf8"))])
        const self = of("self")
        fs.writeSync(gate, "\n")
        const events = yield* connection.watch(input.id, { offset: 0, output: false }).pipe(Stream.runCollect)
        return { first, then, child, self, last: events.at(-1) }
      }),
    )
  } finally {
    fs.closeSync(gate)
  }
}

/**
 * That a command has `wanted` when it starts, that what it starts has the same as it, and that the runner, which is this
 * process, keeps its own CPUs.
 *
 * A daemon of the computer may set any process's priority or disk class again, by its name or its place, at any moment:
 * one that takes everything started over ssh out of the idle class every 5 seconds made this test fail. So the command
 * is read at once, its own command is compared with it whenever that comes, and a look that a daemon fell into is taken
 * again with a new command, while a limit that isn't applied, or isn't inherited, is missing in every look. The CPUs,
 * which no such daemon sets, are right in each. Where a daemon has put this process itself in the idle class, a command
 * is in it without being asked to: that each limit is asked for is the test above.
 */
async function gives(limits: RunnerProtocol.Limits, wanted: Partial<Has>) {
  await using host = await served()
  const before = of("self")
  let seen = await look(host.path, host.runner.directory, limits)
  for (let looks = 1; ; looks++) {
    expect(seen.last).toMatchObject({ type: "exit", exit: { status: "exited", code: 3 } })
    for (const one of [seen.first, seen.then, seen.child]) expect(one.cpus).toEqual(wanted.cpus ?? before.cpus)
    expect(seen.self.cpus).toEqual(before.cpus)
    if (Bun.deepMatch(wanted, seen.first) && Bun.deepEquals(seen.child, seen.then)) return
    if (looks === 20) break
    seen = await look(host.path, host.runner.directory, limits)
  }
  expect(seen.first).toMatchObject(wanted)
  expect(seen.child).toEqual(seen.then)
}

const linux = process.platform === "linux" ? test : test.skip

// By the kernel's own tables: sched_setaffinity, sched_setscheduler and ioprio_set.
const CALLS = { x64: [203, 144, 251], arm64: [122, 119, 30] }[process.arch as "x64" | "arm64"]

/** What the kernel is asked for a command's process, whose every call it answers with `answer`. */
async function asked(limits: RunnerProtocol.Limits, answer = 0) {
  const calls: unknown[] = []
  using _get = spyOn(os, "getPriority").mockReturnValue(0)
  using _set = spyOn(os, "setPriority").mockImplementation(
    ((...set: unknown[]) => void calls.push(["nice", ...set])) as never,
  )
  const give = await RunnerLimits.make({
    warn: () => {},
    syscall: (number, a, b, c) => {
      // A buffer as its bytes, without the zeros after them.
      const bytes =
        typeof c === "number"
          ? c
          : Buffer.from(c)
              .toString("hex")
              .replace(/(00)+$/, "")
      calls.push([["cpus", "class", "disk"][CALLS.indexOf(number)] ?? number, a, b, bytes])
      return answer
    },
  })
  give(4242, limits)
  return calls
}

describe("limits", () => {
  linux("each limit is asked of the kernel for the command's process, and nothing for another", async () => {
    // CPUs 1, 3 and 4 are the bits 0x1a. The class is 5, idle, without the flag that keeps it from what the command
    // starts. A disk priority is for one process (1): its class above bit 13 (3 idle, 2 best effort), its level below.
    expect(await asked({ cpus: "1,3-4", priority: "idle", disk: "idle" })).toEqual([
      ["cpus", 4242, 1024, "1a"],
      ["class", 4242, 5, ""],
      ["disk", 1, 4242, 3 << 13],
    ])
    expect(await asked({ priority: 19, disk: "low" })).toEqual([
      ["nice", 4242, 19],
      ["disk", 1, 4242, (2 << 13) + 7],
    ])
    expect(await asked({})).toEqual([])
    // Without an idle class, the lowest nice.
    expect(await asked({ priority: "idle" }, -1)).toEqual([
      ["class", 4242, 5, ""],
      ["nice", 4242, 19],
    ])
  })

  linux(
    "a command and what it starts get the CPUs, the priority and the disk class; the runner keeps its own",
    async () => {
      // All but one of this process's CPUs: on a single one that is busy, a command in the idle class hardly runs.
      const own = of("self").cpus
      const cpus = own.length > 1 ? own.slice(1) : own
      await gives({ cpus: cpus.join(","), priority: "idle", disk: "idle" }, { cpus, policy: 5, disk: "idle" })
    },
    120_000,
  )

  linux(
    "a nice value and the low disk class are applied as given",
    () => gives({ priority: 19, disk: "low" }, { nice: 19, disk: "best-effort: prio 7" }),
    120_000,
  )

  test("without limits a command inherits the runner's, and the gate leaves nothing behind", async () => {
    await using host = await served()
    const free = await limited(host.path, host.runner.directory, "echo ${__admission-unset}; echo hi >&3")
    expect(free.output[0]).toBe("unset")
    const gated = await limited(
      host.path,
      host.runner.directory,
      "echo ${__admission-unset}; echo hi >&3 || echo closed",
      {
        priority: 1,
      },
    )
    expect(gated.output[0]).toBe("unset")
    expect(gated.output).toContain("closed")
  })

  linux("a limit the machine refuses is left out, said once, and the command runs", async () => {
    const said: string[] = []
    await using host = await served({ log: (line) => said.push(line) })
    for (const _ of [1, 2]) {
      const result = await limited(host.path, host.runner.directory, "echo ran", { cpus: "8000" })
      expect(result.output).toEqual(["ran"])
    }
    expect(said).toEqual([
      "commands run without their limit cpus 8000, which this machine does not apply; this is said only once",
    ])
  })
})
