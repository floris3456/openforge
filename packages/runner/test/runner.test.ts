import { describe, expect, test } from "bun:test"
import fs from "node:fs"
import net from "node:net"
import path from "node:path"
import { Effect, Fiber, Stream } from "effect"
import { RunnerClient } from "../src/client.js"
import { RunnerOutput } from "../src/output.js"
import { RunnerPaths } from "../src/paths.js"
import { RunnerProtocol } from "../src/protocol.js"
import { RunnerServer } from "../src/server.js"
import { ends, script, started as begun, sweep, alive as running } from "./fixture/process-session.js"
import { alive, clock, command, folder, run, serve, served, until } from "./fixture/runner.js"

const collect = (connection: RunnerClient.Connection, id: string, offset = 0, output = true) =>
  connection.watch(id, { offset, output }).pipe(Stream.runCollect)

// Opened while the command still runs, as the service does.
const watching = (connection: RunnerClient.Connection, id: string, offset = 0, output = true) =>
  collect(connection, id, offset, output).pipe(Effect.forkScoped({ startImmediately: true }))

const text = (events: ReadonlyArray<RunnerClient.WatchEvent>) =>
  Buffer.concat(events.flatMap((event) => (event.type === "output" ? [event.data] : []))).toString()

const exitOf = (events: ReadonlyArray<RunnerClient.WatchEvent>) => {
  const last = events.at(-1)
  if (last?.type !== "exit") throw new Error("watch did not end with the exit")
  return last.exit
}

const readExit = (output: string) =>
  RunnerProtocol.decodeExit(fs.readFileSync(RunnerPaths.exit(output), "utf8")).pipe((decoded) => {
    if (decoded._tag === "None") throw new Error("invalid exit file")
    return decoded.value
  })

