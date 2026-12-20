import { describe, expect } from "bun:test"
import { Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Environments } from "@opencode/core/environment/environments"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { Location } from "@opencode/core/location"
import { Machines } from "@opencode/core/machine/machines"
import { MachinePlace } from "@opencode/core/machine/place"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { MachineCommand } from "@opencode/core/machine/command"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionSchema } from "@opencode/core/session/schema"
import { SessionTable } from "@opencode/core/session/sql"
import { Tool } from "@opencode/core/tool"
import { PlaceTools } from "@opencode/core/tool/plugin/place"
import { execute } from "@opencode/core/tool/runtime"
import { Workspace } from "@opencode/core/workspace"
import { SessionMessage } from "@opencode/schema/session-message"
import { Tool as ToolSchema } from "@opencode/schema/tool"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { location } from "./fixture/location"
import { makeWorker } from "./fixture/machine-worker"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { noToolCalls } from "./lib/tool"

// Workspace spec `docs/specs/enter-remote-folder.md`, sections 1 and 2: enter and leave, their results word for word,
// and each refusal leaving the chat where it was.

const it = testEffect(Layer.empty)

const context = (sessionID: SessionSchema.ID) => ({
  sessionID,
  agent: Agent.ID.make("build"),
  messageID: SessionMessage.ID.make("msg_place"),
  id: ToolSchema.CallID.make("call_place"),
  progress: () => Effect.void,
  tool: noToolCalls,
})

const text = (result: { readonly content: ReadonlyArray<{ readonly type: string; readonly text?: string }> }) =>
  result.content.map((part) => part.text ?? "").join("")

const layer = (directory: AbsolutePath, options: { readonly machinesFlag?: boolean } = {}) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Environment.node,
      Environments.node,
      FileAccess.node,
      Flag.node,
      Machines.node,
      MachineCommand.node,
      Permission.node,
      Plugin.node,
      PluginHost.requirements,
      Session.node,
      Tool.node,
      Workspace.node,
    ]),
    [
      Location.node.replace(Layer.succeed(Location.Service, Location.Service.of(location({ directory })))),
      Global.node.replace(Global.layerWith({ config: directory, tmp: directory })),
      Flag.node.replace(Flag.testLayer([], { overrides: options.machinesFlag === false ? "-machines" : "machines" })),
      Permission.node.replace(Layer.mock(Permission.Service, { assert: () => Effect.void })),
    ],
  )

const seed = (directory: AbsolutePath, sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    yield* database.db
      .insert(ProjectTable)
      .values({ id: Project.ID.global, worktree: directory, sandboxes: [] })
      .onConflictDoNothing()
      .run()
      .pipe(Effect.orDie)
    yield* database.db
      .insert(SessionTable)
      .values({ id: sessionID, project_id: Project.ID.global, directory, slug: "place", version: "test" })
      .run()
      .pipe(Effect.orDie)
  })

const tools = Effect.gen(function* () {
  const plugins = yield* Plugin.Service
  const host = yield* PluginHost.make(plugins, PlaceTools.Plugin.id)
  yield* PlaceTools.Plugin.effect(host)
  const registry = yield* Tool.Service
  const list = yield* registry.list()
  return { enter: list.find((tool) => tool.name === "enter"), leave: list.find((tool) => tool.name === "leave") }
})

const connected = (name: string) =>
  Effect.gen(function* () {
    const machines = yield* Machines.Service
    const id = yield* machines.add(name)
    const worker = yield* makeWorker({ connect: (connection) => machines.connect(id, connection) }, undefined, {
      os: "linux",
      home: "/home/worker",
      shell: "bash",
    })
    yield* worker.restore
    return { id, worker, files: (yield* machines.get(id)).files }
  })

