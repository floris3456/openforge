import { describe, expect } from "bun:test"
import { ChatCompletions } from "@opencode/ai/apis"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Image } from "@opencode/core/image"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { Instructions } from "@opencode/core/instructions/index"
import { Location } from "@opencode/core/location"
import { McpInstructions } from "@opencode/core/mcp/instructions"
import { PacerTools } from "@opencode/core/pacer/tools"
import { PacerModels } from "@opencode/core/pacer/models"
import { Permission } from "@opencode/core/permission"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Project } from "@opencode/core/project"
import { ReferenceInstructions } from "@opencode/core/reference/instructions"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionContext } from "@opencode/core/session/context"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SkillInstructions } from "@opencode/core/skill/instructions"
import { Tool } from "@opencode/core/tool"
import { type Entry } from "@opencode/schema/config"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Layer, Schema, Stream } from "effect"
import { imagePassthrough } from "./lib/image"
import { testEffect } from "./lib/effect"
import { permissionLayer } from "./lib/permission"
import { toolIdentity } from "./lib/tool"
import { languageModel } from "../../ai/test/lib/model"

// A subagent (a chat with a parent, whatever agent it runs) is told in a project which headers its reply opens with to
// reach the agent that started it (workspace spec `docs/specs/replies-to-parent.md`). No chat has a question tool; one
// whose recorded start still offers it is told at once to ask in its reply (workspace task wtv7d4xxn6t3).

const lead = Session.ID.make("ses_headers_lead")
const helper = Session.ID.make("ses_headers_helper")
const echoTool = makeLocationNode({
  name: "test/subagent-headers-tools",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const registry = yield* Tool.Service
      yield* registry.transform((editor) =>
        editor.add({
          name: "echo",
          options: { codemode: false },
          description: "Echo text",
          input: Schema.Struct({ text: Schema.String }),
          output: Schema.Struct({ text: Schema.String }),
          execute: ({ text }) => Effect.succeed({ output: { text }, content: text }),
        }),
      )
    }),
  ),
  deps: [Tool.node],
})

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      Project.node,
      SessionProjector.node,
      SessionStore.node,
      Agent.node,
      SessionContext.node,
      PluginHooks.node,
      Tool.node,
      echoTool,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      Config.node.replace(
        Layer.effect(
          Config.Service,
          Effect.map(Config.Service, (config) => ({ ...config, entries: () => Effect.sync(() => configured.entries) })),
        ).pipe(Layer.provide(Config.testLayer())),
      ),
      Image.node.replace(imagePassthrough),
      Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
      PacerModels.node.replace(Layer.mock(PacerModels.Service, { get: () => Effect.undefined })),
      SessionRunnerModel.node.replace(
        Layer.mock(SessionRunnerModel.Service)({
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: () =>
            Effect.succeed(
              SessionRunnerModel.resolved(
                languageModel({
                  id: "test",
                  provider: "test",
                  api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
                }),
                {
                  capabilities: { tools: true, input: ["text"], output: ["text"] },
                  cost: [],
                  limit: { context: 100_000, output: 8_000 },
                },
              ),
            ),
        }),
      ),
      InstructionBuiltIns.node.replace(
        Layer.mock(InstructionBuiltIns.Service, { load: () => Effect.succeed(Instructions.empty) }),
      ),
      InstructionDiscovery.node.replace(
        Layer.mock(InstructionDiscovery.Service, {
          project: false,
          global: false,
          claude: false,
          load: () => Effect.succeed(Instructions.empty),
        }),
      ),
      SkillInstructions.node.replace(
        Layer.mock(SkillInstructions.Service, { load: () => Effect.succeed(Instructions.empty) }),
      ),
      ReferenceInstructions.node.replace(
        Layer.mock(ReferenceInstructions.Service, { load: () => Effect.succeed(Instructions.empty) }),
      ),
      McpInstructions.node.replace(
        Layer.mock(McpInstructions.Service, { load: () => Effect.succeed(Instructions.empty) }),
      ),
      PluginSupervisor.node.replace(Layer.empty),
      PacerTools.node.replace(
        Layer.succeed(
          PacerTools.Service,
          PacerTools.Service.of({
            list: () => Effect.succeed(undefined),
            seen: () => {},
            cold: () => {},
            call: () => Effect.die(new Error("unused")),
            upload: () => Effect.void,
            reviewItem: () => Effect.die(new Error("unused")),
            download: () => Effect.die(new Error("unused")),
            known: () => Effect.succeed(new Map()),
            knownChanges: () => Stream.empty,
            holds: (_sessionID, name) => (name === "task" && inProject.value ? true : undefined),
            held: () => undefined,
          }),
        ),
      ),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
    ],
  ),
)

