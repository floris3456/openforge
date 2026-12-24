import { describe, expect, spyOn } from "bun:test"
import fs from "fs"
import net from "net"
import path from "path"
import { Deferred, Effect, Exit, Fiber, Layer, Queue, Stream } from "effect"
import { TestClock } from "effect/testing"
import { RunnerClient } from "@opencode/runner/client"
import { RunnerOutput } from "@opencode/runner/output"
import { RunnerPaths } from "@opencode/runner/paths"
import { RunnerProtocol } from "@opencode/runner/protocol"
import { Location } from "@opencode/core/location"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Shell } from "@opencode/core/shell"
import { ShellInProcess } from "@opencode/core/shell/in-process"
import { ShellRunner } from "@opencode/core/shell/runner"
import { Workspace } from "@opencode/core/workspace"
import { Shell as ShellSchema } from "@opencode/schema/shell"
import { AppProcess } from "@opencode/util/process"
import { hostEnvironmentLayer } from "./fixture/environment"
import { alive, eventually, machine } from "./fixture/runner"
import { tmpdirScoped } from "./fixture/tmpdir"
import { it } from "./lib/effect"
import { ends, script, started, sweep } from "../../runner/test/fixture/process-session"

const gated = (release: string, before: string, after: string) =>
  `printf %s ${before}; while [ ! -e ${release} ]; do sleep 0.02; done; printf %s ${after}`

// A workspace's command runs in this process and ends with it, not with the test's services: a test that fails before
// its release would leave it polling for a release file whose folder is gone. Stopping an ended command does nothing.
const stopped = (shell: Shell.Interface, info: ShellSchema.Info) =>
  Effect.addFinalizer(() => shell.stop(info.id).pipe(Effect.ignore))

// Takes watch events until the output so far reads `text` (or the command has exited); returns that output.
const read = (events: Queue.Queue<ShellSchema.WatchEvent>, text: string) =>
  Effect.gen(function* () {
    let output = ""
    while (output !== text) {
      const event = yield* Queue.take(events)
      if (event.type === "exited") break
      output += event.output
    }
    return output
  }).pipe(Effect.timeout("10 seconds"))

