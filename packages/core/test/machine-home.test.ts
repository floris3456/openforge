import fs from "fs/promises"
import path from "path"
import { describe, expect } from "bun:test"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppProcess } from "@opencode/util/process"
import { Config } from "@opencode/core/config"
import { Document, type Entry, Info } from "@opencode/schema/config"
import { ConfigMachines } from "@opencode/schema/config/machines"
import { Environment } from "@opencode/core/environment/index"
import { Environments } from "@opencode/core/environments"
import { FileAccess } from "@opencode/core/file-access"
import { FileMutation } from "@opencode/core/file-mutation"
import { FileWrite } from "@opencode/core/file-write"
import { Flag } from "@opencode/core/flag"
import { Formatter } from "@opencode/core/formatter"
import { Image } from "@opencode/core/image"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { Machines } from "@opencode/core/machine/machines"
import { Permission } from "@opencode/core/permission"
import { PersistentPty } from "@opencode/core/persistent-pty"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Ripgrep } from "@opencode/core/ripgrep"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionArrivals } from "@opencode/core/session/arrivals"
import { SessionInstructions } from "@opencode/core/session/instructions"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { Shell } from "@opencode/core/shell"
import { ShellSelect } from "@opencode/core/shell/select"
import { Skill } from "@opencode/core/skill"
import { Tool } from "@opencode/core/tool"
import { EditTool } from "@opencode/core/tool/plugin/edit"
import { GlobTool } from "@opencode/core/tool/plugin/glob"
import { GrepTool } from "@opencode/core/tool/plugin/grep"
import { PatchTool } from "@opencode/core/tool/plugin/patch"
import { ReadTool } from "@opencode/core/tool/plugin/read"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { WriteTool } from "@opencode/core/tool/plugin/write"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Layer } from "effect"
import type { ChildProcess } from "effect/process"
import { location } from "./fixture/location"
import { disabledPersistentPtyLayer } from "./fixture/persistent-pty"
import { tempGlobalLayer } from "./fixture/global"
import { withTempDir } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"
import { SessionContinuity } from "@opencode/core/continuity"

const sessionID = Session.ID.make("ses_machine_home_test")

