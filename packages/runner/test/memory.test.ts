import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Effect, Stream } from "effect"
import { RunnerClient } from "../src/client.js"
import { RunnerMemory } from "../src/memory.js"
import { command, folder, run, served } from "./fixture/runner.js"

// The kernel ends a command for memory with SIGKILL and tells nobody. Its count of such ends does: the test's own, which
// the command raises as the kernel would.

const SURE =
  "[the system ended this command because memory ran out; the same command will probably end the same way here]"
const LIKELY = SURE.replace("system ended", "system probably ended")

/** Runs `script`, where `$COUNT` is the file that counts, and gives its output and exit. */
async function runs(
  script: string,
  { group = true, stop = false } = {},
): Promise<{ output: string; code?: number; signal?: string }> {
  const counts = fs.mkdtempSync(path.join(process.env.TMPDIR ?? "/tmp", "runner-memory-"))
  const own = /^0::(\/.*)$/m.exec(fs.readFileSync("/proc/self/cgroup", "utf8"))?.[1] ?? "/"
  const file = group ? path.join(counts, own, "memory.events") : path.join(counts, "vmstat")
  fs.mkdirSync(path.dirname(file), { recursive: true })
  fs.writeFileSync(file, "oom 1\noom_kill 1\noom_group_kill 0\n")
  try {
    await using host = await served({ memory: { groups: counts, machine: path.join(counts, "vmstat") }, killAfter: 50 })
    return await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(host.runner.directory)
        const input = command(host.path, `rise() { printf 'oom 2\\noom_kill 2\\n' > ${file}; }; ${script}`)
        yield* connection.start(input)
        if (stop) {
          yield* connection.watch(input.id, { offset: 0, output: true }).pipe(
            Stream.takeUntil((event) => event.type === "output"),
            Stream.runDrain,
          )
          yield* connection.signal(input.id, "SIGKILL")
        }
        const events = yield* connection.watch(input.id, { offset: 0, output: true }).pipe(Stream.runCollect)
        const last = events.at(-1)
        if (last?.type !== "exit") throw new Error("the watch did not end with the exit")
        const output = Buffer.concat(events.flatMap((event) => (event.type === "output" ? [event.data] : [])))
        return { output: output.toString(), code: last.exit.code, signal: last.exit.signal }
      }),
    )
  } finally {
    fs.rmSync(counts, { recursive: true, force: true })
  }
}

describe.skipIf(process.platform !== "linux")("a command the system ended for memory", () => {
  test("says so for certain only by the count of a group of its own", async () => {
    await using dir = await folder()
    const count = (group: string, ended: number) => {
      fs.mkdirSync(path.join(dir.path, group), { recursive: true })
      fs.writeFileSync(path.join(dir.path, group, "memory.events"), `oom_kill ${ended}\n`)
    }
    const process = (name: string, group: string) => {
      fs.mkdirSync(path.join(dir.path, name), { recursive: true })
      fs.writeFileSync(path.join(dir.path, name, "cgroup"), `0::${group}\n`)
    }
    process("self", "/runner")
    process("7", "/runner")
    process("8", "/runner/job")
    count("runner", 1)
    count("runner/job", 1)
    const where = { process: dir.path, groups: dir.path, machine: path.join(dir.path, "none") }
    const shared = RunnerMemory.before(7, where)
    const own = RunnerMemory.before(8, where)
    count("runner", 2)
    const killed = { code: null, signal: "SIGKILL" }
    expect(RunnerMemory.note(shared, killed)).toBe(LIKELY)
    // Something else of the runner's group was ended.
    expect(RunnerMemory.note(own, killed)).toBeUndefined()
    count("runner/job", 2)
    expect(RunnerMemory.note(own, killed)).toBe(SURE)
    expect(RunnerMemory.note(own, { code: 137, signal: null })).toBe(LIKELY)
  })

  test("says probably, on a line of its own, by the count it shares with others or by the machine's", async () => {
    expect(await runs("printf part; rise; kill -9 $$")).toEqual({ output: `part\n${LIKELY}\n`, signal: "SIGKILL" })
    expect(await runs("echo whole; rise; kill -9 $$", { group: false })).toEqual({
      output: `whole\n${LIKELY}\n`,
      signal: "SIGKILL",
    })
  })

  test("says probably when its shell lived on and passed the end of a command of its own on", async () => {
    expect(await runs("rise; sh -c 'kill -9 $$' 2>/dev/null; exit $?")).toEqual({ output: `${LIKELY}\n`, code: 137 })
  })

  test("nothing is said of an end that wasn't for memory, or that nobody can tell", async () => {
    // A kill by someone, while nothing was ended for memory.
    expect(await runs("kill -9 $$")).toEqual({ output: "", signal: "SIGKILL" })
    // Something else was ended for memory meanwhile.
    expect(await runs("rise; exit 1")).toEqual({ output: "", code: 1 })
    expect(await runs("rise")).toEqual({ output: "", code: 0 })
    // Stopped by the runner itself.
    expect(await runs("rise; echo up; sleep 60", { stop: true })).toEqual({ output: "up\n", signal: "SIGKILL" })
  })
})