describe("Shell through the tool runner", () => {
  for (const workspace of [false, true])
    it.live(
      `watch pushes output as it arrives, then the exit${workspace ? ", also in a workspace's own environment" : ""}`,
      () =>
        Effect.gen(function* () {
          const host = yield* machine
          const release = path.join(host.tmp, "release")
          const location = workspace
            ? Location.Ref.make({ directory: host.ref.directory, workspaceID: Workspace.ID.make("wrk_watch") })
            : undefined
          yield* Effect.gen(function* () {
            const shell = yield* Shell.Service
            const info = yield* shell.create({ shell: "/bin/sh", command: gated(release, "one", "two"), timeout: 0 })
            yield* stopped(shell, info)
            const events = yield* Queue.unbounded<ShellSchema.WatchEvent>()
            yield* shell.watch(info.id).pipe(
              Stream.runForEach((event) => Queue.offer(events, event)),
              Effect.forkScoped({ startImmediately: true }),
            )
            // Pushed while the command still waits for its release.
            expect(yield* read(events, "one")).toBe("one")
            expect((yield* shell.get(info.id)).status).toBe("running")
            fs.writeFileSync(release, "")
            expect(yield* read(events, "two")).toBe("two")
            expect(yield* Queue.take(events)).toMatchObject({ type: "exited", info: { status: "exited", exit: 0 } })

            // A later watch of the finished command gets all of it from its file, from a cursor on.
            const again = yield* shell.watch(info.id, { cursor: 1 }).pipe(Stream.runCollect)
            expect(again.map((event) => (event.type === "output" ? event.output : event.type))).toEqual([
              "netwo",
              "exited",
            ])
          }).pipe(Effect.scoped, Effect.provide(host.service({ location })))
        }),
    )

  it.live("reports a runner it can't reach, and neither a folder with no runner nor one it reaches", () =>
    Effect.gen(function* () {
      const host = yield* machine
      const release = path.join(host.tmp, "release")
      // A runner that holds a command, which the next service reaches.
      yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        const runner = yield* ShellRunner.Service
        yield* shell.create({ shell: "/bin/sh", command: gated(release, "a", "b"), timeout: 0 })
        yield* runner.detach
      }).pipe(Effect.scoped, Effect.provide(host.service({ version: "0.1.0" })))
      // A folder left behind, with no runner in it.
      fs.mkdirSync(RunnerPaths.directory(host.state, "0.0.9"), { recursive: true })
      // Something answering in a runner's place that doesn't speak its protocol.
      const foreign = RunnerPaths.directory(host.state, "9.0.0")
      fs.mkdirSync(foreign, { recursive: true })
      fs.writeFileSync(RunnerPaths.token(foreign), "token")
      const server = net.createServer((socket) => socket.end("not a runner\n"))
      yield* Effect.acquireRelease(
        Effect.callback<void>((resume) => {
          server.listen(RunnerPaths.socket(foreign), () => resume(Effect.void))
        }),
        () => Effect.sync(() => server.close()),
      )

      const runners = yield* ShellRunner.Service.use((runner) => runner.runners).pipe(
        Effect.scoped,
        Effect.provide(host.service({ version: "0.1.1" })),
      )
      expect(runners.toSorted((a, b) => a.version.localeCompare(b.version))).toEqual([
        { version: "0.1.0", reachable: true },
        { version: "9.0.0", reachable: false, reason: "the runner did not greet" },
      ])
      fs.writeFileSync(release, "")
    }),
  )

  it.effect("waits 5 seconds for a runner that hangs, once for all who ask, and 30 for its commands", () =>
    Effect.gen(function* () {
      const host = yield* machine
      const hung = RunnerPaths.directory(host.state, "9.0.0")
      fs.mkdirSync(hung, { recursive: true })
      fs.writeFileSync(RunnerPaths.token(hung), "token")
      const connected = yield* Deferred.make<void>()
      const sockets = new Set<net.Socket>()
      const server = net.createServer((socket) => {
        socket.on("error", () => {})
        sockets.add(socket)
        Deferred.doneUnsafe(connected, Exit.void)
      })
      yield* Effect.acquireRelease(
        Effect.callback<void>((resume) => {
          server.listen(RunnerPaths.socket(hung), () => resume(Effect.void))
        }),
        () =>
          Effect.sync(() => {
            sockets.forEach((socket) => socket.destroy())
            server.close()
          }),
      )

      yield* Effect.gen(function* () {
        const runner = yield* ShellRunner.Service
        yield* Deferred.await(connected)
        const command = yield* runner
          .get(ShellSchema.ID.make("sh_of_the_hung"))
          .pipe(Effect.flip, Effect.forkChild({ startImmediately: true }))
        const first = yield* runner.runners.pipe(Effect.forkChild({ startImmediately: true }))
        yield* TestClock.adjust("5 seconds")
        const found = [{ version: "9.0.0", reachable: false, reason: "it did not answer" }]
        expect(yield* Fiber.join(first)).toEqual(found)
        // The next chat of a restart asks too, and has its answer without another wait.
        expect(yield* runner.runners).toEqual(found)

        yield* TestClock.adjust("25 seconds")
        expect(yield* Fiber.join(command)).toBeInstanceOf(ShellRunner.NotFoundError)
        expect(yield* runner.runners).toEqual(found)
      }).pipe(Effect.scoped, Effect.provide(host.service({ version: "0.1.1" })))
    }),
  )

  it.live("a service shutdown leaves its commands running, and the next service picks them up", () =>
    Effect.gen(function* () {
      const host = yield* machine
      const release = path.join(host.tmp, "release")
      const started = yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        const runner = yield* ShellRunner.Service
        const info = yield* shell.create({
          shell: "/bin/sh",
          command: gated(release, "before", "after"),
          timeout: 60_000,
        })
        // Waiting as the shell tool does: an interrupted wait removes the command, unless the service is stopping.
        yield* shell.result(info).pipe(
          Effect.onInterrupt(() => shell.remove(info.id).pipe(Effect.ignore)),
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* runner.detach
        return info
      }).pipe(Effect.scoped, Effect.provide(host.service()))
      if (started.pid === undefined) throw new Error("expected a pid")
      expect(alive(started.pid)).toBe(true)

      const result = yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        expect(yield* shell.get(started.id)).toMatchObject({
          status: "running",
          pid: started.pid,
          command: started.command,
          file: started.file,
          time: { started: started.time.started },
        })
        expect((yield* shell.list()).map((info) => info.id)).toEqual([started.id])
        yield* eventually(() => fs.existsSync(started.file) && fs.readFileSync(started.file, "utf8") === "before")
        expect((yield* shell.output(started.id)).output).toBe("before")
        fs.writeFileSync(release, "")
        return yield* shell.result(started)
      }).pipe(Effect.scoped, Effect.provide(host.service()))
      expect(result).toMatchObject({
        info: { status: "exited", exit: 0, time: { completed: expect.any(Number) } },
        capture: { output: "beforeafter", truncated: false },
      })
    }),
  )

  it.live("a user interrupt still ends the command", () =>
    Effect.gen(function* () {
      const host = yield* machine
      const info = yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        const info = yield* shell.create({ shell: "/bin/sh", command: "sleep 30", timeout: 0 })
        const waiting = yield* shell.result(info).pipe(
          Effect.onInterrupt(() => shell.remove(info.id).pipe(Effect.ignore)),
          Effect.forkScoped({ startImmediately: true }),
        )
        yield* Fiber.interrupt(waiting)
        return info
      }).pipe(Effect.scoped, Effect.provide(host.service()))
      if (info.pid === undefined) throw new Error("expected a pid")
      yield* eventually(() => !alive(info.pid ?? 0))
      expect(fs.existsSync(info.file)).toBe(false)
    }),
  )

  it.live("a finished command is known from its exit file once its runner is gone", () =>
    Effect.gen(function* () {
      const host = yield* machine
      const finished = yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        const info = yield* shell.create({ shell: "/bin/sh", command: "printf done; exit 4", timeout: 0 })
        return yield* shell.wait(info.id)
      }).pipe(Effect.scoped, Effect.provide(host.service()))
      yield* Effect.promise(() => Promise.all(host.runners.map((runner) => runner.closed)))
      expect(fs.existsSync(RunnerPaths.socket(RunnerPaths.directory(host.state, "test")))).toBe(false)

      yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        expect(yield* shell.get(finished.id)).toEqual(finished)
        expect(yield* shell.wait(finished.id)).toEqual(finished)
        expect(yield* shell.output(finished.id)).toEqual({ output: "done", cursor: 4, size: 4, truncated: false })
        expect((yield* shell.result(finished)).capture).toEqual({ output: "done", truncated: false })
        expect(yield* shell.list()).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(host.service()))
    }),
  )

  it.live("a newer release runs new commands in its own runner and finishes the older runner's commands", () =>
    Effect.gen(function* () {
      const host = yield* machine
      const release = path.join(host.tmp, "release")
      const old = yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        const runner = yield* ShellRunner.Service
        const info = yield* shell.create({ shell: "/bin/sh", command: gated(release, "old", "-done"), timeout: 0 })
        yield* runner.detach
        return info
      }).pipe(Effect.scoped, Effect.provide(host.service({ version: "0.1.0" })))

      yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        const fresh = yield* shell.create({ shell: "/bin/sh", command: "sleep 30", timeout: 0 })
        expect(host.runners.map((runner) => path.basename(runner.directory))).toEqual(["0.1.0", "0.1.1"])
        expect((yield* shell.list()).map((info) => info.id).toSorted()).toEqual([old.id, fresh.id].toSorted())
        fs.writeFileSync(release, "")
        expect(yield* shell.wait(old.id)).toMatchObject({ status: "exited", exit: 0 })
        expect((yield* shell.output(old.id)).output).toBe("old-done")
        // The old runner exits after its last command; the new one keeps running.
        yield* Effect.promise(() => host.runners[0].closed)
        expect((yield* shell.get(fresh.id)).status).toBe("running")
        yield* shell.remove(fresh.id)
      }).pipe(Effect.scoped, Effect.provide(host.service({ version: "0.1.1" })))
    }),
  )

  it.live("a start that reaches a runner as its grace runs out runs in the next runner", () =>
    Effect.gen(function* () {
      const host = yield* machine
      // In the service's folder, a runner whose grace runs out just as the start reaches it: as a runner does then, it
      // stops listening and tells each connection bye, so the start is never answered.
      const directory = RunnerPaths.directory(host.state, "test")
      fs.mkdirSync(directory, { recursive: true })
      fs.writeFileSync(RunnerPaths.token(directory), "token")
      const sockets = new Set<net.Socket>()
      // The service's look at the runners already there asks this one for its commands.
      const listed = yield* Deferred.make<void>()
      const server = net.createServer((socket) => {
        sockets.add(socket)
        const write = (frame: RunnerProtocol.Frame | RunnerProtocol.Hello) => socket.write(JSON.stringify(frame) + "\n")
        write({ type: "hello", protocols: [1], version: "test", pid: process.pid })
        socket.setEncoding("utf8")
        socket.on("error", () => {})
        socket.on(
          "data",
          RunnerProtocol.lines(
            (line) => {
              const request = RunnerProtocol.decodeRequest(line)
              if (request._tag === "None") return
              if (request.value.op === "hello") return write({ id: request.value.id, type: "ok" })
              if (request.value.op === "list") {
                Deferred.doneUnsafe(listed, Exit.void)
                return write({ id: request.value.id, type: "list", commands: [] })
              }
              if (request.value.op !== "start") return
              server.close()
              fs.rmSync(RunnerPaths.socket(directory), { force: true })
              sockets.forEach((each) => each.end(JSON.stringify({ type: "bye" }) + "\n"))
            },
            () => {},
          ),
        )
      })
      yield* Effect.acquireRelease(
        Effect.callback<void>((resume) => {
          server.listen(RunnerPaths.socket(directory), () => resume(Effect.void))
        }),
        () => Effect.sync(() => server.close()),
      )

      const finished = yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        // As in use, the command starts once the service has reached the runner already there, which then holds the
        // only connection to it: one started meanwhile holds a second, which a resend can take after its bye (task
        // bfyhkrcqnftv).
        yield* Deferred.await(listed)
        const info = yield* shell.create({ shell: "/bin/sh", command: "printf ran", timeout: 0 })
        return { info: yield* shell.wait(info.id), output: (yield* shell.output(info.id)).output }
      }).pipe(Effect.scoped, Effect.provide(host.service()))
      expect(finished).toMatchObject({ info: { status: "exited", exit: 0 }, output: "ran" })
      // The service started that runner itself, in the same folder.
      expect(host.runners.map((runner) => runner.directory)).toEqual([directory])
    }),
  )

  it.live(
    "when the runner dies, its running commands are stopped and fail as 'the tool runner stopped unexpectedly'",
    () =>
      Effect.gen(function* () {
        const host = yield* machine
        yield* Effect.gen(function* () {
          const shell = yield* Shell.Service
          const ready = path.join(host.tmp, "ready")
          const info = yield* shell.create({
            shell: "/bin/sh",
            command: `sleep 30 & echo $! > child; : > ${ready}; wait`,
            cwd: host.tmp,
            timeout: 0,
          })
          yield* eventually(() => fs.existsSync(ready))
          const child = Number(fs.readFileSync(path.join(host.tmp, "child"), "utf8"))
          const waiting = yield* shell.wait(info.id).pipe(Effect.flip, Effect.forkScoped)
          const runner = yield* RunnerClient.connect(RunnerPaths.directory(host.state, "test")).pipe(Effect.scoped)
          expect(runner.pid).not.toBe(process.pid)
          process.kill(runner.pid, "SIGKILL")

          const error = yield* Fiber.join(waiting)
          expect(error).toBeInstanceOf(Shell.RunnerStoppedError)
          expect(error.message).toBe("the tool runner stopped unexpectedly")
          yield* eventually(() => !alive(info.pid ?? 0) && !alive(child))
          expect(yield* shell.get(info.id)).toMatchObject({ status: "killed" })
          expect(JSON.parse(fs.readFileSync(RunnerPaths.exit(info.file), "utf8"))).toMatchObject({
            status: "failed",
            error: "the tool runner stopped unexpectedly",
          })
          expect(yield* shell.result(info).pipe(Effect.flip)).toBeInstanceOf(Shell.RunnerStoppedError)
        }).pipe(Effect.scoped, Effect.provide(host.service({ separate: true })))
      }),
  )

  it.live("a command whose runner is gone ends with what it started in a group of its own", () =>
    Effect.gen(function* () {
      const host = yield* machine
      yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        const info = yield* shell.create({ shell: "/bin/sh", command: script(host.tmp), cwd: host.tmp, timeout: 0 })
        const { inner, apart } = yield* Effect.promise(() => started(host.tmp))
        yield* Effect.addFinalizer(() => Effect.sync(() => sweep(inner, apart)))
        const waiting = yield* shell.wait(info.id).pipe(Effect.flip, Effect.forkScoped)
        const runner = yield* RunnerClient.connect(RunnerPaths.directory(host.state, "test")).pipe(Effect.scoped)
        expect(runner.pid).not.toBe(process.pid)
        process.kill(runner.pid, "SIGKILL")
        expect(yield* Fiber.join(waiting)).toBeInstanceOf(Shell.RunnerStoppedError)
        expect(yield* Effect.promise(() => ends(inner))).toBe(true)
        expect(alive(apart)).toBe(true)
      }).pipe(Effect.scoped, Effect.provide(host.service({ separate: true })))
    }),
  )

  // A runner whose start the test holds: it goes on once `gate` is done, and `launched` says that it began.
  const held = (then: ShellRunner.Options["launch"]) =>
    Effect.gen(function* () {
      const gate = yield* Deferred.make<void>()
      const launched = yield* Deferred.make<void>()
      const made = { count: 0 }
      const launch = (directory: string) =>
        Effect.sync(() => void made.count++).pipe(
          Effect.andThen(Deferred.succeed(launched, undefined)),
          Effect.andThen(Deferred.await(gate)),
          Effect.andThen(then!(directory)),
        )
      return { gate, launched, made, launch }
    })

  const asked = (
    host: { readonly project: string; readonly tmp: string; readonly ref: Location.Ref },
    text: string,
  ) => {
    const id = ShellSchema.ID.create()
    const argv = ["/bin/sh", "-c", `printf ${text}`] as const
    return {
      info: {
        id,
        status: "running" as const,
        command: argv[2],
        cwd: host.project,
        shell: argv[0],
        file: path.join(host.tmp, `${id}.out`),
        metadata: {},
        time: { started: Date.now() },
      },
      location: host.ref,
      argv: [...argv] as [string, ...string[]],
      cwd: host.project,
      env: { PATH: process.env.PATH ?? "" },
      deadline: undefined,
    }
  }

  it.live("commands sent while the runner starts share that start, and its failure", () =>
    Effect.gen(function* () {
      const host = yield* machine
      const outcome = Effect.fnUntraced(function* (version: string, then: ShellRunner.Options["launch"]) {
        const start = yield* held(then)
        return yield* Effect.gen(function* () {
          const runner = yield* ShellRunner.Service
          // Started immediately, each runs until it waits for the runner.
          const commands = yield* Effect.forEach(["a", "b", "c"], (text) =>
            runner.start(asked(host, text)).pipe(
              Effect.flatMap((info) => runner.wait(info.id)),
              Effect.exit,
              Effect.forkScoped({ startImmediately: true }),
            ),
          )
          yield* Deferred.await(start.launched)
          yield* Deferred.succeed(start.gate, undefined)
          const exits = yield* Effect.forEach(commands, Fiber.join)
          return { launches: start.made.count, exits }
        }).pipe(Effect.scoped, Effect.provide(host.service({ version, launch: start.launch })))
      })
      const up = yield* outcome("up", host.launch)
      expect(up.launches).toBe(1)
      expect(up.exits.every(Exit.isSuccess)).toBe(true)
      const down = yield* outcome("down", () =>
        Effect.fail(new RunnerClient.RunnerError({ reason: "unavailable", message: "no runner today" })),
      )
      expect(down.exits.every(Exit.isFailure)).toBe(true)
      expect(down.launches).toBe(1)
    }),
  )

  it.live("a caller stopped while the runner starts leaves at once, and the runner then takes others' commands", () =>
    Effect.gen(function* () {
      const host = yield* machine
      const start = yield* held(host.launch)
      yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        const never = path.join(host.tmp, "never")
        // As the shell tool starts a command: uninterruptible, so that no started one is orphaned.
        const caller = yield* shell
          .create({ shell: "/bin/sh", command: `: > ${never}`, timeout: 0 })
          .pipe(Effect.uninterruptible, Effect.forkScoped({ startImmediately: true }))
        const stop = yield* Deferred.make<void>()
        const told = yield* shell
          .create(
            { shell: "/bin/sh", command: `: > ${never}`, timeout: 0 },
            undefined,
            Deferred.await(stop).pipe(Effect.andThen(Effect.fail("stopped" as const))),
          )
          .pipe(Effect.flip, Effect.uninterruptible, Effect.forkScoped({ startImmediately: true }))
        yield* Deferred.await(start.launched)
        yield* Fiber.interrupt(caller).pipe(Effect.timeout("10 seconds"))
        yield* Deferred.succeed(stop, undefined)
        expect(yield* Fiber.join(told).pipe(Effect.timeout("10 seconds"))).toBe("stopped")

        const other = yield* shell
          .create({ shell: "/bin/sh", command: "printf ran", timeout: 0 })
          .pipe(Effect.forkScoped({ startImmediately: true }))
        yield* Deferred.succeed(start.gate, undefined)
        const info = yield* Fiber.join(other)
        expect(yield* shell.wait(info.id)).toMatchObject({ status: "exited", exit: 0 })
        expect(start.made.count).toBe(1)
        expect(fs.existsSync(never)).toBe(false)
      }).pipe(Effect.scoped, Effect.provide(host.service({ launch: start.launch })))
    }),
  )

  it.live("a runner that comes up after everyone has left exits by itself, and the next command starts another", () =>
    Effect.gen(function* () {
      const host = yield* machine
      const start = yield* held(host.launch)
      yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        const caller = yield* shell
          .create({ shell: "/bin/sh", command: "printf never", timeout: 0 })
          .pipe(Effect.forkScoped({ startImmediately: true }))
        yield* Deferred.await(start.launched)
        yield* Fiber.interrupt(caller).pipe(Effect.timeout("10 seconds"))
        yield* Deferred.succeed(start.gate, undefined)
        yield* eventually(() => host.runners.length === 1)
        yield* Effect.promise(() => host.runners[0]!.closed)
        const info = yield* shell.create({ shell: "/bin/sh", command: "printf ran", timeout: 0 })
        expect(yield* shell.wait(info.id)).toMatchObject({ status: "exited", exit: 0 })
        expect(host.runners).toHaveLength(2)
      }).pipe(Effect.scoped, Effect.provide(host.service({ launch: start.launch })))
    }),
  )

  // Upstream d432a06b9c: a page never splits a character, while the command runs and after it ended.
  for (const workspace of [false, true])
    it.live(
      `a watch from a cursor inside a character starts at the next one, live and from the file${workspace ? ", also in a workspace's own environment" : ""}`,
      () =>
        Effect.gen(function* () {
          const host = yield* machine
          const release = path.join(host.tmp, "release")
          const source = path.join(host.tmp, "text")
          fs.writeFileSync(source, "\u{1F600}z")
          const location = workspace
            ? Location.Ref.make({ directory: host.ref.directory, workspaceID: Workspace.ID.make("wrk_whole") })
            : undefined
          yield* Effect.gen(function* () {
            const shell = yield* Shell.Service
            const info = yield* shell.create({
              shell: "/bin/sh",
              command: `cat ${source}; while [ ! -e ${release} ]; do sleep 0.02; done; printf %s done`,
              timeout: 0,
            })
            yield* stopped(shell, info)
            yield* eventually(() => fs.existsSync(info.file) && fs.statSync(info.file).size === 5, "the emoji and z")
            // A tail kept from a byte count back, as the TUI's, starts one byte into the emoji.
            const events = yield* Queue.unbounded<ShellSchema.WatchEvent>()
            yield* shell.watch(info.id, { cursor: 1 }).pipe(
              Stream.runForEach((event) => Queue.offer(events, event)),
              Effect.forkScoped({ startImmediately: true }),
            )
            expect(yield* read(events, "z")).toBe("z")
            fs.writeFileSync(release, "")
            expect(yield* read(events, "done")).toBe("done")
            yield* shell.wait(info.id).pipe(Effect.timeout("10 seconds"))
            const again = yield* shell.watch(info.id, { cursor: 2 }).pipe(Stream.runCollect)
            expect(again.map((event) => (event.type === "output" ? event.output : event.type)).join("")).toBe(
              "zdoneexited",
            )
          }).pipe(Effect.scoped, Effect.provide(host.service({ location })))
        }),
    )

  it.live("pages output on whole UTF-8 characters, with byte cursors", () =>
    Effect.gen(function* () {
      const host = yield* machine
      yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        const prefix = "a".repeat(RunnerOutput.CHUNK - 1)
        for (const char of ["é", "€", "😀"]) {
          const text = `${prefix}${char}\uFEFFz`
          const source = path.join(host.tmp, "text")
          const release = path.join(host.tmp, "release")
          fs.writeFileSync(source, text)
          fs.rmSync(release, { force: true })
          const info = yield* shell.create({
            shell: "/bin/sh",
            command: `cat ${source}; while [ ! -e ${release} ]; do sleep 0.02; done`,
            timeout: 0,
          })
          const pages = Effect.gen(function* () {
            const page = yield* shell.output(info.id)
            expect(page.cursor).toBe(prefix.length)
            expect(page.size).toBe(Buffer.byteLength(text))
            const rest = yield* shell.output(info.id, { cursor: page.cursor })
            expect(page.output + rest.output).toBe(text)
            expect(rest.cursor).toBe(page.size)
            // The first character runs past a limit it does not fit in.
            expect(yield* shell.output(info.id, { cursor: page.cursor, limit: 1 })).toEqual({
              output: char,
              cursor: page.cursor + Buffer.byteLength(char),
              size: page.size,
              truncated: false,
            })
            // A cursor inside a character starts at the next one.
            const tail = yield* shell.output(info.id, { cursor: page.cursor + 1 })
            expect(tail.output).toBe("\uFEFFz")
            expect(tail.cursor).toBe(page.size)
          })
          yield* eventually(() => fs.statSync(info.file).size === Buffer.byteLength(text), "the whole text")
          expect((yield* shell.get(info.id)).status).toBe("running")
          yield* pages
          fs.writeFileSync(release, "")
          yield* shell.wait(info.id).pipe(Effect.timeout("10 seconds"))
          yield* pages
        }
      }).pipe(Effect.scoped, Effect.provide(host.service()))
    }),
  )

  it.live("a running command's incomplete last character waits; bytes that can't be one are passed on", () =>
    Effect.gen(function* () {
      const host = yield* machine
      const first = path.join(host.tmp, "first")
      const second = path.join(host.tmp, "second")
      yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        const wait = (file: string) => `while [ ! -e ${file} ]; do sleep 0.02; done`
        const info = yield* shell.create({
          shell: "/bin/sh",
          // 0xff, then the first two bytes of 😀; then its last two, a malformed 0xe0 0x80, and a lone 0xe2.
          command: `printf '\\377\\360\\237'; ${wait(first)}; printf '\\230\\200\\340\\200\\342'; ${wait(second)}`,
          timeout: 0,
        })
        yield* eventually(() => fs.statSync(info.file).size === 3, "the first bytes")
        const page = yield* shell.output(info.id)
        expect(page).toEqual({ output: "\uFFFD", cursor: 1, size: 3, truncated: false })
        expect(yield* shell.output(info.id, { cursor: 1, limit: 1 })).toEqual({
          output: "",
          cursor: 1,
          size: 3,
          truncated: false,
        })
        fs.writeFileSync(first, "")
        yield* eventually(() => fs.statSync(info.file).size === 8, "the rest")
        expect(yield* shell.output(info.id, { cursor: 1 })).toEqual({
          output: "😀\uFFFD\uFFFD",
          cursor: 7,
          size: 8,
          truncated: false,
        })
        fs.writeFileSync(second, "")
        yield* shell.wait(info.id).pipe(Effect.timeout("10 seconds"))
        expect(yield* shell.output(info.id, { cursor: 7 })).toEqual({
          output: "\uFFFD",
          cursor: 8,
          size: 8,
          truncated: false,
        })
      }).pipe(Effect.scoped, Effect.provide(host.service()))
    }),
  )
})

