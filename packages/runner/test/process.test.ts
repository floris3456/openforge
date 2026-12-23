import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import path from "node:path"
import { Effect, Fiber, Stream } from "effect"
import { TestClock } from "effect/testing"
import { RunnerClient } from "../src/client.js"
import { RunnerLock } from "../src/lock.js"
import { RunnerPaths } from "../src/paths.js"
import { alive, command, folder, run, until } from "./fixture/runner.js"

const serve = [process.execPath, path.join(import.meta.dir, "fixture", "serve.ts")]

const parent = (pid: number) => Number(fs.readFileSync(`/proc/${pid}/stat`, "utf8").split(") ")[1].split(" ")[1])

/** A program that starts once the file `gate` exists. */
const gated = (gate: string, argv: ReadonlyArray<string>) => [
  "/bin/sh",
  "-c",
  'while [ ! -e "$0" ]; do sleep 0.02; done; exec "$@"',
  gate,
  ...argv,
]

/** Launches `programs` one after another, the last one again and again; counts them. */
const launches = (directory: string, ...programs: ReadonlyArray<string>[]) => {
  const made = { count: 0 }
  return {
    made,
    launch: Effect.suspend(() =>
      RunnerClient.launch(programs[Math.min(made.count++, programs.length - 1)]!, directory),
    ),
  }
}

