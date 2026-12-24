import fs from "node:fs/promises"
import { describe, expect } from "bun:test"
import { eq } from "drizzle-orm"
import { Effect, Fiber, Layer, PlatformError, Stream } from "effect"
import type { ChildProcess } from "effect/process"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { Environments } from "@opencode/core/environments"
import { Environment } from "@opencode/core/environment/index"
import { EnvironmentPath } from "@opencode/core/environment/path"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { FileWrite } from "@opencode/core/file-write"
import { Flag } from "@opencode/core/flag"
import { Formatter } from "@opencode/core/formatter"
import { Image } from "@opencode/core/image"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Machine } from "@opencode/core/machine/index"
import { Machines } from "@opencode/core/machine/machines"
import { MachineCommand } from "@opencode/core/machine/command"
import { Permission } from "@opencode/core/permission"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { Ripgrep } from "@opencode/core/ripgrep"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionArrivals } from "@opencode/core/session/arrivals"
import { SessionPlace } from "@opencode/core/session/place"
import { SessionPlaceStore } from "@opencode/core/session/place-store"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { fromRow } from "@opencode/core/session/info"
import { InstructionEntry } from "@opencode/core/session/instruction-entry"
import { SessionInstructions } from "@opencode/core/session/instructions"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTable } from "@opencode/core/session/sql"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { Shell } from "@opencode/core/shell"
import { ShellSelect } from "@opencode/core/shell/select"
import { Skill } from "@opencode/core/skill"
import { Tool } from "@opencode/core/tool"
import { ToolOutput } from "@opencode/core/tool-output"
import { Workspace } from "@opencode/core/workspace"
import { ReadTool } from "@opencode/core/tool/plugin/read"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { WriteTool } from "@opencode/core/tool/plugin/write"
import { Tool as ToolSchema } from "@opencode/schema/tool"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { AppProcess } from "@opencode/util/process"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { tempGlobalLayer } from "./fixture/global"
import { makeWorker } from "./fixture/machine-worker"
import { promptLocationNode } from "./fixture/prompt-location"
import { disabledPersistentPtyLayer } from "./fixture/persistent-pty"
import { location } from "./fixture/location"
import { globalProjectNode } from "./lib/project"
import { permissionLayer } from "./lib/permission"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"
import { withTempDir } from "./fixture/tmpdir"
import { SessionContinuity } from "@opencode/core/continuity"

// Durable state: create, set, inherit and reload, with no filesystem or machine behind it.
const state = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      Session.node,
      InstructionEntry.node,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Project.node.replace(globalProjectNode),
      LocationServiceMap.node.replace(promptLocationNode),
      SessionExecution.node.replace(SessionExecution.noopLayer),
      // Virtual directories have nothing to check on disk.
      Environments.node.replace(
        Layer.mock(Environments.Service, { availability: () => Effect.succeed({ _tag: "Cold" }) }),
      ),
    ],
  ),
)

const local = Location.Ref.make({ directory: AbsolutePath.make("/project") })
const gpuInside = { machine: "gpu", folder: AbsolutePath.make("/work/app") }
const otherGpuInside = {
  machine: "gpu",
  folder: AbsolutePath.make("/work/other"),
  project: { id: "p1", name: "Other" },
}