// A workspace's commands run in its own environment, from the service rather than the tool runner.
describe("Shell run from the service", () => {
  const workspace = (host: Effect.Success<typeof machine>) =>
    Location.Ref.make({ directory: host.ref.directory, workspaceID: Workspace.ID.make("wrk_service") })

  it.live("a command whose output can't be written fails to start, and runs nothing", () =>
    Effect.gen(function* () {
      const host = yield* machine
      const ran = path.join(host.tmp, "ran")
      yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        const outputs = path.join(host.tmp, "data", Shell.DIRECTORY)
        // The folder itself is made writable again before each command, so it's this one's file that can't be made.
        const id = ShellSchema.ID.ascending()
        fs.symlinkSync(path.join(host.tmp, "missing", "out"), path.join(outputs, Project.ID.global, `${id}.out`))
        const named = spyOn(ShellSchema.ID, "ascending").mockReturnValueOnce(id)
        const error = yield* shell
          .create({ shell: "/bin/sh", command: `: > ${ran}`, timeout: 0 })
          .pipe(Effect.flip, Effect.timeout("10 seconds"), Effect.ensuring(Effect.sync(() => named.mockRestore())))
        expect(error).toBeInstanceOf(AppProcess.AppProcessError)
        expect(fs.existsSync(ran)).toBe(false)
        expect(yield* shell.list()).toEqual([])
      }).pipe(Effect.scoped, Effect.provide(host.service({ location: workspace(host) })))
    }),
  )

  it.live("a command whose exit file can't be written still ends, with its output", () =>
    Effect.gen(function* () {
      const host = yield* machine
      const release = path.join(host.tmp, "release")
      yield* Effect.gen(function* () {
        const shell = yield* Shell.Service
        const info = yield* shell.create({ shell: "/bin/sh", command: gated(release, "one", "two"), timeout: 0 })
        yield* eventually(() => fs.readFileSync(info.file, "utf8") === "one", "the command's first output")
        const folder = path.dirname(info.file)
        fs.chmodSync(folder, 0o500)
        fs.writeFileSync(release, "")
        const ended = yield* shell
          .wait(info.id)
          .pipe(Effect.timeout("10 seconds"), Effect.ensuring(Effect.sync(() => fs.chmodSync(folder, 0o700))))
        expect(ended).toMatchObject({ status: "exited", exit: 0 })
        expect(fs.existsSync(RunnerPaths.exit(info.file))).toBe(false)
        expect((yield* shell.output(info.id)).output).toBe("onetwo")
      }).pipe(Effect.scoped, Effect.provide(host.service({ location: workspace(host) })))
    }),
  )

  it.live("once a command has ended, its output is read from its file, not live", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const attached = yield* Deferred.make<ShellRunner.Control>()
      const ended = yield* Deferred.make<ShellRunner.Ended>()
      const runner = Layer.mock(ShellRunner.Service, {
        attach: (input) =>
          Deferred.succeed(attached, input.control).pipe(
            Effect.as((end: ShellRunner.Ended) => Deferred.succeed(ended, end).pipe(Effect.asVoid)),
          ),
      })
      const id = Shell.ID.create()
      yield* ShellInProcess.start({
        info: {
          id,
          status: "running",
          command: "printf hi",
          cwd: tmp.path,
          shell: "/bin/sh",
          file: path.join(tmp.path, `${id}.out`),
          metadata: {},
          time: { started: Date.now() },
        },
        location: Location.Ref.make({ directory: AbsolutePath.make(tmp.path) }),
        command: { argv: ["/bin/sh", "-c", "printf hi"], cwd: tmp.path, env: { PATH: process.env.PATH ?? "" } },
        deadline: undefined,
      }).pipe(Effect.provide(yield* Layer.build(Layer.merge(runner, hostEnvironmentLayer))))
      const control = yield* Deferred.await(attached)
      // The live view ends with the command.
      yield* control.watch(0).pipe(Stream.runDrain)
      expect(yield* control.read(0, 100)).toBeUndefined()
      expect(yield* Deferred.await(ended)).toMatchObject({ status: "exited", code: 0, size: 2 })
    }),
  )
})