describe("runner process", () => {
  test("a runner that takes 15 s to come up is waited for while its process lives", async () => {
    await using directory = await folder()
    const runner = path.join(directory.path, "runner")
    const gate = path.join(directory.path, "gate")
    await run(
      Effect.gen(function* () {
        const { made, launch } = launches(runner, gated(gate, [...serve, runner]))
        const starting = yield* RunnerClient.connectOrStart(runner, launch).pipe(
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* Effect.promise(() => until(() => made.count === 1 && fs.existsSync(RunnerPaths.log(runner))))
        // The 15 s pass on the client's clock only; the runner starts after them.
        yield* TestClock.adjust("15 seconds")
        fs.writeFileSync(gate, "")
        while (starting.pollUnsafe() === undefined) {
          yield* TestClock.adjust("20 millis")
          yield* Effect.promise(() => Bun.sleep(5))
        }
        const connection = yield* Fiber.join(starting)
        expect(made.count).toBe(1)
        process.kill(connection.pid, "SIGTERM")
        expect(yield* connection.closed).toBe("bye")
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test("a runner that ends as it starts fails the start at once, with how it ended and what it said", async () => {
    await using directory = await folder()
    const fails = (name: string, script: string) => {
      const runner = path.join(directory.path, name)
      return RunnerClient.connectOrStart(runner, RunnerClient.launch(["/bin/sh", "-c", script], runner)).pipe(
        Effect.flip,
        Effect.map((error) => error.message.replace(runner, "R")),
      )
    }
    await run(
      Effect.gen(function* () {
        // On a clock that stands still: only the runner's end can fail these.
        expect(yield* fails("says", "echo first >&2; echo 'no space left' >&2; exit 3")).toBe(
          "the runner in R ended as it started (exit 3): no space left",
        )
        expect(yield* fails("killed", "kill -KILL $$")).toBe("the runner in R ended as it started (SIGKILL)")
      }).pipe(Effect.provide(TestClock.layer())),
    )
  })

  test("a program that isn't there fails the start at once", async () => {
    await using directory = await folder()
    const runner = path.join(directory.path, "runner")
    const error = await run(
      RunnerClient.connectOrStart(runner, RunnerClient.launch([path.join(directory.path, "none")], runner)).pipe(
        Effect.flip,
        Effect.provide(TestClock.layer()),
      ),
    )
    expect(error.message).toContain("ended as it started (exit 127)")
  })

  test("a runner that came up and rested before it was reached is launched again", async () => {
    await using directory = await folder()
    const runner = path.join(directory.path, "runner")
    await run(
      Effect.gen(function* () {
        const { made, launch } = launches(runner, ["/bin/sh", "-c", "exit 0"], [...serve, runner])
        const connection = yield* RunnerClient.connectOrStart(runner, launch)
        expect(made.count).toBe(2)
        process.kill(connection.pid, "SIGTERM")
        yield* connection.closed
      }),
    )
  })

  test("a program that ends well again and again without coming up is not launched for ever", async () => {
    await using directory = await folder()
    const runner = path.join(directory.path, "runner")
    const { made, launch } = launches(runner, ["/bin/sh", "-c", "exit 0"])
    const error = await run(
      RunnerClient.connectOrStart(runner, launch).pipe(Effect.flip, Effect.provide(TestClock.layer())),
    )
    expect(error.message).toBe(`the runner in ${runner} ended as it started (exit 0)`)
    expect(made.count).toBe(5)
  })

  test("a launched runner that finds another one's lock waits for that one, and starts anew once it is gone", async () => {
    await using directory = await folder()
    const runner = path.join(directory.path, "runner")
    fs.mkdirSync(runner)
    const other = (await RunnerLock.acquire(RunnerPaths.lock(runner)))!
    await run(
      Effect.gen(function* () {
        const { made, launch } = launches(
          runner,
          ["/bin/sh", "-c", `echo locked >&2; exit ${RunnerLock.LOCKED}`],
          [...serve, runner],
        )
        const starting = yield* RunnerClient.connectOrStart(runner, launch).pipe(
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* Effect.promise(() =>
          until(
            () => fs.existsSync(RunnerPaths.log(runner)) && fs.readFileSync(RunnerPaths.log(runner), "utf8") !== "",
          ),
        )
        other.release()
        const connection = yield* Fiber.join(starting)
        expect(made.count).toBe(2)
        process.kill(connection.pid, "SIGTERM")
        yield* connection.closed
      }),
    )
  })

  test("once a runner is up, nothing of its launch stays beside it", async () => {
    await using directory = await folder()
    const runner = path.join(directory.path, "runner")
    const ours = () =>
      Bun.spawnSync(["ps", "-A", "-ww", "-o", "ppid=,args="])
        .stdout.toString()
        .split("\n")
        .filter((line) => Number(line.trim().split(/\s+/)[0]) === process.pid && line.includes(runner))
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connectOrStart(runner, RunnerClient.launch([...serve, runner], runner))
        yield* Effect.promise(() => until(() => ours().length === 0, "the end of the launch"))
        expect(alive(connection.pid)).toBe(true)
        process.kill(connection.pid, "SIGTERM")
        yield* connection.closed
      }),
    )
  })

  test("starts detached, and when it dies its commands keep running and its client sees it lost", async () => {
    await using directory = await folder()
    const runner = path.join(directory.path, "runner")
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connectOrStart(runner, RunnerClient.launch([...serve, runner], runner))
        expect(connection.pid).not.toBe(process.pid)
        if (process.platform === "linux") expect(parent(connection.pid)).not.toBe(process.pid)
        expect(yield* Effect.promise(() => RunnerLock.held(RunnerPaths.lock(runner)))).toBe(true)
        const started = yield* connection.start(command(directory.path, "sleep 30"))
        process.kill(connection.pid, "SIGKILL")
        expect(yield* connection.closed).toBe("lost")
        expect(alive(started.command.pgid)).toBe(true)
        // The kernel closes a dead process's files one by one: its client can see the socket close before its lock
        // goes (a booked suites run on the busy 5090, 21 Dec 2026; 1 run in 20 to 40 with busy loops beside it). The
        // lock goes with it all the same; the test's timeout bounds the wait.
        yield* Effect.promise(async () => {
          while (await RunnerLock.held(RunnerPaths.lock(runner))) await Bun.sleep(5)
        })
        process.kill(-started.command.pgid, "SIGKILL")
      }),
    )
  })

  test("asked to stop, it stops its commands, writes their exits and says goodbye", async () => {
    await using directory = await folder()
    const runner = path.join(directory.path, "runner")
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connectOrStart(
          runner,
          RunnerClient.launch([...serve, runner, "test", "200"], runner),
        )
        const input = command(directory.path, "trap '' TERM; echo armed; while :; do sleep 0.05; done")
        const started = yield* connection.start(input)
        // A SIGTERM before the command's trap is set ends it at once, with no SIGKILL to wait for (20 Dec 2026, the busy
        // 5090): it is stopped only once it says the trap is set.
        yield* Effect.promise(async () => {
          while (!(fs.existsSync(input.output) && fs.readFileSync(input.output, "utf8").includes("armed")))
            await Bun.sleep(10)
        })
        const exit = yield* connection
          .watch(input.id, { offset: 0, output: false })
          .pipe(Stream.runLast, Effect.forkScoped({ startImmediately: true }))
        process.kill(connection.pid, "SIGTERM")
        const last = yield* Fiber.join(exit)
        expect(last._tag === "Some" && last.value).toMatchObject({
          type: "exit",
          exit: { status: "killed", signal: "SIGKILL" },
        })
        expect(yield* connection.closed).toBe("bye")
        expect(fs.existsSync(RunnerPaths.exit(input.output))).toBe(true)
        expect(alive(started.command.pgid)).toBe(false)
      }),
    )
  })
})