describe("Session place", () => {
  state.effect("creates a session inside a folder and leaves Session.Info metadata clean", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const created = yield* sessions.create({ location: local, inside: gpuInside })

      expect(yield* sessions.place(created.id)).toEqual(gpuInside)
      expect((yield* sessions.get(created.id)).inside).toEqual(gpuInside)
      expect((yield* sessions.get(created.id)).metadata).toBeUndefined()
    }),
  )

  state.effect("enters and leaves through session.place.updated, which the log records", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const created = yield* sessions.create({ location: local })
      expect(yield* sessions.place(created.id)).toBeUndefined()

      yield* sessions.setPlace({ sessionID: created.id, inside: otherGpuInside })
      expect(yield* sessions.place(created.id)).toEqual(otherGpuInside)
      yield* sessions.setPlace({ sessionID: created.id, inside: undefined })
      expect(yield* sessions.place(created.id)).toBeUndefined()
      // Leaving while home changes nothing and says nothing.
      yield* sessions.setPlace({ sessionID: created.id, inside: undefined })

      const log = yield* Stream.runCollect(sessions.log({ sessionID: created.id }))
      expect(
        Array.from(log).flatMap((item) => (item.type === SessionEvent.PlaceUpdated.type ? [item.data] : [])),
      ).toEqual([{ sessionID: created.id, inside: otherGpuInside }, { sessionID: created.id }])
    }),
  )

  state.effect("starts a child where its parent is, or where it is told", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ location: local, inside: gpuInside })
      const inheriting = yield* sessions.create({ parentID: parent.id })
      const overriding = yield* sessions.create({ parentID: parent.id, inside: otherGpuInside })

      expect(yield* sessions.place(inheriting.id)).toEqual(gpuInside)
      expect(yield* sessions.place(overriding.id)).toEqual(otherGpuInside)
      // The child's place is its own from then on: the parent leaving doesn't move it.
      yield* sessions.setPlace({ sessionID: parent.id, inside: undefined })
      expect(yield* sessions.place(inheriting.id)).toEqual(gpuInside)
    }),
  )

  state.effect("keeps the place out of reach of metadata updates, and drops the retired cd key", () =>
    Effect.gen(function* () {
      const sessions = yield* Session.Service
      const created = yield* sessions.create({ location: local, inside: gpuInside, metadata: { source: "test" } })
      expect(created.metadata).toEqual({ source: "test" })

      yield* sessions.setMetadata({
        sessionID: created.id,
        metadata: { source: "updated", $openforge_inside: otherGpuInside, $opencode_experimental_cwd: {} },
      })
      expect(yield* sessions.place(created.id)).toEqual(gpuInside)
      expect((yield* sessions.get(created.id)).metadata).toEqual({ source: "updated" })

      yield* sessions.setPlace({ sessionID: created.id, inside: undefined })
      expect((yield* sessions.get(created.id)).metadata).toEqual({ source: "updated" })
    }),
  )
})