describe("runner", () => {
  test("starts a command, pushes its output from an offset and then its exit, and writes the exit file", async () => {
    await using host = await served()
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(host.runner.directory)
        expect(connection).toMatchObject({ protocol: 1, version: "test", pid: process.pid })
        const ready = path.join(host.path, "ready")
        const input = command(
          host.path,
          `printf 'hello '; while [ ! -e ${ready} ]; do sleep 0.01; done; printf world; exit 3`,
          { meta: { command: "greeting" } },
        )
        const started = yield* connection.start(input)
        expect(started.existing).toBe(false)
        expect(started.command).toMatchObject({ id: input.id, pgid: started.command.pid, deadline: null })
        expect(alive(started.command.pid)).toBe(true)

        const whole = yield* watching(connection, input.id, 0)
        const rest = yield* watching(connection, input.id, 6)
        yield* Effect.promise(() => until(() => fs.existsSync(input.output) && fs.statSync(input.output).size === 6))
        fs.writeFileSync(ready, "")
        const events = yield* Fiber.join(whole)
        expect(events[0]).toMatchObject({ type: "command", command: { id: input.id } })
        expect(text(events)).toBe("hello world")
        const exit = exitOf(events)
        expect(exit).toMatchObject({ id: input.id, status: "exited", code: 3, size: 11, lines: 0 })
        expect(exit.layout).toBeUndefined()
        expect(readExit(input.output)).toEqual(exit)
        expect(fs.readFileSync(input.output, "utf8")).toBe("hello world")
        expect(fs.statSync(input.output).mode & 0o777).toBe(0o600)

        const later = yield* Fiber.join(rest)
        expect(text(later)).toBe("world")
        expect(exitOf(later)).toEqual(exit)
      }),
    )
    await host.rest()
  })

  test("starting the same id twice gives the same command", async () => {
    await using host = await served()
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(host.runner.directory)
        const input = command(host.path, "sleep 30")
        const first = yield* connection.start(input)
        const second = yield* connection.start({ ...input, argv: ["/bin/sh", "-c", "exit 1"] })
        expect(second.existing).toBe(true)
        expect(second.command.pid).toBe(first.command.pid)
        expect((yield* connection.list).map((item) => item.id)).toEqual([input.id])
        const exit = yield* watching(connection, input.id, 0, false)
        yield* connection.signal(input.id, "SIGKILL")
        expect(exitOf(yield* Fiber.join(exit))).toMatchObject({
          status: "killed",
          signal: "SIGKILL",
        })
      }),
    )
    await host.rest()
  })

  test("a SIGTERM to a command reaches its whole group and turns into SIGKILL when ignored", async () => {
    await using host = await served({ killAfter: 200 })
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(host.runner.directory)
        const ready = path.join(host.path, "ready")
        const input = command(host.path, `trap '' TERM; sleep 30 & echo $! > child; : > ${ready}; wait; wait`)
        const started = yield* connection.start(input)
        yield* Effect.promise(() => until(() => fs.existsSync(ready)))
        const child = Number(fs.readFileSync(path.join(host.path, "child"), "utf8"))
        expect(alive(child)).toBe(true)
        const watched = yield* watching(connection, input.id, 0, false)
        yield* connection.signal(input.id, "SIGTERM")
        const exit = exitOf(yield* Fiber.join(watched))
        expect(exit).toMatchObject({ status: "killed", signal: "SIGKILL" })
        expect(exit.ended - exit.started).toBeGreaterThanOrEqual(200)
        expect(alive(started.command.pid)).toBe(false)
        yield* Effect.promise(() => until(() => !alive(child)))
      }),
    )
    await host.rest()
  })

  // `timeout` makes a process group of its own, so a signal to the command's group alone leaves it running with all it
  // started (workspace task 0evh5178982s).
  for (const [way, stop] of [
    ["a `kill` of its number from outside", (_connection, _id, pid) => Effect.sync(() => process.kill(pid, "SIGTERM"))],
    ["its deadline", (connection, id) => connection.deadline(id, Date.now())],
    ["the client's stop", (connection, id) => connection.signal(id, "SIGTERM")],
    ["its removal", (connection, id) => connection.signal(id, "SIGTERM", { remove: true })],
  ] as ReadonlyArray<
    [string, (connection: RunnerClient.Connection, id: string, pid: number) => Effect.Effect<unknown, unknown>]
  >)
    for (const ignore of [false, true])
      test(`${way} ends what a command started in a group of its own${ignore ? ", even what ignores a SIGTERM" : ""}, and not what has a session of its own`, async () => {
        await using host = await served({ killAfter: 200 })
        await run(
          Effect.gen(function* () {
            const connection = yield* RunnerClient.connect(host.runner.directory)
            const input = command(host.path, script(host.path, { ignore }))
            const started = yield* connection.start(input)
            const { inner, apart } = yield* Effect.promise(() => begun(host.path))
            yield* Effect.addFinalizer(() => Effect.sync(() => sweep(inner, apart)))
            const watched = yield* watching(connection, input.id, 0, false)
            yield* stop(connection, input.id, started.command.pid)
            if (way === "its deadline") host.clock.pass()
            exitOf(yield* Fiber.join(watched))
            expect(yield* Effect.promise(() => ends(inner))).toBe(true)
            expect(running(apart)).toBe(true)
          }),
        )
        await host.rest()
      })

  test("a command that ends by itself leaves what it started in the background", async () => {
    await using host = await served()
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(host.runner.directory)
        const input = command(
          host.path,
          `(${script(host.path)}) & while [ ! -e "${host.path}/inner" ]; do sleep 0.01; done; exit 3`,
        )
        yield* connection.start(input)
        const watched = yield* watching(connection, input.id, 0, false)
        const { inner, apart } = yield* Effect.promise(() => begun(host.path))
        yield* Effect.addFinalizer(() => Effect.sync(() => sweep(inner, apart)))
        expect(exitOf(yield* Fiber.join(watched))).toMatchObject({ status: "exited", code: 3 })
        expect(running(inner)).toBe(true)
      }),
    )
    await host.rest()
  })

  test("ends a command at its deadline, which the client can move or clear", async () => {
    await using host = await served()
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(host.runner.directory)
        const ready = path.join(host.path, "ready")
        const timed = command(host.path, "sleep 30", { deadline: Date.now() + 60_000 })
        const cleared = command(host.path, `while [ ! -e ${ready} ]; do sleep 0.01; done; printf done`, {
          deadline: Date.now() + 100,
        })
        yield* connection.start(timed)
        yield* connection.start(cleared)
        const timedExit = yield* watching(connection, timed.id, 0, false)
        const clearedExit = yield* watching(connection, cleared.id)
        expect((yield* connection.deadline(cleared.id, null)).deadline).toBeNull()
        const moved = Date.now() + 100
        expect((yield* connection.deadline(timed.id, moved)).deadline).toBe(moved)
        const answered = Date.now()
        // The runner waits for the moved deadline alone, from when it moved it: the cleared one's wait is gone.
        expect(host.clock.waits).toHaveLength(1)
        expect(host.clock.waits[0]).toBeLessThanOrEqual(100)
        expect(host.clock.waits[0]).toBeGreaterThanOrEqual(moved - answered)
        // Both deadlines are past once the moved one is, and every wait passes: only the timed command ends.
        yield* Effect.promise(() => until(() => Date.now() >= moved, "the moved deadline"))
        host.clock.pass()
        const exit = exitOf(yield* Fiber.join(timedExit))
        expect(exit).toMatchObject({ status: "timeout", signal: "SIGTERM" })
        expect(exit.ended).toBeGreaterThanOrEqual(moved)
        fs.writeFileSync(ready, "")
        const finished = yield* Fiber.join(clearedExit)
        expect(exitOf(finished)).toMatchObject({ status: "exited", code: 0 })
        expect(text(finished)).toBe("done")
      }),
    )
    await host.rest()
  })

  test("after its last command it waits its grace period for another, then stops listening, says bye and frees the folder", async () => {
    await using directory = await folder()
    const folderPath = path.join(directory.path, "runner")
    const time = clock()
    await using runner = await serve({ directory: folderPath, version: "test", grace: 300, schedule: time.schedule })
    const closed = await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(folderPath)
        const first = command(directory.path, "printf one")
        yield* connection.start(first)
        // Nothing runs now: the runner waits its grace for another command.
        yield* Effect.promise(() => until(() => time.waits.length > 0, "the runner resting"))
        expect(time.waits).toEqual([300])
        expect(fs.existsSync(RunnerPaths.exit(first.output))).toBe(true)
        // A late watch still gets the end, and the next command shares this runner.
        expect(exitOf(yield* collect(connection, first.id))).toMatchObject({ status: "exited", code: 0 })
        const second = command(directory.path, "printf two")
        expect((yield* connection.start(second)).existing).toBe(false)
        yield* Effect.promise(() => until(() => time.waits.length > 0, "the runner resting again"))
        expect(time.waits).toEqual([300])
        expect(readExit(second.output)).toMatchObject({ status: "exited", code: 0 })
        // It listens until its grace has passed.
        expect(fs.existsSync(RunnerPaths.socket(folderPath))).toBe(true)
        time.pass()
        const ended = yield* connection.closed
        expect(fs.existsSync(RunnerPaths.socket(folderPath))).toBe(false)
        return ended
      }),
    )
    expect(closed).toBe("bye")
    await runner.closed
    expect(fs.existsSync(RunnerPaths.token(folderPath))).toBe(false)
    expect(await run(RunnerClient.connect(folderPath).pipe(Effect.flip))).toMatchObject({ reason: "unavailable" })
    // The folder is free for the next runner.
    await using next = await serve({ directory: folderPath, version: "test", grace: 50 })
    await next.closed
  })

  test("once the runner has said bye, requests on its connection fail at once", async () => {
    await using host = await served()
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(host.runner.directory)
        host.clock.pass()
        expect(yield* connection.closed).toBe("bye")
        const input = command(host.path, "printf late")
        expect(yield* connection.start(input).pipe(Effect.flip)).toMatchObject({ reason: "closing" })
        expect(yield* collect(connection, input.id).pipe(Effect.flip)).toMatchObject({ reason: "closing" })
      }).pipe(Effect.timeout("2 seconds")),
    )
    await host.runner.closed
  })

  test("a fresh runner that never gets a command exits after its grace period", async () => {
    await using directory = await folder()
    const begun = Date.now()
    // On its own timer, which the other tests' graces stand in for.
    await using runner = await serve({ directory: path.join(directory.path, "runner"), version: "test", grace: 50 })
    await runner.closed
    expect(Date.now() - begun).toBeGreaterThanOrEqual(50)
    expect(fs.existsSync(RunnerPaths.socket(runner.directory))).toBe(false)
  })

  test("only one runner serves a folder at a time", async () => {
    await using directory = await folder()
    const folderPath = path.join(directory.path, "runner")
    const time = clock()
    await using first = await serve({ directory: folderPath, version: "test", schedule: time.schedule })
    expect(
      await RunnerServer.serve({ directory: folderPath, version: "test", wait: 100 }).catch((error) => error),
    ).toBeInstanceOf(RunnerServer.LockedError)
    time.pass()
    await first.closed
  })

  test("refuses a client without the token and one without a shared protocol", async () => {
    await using host = await served()
    const exchange = (line: string) =>
      new Promise<string[]>((resolve) => {
        const lines: string[] = []
        const socket = net.createConnection({ path: RunnerPaths.socket(host.runner.directory) })
        socket.setEncoding("utf8")
        socket.on(
          "data",
          RunnerProtocol.lines(
            (value) => lines.push(value),
            () => {},
          ),
        )
        socket.once("data", () => socket.write(line + "\n"))
        socket.on("close", () => resolve(lines))
      })
    const token = fs.readFileSync(RunnerPaths.token(host.runner.directory), "utf8")
    expect(fs.statSync(RunnerPaths.token(host.runner.directory)).mode & 0o777).toBe(0o600)
    const wrong = await exchange(JSON.stringify({ id: 0, op: "hello", protocol: 1, token: "wrong" }))
    expect(JSON.parse(wrong[0])).toMatchObject({ type: "hello", protocols: [1], version: "test" })
    expect(JSON.parse(wrong[1])).toMatchObject({ id: 0, type: "error", code: "auth" })
    const future = await exchange(JSON.stringify({ id: 0, op: "hello", protocol: 99, token }))
    expect(JSON.parse(future[1])).toMatchObject({ id: 0, type: "error", code: "protocol" })
    await host.rest()
  })

  test("reports a command that cannot start and leaves no file", async () => {
    await using host = await served()
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(host.runner.directory)
        const input = command(host.path, "true", { cwd: path.join(host.path, "missing") })
        expect(yield* connection.start(input).pipe(Effect.flip)).toMatchObject({ reason: "spawn" })
        expect(fs.existsSync(input.output)).toBe(false)
        const missing = {
          ...command(host.path, "true"),
          argv: [path.join(host.path, "no-such-shell")] as const,
        }
        expect(yield* connection.start(missing).pipe(Effect.flip)).toMatchObject({ reason: "spawn" })
        expect(fs.existsSync(missing.output)).toBe(false)
        expect((yield* connection.list).map((item) => item.id)).toEqual([])
      }),
    )
    await host.rest()
  })

  test("an end is told only once its exit file is written, and removed commands leave no files", async () => {
    await using host = await served()
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(host.runner.directory)
        // Watched once started, a short command's watch often comes while its end is being written.
        for (let index = 0; index < 300; index++) {
          const input = command(host.path, "exit 0")
          yield* connection.start(input)
          exitOf(yield* collect(connection, input.id, 0, false))
          expect(fs.existsSync(RunnerPaths.exit(input.output))).toBe(true)
          yield* connection.signal(input.id, "SIGKILL", { remove: true })
        }
      }),
    )
    await host.rest()
    expect(fs.readdirSync(host.path).filter((name) => name !== "runner")).toEqual([])
  })

  test("a command whose leader exited ends a moment later, even while its background process holds the pipes", async () => {
    await using host = await served()
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(host.runner.directory)
        const input = command(host.path, "sleep 30 & printf leader")
        const started = yield* connection.start(input)
        const begun = Date.now()
        const events = yield* collect(connection, input.id)
        expect(Date.now() - begun).toBeLessThan(5_000)
        expect(exitOf(events)).toMatchObject({ status: "exited", code: 0, size: 6 })
        expect(text(events)).toBe("leader")
        process.kill(-started.command.pgid, "SIGKILL")
      }),
    )
    await host.rest()
  })

  test("removing a command stops it and deletes its files", async () => {
    await using host = await served()
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(host.runner.directory)
        const input = command(host.path, "printf partial; sleep 30")
        yield* connection.start(input)
        const exit = yield* watching(connection, input.id, 0, false)
        yield* connection.signal(input.id, "SIGTERM", { remove: true })
        expect(exitOf(yield* Fiber.join(exit))).toMatchObject({ status: "killed" })
        expect(fs.existsSync(input.output)).toBe(false)
        expect(fs.existsSync(RunnerPaths.exit(input.output))).toBe(false)
      }),
    )
    await host.rest()
  })
})