const toolPlugins = makeLocationNode({
  name: "test/machine-home-tools",
  layer: Layer.effectDiscard(
    Effect.all(
      [
        registerToolPlugin(ReadTool.Plugin),
        registerToolPlugin(WriteTool.Plugin),
        registerToolPlugin(EditTool.Plugin),
        registerToolPlugin(PatchTool.Plugin),
        registerToolPlugin(ShellTool.Plugin),
        registerToolPlugin(GrepTool.Plugin),
        registerToolPlugin(GlobTool.Plugin),
      ],
      { discard: true },
    ),
  ),
  deps: [
    Agent.node,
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
    RipgrepBinary.node,
    Shell.node,
    ShellSelect.node,
    SessionContinuity.node,
    Bus.node,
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

const graph = (fixture: Fixture, entries: Entry[], realPermissions = false) =>
  AppNodeBuilder.build(
    LayerNode.group([
      Agent.node,
      Bus.node,
      Database.node,
      Environments.node,
      Permission.node,
      Tool.node,
      toolPlugins,
      FileAccess.node,
      FileMutation.node,
      Flag.node,
      Formatter.node,
      Location.node,
      Machines.node,
      PluginHooks.node,
      ShellSelect.node,
      Bus.node,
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
      Config.node.replace(Config.testLayer(entries)),
      Global.node.replace(tempGlobalLayer),
    ],
  )

const fixture = (directory: string): Fixture => ({ directory, assertions: [], processes: [] })

const call = (name: string, input: unknown, id = `call-${name}`) => ({
  sessionID,
  ...toolIdentity,
  call: { type: "tool-call" as const, id, name, input },
})

const on = testEffect(Layer.succeed(Flag.Overrides, "machines"))

const PLACE = "devbox:/root/app"

/** The install's own config, naming `home` the home of devbox:/root/app; `open` opens this computer as before. */
const installed = (home: string, open = false): Entry[] => [
  new Document({
    type: "document",
    info: new Info({
      machines: new ConfigMachines.Info({ homes: { [home]: PLACE }, ...(open ? { server_access: true } : {}) }),
    }),
  }),
]

const ELSEWHERE = `The code isn't here: this is the home of ${PLACE}. Enter it to work on the code: enter ${PLACE}.`

const output = (result: { readonly status: string; readonly content?: unknown; readonly error?: unknown }) =>
  JSON.stringify(result)

// Workspace spec `docs/specs/enter-remote-folder.md`, section 9: a home that stands for a folder on a machine holds no
// code; a chat there that looks for the code is told where it is, and on this computer its tools reach only the home.
describe("a home that stands for a folder on a machine", () => {
  on.live("tells a read, list, edit or write of a path it doesn't hold where the code is", () =>
    withTempDir((tmp) => {
      const tools = fixture(tmp.path)
      return Effect.gen(function* () {
        yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "AGENTS.md"), "# rules\n"))
        const registry = yield* Tool.Service
        const run = (name: string, input: unknown) => executeTool(registry, call(name, input))

        expect(yield* run("read", { path: "AGENTS.md" })).toMatchObject({ status: "completed" })
        for (const [name, input] of [
          ["read", { path: "src/main.ts" }],
          ["read", { path: "src" }],
          ["write", { path: "src/new.ts", content: "x" }],
          ["edit", { path: "src/main.ts", oldString: "a", newString: "b" }],
        ] as const) {
          const result = yield* run(name, input)
          expect(result.status).toBe("error")
          expect(output(result)).toContain(ELSEWHERE)
        }
        expect(yield* Effect.promise(() => fs.readdir(tmp.path))).toEqual(["AGENTS.md"])
      }).pipe(Effect.provide(graph(tools, installed(tmp.path))))
    }),
  )

  on.live(
    "answers a search that finds nothing with where the code is, and adds it under one that finds something",
    () =>
      withTempDir((tmp) => {
        const tools = fixture(tmp.path)
        return Effect.gen(function* () {
          yield* Effect.promise(() => fs.writeFile(path.join(tmp.path, "AGENTS.md"), "# rules\n"))
          const registry = yield* Tool.Service
          const run = (name: string, input: unknown) => executeTool(registry, call(name, input))
          const text = (result: {
            readonly content?: ReadonlyArray<{ readonly type: string; readonly text?: string }>
          }) => (result.content ?? []).map((part) => part.text ?? "").join("")

          expect(text(yield* run("grep", { pattern: "nowhere-to-be-found" }))).toBe(ELSEWHERE)
          expect(text(yield* run("glob", { pattern: "**/*.ts" }))).toBe(ELSEWHERE)
          const grep = text(yield* run("grep", { pattern: "rules" }))
          expect(grep).toContain("AGENTS.md")
          expect(grep.endsWith(`\n\n${ELSEWHERE}`)).toBe(true)
          const glob = text(yield* run("glob", { pattern: "*.md" }))
          expect(glob).toStartWith("AGENTS.md")
          expect(glob.endsWith(`\n\n${ELSEWHERE}`)).toBe(true)
        }).pipe(Effect.provide(graph(tools, installed(tmp.path))))
      }),
  )

  on.live("closes the rest of this computer to its file tools, unless the install opens it", () =>
    withTempDir((tmp) =>
      withTempDir((outside) => {
        const tools = fixture(tmp.path)
        const file = path.join(outside.path, "secret.txt")
        return Effect.gen(function* () {
          yield* Effect.promise(() => fs.writeFile(file, "secret\n"))
          const registry = yield* Tool.Service
          const result = yield* executeTool(registry, call("read", { path: file }))
          expect(result.status).toBe("error")
          expect(output(result)).toContain(`stands for ${PLACE}`)
          expect(output(result)).not.toContain("secret\\n")
          const written = yield* executeTool(
            registry,
            call("write", { path: path.join(outside.path, "x.txt"), content: "x" }),
          )
          expect(written.status).toBe("error")
          expect(yield* Effect.promise(() => fs.readdir(outside.path))).toEqual(["secret.txt"])
        }).pipe(Effect.provide(graph(tools, installed(tmp.path))))
      }).pipe(
        Effect.andThen(
          withTempDir((home) =>
            withTempDir((outside) => {
              const tools = fixture(home.path)
              const file = path.join(outside.path, "open.txt")
              return Effect.gen(function* () {
                yield* Effect.promise(() => fs.writeFile(file, "open\n"))
                const registry = yield* Tool.Service
                expect(yield* executeTool(registry, call("read", { path: file }))).toMatchObject({
                  status: "completed",
                })
              }).pipe(Effect.provide(graph(tools, installed(home.path, true))))
            }),
          ),
        ),
      ),
    ),
  )

  on.live("is an ordinary folder when only a project's config names it a home", () =>
    withTempDir((tmp) => {
      const tools = fixture(tmp.path)
      const project = installed(tmp.path).map(
        (entry) =>
          new Document({ ...(entry as Document), path: AbsolutePath.make(path.join(tmp.path, "opencode.json")) }),
      )
      return Effect.gen(function* () {
        const registry = yield* Tool.Service
        const result = yield* executeTool(registry, call("write", { path: "new.txt", content: "x" }))
        expect(result.status).toBe("completed")
      }).pipe(Effect.provide(graph(tools, project)))
    }),
  )
})
