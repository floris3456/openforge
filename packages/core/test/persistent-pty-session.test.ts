import { describe, expect } from "bun:test"
import path from "node:path"
import { Effect, Fiber, Layer, Option, Stream } from "effect"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { Instance } from "@opencode/core/instance/service"
import { Location } from "@opencode/core/location"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { Project } from "@opencode/core/project"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionModelTransport } from "@opencode/core/session/model-transport"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionEnvironment } from "@opencode/core/session/environment"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Removed, Updated } from "@opencode/schema/persistent-pty"
import { Pty } from "@opencode/schema/pty"
import { fakeDaemon } from "./fixture/persistent-pty-daemon"
import { it } from "./lib/effect"
import { globalProjectNode } from "./lib/project"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"

const transport = Layer.succeed(
  SessionModelTransport.Service,
  SessionModelTransport.Service.of({
    bind: () => ({ execute: () => Effect.die("Unexpected WebSocket execution") }),
    close: () => Effect.void,
    closeAll: Effect.void,
  }),
)

describe("PersistentPty session cleanup", () => {
  it.live("removes a deleted session's terminals", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon()
      yield* Effect.gen(function* () {
        const session = yield* Session.Service
        const pty = yield* PersistentPty.Service
        const bus = yield* Bus.Service
        const directory = yield* tmpdirScoped()
        const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
        const deleted = yield* session.create({ location })
        const kept = yield* session.create({ location })
        const terminal = yield* pty.create(deleted.id, { args: [], cwd: directory.path, title: "deleted", env: {} })
        const other = yield* pty.create(kept.id, { args: [], cwd: directory.path, title: "kept", env: {} })
        const removed = yield* nextRemoved(bus)

        yield* session.remove(deleted.id)

        expect((yield* Fiber.join(removed)).data).toEqual({ sessionID: deleted.id, ptyID: terminal.id })
        expect(yield* pty.list(deleted.id)).toEqual([])
        expect((yield* pty.list()).map((item) => item.id)).toEqual([other.id])
      }).pipe(Effect.provide(layer(daemon)))
    }),
  )

  it.live("keeps cleaning up later deletions after a terminal fails to stop", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon()
      yield* Effect.gen(function* () {
        const session = yield* Session.Service
        const pty = yield* PersistentPty.Service
        const bus = yield* Bus.Service
        const directory = yield* tmpdirScoped()
        const location = Location.Ref.make({ directory: AbsolutePath.make(directory.path) })
        const first = yield* session.create({ location })
        const second = yield* session.create({ location })
        const stuck = yield* pty.create(first.id, { args: [], cwd: directory.path, title: "stuck", env: {} })
        const terminal = yield* pty.create(second.id, { args: [], cwd: directory.path, title: "second", env: {} })
        yield* pty.control(stuck.id, "att", 80, 24)
        daemon.failTerminate.add(stuck.id)
        const removed = yield* nextRemoved(bus)

        yield* session.remove(first.id)
        yield* session.remove(second.id)

        expect((yield* Fiber.join(removed)).data).toEqual({ sessionID: second.id, ptyID: terminal.id })
        expect((yield* pty.list()).map((item) => item.id)).toEqual([stuck.id])
        // The fake daemon rejects read_rows, so a stale selection would fail instead of returning null.
        expect(yield* pty.read(first.id)).toBeNull()
      }).pipe(Effect.provide(layer(daemon)))
    }),
  )
})

describe("PersistentPty rename", () => {
  it.live("renames a terminal, publishes the update and clears the user title", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon()
      yield* Effect.gen(function* () {
        const pty = yield* PersistentPty.Service
        const bus = yield* Bus.Service
        const directory = yield* tmpdirScoped()
        const sessionID = Session.ID.make("ses_rename")
        const terminal = yield* pty.create(sessionID, { args: [], cwd: directory.path, title: "test", env: {} })
        expect(terminal.userTitle).toBeNull()
        const updated = yield* nextUpdated(bus)

        const renamed = yield* pty.rename(terminal.id, "build")

        expect(renamed).toMatchObject({ id: terminal.id, title: "build", userTitle: "build" })
        expect((yield* Fiber.join(updated)).data).toEqual({ sessionID, terminal: renamed })
        expect(yield* pty.rename(terminal.id, null)).toMatchObject({ title: "test", userTitle: null })
      }).pipe(Effect.provide(layer(daemon)))
    }),
  )
})

