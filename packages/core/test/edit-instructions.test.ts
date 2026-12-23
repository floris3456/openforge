import { describe, expect } from "bun:test"
import fs from "fs/promises"
import path from "path"
import { Effect, Layer } from "effect"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Config } from "@opencode/core/config"
import { Flag } from "@opencode/core/flag"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { FSUtil } from "@opencode/util/fs-util"
import { Global } from "@opencode/util/global"
import { Image } from "@opencode/core/image"
import { Location } from "@opencode/core/location"
import { FileAccess } from "@opencode/core/file-access"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { Environment } from "@opencode/core/environment/index"
import { Permission } from "@opencode/core/permission"
import { Project } from "@opencode/core/project"
import { EditInstructionsPlugin } from "@opencode/core/plugin/edit-instructions"
import { FileMutation } from "@opencode/core/file-mutation"
import { FileWrite } from "@opencode/core/file-write"
import { Formatter } from "@opencode/core/formatter"
import { EditTool } from "@opencode/core/tool/plugin/edit"
import { PatchTool } from "@opencode/core/tool/plugin/patch"
import { WriteTool } from "@opencode/core/tool/plugin/write"
import { ReadTool } from "@opencode/core/tool/plugin/read"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionInstructions } from "@opencode/core/session/instructions"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionStore } from "@opencode/core/session/store"
import { Session } from "@opencode/core/session"
import { Skill } from "@opencode/core/skill"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Tool } from "@opencode/core/tool"
import { tempLocationLayer } from "./fixture/location"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { testEffect } from "./lib/effect"
import { recordedSql } from "./fixture/recorded-sql"
import { permissionLayer } from "./lib/permission"
import { globalProjectNode } from "./lib/project"
import { executeTool, registerToolPlugin } from "./lib/tool"

const toolsNode = makeLocationNode({
  name: "test/edit-instructions-plugins",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const register = <R>(plugin: Parameters<typeof registerToolPlugin<R>>[0]) =>
        registerToolPlugin(plugin, {}, (name, callback) => hooks.register("tool", name, callback))
      yield* register(ReadTool.Plugin)
      yield* register(EditTool.Plugin)
      yield* register(WriteTool.Plugin)
      yield* register(PatchTool.Plugin)
      yield* register(EditInstructionsPlugin.Plugin)
    }),
  ),
  deps: [
    Tool.node,
    PluginHooks.node,
    FileAccess.node,
    FileMutation.node,
    FileWrite.node,
    Formatter.node,
    Image.node,
    Permission.node,
    SessionInstructions.node,
    InstructionDiscovery.node,
    Skill.node,
    FSUtil.node,
    Environment.node,
    Location.node,
    Config.node,
    Flag.node,
  ],
})

const permission = permissionLayer({ assert: () => Effect.void, allows: () => Effect.succeed(true) })
const config = Config.testLayer()
const imageLayer = AppNodeBuilder.build(Image.node, [Config.node.replace(config)])

const recorded = recordedSql()
const testLayer = AppNodeBuilder.build(
  LayerNode.group([
    Database.node,
    Bus.node,
    SessionProjector.node,
    SessionStore.node,
    Session.node,
    Location.node,
    FSUtil.node,
    FileAccess.node,
    toolsNode,
    Tool.node,
    PluginHooks.node,
    SessionInstructions.node,
    Skill.node,
    Global.node,
    Image.node,
  ]),
  [
    Database.node.replace(Database.configuredClient(recorded.layer)),
    Project.node.replace(globalProjectNode),
    SessionExecution.node.replace(SessionExecution.noopLayer),
    Location.node.replace(tempLocationLayer),
    Permission.node.replace(permission),
    Config.node.replace(config),
    Formatter.node.replace(Layer.mock(Formatter.Service, { file: () => Effect.succeed(false) })),
    Image.node.replace(imageLayer),
  ],
)

const it = testEffect(testLayer)

