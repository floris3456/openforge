import { afterEach, describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { OomRank } from "@opencode/util/oom-rank"
import { Effect, Stream } from "effect"
import { RunnerClient } from "../src/client.js"
import { RunnerPaths } from "../src/paths.js"
import { RunnerProtocol } from "../src/protocol.js"
import { command, folder, run, served } from "./fixture/runner.js"

// When memory runs out, the kernel ends the process with the highest rank first: a command, never its runner.

const linux = process.platform === "linux"
const rank = () => Number(fs.readFileSync("/proc/self/oom_score_adj", "utf8"))
const own = linux ? rank() : 0
const at = (value: number) => fs.writeFileSync("/proc/self/oom_score_adj", String(value))
afterEach(() => {
  if (linux) at(own)
})

const printed = (host: { path: string; runner: { directory: string } }, input: Partial<RunnerProtocol.Start>) =>
  run(
    Effect.gen(function* () {
      const connection = yield* RunnerClient.connect(host.runner.directory)
      // Its shell's rank, before anything else, then that of a command it starts.
      const start = command(host.path, "cat /proc/$$/oom_score_adj; cat /proc/self/oom_score_adj", input)
      yield* connection.start(start)
      const events = yield* connection.watch(start.id, { offset: 0, output: true }).pipe(Stream.runCollect)
      const output = Buffer.concat(events.flatMap((event) => (event.type === "output" ? [event.data] : [])))
      return output.toString().trim().split("\n").map(Number)
    }),
  )

describe.skipIf(!linux)("a command's rank", () => {
  const above = Math.max(own, OomRank.COMMAND)

  test("is above the runner's from its first line on, also for what it starts, with limits and without a shell", async () => {
    await using host = await served()
    expect(await printed(host, {})).toEqual([above, above])
    expect(await printed(host, { limits: { priority: 19 } })).toEqual([above, above])
    expect(await printed(host, { argv: ["cat", "/proc/self/oom_score_adj"] })).toEqual([above])
    expect(rank()).toBe(own)
  })

  test("stays where it is when it is higher already", async () => {
    await using host = await served()
    at(900)
    expect(await printed(host, {})).toEqual([900, 900])
  })

  test.skipIf(own >= OomRank.COMMAND)(
    "is not that of a runner a command starts, nor of the shell that waits for it",
    async () => {
      await using directory = await folder()
      at(OomRank.COMMAND)
      const ended = await run(
        RunnerClient.launch(
          ["sh", "-c", "cat /proc/$PPID/oom_score_adj /proc/$$/oom_score_adj >&2; exit 5"],
          directory.path,
        ).pipe(Effect.flatMap((launched) => launched.ended)),
      )
      expect(ended.code).toBe(5)
      expect(fs.readFileSync(path.join(RunnerPaths.log(directory.path)), "utf8")).toBe("0\n0\n")
    },
  )
})