const pipeInput = (cwd: string) => ({
  program: process.execPath,
  args: ["--version"],
  cwd,
  env: { TEST: "1" },
  groupID: "proj_test",
  outputPath: path.join(cwd, "sh_test.out"),
  metadata: { id: "sh_test", command: "--version" },
})

describe("PersistentPty pipe processes", () => {
  it.live("knows a handoff is prepared until a shutdown or until its ticket expires", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon()
      yield* Effect.gen(function* () {
        const pty = yield* PersistentPty.Service
        expect(pty.handoffPrepared()).toBe(false)
        yield* pty.createPipe(pipeInput(daemon.options.root))
        expect(yield* pty.handoff()).not.toBeNull()
        expect(pty.handoffPrepared()).toBe(true)
        // Abandoned by a shutdown.
        yield* pty.shutdown()
        expect(pty.handoffPrepared()).toBe(false)
      }).pipe(Effect.provide(layer(daemon)))

      // Abandoned by letting the ticket expire.
      const expiring = yield* fakeDaemon()
      expiring.handoffTTL.ms = 50
      yield* Effect.gen(function* () {
        const pty = yield* PersistentPty.Service
        yield* pty.createPipe(pipeInput(expiring.options.root))
        expect(yield* pty.handoff()).not.toBeNull()
        expect(pty.handoffPrepared()).toBe(true)
        yield* Effect.sleep(80)
        expect(pty.handoffPrepared()).toBe(false)
      }).pipe(Effect.provide(layer(expiring)))
    }),
  )

  it.live("creates, inspects, signals and waits for a pipe process", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon()
      yield* Effect.gen(function* () {
        const pty = yield* PersistentPty.Service
        const input = pipeInput(daemon.options.root)
        const created = yield* pty.createPipe(input)
        expect(daemon.requests.at(-1)).toEqual({
          op: "create_pipe",
          program: input.program,
          args: input.args,
          cwd: input.cwd,
          env: input.env,
          group_id: "proj_test",
          output_path: input.outputPath,
          metadata: input.metadata,
        })
        expect(created).toMatchObject({
          groupID: "proj_test",
          outputPath: input.outputPath,
          lifecycle: { status: "running" },
          metadata: input.metadata,
          exitedAt: undefined,
        })

        yield* pty.setPipeMetadata(created.id, { id: "sh_test", status: "killed" })
        expect((yield* pty.getPipe(created.id)).metadata).toEqual({ id: "sh_test", status: "killed" })
        expect((yield* pty.listPipes()).map((item) => item.id)).toEqual([created.id])

        const waiting = yield* pty.waitPipe(created.id).pipe(Effect.forkScoped({ startImmediately: true }))
        yield* pty.signalPipe(created.id, "SIGTERM")
        expect(yield* Fiber.join(waiting)).toMatchObject({ exitCode: undefined, signal: "SIGTERM", outputLines: 0 })
        // A finished process answers a later wait at once and keeps its record until it is terminated.
        expect((yield* pty.waitPipe(created.id)).signal).toBe("SIGTERM")
        expect((yield* pty.getPipe(created.id)).lifecycle).toEqual({
          status: "exited",
          exitCode: undefined,
          signal: "SIGTERM",
        })

        yield* pty.terminatePipe(created.id)
        expect(yield* Effect.flip(pty.getPipe(created.id))).toEqual(
          new PersistentPty.ProcessNotFoundError({ processID: created.id }),
        )
        expect(yield* pty.listPipes()).toEqual([])
      }).pipe(Effect.provide(layer(daemon)))
    }),
  )

  it.live("keeps pipe processes and terminals apart", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon()
      yield* Effect.gen(function* () {
        const pty = yield* PersistentPty.Service
        const directory = yield* tmpdirScoped()
        const terminal = yield* pty.create(Session.ID.make("ses_pipe"), {
          args: [],
          cwd: directory.path,
          title: "test",
          env: {},
        })
        const pipe = yield* pty.createPipe(pipeInput(directory.path))

        expect((yield* pty.list()).map((item) => item.id)).toEqual([terminal.id])
        expect((yield* pty.listPipes()).map((item) => item.id)).toEqual([pipe.id])
        const ptyID = Pty.ID.make(`pty_persistent_${pipe.id}`)
        expect(yield* Effect.flip(pty.get(ptyID))).toEqual(new PersistentPty.NotFoundError({ ptyID }))
      }).pipe(Effect.provide(layer(daemon)))
    }),
  )

  it.live("reports daemon rejections as request errors and a terminated wait as one", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon()
      yield* Effect.gen(function* () {
        const pty = yield* PersistentPty.Service
        const input = pipeInput(daemon.options.root)
        expect(yield* Effect.flip(pty.createPipe({ ...input, cwd: "relative" }))).toEqual(
          new PersistentPty.RequestError({ message: "cwd must be absolute" }),
        )
        const created = yield* pty.createPipe(input)
        const waiting = yield* pty.waitPipe(created.id).pipe(Effect.forkScoped({ startImmediately: true }))
        yield* poll(() => daemon.waiters(created.id) === 1)
        yield* pty.terminatePipe(created.id)
        expect(yield* Fiber.join(waiting).pipe(Effect.flip)).toEqual(
          new PersistentPty.RequestError({ message: "terminated" }),
        )
      }).pipe(Effect.provide(layer(daemon)))
    }),
  )
})