describe("runner output", () => {
  test("keeps the first and the newest bytes within the limit, and says how much it dropped", async () => {
    await using host = await served({ bounds: { head: 16, limit: 96 } })
    const lines = Array.from({ length: 40 }, (_, index) => `line ${String(index).padStart(3, "0")}\n`).join("")
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(host.runner.directory)
        const release = path.join(host.path, "release")
        const input = command(host.path, `printf '${lines}'; while [ ! -e ${release} ]; do sleep 0.02; done`)
        yield* connection.start(input)
        yield* Effect.promise(() => until(() => fs.existsSync(input.output) && fs.statSync(input.output).size >= 96))

        // While it runs the file holds the head and a ring of the newest bytes; reads see them in order.
        expect(fs.statSync(input.output).size).toBe(96)
        const head = yield* RunnerClient.read(host.runner.directory, input.id, 0, 1_000)
        expect(head).toMatchObject({ offset: 0, size: lines.length })
        expect(head.data.toString()).toBe(lines.slice(0, 16))
        const tail = yield* RunnerClient.read(host.runner.directory, input.id, 16, 1_000)
        expect(tail.offset).toBe(lines.length - 80)
        expect(tail.data.toString()).toBe(lines.slice(-80))

        const watched = yield* watching(connection, input.id, 0, false)
        fs.writeFileSync(release, "")
        const exit = exitOf(yield* Fiber.join(watched))
        expect(exit).toMatchObject({ status: "exited", code: 0, size: lines.length, lines: 40 })
        if (!exit.layout) throw new Error("expected a layout")
        const marker = RunnerOutput.marker(lines.length - 16 - exit.layout.kept)
        expect(exit.layout).toEqual({ head: 16, marker: marker.length, kept: 96 - 16 - marker.length })
        const file = fs.readFileSync(input.output, "utf8")
        expect(file.length).toBeLessThanOrEqual(96)
        expect(file).toBe(lines.slice(0, 16) + marker + lines.slice(-exit.layout.kept))

        // A reader of the finished file gets the head, then the marker line in place of the dropped bytes.
        const first = yield* Effect.promise(() => RunnerOutput.read(input.output, exit, 0, 1_000))
        expect(first).toMatchObject({ cursor: 16, skipped: false })
        expect(first.data.toString()).toBe(lines.slice(0, 16))
        const second = yield* Effect.promise(() => RunnerOutput.read(input.output, exit, first.cursor, 1_000))
        expect(second).toMatchObject({ cursor: lines.length, skipped: true })
        expect(second.data.toString()).toBe(marker + lines.slice(-exit.layout.kept))
        const end = yield* Effect.promise(() => RunnerOutput.read(input.output, exit, lines.length, 1_000))
        expect(end).toMatchObject({ cursor: lines.length, skipped: false })
        expect(end.data.length).toBe(0)
      }),
    )
    await host.rest()
  })

  test("when its folder refuses a command's last writes, the end still arrives, what is in order is read, and the log says why", async () => {
    const log: string[] = []
    await using host = await served({ bounds: { head: 16, limit: 96 }, log: (line) => log.push(line) })
    const out = path.join(host.path, "out")
    fs.mkdirSync(out)
    const release = path.join(host.path, "release")
    const lines = Array.from({ length: 40 }, (_, index) => `line ${String(index).padStart(3, "0")}\n`).join("")
    const wait = `while [ ! -e ${release} ]; do sleep 0.01; done`
    const small = command(host.path, `printf small; ${wait}`, { output: path.join(out, "small.out") })
    const large = command(host.path, `printf '${lines}'; ${wait}`, { output: path.join(out, "large.out") })
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(host.runner.directory)
        yield* connection.start(small)
        yield* connection.start(large)
        yield* Effect.promise(() =>
          until(() => fs.statSync(small.output).size === 5 && fs.statSync(large.output).size === 96),
        )
        const watched = yield* Effect.forEach([small, large], (input) => watching(connection, input.id, 0, false))
        // Open files still take output; the exit files and the reordered file can't be created.
        fs.chmodSync(out, 0o500)
        fs.writeFileSync(release, "")
        const [smallExit, largeExit] = (yield* Effect.forEach(watched, Fiber.join)).map(exitOf)
        fs.chmodSync(out, 0o700)

        expect(smallExit).toMatchObject({ status: "exited", code: 0, size: 5 })
        expect(fs.existsSync(RunnerPaths.exit(small.output))).toBe(false)
        expect(largeExit).toMatchObject({
          status: "exited",
          code: 0,
          size: lines.length,
          layout: { head: 16, marker: 0, kept: 0 },
        })
        const head = yield* Effect.promise(() => RunnerOutput.read(large.output, largeExit, 0, 1_000))
        expect(head).toMatchObject({ cursor: 16, skipped: false })
        expect(head.data.toString()).toBe(lines.slice(0, 16))
        // The newest bytes were left out of order, so a reader skips them.
        const rest = yield* Effect.promise(() => RunnerOutput.read(large.output, largeExit, 16, 1_000))
        expect(rest).toMatchObject({ cursor: lines.length, skipped: true })
        expect(rest.data.length).toBe(0)
        expect(fs.readdirSync(out).toSorted()).toEqual(["large.out", "small.out"])
      }),
    )
    await host.rest()
    expect(log.map((line) => line.replace(/: EACCES: .*/, ": EACCES")).toSorted()).toEqual(
      [
        `cannot put the output of ${large.id} in order, so only its start can be read: EACCES`,
        `cannot write the exit file of ${large.id}: EACCES`,
        `cannot write the exit file of ${small.id}: EACCES`,
      ].toSorted(),
    )
  })

  test("a command printing about 1 GB leaves an 8 MiB file, and the runner's memory stays flat meanwhile", async () => {
    await using host = await served()
    await run(
      Effect.gen(function* () {
        const connection = yield* RunnerClient.connect(host.runner.directory)
        const bytes = 1_000_000_000
        const input = command(host.path, `printf START; head -c ${bytes} /dev/zero | tr '\\0' x; printf END`)
        Bun.gc(true)
        const before = process.memoryUsage.rss()
        let most = before
        const sampler = setInterval(() => (most = Math.max(most, process.memoryUsage.rss())), 20)
        yield* connection.start(input)
        const exit = exitOf(yield* collect(connection, input.id, 0, false))
        clearInterval(sampler)
        // Each chunk is freed once it is in the file, so 1 GB passes through a few MB (left to the collector: over 20 MB).
        expect((most - before) / 1024 / 1024).toBeLessThan(16)
        expect(exit).toMatchObject({ status: "exited", code: 0, size: bytes + 8 })
        const size = fs.statSync(input.output).size
        expect(size).toBe(RunnerOutput.LIMIT)
        const handle = fs.openSync(input.output, "r")
        const start = Buffer.alloc(5)
        fs.readSync(handle, start, 0, 5, 0)
        const end = Buffer.alloc(3)
        fs.readSync(handle, end, 0, 3, size - 3)
        const middle = Buffer.alloc(80)
        fs.readSync(handle, middle, 0, 80, RunnerOutput.HEAD)
        fs.closeSync(handle)
        expect(start.toString()).toBe("START")
        expect(end.toString()).toBe("END")
        expect(middle.toString()).toContain(`bytes of output dropped here`)
      }),
    )
    await host.rest()
  }, 120_000)
})