// Spec section 6 and 7: every result inside starts with the machine's name, and a machine that is down says so in the
// spec's words; nothing marks a result at home.
describe("the mark on results inside", () => {
  const inside = {
    absolute: AbsolutePath.make("/work/app"),
    environment: Environment.unavailable(Environment.ID.make("devbox"), new Error("unused")),
    inside: { machine: "devbox", folder: AbsolutePath.make("/work/app") },
  }
  const done = Effect.succeed({ content: [{ type: "text" as const, text: "a\nb" }] })

  state.effect("marks the first line inside, and nothing at home", () =>
    Effect.gen(function* () {
      expect((yield* SessionPlace.mark(inside)(done)).content).toEqual([{ type: "text", text: "[devbox]\na\nb" }])
      expect((yield* SessionPlace.mark(undefined)(done)).content).toEqual([{ type: "text", text: "a\nb" }])
      const picture = Effect.succeed({ content: [{ type: "file" as const, uri: "x", mime: "image/png" }] })
      expect((yield* SessionPlace.mark(inside)(picture)).content[0]).toEqual({ type: "text", text: "[devbox]" })
    }),
  )

  // Spec section 8: the TUI tags a call made inside with its machine, from the result's metadata, not its text.
  state.effect("names the machine in a result's metadata inside, and nothing at home", () =>
    Effect.gen(function* () {
      const kept = Effect.succeed({ content: [{ type: "text" as const, text: "a" }], metadata: { exit: 0 } })
      expect((yield* SessionPlace.mark(inside)(kept)).metadata).toEqual({ exit: 0, place: "devbox" })
      expect((yield* SessionPlace.mark(undefined)(kept)).metadata).toEqual({ exit: 0 })
      const failed = yield* SessionPlace.mark(inside)(
        Effect.fail(new ToolSchema.Error({ message: "nope", metadata: { exit: 1 } })),
      ).pipe(Effect.flip)
      expect(failed.metadata).toEqual({ exit: 1, place: "devbox" })
    }),
  )

  state.effect("says a machine that is down can't be reached, nothing ran, and to leave", () =>
    Effect.gen(function* () {
      const since = new Date(2026, 11, 20, 17, 40).getTime()
      const down = new MachineCommand.Unreachable({
        machine: Environment.ID.make("devbox"),
        since,
        reason: "ssh: connection refused",
      })
      const failed = Effect.fail(
        new ToolSchema.Error({
          message: "Unable to read x",
          error: new Environment.Failed({ path: "x", cause: down }),
        }),
      )
      const error = yield* SessionPlace.mark(inside)(failed).pipe(Effect.flip)
      expect(error.message).toBe(
        `[devbox]\ndevbox can't be reached since ${MachineCommand.zoned(since)} (ssh: connection refused). Nothing ran. Leave to keep working at home.`,
      )
      expect(MachineCommand.zoned(since)).toMatch(/^17:40 \S+$/)
      const other = yield* SessionPlace.mark(inside)(Effect.fail(new ToolSchema.Error({ message: "nope" }))).pipe(
        Effect.flip,
      )
      expect(other.message).toBe("[devbox]\nnope")
    }),
  )

  // 22 Dec 2026: the mark kept the failure's cause, and what the agent reads was taken from the cause again. So these
  // tests read what the runner gives the agent (`toSessionError`), not the marked error's own message.
  const machine = Environment.ID.make("devbox")
  const since = new Date(2026, 11, 20, 17, 40).getTime()
  const unreachable = new MachineCommand.Unreachable({ machine, since, reason: "ssh: connection refused" })
  const kinds = {
    "a link that is down": unreachable,
    "a command not sent": new Machine.NotSent({ machine, offline: { _tag: "Disconnected" } }),
    "a machine not paired": new Machine.NotSent({ machine, offline: { _tag: "Unpaired" } }),
    "a connection lost midway": new Machine.Unknown({ machine }),
    "a process lost": new Machine.ProcessLost({ machine, reason: { _tag: "Restarted" } }),
    "a machine removed": new Machines.NotFound({ machine }),
    "a workspace that is gone": new Workspace.NotFound({ workspaceID: Workspace.ID.create() }),
    "a path that isn't absolute": new EnvironmentPath.NotAbsolute({ machine }),
    "this computer, closed": new EnvironmentPath.ServerClosed({ machine: "devbox", kind: "local" }),
    "code that isn't here": new EnvironmentPath.NotHere({ place: "devbox:/work/app" }),
    "a request the worker refused": new Machine.PeerFailed({ machine, reason: "no space left" }),
  }
  const wrapped = (cause: Error) => ({
    "": cause,
    " under a file's failure": new Environment.Failed({ path: "x", cause }),
    " under a command's failure": new AppProcess.AppProcessError({ command: "true", cause }),
    " under a platform's failure": PlatformError.systemError({
      _tag: "Unknown",
      module: "Machine",
      method: "spawn",
      cause,
    }),
  })
  const read = (place: SessionPlace.Current | undefined, error: unknown) =>
    SessionPlace.mark(place)(
      Effect.fail(new ToolSchema.Error({ message: "Unable to do it", error, metadata: { exit: 1 } })),
    ).pipe(
      Effect.flip,
      Effect.map((failed) => ({ ...toSessionError(failed), metadata: failed.metadata })),
    )

  for (const [kind, cause] of Object.entries(kinds))
    for (const [how, error] of Object.entries(wrapped(cause)))
      state.effect(`the agent reads the mark on ${kind}${how}, and the plain text at home`, () =>
        Effect.gen(function* () {
          const home = yield* read(undefined, error)
          // A machine's own words, but for a refused request, which a wrapper words in its own way.
          if (kind !== "a request the worker refused") expect(home.message).toBe(cause.message)
          expect(home.message).not.toContain("[devbox]")
          expect(home.metadata).toEqual({ exit: 1 })
          expect(yield* read(inside, error)).toEqual({
            type: "tool.execution",
            message: `[devbox]\n${home.message}${cause === unreachable ? " Nothing ran. Leave to keep working at home." : ""}`,
            metadata: { exit: 1, place: "devbox" },
          })
        }),
      )

  state.effect("a refusal by the rules or by the person keeps its kind and its words inside", () =>
    Effect.gen(function* () {
      for (const error of [
        new Permission.BlockedError({ rules: [], permission: "shell", resources: ["ls"] }),
        new Permission.CorrectedError({ feedback: "Use another one" }),
      ])
        expect(yield* read(inside, error)).toEqual(yield* read(undefined, error))
    }),
  )
})

const sessionID = Session.ID.make("ses_session_cwd_test")