/** The config the chats read, at each step. */
const configured = { entries: [] as Entry[] }

/** Whether the chats' lists hold the board's task tool: they work in a project. */
const inProject = { value: false }

/** A lead on the build agent and its helper, on the build agent too. */
const chats = Effect.gen(function* () {
  const db = (yield* Database.Service).db
  const projects = yield* Project.Service
  const project = (yield* projects.resolve(AbsolutePath.make("/project"))).id
  for (const [id, parent] of [
    [lead, undefined],
    [helper, lead],
  ] as const)
    yield* db
      .insert(SessionTable)
      .values({
        id,
        parent_id: parent,
        project_id: project,
        slug: id,
        directory: "/project",
        title: id,
        version: "test",
        agent: Agent.ID.make("build"),
      })
      .run()
      .pipe(Effect.orDie)
  const agents = yield* Agent.Service
  yield* agents.transform((editor) =>
    editor.update(Agent.ID.make("build"), (agent) => {
      agent.mode = "primary"
    }),
  )
  return yield* SessionContext.Service
})

const names = (selection: SessionContext.Selection) => selection.tools.definitions.map((tool) => tool.name)

/** The instructions a chat starts with, as the model reads them. */
const instructions = (selection: SessionContext.Selection) =>
  Instructions.read(selection.instructions).pipe(
    Effect.map((observed) =>
      Instructions.join(
        Instructions.renderInitial(
          selection.instructions,
          Object.fromEntries(
            observed
              .filter(
                (entry): entry is { readonly key: Instructions.Key; readonly value: Schema.Json } =>
                  entry.value !== Instructions.unavailable && entry.value !== Instructions.removed,
              )
              .map((entry) => [entry.key, entry.value]),
          ),
        ),
      ),
    ),
  )

/** A call of the question tool, as a start recorded by an older release still offers it. */
const ask = (selection: SessionContext.Selection, sessionID: Session.ID) =>
  selection.tools
    .execute({
      sessionID,
      ...toolIdentity,
      call: {
        type: "tool-call",
        id: "call-question",
        name: "question",
        input: {
          questions: [{ question: "Oak or ash?", header: "Wood", options: [{ label: "Oak", description: "" }] }],
        },
      },
      definitions: new Map([
        ...selection.tools.definitions.map((tool) => [tool.name, tool] as const),
        ["question", { ...selection.tools.definitions[0]!, name: "question" }] as const,
      ]),
    })
    .pipe(Effect.map((result) => result.content.map((part) => (part.type === "text" ? part.text : "")).join("")))

describe("a subagent's headers", () => {
  it.effect("no chat is offered a question tool", () =>
    Effect.gen(function* () {
      const context = yield* chats
      for (const id of [lead, helper]) expect(names(yield* context.select(id))).not.toContain("question")
    }),
  )

  it.effect("a subagent in a project is told which headers reach its parent; outside one, nothing", () =>
    Effect.gen(function* () {
      const context = yield* chats
      expect(yield* instructions(yield* context.select(helper))).not.toContain("subagent")

      inProject.value = true
      const inside = yield* instructions(yield* context.select(helper))
      expect(inside).toContain("You are a subagent.")
      expect(inside).not.toContain("question tool")
      for (const kind of ["done", "blocked", "decision", "question"]) expect(inside).toContain(`\`[parent: ${kind}]\``)
      expect(yield* instructions(yield* context.select(lead))).not.toContain("subagent")
    }).pipe(Effect.ensuring(Effect.sync(() => (inProject.value = false)))),
  )

  it.effect("a call of the question tool, as an older start still offers it, is told at once to ask in the reply", () =>
    Effect.gen(function* () {
      const context = yield* chats
      const outside = yield* ask(yield* context.select(lead), lead)
      expect(outside).toContain("There is no question tool any more")
      expect(outside).toContain("ask in your reply, the options numbered")

      inProject.value = true
      expect(yield* ask(yield* context.select(helper), helper)).toContain("`[parent: question]`")
      expect(yield* ask(yield* context.select(lead), lead)).toContain("`[person: question]`")
    }).pipe(Effect.ensuring(Effect.sync(() => (inProject.value = false)))),
  )
})