describe("enter and leave", () => {
  it.live("are ordinary tools, offered only with the machines flag", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const directory = AbsolutePath.make(tmp.path)
      const on = yield* tools.pipe(Effect.provide(layer(directory)))
      expect(on.enter?.options?.codemode).toBe(false)
      expect(on.leave?.options?.codemode).toBe(false)
      const off = yield* tools.pipe(Effect.provide(layer(directory, { machinesFlag: false })))
      expect(off.enter).toBeUndefined()
      expect(off.leave).toBeUndefined()
    }),
  )

  it.live("enter goes into a machine's folder, and leave comes home, word for word", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const home = AbsolutePath.make(tmp.path)
      const sessionID = SessionSchema.ID.make("ses_place_enter")
      yield* Effect.gen(function* () {
        yield* seed(home, sessionID)
        const { enter, leave } = yield* tools
        const sessions = yield* Session.Service
        const environments = yield* Environments.Service
        const box = yield* connected("devbox")
        yield* box.files.mkdir("/root/app/src")

        const entered = yield* execute(enter!, { folder: "devbox:/root/app" }, context(sessionID))
        expect(text(entered)).toBe(
          "Entered devbox:/root/app (Linux x86_64, bash). From your next step every tool works there: files, search, shell, background commands, terminals and Code Mode's files. Its instructions, skills and agents follow. Each result inside starts with [devbox]. " +
            `Use leave to return home to ${home}.`,
        )
        expect(yield* sessions.place(sessionID)).toEqual({ machine: "devbox", folder: AbsolutePath.make("/root/app") })

        // A path relative to the folder inside, and `~` on the machine.
        yield* execute(enter!, { folder: "src" }, context(sessionID)).pipe(
          Effect.provideService(Environment.CurrentWorkingDirectory, {
            absolute: AbsolutePath.make("/root/app"),
            environment: yield* environments.get(Environment.ID.make("devbox")),
          }),
        )
        expect(yield* sessions.place(sessionID)).toEqual({ machine: "devbox", folder: AbsolutePath.make("/root/app/src") })
        yield* box.files.mkdir("/home/worker/x")
        yield* execute(enter!, { folder: "devbox:~/x" }, context(sessionID))
        expect(yield* sessions.place(sessionID)).toEqual({ machine: "devbox", folder: AbsolutePath.make("/home/worker/x") })

        const left = yield* execute(leave!, {}, context(sessionID))
        expect(text(left)).toBe(
          `Left devbox:/home/worker/x. You are home in ${home}, with its instructions, skills and agents again. Background commands started there keep running; their output still reaches you.`,
        )
        expect(yield* sessions.place(sessionID)).toBeUndefined()
        expect(text(yield* execute(leave!, {}, context(sessionID)))).toBe(`You are already home in ${home}.`)
      }).pipe(Effect.provide(layer(home)))
    }),
  )

  it.live("refuses an unknown machine, a missing folder, a machine that can't be reached and this computer", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const home = AbsolutePath.make(tmp.path)
      const sessionID = SessionSchema.ID.make("ses_place_refuse")
      yield* Effect.gen(function* () {
        yield* seed(home, sessionID)
        const { enter } = yield* tools
        const sessions = yield* Session.Service
        const machines = yield* Machines.Service
        const refusal = (folder: string) =>
          execute(enter!, { folder }, context(sessionID)).pipe(
            Effect.flip,
            Effect.map((error) => error.message),
          )

        expect(yield* refusal("nowhere:/x")).toBe(
          "nowhere isn't a machine of this service: add it with `openforge machine add`.",
        )
        yield* connected("devbox")
        expect(yield* refusal("devbox:/root/x")).toBe("No such folder on devbox: /root/x.")
        yield* machines.add("asleep")
        expect(yield* refusal("asleep:/root")).toMatch(
          /^asleep can't be reached \(.+\)\. Nothing changed; you are still home\.$/,
        )
        expect(yield* refusal(`local:${home}`)).toBe(
          `enter takes a folder on another machine, written machine:/path. To come back to your home ${home}, use leave.`,
        )
        expect(yield* sessions.place(sessionID)).toBeUndefined()
      }).pipe(Effect.provide(layer(home)))
    }),
  )

  it.live("enter names the folder's CLIProxyPacer project, or says that it keeps the home's", () =>
    Effect.gen(function* () {
      const tmp = yield* tmpdirScoped()
      const home = AbsolutePath.make(tmp.path)
      const sessionID = SessionSchema.ID.make("ses_place_project")
      const projects: Record<string, MachinePlace.Resolved> = {
        "/root/app": {
          directory: AbsolutePath.make("/root/app"),
          machine: Environment.ID.make("devbox"),
          project: {
            id: Project.ID.make("1f0c9d2e3b4a5f60718293a4b5c6d7e8f9012345"),
            directory: AbsolutePath.make("/root/app"),
            canonical: AbsolutePath.make("devbox:/root/app"),
          },
          vcs: { type: "git", store: AbsolutePath.make("/root/app/.git") },
          remote: "github.com/acme/app",
        },
      }
      const places = Layer.mock(MachinePlace.Service, {
        resolve: (_machine, directory) => Effect.succeed(projects[directory]),
      })
      const endpoint = Layer.mock(PacerEndpoint.Service, {
        get: () =>
          Effect.succeed({
            origin: "http://pacer.test",
            root: "http://pacer.test",
            baseURL: "http://pacer.test/v1",
            key: "test",
            keyFrom: "config" as const,
          }),
      })
      yield* Effect.gen(function* () {
        yield* seed(home, sessionID)
        const { enter } = yield* tools
        const sessions = yield* Session.Service
        const box = yield* connected("devbox")
        yield* box.files.mkdir("/root/app")
        yield* box.files.mkdir("/root/plain")

        expect(text(yield* execute(enter!, { folder: "devbox:/root/app" }, context(sessionID)))).toContain(
          "Its instructions, skills and agents follow. This folder is CLIProxyPacer project app: memory, tasks and reviews go there until you leave. Each result inside starts with [devbox].",
        )
        expect(yield* sessions.place(sessionID)).toEqual({
          machine: "devbox",
          folder: AbsolutePath.make("/root/app"),
          project: { id: "1f0c9d2e3b4a5f60718293a4b5c6d7e8f9012345", name: "app", remote: "github.com/acme/app" },
        })

        expect(text(yield* execute(enter!, { folder: "devbox:/root/plain" }, context(sessionID)))).toContain(
          "Its instructions, skills and agents follow. This folder isn't a CLIProxyPacer project, so memory, tasks and reviews stay with your home's project. Each result inside starts with [devbox].",
        )
        expect(yield* sessions.place(sessionID)).toEqual({ machine: "devbox", folder: AbsolutePath.make("/root/plain") })
      }).pipe(Effect.provide(Layer.mergeAll(places, endpoint)), Effect.provide(layer(home)))
    }),
  )
})