const poll = (ready: () => boolean) =>
  Effect.gen(function* () {
    for (let attempt = 0; attempt < 200 && !ready(); attempt++) yield* Effect.sleep(10)
    expect(ready()).toBeTrue()
  })

const nextUpdated = (bus: Bus.Interface) =>
  bus
    .subscribe(Updated)
    .pipe(Stream.runHead, Effect.map(Option.getOrThrow), Effect.forkScoped({ startImmediately: true }))

const nextRemoved = (bus: Bus.Interface) =>
  bus
    .subscribe(Removed)
    .pipe(Stream.runHead, Effect.map(Option.getOrThrow), Effect.forkScoped({ startImmediately: true }))

const layer = (daemon: { readonly options: PersistentPty.Options }) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      SessionEnvironment.node,
      Session.node,
      Instance.node,
      LocationServiceMap.node,
      PersistentPty.node,
    ]),
    [
      Project.node.replace(globalProjectNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      SessionModelTransport.node.replace(transport),
      PersistentPty.node.replace(PersistentPty.configured(daemon.options)),
      offlineModels,
    ],
  )

// A pane opens a terminal, or takes it up again after a restart, from a snapshot: its checkpoint, then the output
// from the snapshot's tail. Played back into a terminal of the same size, the two must show every line printed.
describe.skipIf(!PersistentPty.available)("PersistentPty snapshot", () => {
  it.live(
    "restores a screen whose history fills more than its rows, so the output after it follows its last line",
    () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped()
        yield* Effect.gen(function* () {
          const session = yield* Session.Service
          const pty = yield* PersistentPty.Service
          const owner = yield* session.create({
            location: Location.Ref.make({ directory: AbsolutePath.make(directory.path) }),
          })
          const size = { cols: 60, rows: 24 }
          const go = path.join(directory.path, "go")
          const numbers = (text: string) => [...text.matchAll(/n-(\d+)/g)].map((match) => Number(match[1]))
          const counting = yield* pty.create(owner.id, {
            command: "/bin/sh",
            args: [
              "-c",
              `for i in $(seq 1 40); do echo n-$i; done; while [ ! -e ${go} ]; do sleep 0.02; done; for i in $(seq 41 45); do echo n-$i; done; sleep 30`,
            ],
            cwd: directory.path,
            title: "counting",
            env: {},
            ...size,
          })
          yield* until(pty.snapshot(counting.id).pipe(Effect.map((snapshot) => snapshot.text.includes("n-40"))))

          const snapshot = yield* pty.snapshot(counting.id)
          const after: Uint8Array[] = []
          const attachment = yield* pty.attach(counting.id, {
            cursor: snapshot.info.output.tail,
            attachmentID: "pane",
            role: "observer",
            onEvent: (event) => {
              if (event.type === "output") after.push(event.data)
            },
            onEnd: () => {},
          })
          after.push(attachment.replay.data)
          attachment.activate()
          yield* Effect.promise(() => Bun.write(go, ""))
          yield* until(Effect.sync(() => Buffer.concat(after).toString("utf8").includes("n-45")))
          attachment.detach()

          // What the pane draws: the checkpoint, then that output, into a terminal of the same size.
          const shown = path.join(directory.path, "shown")
          yield* Effect.promise(() => Bun.write(shown, Buffer.concat([snapshot.checkpoint, ...after])))
          const pane = yield* pty.create(owner.id, {
            command: "/bin/sh",
            args: ["-c", `cat ${shown}; sleep 30`],
            cwd: directory.path,
            title: "pane",
            env: {},
            ...size,
          })
          yield* until(pty.snapshot(pane.id).pipe(Effect.map((drawn) => drawn.text.includes("n-45"))))
          expect(numbers((yield* pty.snapshot(pane.id)).text)).toEqual(Array.from({ length: 45 }, (_, i) => i + 1))
          yield* pty.remove(counting.id)
          yield* pty.remove(pane.id)
        }).pipe(Effect.provide(layer({ options: { root: path.join(directory.path, "pty") } })))
      }),
    60_000,
  )
})