const toolPlugins = makeLocationNode({
  name: "test/session-place-tools",
  layer: Layer.effectDiscard(
    Effect.all(
      [registerToolPlugin(ReadTool.Plugin), registerToolPlugin(WriteTool.Plugin), registerToolPlugin(ShellTool.Plugin)],
      { discard: true },
    ),
  ),
  deps: [
    Agent.node,
    Bus.node,
    Config.node,
    Environment.node,
    FileAccess.node,
    FileMutation.node,
    FileWrite.node,
    Flag.node,
    Formatter.node,
    FSUtil.node,
    Image.node,
    InstructionDiscovery.node,
    Job.node,
    SessionArrivals.node,
    Location.node,
    Permission.node,
    PersistentPty.node,
    Ripgrep.node,
    Session.node,
    SessionInstructions.node,
    Shell.node,
    RipgrepBinary.node,
    ShellSelect.node,
    SessionContinuity.node,
    Skill.node,
    Tool.node,
  ],
})

const revert: Session.Interface["revert"] = {
  stage: () => Effect.die("unused"),
  clear: () => Effect.die("unused"),
  commit: () => Effect.die("unused"),
}

interface Fixture {
  readonly directory: string
  readonly assertions: Permission.AssertInput[]
  readonly processes: ChildProcess.Command[]
}

const graph = (fixture: Fixture, realPermissions = false) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Agent.node,
      Bus.node,
      Database.node,
      Permission.node,
      Tool.node,
      toolPlugins,
      Environment.node,
      Environments.node,
      FileAccess.node,
      FileMutation.node,
      Flag.node,
      Formatter.node,
      Location.node,
      Machines.node,
      PluginHooks.node,
      ShellSelect.node,
      ToolOutput.node,
    ]),
    [
      Location.node.replace(
        Layer.succeed(
          Location.Service,
          Location.Service.of(location({ directory: AbsolutePath.make(fixture.directory) })),
        ),
      ),
      AppProcess.node.replace(
        Layer.effect(
          AppProcess.Service,
          Effect.gen(function* () {
            const processes = yield* AppProcess.Service
            return AppProcess.Service.of({
              ...processes,
              run: (command, options) =>
                Effect.sync(() => void fixture.processes.push(command)).pipe(
                  Effect.andThen(processes.run(command, options)),
                ),
            })
          }),
        ).pipe(Layer.provide(LayerNode.compile(AppProcess.node))),
      ),
      ...(realPermissions
        ? []
        : [
            Permission.node.replace(
              permissionLayer({
                assert: (input) => Effect.sync(() => void fixture.assertions.push(input)),
              }),
            ),
          ]),
      PersistentPty.node.replace(disabledPersistentPtyLayer),
      Session.node.replace(Layer.mock(Session.Service, { revert })),
      Config.node.replace(Config.testLayer()),
      Global.node.replace(tempGlobalLayer),
    ],
  )

const fixture = (directory: string): Fixture => ({ directory, assertions: [], processes: [] })

const connected = (machines: Machines.Interface, name: string) =>
  Effect.gen(function* () {
    const id = yield* machines.add(name)
    const worker = yield* makeWorker({ connect: (connection) => machines.connect(id, connection) })
    yield* worker.restore
    return { id, worker }
  })

const call = (name: string, input: unknown, id = `call-${name}`) => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name, input },
})

const text = (value: Uint8Array) => new TextDecoder().decode(value)
const bytes = (value: string) => new TextEncoder().encode(value)
const external = (items: Permission.AssertInput[]) => items.filter((item) => item.action === "external_directory")

const withSessionRow = (directory: string, inside?: SessionPlace.Inside) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    yield* database.db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: AbsolutePath.make(directory), sandboxes: [] })
      .run()
      .pipe(Effect.orDie)
    yield* database.db
      .insert(SessionTable)
      .values({
        id: sessionID,
        project_id: Project.ID.global,
        directory,
        metadata: SessionPlaceStore.writeStored(undefined, inside),
        slug: "test",
        version: "test",
        agent: toolIdentity.agent,
      })
      .run()
      .pipe(Effect.orDie)
    const agents = yield* Agent.Service
    yield* agents.transform((editor) => editor.update(toolIdentity.agent, () => {}))
    // The row as the runner loads it, so reading the place back from it is part of the test.
    const row = yield* database.db
      .select()
      .from(SessionTable)
      .where(eq(SessionTable.id, sessionID))
      .get()
      .pipe(Effect.orDie)
    return fromRow(row!)
  })

/** What the runner binds to a step: the entered folder, or nothing while the Session is home or machines are off. */
const current = (session: Session.Info) => SessionPlace.current(session.id)