let calls = 0
const call = (sessionID: Session.ID, name: string, input: Record<string, unknown>) =>
  Effect.gen(function* () {
    const result = yield* executeTool(yield* Tool.Service, {
      sessionID,
      agent: Agent.ID.make("build"),
      messageID: SessionMessage.ID.make("msg_edit_instructions"),
      call: { type: "tool-call", id: `call-${++calls}`, name, input },
    })
    return result.status
  })

/** A chat in a folder whose `a/`, `b/` and `c/` each have an AGENTS.md and a file, and what the chat was given so far. */
const chat = Effect.gen(function* () {
  const dir = (yield* Location.Service).directory
  yield* Effect.promise(async () => {
    await fs.writeFile(path.join(dir, "AGENTS.md"), "root rules")
    for (const name of ["a", "b", "c"]) {
      await fs.mkdir(path.join(dir, name, "src"), { recursive: true })
      await fs.writeFile(path.join(dir, name, "AGENTS.md"), `${name} rules`)
      await fs.writeFile(path.join(dir, name, "src/file.txt"), "before\n")
    }
  })
  const sessionID = (yield* (yield* Session.Service).create({ location: Location.Ref.make({ directory: dir }) })).id
  const given = (yield* SessionStore.Service)
    .context(sessionID)
    .pipe(Effect.map((messages) => messages.flatMap((message) => (message.type === "synthetic" ? [message.text] : []))))
  return {
    dir,
    sessionID,
    given,
    rules: (name: string) => `Instructions from: ${path.join(dir, name, "AGENTS.md")}\n${name} rules`,
  }
})