// A pane that is resized draws the `resized` event's checkpoint after a reset, then the output after it, in a terminal
// of the new size. The two must show every line printed, whether the screen lost rows, gained rows or got wider.
describe.skipIf(!PersistentPty.available)("PersistentPty resize", () => {
  for (const next of [
    { cols: 60, rows: 20 },
    { cols: 60, rows: 30 },
    { cols: 80, rows: 24 },
  ])
    it.live(
      `redraws a screen whose history fills more than its rows at ${next.cols}x${next.rows}, so the output after it follows its last line`,
      () =>
        Effect.gen(function* () {
          const directory = yield* tmpdirScoped()
          yield* Effect.gen(function* () {
            const session = yield* Session.Service
            const pty = yield* PersistentPty.Service
            const owner = yield* session.create({
              location: Location.Ref.make({ directory: AbsolutePath.make(directory.path) }),
            })
            const go = path.join(directory.path, "go")
            const numbers = (text: string) => [...text.matchAll(/n-(\d+)/g)].map((match) => Number(match[1]))
            const counting = yield* pty.create(owner.id, {
              command: "/bin/sh",
              args: [
                "-c",
                `for i in $(seq 1 40); do echo n-$i; done; while [ ! -e ${go} ]; do sleep 0.02; done; for i in $(seq 41 45); do echo n-$i; done; sleep 30`,
              ],
              cwd: directory.path,
              title: "counting",
              env: {},
              cols: 60,
              rows: 24,
            })
            yield* until(pty.snapshot(counting.id).pipe(Effect.map((snapshot) => snapshot.text.includes("n-40"))))

            const snapshot = yield* pty.snapshot(counting.id)
            // What the pane draws: after each resize, a reset and its checkpoint, then the output after it.
            let drawn: Uint8Array[] | undefined
            const attachment = yield* pty.attach(counting.id, {
              cursor: snapshot.info.output.tail,
              attachmentID: "pane",
              role: "observer",
              onEvent: (event) => {
                if (event.type === "resized") drawn = [event.checkpoint]
                if (event.type === "output") drawn?.push(event.data)
              },
              onEnd: () => {},
            })
            attachment.activate()
            yield* pty.resize(counting.id, next.cols, next.rows)
            yield* until(Effect.sync(() => drawn !== undefined))
            yield* Effect.promise(() => Bun.write(go, ""))
            yield* until(Effect.sync(() => Buffer.concat(drawn!).toString("utf8").includes("n-45")))
            attachment.detach()

            // Played back into a terminal of the new size.
            const shown = path.join(directory.path, "shown")
            yield* Effect.promise(() => Bun.write(shown, Buffer.concat(drawn!)))
            const pane = yield* pty.create(owner.id, {
              command: "/bin/sh",
              args: ["-c", `cat ${shown}; sleep 30`],
              cwd: directory.path,
              title: "pane",
              env: {},
              ...next,
            })
            yield* until(pty.snapshot(pane.id).pipe(Effect.map((drawn) => drawn.text.includes("n-45"))))
            expect(numbers((yield* pty.snapshot(pane.id)).text)).toEqual(Array.from({ length: 45 }, (_, i) => i + 1))
            yield* pty.remove(counting.id)
            yield* pty.remove(pane.id)
          }).pipe(Effect.provide(layer({ options: { root: path.join(directory.path, "pty") } })))
        }),
      60_000,
    )

  it.live(
    "redraws a screen resized while its output goes on, every line once, and passes every byte of that output on",
    () =>
      Effect.gen(function* () {
        const directory = yield* tmpdirScoped()
        yield* Effect.gen(function* () {
          const session = yield* Session.Service
          const pty = yield* PersistentPty.Service
          const owner = yield* session.create({
            location: Location.Ref.make({ directory: AbsolutePath.make(directory.path) }),
          })
          const go = path.join(directory.path, "go")
          const numbers = (text: string) => [...text.matchAll(/n-(\d+)/g)].map((match) => Number(match[1]))
          const counting = yield* pty.create(owner.id, {
            command: "/bin/sh",
            args: [
              "-c",
              `for i in $(seq 1 40); do echo n-$i; done; while [ ! -e ${go} ]; do sleep 0.02; done; for i in $(seq 41 100); do echo n-$i; sleep 0.01; done; sleep 30`,
            ],
            cwd: directory.path,
            title: "counting",
            env: {},
            cols: 60,
            rows: 24,
          })
          yield* until(pty.snapshot(counting.id).pipe(Effect.map((snapshot) => snapshot.text.includes("n-40"))))

          const snapshot = yield* pty.snapshot(counting.id)
          // What the pane draws, as above, and every piece of output as it came: each starts where the last ended.
          let drawn: Uint8Array[] | undefined
          const pieces: Array<{ start: number; end: number }> = []
          const attachment = yield* pty.attach(counting.id, {
            cursor: snapshot.info.output.tail,
            attachmentID: "pane",
            role: "observer",
            onEvent: (event) => {
              if (event.type === "resized") drawn = [event.checkpoint]
              if (event.type === "output") {
                drawn?.push(event.data)
                pieces.push({ start: event.start, end: event.end })
              }
            },
            onEnd: () => {},
          })
          attachment.activate()
          yield* Effect.promise(() => Bun.write(go, ""))
          yield* Effect.sleep("200 millis")
          yield* pty.resize(counting.id, 60, 20)
          yield* until(Effect.sync(() => drawn !== undefined))
          yield* until(Effect.sync(() => Buffer.concat(drawn!).toString("utf8").includes("n-100")))
          attachment.detach()
          expect(pieces[0]?.start).toBe(snapshot.info.output.tail)
          expect(pieces.filter((piece, index) => index > 0 && piece.start !== pieces[index - 1]!.end)).toEqual([])

          const shown = path.join(directory.path, "shown")
          yield* Effect.promise(() => Bun.write(shown, Buffer.concat(drawn!)))
          const pane = yield* pty.create(owner.id, {
            command: "/bin/sh",
            args: ["-c", `cat ${shown}; sleep 30`],
            cwd: directory.path,
            title: "pane",
            env: {},
            cols: 60,
            rows: 20,
          })
          yield* until(pty.snapshot(pane.id).pipe(Effect.map((drawn) => drawn.text.includes("n-100"))))
          expect(numbers((yield* pty.snapshot(pane.id)).text)).toEqual(Array.from({ length: 100 }, (_, i) => i + 1))
          yield* pty.remove(counting.id)
          yield* pty.remove(pane.id)
        }).pipe(Effect.provide(layer({ options: { root: path.join(directory.path, "pty") } })))
      }),
    60_000,
  )
})

/** Waits up to 20 seconds for `check` to hold. */
const until = <E>(check: Effect.Effect<boolean, E>) =>
  Effect.gen(function* () {
    const deadline = Date.now() + 20_000
    while (!(yield* check)) {
      if (Date.now() > deadline) return yield* Effect.die(new Error("timed out"))
      yield* Effect.sleep("50 millis")
    }
  })

describe("PersistentPty handoff", () => {
  it.live("prepares a handoff more than once on the same owner connection", () =>
    Effect.gen(function* () {
      const daemon = yield* fakeDaemon()
      yield* Effect.gen(function* () {
        const pty = yield* PersistentPty.Service
        yield* pty.createPipe(pipeInput(daemon.options.root))
        expect(yield* pty.handoff()).toMatchObject({ ticket: "next" })
        expect(yield* pty.handoff()).toMatchObject({ ticket: "next" })
      }).pipe(Effect.provide(layer(daemon)))
    }),
  )
})