const on = testEffect(Layer.succeed(Flag.Overrides, "machines"))
const off = testEffect(Layer.succeed(Flag.Overrides, "-machines"))

on.live("resolves bare reads and writes inside an entered folder on a machine", () =>
  withTempDir((tmp) => {
    const tools = fixture(tmp.path)
    return Effect.gen(function* () {
      const session = yield* withSessionRow(tmp.path, gpuInside)
      const machines = yield* Machines.Service
      const { id } = yield* connected(machines, "gpu")
      const machine = yield* machines.get(id)
      yield* machine.files.mkdir("/work/app/src")
      yield* machine.files.write("/work/app/src/a.txt", bytes("before\n"))
      const registry = yield* Tool.Service
      const cwd = yield* current(session)
      expect(cwd).toMatchObject({ absolute: "/work/app", environment: { id: "gpu" } })
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provideService(Environment.CurrentWorkingDirectory, cwd))

      expect(yield* run(executeTool(registry, call("read", { path: "src/a.txt" })))).toMatchObject({
        status: "completed",
        output: { type: "text", content: "before\n" },
      })
      expect(yield* run(executeTool(registry, call("write", { path: "out.txt", content: "after\n" })))).toMatchObject({
        status: "completed",
      })
      expect(text((yield* machine.files.read("/work/app/out.txt")).bytes)).toBe("after\n")
      expect(external(tools.assertions)).toEqual([])
    }).pipe(Effect.provide(graph(tools)))
  }),
)

on.live("runs a bare command in the entered folder, and an explicit workdir overrides it", () =>
  withTempDir((tmp) => {
    const tools = fixture(tmp.path)
    return Effect.gen(function* () {
      const session = yield* withSessionRow(tmp.path, gpuInside)
      const machines = yield* Machines.Service
      const { id, worker } = yield* connected(machines, "gpu")
      const machine = yield* machines.get(id)
      yield* machine.files.mkdir("/work/app")
      yield* machine.files.mkdir("/work/elsewhere")
      const registry = yield* Tool.Service
      const cwd = yield* current(session)
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provideService(Environment.CurrentWorkingDirectory, cwd))

      const bare = yield* Effect.forkChild(run(executeTool(registry, call("shell", { command: "pwd" }))), {
        startImmediately: true,
      })
      while (worker.runs.length === 0) yield* Effect.yieldNow
      expect(worker.runs[0].cwd).toBe("/work/app")
      yield* worker.runs[0].print("/work/app\n")
      yield* worker.runs[0].exit(0)
      expect(yield* Fiber.join(bare)).toMatchObject({ status: "completed", output: { exitCode: 0 } })

      const moved = yield* Effect.forkChild(
        run(executeTool(registry, call("shell", { command: "pwd", workdir: "gpu:/work/elsewhere" }))),
        { startImmediately: true },
      )
      while (worker.runs.length === 1) yield* Effect.yieldNow
      expect(worker.runs[1].cwd).toBe("/work/elsewhere")
      yield* worker.runs[1].print("/work/elsewhere\n")
      yield* worker.runs[1].exit(0)
      expect(yield* Fiber.join(moved)).toMatchObject({ status: "completed", output: { exitCode: 0 } })
    }).pipe(Effect.provide(graph(tools)))
  }),
)

on.live("closes this computer (local:) to a chat inside a folder on a machine", () =>
  withTempDir((tmp) => {
    const tools = fixture(tmp.path)
    return Effect.gen(function* () {
      yield* Effect.promise(() => fs.writeFile(`${tmp.path}/here.txt`, "here\n"))
      const session = yield* withSessionRow(tmp.path, gpuInside)
      const machines = yield* Machines.Service
      const { id } = yield* connected(machines, "gpu")
      yield* (yield* machines.get(id)).files.mkdir("/work/app")
      const registry = yield* Tool.Service
      const cwd = yield* current(session)
      const result = yield* executeTool(registry, call("read", { path: `local:${tmp.path}/here.txt` })).pipe(
        Effect.provideService(Environment.CurrentWorkingDirectory, cwd),
      )
      expect(result.status).toBe("error")
      expect(JSON.stringify(result)).toContain("gpu, so the computer openforge runs on (local:) is closed")
    }).pipe(Effect.provide(graph(tools)))
  }),
)