describe("EditInstructionsPlugin", () => {
  it.live("the first edit, write or patch in a folder brings its AGENTS.md, once, also after a read", () =>
    Effect.gen(function* () {
      const { sessionID, given, rules } = yield* chat
      expect(yield* call(sessionID, "edit", { path: "a/src/file.txt", oldString: "before", newString: "after" })).toBe(
        "completed",
      )
      expect(yield* given).toEqual([rules("a")])
      expect(yield* call(sessionID, "write", { path: "b/src/new/file.txt", content: "x\n" })).toBe("completed")
      expect(yield* given).toEqual([rules("a"), rules("b")])
      const patchText =
        "*** Begin Patch\n*** Update File: c/src/file.txt\n@@\n-before\n+after\n*** Delete File: a/src/file.txt\n*** End Patch"
      expect(yield* call(sessionID, "patch", { patchText })).toBe("completed")
      expect(yield* given).toEqual([rules("a"), rules("b"), rules("c")])
      yield* call(sessionID, "read", { path: "c/src/file.txt" })
      yield* call(sessionID, "write", { path: "c/src/file.txt", content: "y\n" })
      expect(yield* given).toHaveLength(3)
    }),
  )

  it.live("the same text in another folder, as in a second worktree, is told in one line, and once", () =>
    Effect.gen(function* () {
      const { dir, sessionID, given, rules } = yield* chat
      yield* Effect.promise(() => fs.writeFile(path.join(dir, "b", "AGENTS.md"), "a rules"))
      yield* call(sessionID, "write", { path: "a/src/file.txt", content: "x\n" })
      yield* call(sessionID, "write", { path: "b/src/file.txt", content: "x\n" })
      yield* call(sessionID, "write", { path: "b/src/file.txt", content: "y\n" })
      const same = `Instructions from: ${path.join(dir, "b", "AGENTS.md")}\nThe same text as ${path.join(dir, "a", "AGENTS.md")}.`
      expect(yield* given).toEqual([rules("a"), same])
      // A text that only begins like one already given is another text.
      yield* Effect.promise(() => fs.writeFile(path.join(dir, "c", "AGENTS.md"), "a"))
      yield* call(sessionID, "write", { path: "c/src/file.txt", content: "x\n" })
      expect((yield* given).at(-1)).toBe(`Instructions from: ${path.join(dir, "c", "AGENTS.md")}\na`)
    }),
  )

  it.live("after a compaction that dropped them, the next edit brings them again, whole", () =>
    Effect.gen(function* () {
      const { sessionID, given, rules } = yield* chat
      const bus = yield* Bus.Service
      yield* call(sessionID, "write", { path: "a/src/file.txt", content: "x\n" })
      yield* bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual" })
      yield* bus.publish(SessionEvent.Compaction.Ended, { sessionID, reason: "manual", text: "summary" })
      expect(yield* given).toEqual([])
      yield* call(sessionID, "write", { path: "a/src/file.txt", content: "y\n" })
      yield* call(sessionID, "write", { path: "a/src/file.txt", content: "z\n" })
      expect(yield* given).toEqual([rules("a")])
    }),
  )

  // Every edit asks what the chat was given, in its longest chats too (workspace evidence 3p35m0g75q4q/14).
  it.live("an edit where the rules were given asks the database once, whatever the chat's history", () =>
    Effect.gen(function* () {
      const { sessionID, given, rules } = yield* chat
      const bus = yield* Bus.Service
      const during = (file: string) =>
        Effect.gen(function* () {
          const before = recorded.statements.length
          yield* call(sessionID, "write", { path: file, content: `${++calls}\n` })
          return recorded.statements.length - before
        })
      const elsewhere = yield* during("top.txt")
      const first = yield* during("a/src/file.txt")
      for (let n = 2; n < 10; n++) yield* during("a/src/file.txt")
      const tenth = yield* during("a/src/file.txt")
      yield* bus.publish(SessionEvent.Compaction.Started, { sessionID, reason: "manual" })
      yield* bus.publish(SessionEvent.Compaction.Ended, { sessionID, reason: "manual", text: "summary" })
      yield* during("a/src/file.txt")
      const compacted = yield* during("a/src/file.txt")
      expect({ elsewhere, tenth, compacted }).toEqual({ elsewhere: 0, tenth: 1, compacted: 1 })
      expect(first).toBeGreaterThan(1)
      expect(yield* given).toEqual([rules("a")])
    }),
  )

  it.live("after a revert that took them back, the next edit brings them again", () =>
    Effect.gen(function* () {
      const { sessionID, given, rules } = yield* chat
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      yield* call(sessionID, "write", { path: "a/src/file.txt", content: "x\n" })
      yield* call(sessionID, "write", { path: "b/src/file.txt", content: "x\n" })
      const second = (yield* store.context(sessionID)).at(-1)!
      yield* bus.publish(SessionEvent.RevertEvent.Committed, { sessionID, to: second.id })
      expect(yield* given).toEqual([rules("a")])
      yield* call(sessionID, "write", { path: "a/src/file.txt", content: "y\n" })
      yield* call(sessionID, "write", { path: "b/src/file.txt", content: "y\n" })
      expect(yield* given).toEqual([rules("a"), rules("b")])
    }),
  )

  it.live("an edit that fails, one in the chat's own folder and one of the rules themselves bring nothing", () =>
    Effect.gen(function* () {
      const { sessionID, given } = yield* chat
      expect(yield* call(sessionID, "edit", { path: "a/src/file.txt", oldString: "missing", newString: "x" })).toBe(
        "error",
      )
      expect(yield* call(sessionID, "write", { path: "top.txt", content: "x\n" })).toBe("completed")
      expect(yield* call(sessionID, "write", { path: "a/AGENTS.md", content: "new rules\n" })).toBe("completed")
      expect(yield* given).toEqual([])
    }),
  )

  it.live("a file outside the chat's folder brings nothing", () =>
    Effect.gen(function* () {
      const { dir, sessionID, given } = yield* chat
      const outside = yield* Effect.acquireRelease(
        Effect.promise(() => fs.mkdtemp(`${dir}-outside-`)),
        (folder) => Effect.promise(() => fs.rm(folder, { recursive: true, force: true })),
      )
      yield* Effect.promise(() => fs.writeFile(path.join(outside, "AGENTS.md"), "other rules"))
      expect(yield* call(sessionID, "write", { path: path.join(outside, "file.txt"), content: "x\n" })).toBe(
        "completed",
      )
      expect(yield* given).toEqual([])
    }),
  )
})
