import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Effect } from "effect"
import { RunnerClient } from "../src/client.js"
import { RunnerGuard } from "../src/guard.js"
import { RunnerPaths } from "../src/paths.js"
import { alive, command, folder, run, served, until } from "./fixture/runner.js"

// The filter that keeps a command's signals from the first process, from everyone at once and from the runner. Here it
// spares processes of the test's own instead: what 1 and -1 do is tried in a container that may end
// (workspace task 4vfgsfp40zvh).

const linux = process.platform === "linux" ? test : test.skip
const me = process.getuid?.()

describe("the runner's filter", () => {
  /** A stand-in for the system calls that writes down what is asked; `needs`: a filter wants `no_new_privs` first. */
  const kernel = (needs: boolean) => {
    const calls: string[] = []
    let privileges = !needs
    return {
      calls,
      installFilterOnThreads: () => {
        calls.push("filter")
        if (!privileges) throw new Error("Permission denied")
      },
      noNewPrivileges: () => {
        calls.push("no_new_privs")
        privileges = true
      },
    }
  }

  linux("goes on where the first process is of the same user, without giving up privileges when it can", async () => {
    const said: string[] = []
    const warn = (line: string) => void said.push(line)
    const user = kernel(true)
    expect(await RunnerGuard.install({ warn, native: user, first: me, has: () => false })).toBe(true)
    expect(user.calls).toEqual(["filter", "no_new_privs", "filter"])
    const root = kernel(false)
    expect(await RunnerGuard.install({ warn, native: root, first: me, has: () => true })).toBe(true)
    expect(root.calls).toEqual(["filter"])
    const other = kernel(true)
    expect(await RunnerGuard.install({ warn, native: other, first: me! + 1, has: () => false })).toBe(false)
    expect(other.calls).toEqual([])
    expect(said).toEqual([])
  })

  linux("stays off where commands have sudo that it would break, and where it can't be had, and says so", async () => {
    const said: string[] = []
    const warn = (line: string) => void said.push(line)
    const sudo = kernel(true)
    const has = (program: string) => program === "sudo"
    expect(await RunnerGuard.install({ warn, native: sudo, first: me, has })).toBe(false)
    expect(sudo.calls).toEqual(["filter"])
    const none = {
      installFilterOnThreads: () => {
        throw new Error("Function not implemented")
      },
      noNewPrivileges: () => {},
    }
    expect(await RunnerGuard.install({ warn, native: none, first: me, has: () => false })).toBe(false)
    expect(said).toEqual([
      "commands can signal process 1 and -1: refusing that would keep them from using sudo",
      "commands can signal process 1 and -1: Function not implemented",
    ])
  })

  linux(
    "a shell's own kill and another language's are refused for a spared number, and reach every other",
    async () => {
      const start = () => Bun.spawn(["sleep", "60"], { detached: true, stdio: ["ignore", "ignore", "ignore"] })
      const spared = start()
      const own = [start(), start(), start()]
      try {
        const script = [
          `kill ${spared.pid} || echo "refused $?"`,
          `kill -s KILL -- -${spared.pid} || echo "refused $?"`,
          `"${process.execPath}" -e 'try { process.kill(${spared.pid}) } catch (error) { console.log(error.code) }'`,
          `kill -0 ${spared.pid} && echo "there"`,
          `kill ${own[0]!.pid} && kill -s KILL -- -${own[1]!.pid} && echo sent`,
          `sleep 60 & kill $! && echo "a child"`,
        ].join("\n")
        const ran = Bun.spawnSync(
          [
            process.execPath,
            path.join(import.meta.dir, "fixture/guarded.ts"),
            `${spared.pid},-${spared.pid}`,
            "/bin/sh",
            "-c",
            script,
          ],
          { stdio: ["ignore", "pipe", "pipe"] },
        )
        expect(ran.stdout.toString()).toBe("refused 1\nrefused 1\nEPERM\nthere\nsent\na child\n")
        expect(RunnerGuard.refused(ran.stderr)).toBe(true)
        expect(alive(spared.pid)).toBe(true)
        await Promise.all([own[0]!.exited, own[1]!.exited])
        expect([own[0]!.signalCode, own[1]!.signalCode, own[2]!.signalCode]).toEqual(["SIGTERM", "SIGKILL", null])
      } finally {
        for (const child of [spared, ...own]) child.kill("SIGKILL")
      }
    },
  )
})

test("a command whose signal was refused is told so once, at its end; any other's output stays as it is", async () => {
  await using host = await served({ guarded: true })
  const refused = 'for n in 1 2; do echo "sh: 1: kill: Operation not permitted" >&2; sleep 0.05; done; printf on'
  for (const [script, output] of [
    [refused, `${"sh: 1: kill: Operation not permitted\n".repeat(2)}on\n${RunnerGuard.NOTE}\n`],
    ["echo 'rm: x: Operation not permitted'; echo killed", "rm: x: Operation not permitted\nkilled\n"],
  ] as const) {
    const input = command(host.path, script)
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(host.runner.directory)
        yield* connection.start(input)
        yield* Effect.promise(() => until(() => fs.existsSync(RunnerPaths.exit(input.output))))
      }),
    )
    expect(fs.readFileSync(input.output, "utf8")).toBe(output)
  }
})

linux("a command comes with the filter whichever way and from whichever thread it is started", async () => {
  const spared = Bun.spawn(["sleep", "60"], { stdio: ["ignore", "ignore", "ignore"] })
  try {
    const ran = Bun.spawnSync([process.execPath, path.join(import.meta.dir, "fixture/ways.ts"), String(spared.pid)], {
      stdio: ["ignore", "pipe", "inherit"],
    })
    expect(JSON.parse(ran.stdout.toString())).toEqual({
      "Bun.spawn": 1,
      "Bun.spawnSync": 1,
      "node:child_process": 1,
      "a thread from before": 1,
      "a thread from after": 1,
    })
    expect(alive(spared.pid)).toBe(true)
  } finally {
    spared.kill("SIGKILL")
  }
})

linux("a real runner's command has every filter the runner has", async () => {
  await using directory = await folder()
  const serve = [process.execPath, path.join(import.meta.dir, "fixture", "serve.ts")]
  const input = command(directory.path, "grep Seccomp_filters /proc/self/status")
  await run(
    Effect.gen(function* () {
      const runner = path.join(directory.path, "runner")
      const connection = yield* RunnerClient.connectOrStart(runner, RunnerClient.launch([...serve, runner], runner))
      yield* connection.start(input)
      yield* Effect.promise(() => until(() => fs.existsSync(RunnerPaths.exit(input.output))))
      const status = fs.readFileSync(`/proc/${connection.pid}/status`, "utf8")
      expect(fs.readFileSync(input.output, "utf8").trim()).toBe(/^Seccomp_filters.*$/m.exec(status)![0])
      process.kill(connection.pid, "SIGTERM")
      yield* connection.closed
    }),
  )
})