on.live("keeps a long output of a call inside on the machine, where the chat reads it", () =>
  withTempDir((tmp) => {
    const tools = fixture(tmp.path)
    return Effect.gen(function* () {
      const session = yield* withSessionRow(tmp.path, gpuInside)
      const machines = yield* Machines.Service
      const { id } = yield* connected(machines, "gpu")
      const machine = yield* machines.get(id)
      yield* machine.files.mkdir("/work/app")
      const output = yield* ToolOutput.Service
      const cwd = yield* current(session)
      const long = Array.from({ length: 3000 }, (_, i) => `line ${i}`).join("\n")
      const cut = yield* output
        .truncate({ content: [{ type: "text", text: long }] })
        .pipe(Effect.provideService(Environment.CurrentWorkingDirectory, cwd))
      const saved = cut.metadata?.outputPath as string
      expect(saved).toStartWith("/home/worker/.local/share/openforge-worker/tool-output/tool_")
      expect(text((yield* machine.files.read(saved)).bytes)).toBe(long)
    }).pipe(Effect.provide(graph(tools)))
  }),
)

on.live("asks for external_directory outside the entered folder, not inside it", () =>
  withTempDir((tmp) => {
    const tools = fixture(tmp.path)
    return Effect.gen(function* () {
      const session = yield* withSessionRow(tmp.path, gpuInside)
      const machines = yield* Machines.Service
      const { id } = yield* connected(machines, "gpu")
      const machine = yield* machines.get(id)
      yield* machine.files.mkdir("/work/app")
      yield* machine.files.mkdir("/work/other")
      yield* machine.files.write("/work/app/inside.txt", bytes("inside\n"))
      yield* machine.files.write("/work/other/outside.txt", bytes("outside\n"))
      const registry = yield* Tool.Service
      const cwd = yield* current(session)
      const run = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
        effect.pipe(Effect.provideService(Environment.CurrentWorkingDirectory, cwd))

      expect(yield* run(executeTool(registry, call("read", { path: "inside.txt" })))).toMatchObject({
        status: "completed",
      })
      expect(external(tools.assertions)).toEqual([])

      expect(yield* run(executeTool(registry, call("read", { path: "gpu:/work/other/outside.txt" })))).toMatchObject({
        status: "completed",
      })
      expect(external(tools.assertions)).toEqual([
        expect.objectContaining({
          action: "external_directory",
          resources: ["gpu:/work/other/*"],
        }),
      ])
    }).pipe(Effect.provide(graph(tools)))
  }),
)

off.live("ignores an entered folder with the machines flag off, leaving bare paths local", () =>
  withTempDir((tmp) => {
    const tools = fixture(tmp.path)
    return Effect.gen(function* () {
      const session = yield* withSessionRow(tmp.path, gpuInside)
      const machines = yield* Machines.Service
      const { id } = yield* connected(machines, "gpu")
      const machine = yield* machines.get(id)
      yield* machine.files.mkdir("/work/app")
      yield* machine.files.write("/work/app/local-only.txt", bytes("remote\n"))
      const registry = yield* Tool.Service

      expect(yield* current(session)).toBeUndefined()
      // The row still records the folder; only its use is off.
      expect(yield* SessionPlaceStore.read((yield* Database.Service).db, session.id)).toEqual(gpuInside)
      expect((yield* executeTool(registry, call("read", { path: "local-only.txt" }))).status).toBe("error")
      expect(yield* machine.files.read("/work/app/local-only.txt").pipe(Effect.map((file) => text(file.bytes)))).toBe(
        "remote\n",
      )
    }).pipe(Effect.provide(graph(tools)))
  }),
)

on.live("fails loudly instead of falling back to home when the entered folder's machine was removed", () =>
  withTempDir((tmp) => {
    const tools = fixture(tmp.path)
    return Effect.gen(function* () {
      const session = yield* withSessionRow(tmp.path, gpuInside)
      const resolved = yield* current(session)
      expect(resolved).toBeDefined()
      expect(resolved?.environment.id).toBe(Environment.ID.make("gpu"))
      const err = yield* resolved!.environment.files.read("/work/app/file.txt").pipe(Effect.flip)
      expect(err).toBeInstanceOf(Environment.Failed)
      if (err instanceof Environment.Failed) expect(err.cause).toBeInstanceOf(Machines.NotFound)
    }).pipe(Effect.provide(graph(tools)))
  }),
)
