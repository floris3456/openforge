import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import { Effect, Stream } from "effect"
import { RunnerClient } from "../src/client.js"
import { RunnerProtocol } from "../src/protocol.js"
import { command, run, served } from "./fixture/runner.js"

// What a process and a shell it started say of themselves: their CPUs, nice, scheduling policy (5 is idle) and disk class.
const SAY =
  "say() { awk '/Cpus_allowed_list/ {print $2}' /proc/self/status; awk '{sub(/^.*\\) /, \"\"); print $17, $39}' /proc/self/stat; ionice -p $$; }; "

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

const own = () => ({
  cpus: fs.readFileSync("/proc/self/status", "utf8").match(/Cpus_allowed_list:\s*(\S+)/)?.[1] ?? "",
  sched: fs.readFileSync("/proc/self/stat", "utf8").split(") ")[1].split(" "),
})
const linux = process.platform === "linux" ? test : test.skip

describe("limits", () => {
  linux(
    "a command and what it starts get the CPUs, the priority and the disk class; the runner keeps its own",
    async () => {
      await using host = await served()
      const before = own()
      const cpu = before.cpus.match(/\d+/)![0]
      const result = await limited(
        host.path,
        host.runner.directory,
        `${SAY}say; sh -c '${SAY.replaceAll("'", `'\\''`)}say'; exit 3`,
        {
          cpus: cpu,
          priority: "idle",
          disk: "idle",
        },
      )
      expect(result.exit).toMatchObject({ status: "exited", code: 3 })
      const one = [cpu, expect.stringMatching(/^-?\d+ 5$/), "idle"]
      expect(result.output).toEqual([...one, ...one])
      // This process is the runner here.
      const after = own()
      expect(after.cpus).toBe(before.cpus)
      expect([after.sched[16], after.sched[38]]).toEqual([before.sched[16], before.sched[38]])
    },
  )

  linux("a nice value and the low disk class are applied as given", async () => {
    await using host = await served()
    const result = await limited(host.path, host.runner.directory, `${SAY}say`, { priority: 19, disk: "low" })
    expect(result.output.slice(1)).toEqual([`19 ${own().sched[38]}`, "best-effort: prio 7"])
  })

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
