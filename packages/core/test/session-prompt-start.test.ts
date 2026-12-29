import { describe, expect } from "bun:test"
import { mkdir, mkdtemp, rm } from "node:fs/promises"
import { tmpdir } from "node:os"
import path from "node:path"
import { AIError, HttpContext, StreamEvent, type LLMRequest, Media, Message, SystemPart } from "@opencode/ai/effect"
import { classifyProviderFailure } from "@opencode/ai/openforge"
import { ChatCompletions } from "@opencode/ai/apis"
import { anthropicCompatible } from "@opencode/ai/providers/anthropic-compatible"
import { openaiCompatible } from "@opencode/ai/providers/openai-compatible"
import { compileRequest, TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigGlobal } from "@opencode/core/config/global"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { Instructions } from "@opencode/core/instructions/index"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Mcp } from "@opencode/core/mcp/index"
import { MemoryClient } from "@opencode/core/memory/client"
import { Model } from "@opencode/core/model"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerHttp } from "@opencode/core/pacer/http"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerTools } from "@opencode/core/pacer/tools"
import { PacerWarmth } from "@opencode/core/pacer/warmth"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { McpSkillPlugin } from "@opencode/core/plugin/mcp-skill"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { IdentityPlugin } from "@opencode/core/plugin/identity"
import PROMPT_ANTHROPIC from "../src/plugin/system-prompt/anthropic.txt"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { ReferenceInstructions } from "@opencode/core/reference/instructions"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionMessage } from "@opencode/core/session/message"
import { PersonHeaders } from "@opencode/core/session/person-headers"
import { SessionPromptStart } from "@opencode/core/session/prompt-start"
import { PromptStartTable, PromptSystemTable, PromptToolsTable } from "@opencode/core/session/prompt-start.sql"
import { SessionRunCoordinator } from "@opencode/core/session/run-coordinator"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerLLM } from "@opencode/core/session/runner/llm"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import {
  InstructionBlobTable,
  InstructionStateTable,
  SessionMessageTable,
  SessionTable,
} from "@opencode/core/session/sql"
import { Skill } from "@opencode/core/skill"
import { Snapshot } from "@opencode/core/snapshot"
import { Tool } from "@opencode/core/tool"
import { Document, Info, type Entry } from "@opencode/schema/config"
import { Provider } from "@opencode/schema/provider"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { Global } from "@opencode/util/global"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { createHash } from "crypto"
import { and, eq, sql } from "drizzle-orm"
import { Context, Effect, Layer, Schema, Stream, SubscriptionRef } from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { testEffect } from "./lib/effect"
import { promptLocationNode } from "./fixture/prompt-location"
import { serve } from "./mcp/fixture/http"
import { remote, until as eventually } from "./mcp/harness"
import { host } from "./plugin/host"
import { permissionLayer } from "./lib/permission"
import { languageModel } from "../../ai/test/lib/model"

// A warm chat's prompt never changes (the workspace's spec `docs/specs/frozen-prefix.md`): what each model request
// starts with, through the real runner, as things change between its steps.

const catalogRef = Effect.runSync(SubscriptionRef.make<PacerModels.Catalog | undefined>(undefined))
const endpointRef = Effect.runSync(SubscriptionRef.make<PacerEndpoint.Endpoint | undefined>(undefined))
const configs = Effect.runSync(Layer.build(Config.testLayer()).pipe(Effect.scoped))
const config = Context.get(configs, Config.Test)
const warmth = Context.get(Effect.runSync(Layer.build(PacerWarmth.layer).pipe(Effect.scoped)), PacerWarmth.Service)
/** CPP's catalog with or without `pacer.freeze_prompt` off. */
const catalogOf = (freezePrompt: boolean, compactTokens: ReadonlyArray<string> = ["auto"]): PacerModels.Catalog => ({
  at: 0,
  pacer: { compactTokens, webTools: false, freezePrompt },
  models: [],
})

class LLMRequests extends Context.Service<LLMRequests, LLMRequest[]>()("test/PromptStartRequests") {}
const testLLM = Layer.unwrap(
  Effect.sync(() => {
    const requests: LLMRequest[] = []
    return TestLLM.layer({
      fallback: [],
      transformRequest: (request) => {
        requests.push(request)
        return request
      },
    }).pipe(Layer.merge(Layer.succeed(LLMRequests, requests)))
  }),
)

/** The model's compaction point, as CLIProxyPacer's capabilities give it; a test moves it between steps. */
const point: { compact?: number } = {}
/** The route a model's chats take: Claude's and the Responses one CLIProxyPacer serves GPT and Gemini on. */
const modelOf = (id: string, provider: string) => {
  const config = { baseURL: "https://test.invalid/v1", apiKey: "test", provider }
  if (/^claude-\w+-\d/.test(id)) return anthropicCompatible(config).model(id)
  if (/^(gpt|gemini)-/.test(id)) return openaiCompatible(config).model(id, { api: "responses" })
  return languageModel({
    id,
    provider,
    api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
  })
}
// The chat's own model, as `switchModel` sets it.
const models = Layer.mock(SessionRunnerModel.Service)({
  select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
  resolve: (session) =>
    Effect.succeed(
      SessionRunnerModel.resolved(modelOf(session.model?.id ?? "fake-model", session.model?.providerID ?? "fake"), {
        capabilities: { tools: true, input: ["text", "image"], output: ["text"] },
        cost: [],
        limit: { context: 200_000, output: 32_000, ...point },
      }),
    ),
})
const none = { load: () => Effect.succeed(Instructions.empty) }
/** What the instruction sources give, which a test sets for itself and puts back. */
const sources: { discovery: Instructions.List; builtins: Instructions.List } = {
  discovery: Instructions.empty,
  builtins: Instructions.empty,
}
const endpoints = Layer.succeed(
  PacerEndpoint.Service,
  PacerEndpoint.Service.of({
    get: () => SubscriptionRef.get(endpointRef),
    changes: () => SubscriptionRef.changes(endpointRef),
  }),
)
const catalogs = Layer.succeed(
  PacerModels.Service,
  PacerModels.Service.of({
    get: () => SubscriptionRef.get(catalogRef),
    changes: () => SubscriptionRef.changes(catalogRef),
    refresh: () => Effect.void,
  }),
)
const client = Layer.fresh(MemoryClient.layer).pipe(
  Layer.provide(Layer.fresh(PacerHttp.layer).pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(endpoints))),
)
/** The global config, and whether every chat's list holds the board's `task` tool, which a test sets and puts back. */
const outside: { entries: Entry[]; project?: boolean } = { entries: [] }
const pacerTools = makeGlobalNode({
  service: PacerTools.Service,
  layer: Layer.effect(
    PacerTools.Service,
    Effect.map(PacerTools.Service, (real) =>
      PacerTools.Service.of({
        ...real,
        holds: (sessionID, name) => (name === "task" ? outside.project : undefined) ?? real.holds(sessionID, name),
      }),
    ),
  ).pipe(Layer.provide(PacerTools.layer)),
  deps: [PacerEndpoint.node, PacerHttp.node, PacerModels.node, Bus.node, KV.node],
})
const echo = {
  name: "echo",
  description: "Echo text",
  options: { codemode: false },
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.Struct({ text: Schema.String }),
  execute: ({ text }: { text: string }) => Effect.succeed({ output: { text }, content: text }),
} satisfies Parameters<Tool.Editor["add"]>[0]
const echoNode = makeLocationNode({
  name: "test/prompt-start-tools",
  layer: Layer.effectDiscard(Tool.Service.use((registry) => registry.transform((editor) => editor.add(echo)))),
  deps: [Tool.node],
})
const replacements: LayerNode.Replacements = [
  Database.node.replace(Database.layer().pipe(Layer.provide(Global.layerWith({})))),
  Snapshot.node.replace(Snapshot.noopLayer),
  LayerNodePlatform.aiClient.replace(testLLM),
  SessionRunnerModel.node.replace(models),
  InstructionBuiltIns.node.replace(
    Layer.mock(InstructionBuiltIns.Service, { load: () => Effect.sync(() => sources.builtins) }),
  ),
  InstructionDiscovery.node.replace(
    Layer.mock(InstructionDiscovery.Service, {
      project: true,
      global: true,
      claude: false,
      load: () => Effect.sync(() => sources.discovery),
    }),
  ),
  ReferenceInstructions.node.replace(Layer.mock(ReferenceInstructions.Service, none)),
  Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
  Config.node.replace(Layer.succeedContext(configs)),
  ConfigGlobal.node.replace(
    Layer.succeed(ConfigGlobal.Service, { ...config, entries: () => Effect.sync(() => outside.entries) }),
  ),
  PacerTools.node.replace(pacerTools),
  Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
  PluginSupervisor.node.replace(Layer.empty),
  Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
  PacerEndpoint.node.replace(endpoints),
  PacerModels.node.replace(catalogs),
  PacerWarmth.node.replace(Layer.succeed(PacerWarmth.Service, warmth)),
  MemoryClient.node.replace(client),
]
const execution = Layer.effect(
  SessionExecution.Service,
  Effect.gen(function* () {
    const runner = yield* SessionRunner.Service
    const drain = (sessionID: Session.ID, force: boolean): Effect.Effect<void, SessionRunner.RunError> =>
      runner.drain({ sessionID, at: { _tag: "Fresh", forced: force } }).pipe(Effect.asVoid)
    const coordinator = yield* SessionRunCoordinator.make<Session.ID, SessionRunner.RunError>({ drain })
    return SessionExecution.Service.of({
      active: coordinator.active,
      isActive: coordinator.isActive,
      resume: coordinator.run,
      wake: coordinator.wake,
      // The in-memory doorbell never hears the database ring, so a poke rings it.
      poke: coordinator.wake,
      interrupt: (sessionID) => coordinator.interrupt(sessionID),
      awaitIdle: coordinator.awaitIdle,
    })
  }),
).pipe(Layer.provide(AppNodeBuilder.build(SessionRunnerLLM.node, replacements)), Layer.orDie)
const layer = AppNodeBuilder.build(
  LayerNode.group([
    Database.node,
    KV.node,
    Bus.node,
    SessionProjector.node,
    SessionStore.node,
    Agent.node,
    Model.node,
    PluginHooks.node,
    Mcp.node,
    Skill.node,
    Tool.node,
    echoNode,
    Config.node,
    Snapshot.node,
    SessionRunnerLLM.node,
    Session.node,
  ]),
  [
    ...replacements,
    Bus.node.replace(Bus.configured({ persist: true })),
    LocationServiceMap.node.replace(promptLocationNode),
    Model.node.replace(
      Layer.mock(Model.Service, {
        get: () => Effect.undefined,
        all: () => Effect.succeed([]),
        available: () => Effect.succeed([]),
        default: () => Effect.undefined,
        small: () => Effect.undefined,
      }),
    ),
    SessionExecution.node.replace(execution),
  ],
).pipe(Layer.provideMerge(testLLM))
const it = testEffect(layer)

const BASE = [
  "You are the build agent.",
  "Work carefully.",
  ...Array.from({ length: 30 }, (_, index) => `Rule ${index + 1}: keep to the project's conventions.`),
].join("\n")
const cpp = Model.Ref.make({ providerID: Provider.ID.make("cliproxypacer"), id: Model.ID.make("claude-cpp") })

/** A chat in a project of its own, with what the model got and what changes between its steps. */
const setup = Effect.fnUntraced(function* (input: { readonly parent?: Session.ID; readonly model?: Model.Ref } = {}) {
  yield* SubscriptionRef.set(catalogRef, undefined)
  const { db } = yield* Database.Service
  const agents = yield* Agent.Service
  const tools = yield* Tool.Service
  const hooks = yield* PluginHooks.Service
  yield* config.setEntries([])
  yield* agents.transform((editor) => {
    editor.update(Agent.ID.make("build"), (agent) => {
      agent.mode = "primary"
      agent.system = BASE
    })
    editor.update(Agent.ID.make("plan"), (agent) => {
      agent.mode = "primary"
      agent.system = "You are the plan agent."
    })
    editor.update(Agent.ID.make("explore"), (agent) => {
      agent.mode = "subagent"
      agent.system = "You explore."
    })
  })
  const project = Project.ID.make(crypto.randomUUID().replaceAll("-", "").padEnd(40, "0"))
  yield* db
    .insert(ProjectTable)
    .values({ id: project, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  const insert = (id: Session.ID, parent?: Session.ID, agent?: string) =>
    db
      .insert(SessionTable)
      .values({
        id,
        ...(parent ? { parent_id: parent } : {}),
        ...(agent ? { agent: Agent.ID.make(agent) } : {}),
        ...(input.model ? { model: { id: input.model.id, providerID: input.model.providerID } } : {}),
        project_id: project,
        slug: id,
        directory: "/project",
        title: "test",
        version: "test",
      })
      .run()
      .pipe(Effect.orDie)
  const sessionID = Session.ID.make(`ses_start_${project.slice(0, 12)}${input.parent ? "_child" : ""}`)
  yield* insert(sessionID, input.parent, input.parent ? "explore" : undefined)
  const session = yield* Session.Service
  const llm = yield* TestLLM.Test
  const requests = yield* LLMRequests
  const started = requests.length
  return {
    sessionID,
    session,
    llm,
    /** The model requests of this test. */
    requests: () => requests.slice(started),
    prompt: (text: string) =>
      session.prompt({ sessionID, text, resume: false }).pipe(Effect.andThen(session.resume(sessionID))),
    compact: Effect.gen(function* () {
      yield* llm.push(TestLLM.text("## Objective\n- summary", "summary"))
      yield* session.compact({ sessionID })
      yield* session.resume(sessionID)
    }),
    prompted: (system: string) =>
      agents.transform((editor) =>
        editor.update(Agent.ID.make("build"), (agent) => {
          agent.system = system
        }),
      ),
    tools: (edit: (editor: Tool.Editor) => void) => tools.transform(edit),
    /** A context hook, as a plugin of the running release registers one. */
    hook: (edit: (event: PluginHooks.Domains["session"]["context"]) => void) =>
      hooks.register("session", "context", (event) => Effect.sync(() => edit(event))),
    /** The reminders the chat holds, in order. */
    reminders: () =>
      session
        .messages({ sessionID, order: "asc" })
        .pipe(
          Effect.map((messages) =>
            messages.flatMap((message) =>
              message.type === "synthetic" && message.metadata?.promptStart === true ? [message.text] : [],
            ),
          ),
        ),
    /** The reminders' metadata, in order: for the person's view, what a changed tool's description and fields were. */
    reminderMetadata: () =>
      session
        .messages({ sessionID, order: "asc" })
        .pipe(
          Effect.map((messages) =>
            messages.flatMap((message) =>
              message.type === "synthetic" && message.metadata?.promptStart === true ? [message.metadata] : [],
            ),
          ),
        ),
  }
})

/** What a request sends before the chat's messages: its system parts and tool definitions, as JSON. */
const startOf = (request: LLMRequest | undefined) => JSON.stringify({ system: request?.system, tools: request?.tools })
const systemOf = (request: LLMRequest | undefined) => request?.system[0]?.text
const names = (request: LLMRequest | undefined) => (request?.tools ?? []).map((tool) => tool.name)
const texts = (request: LLMRequest | undefined) =>
  (request?.messages ?? []).flatMap((message) =>
    message.role === "user" ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])) : [],
  )
const schemaOf = (request: LLMRequest | undefined, name: string) =>
  JSON.stringify(
    request?.tools.flatMap((tool) => (tool.type === "tool" && tool.name === name ? [tool.inputSchema] : []))[0],
  )
const header =
  "While this chat's prompt cache is warm, its system prompt and tool list stay as they were sent; these changes apply from now on, and come into them at its next cold point:"
const extra = (description = "An extra tool") =>
  ({
    name: "extra",
    description,
    options: { codemode: false },
    input: Schema.Struct({ value: Schema.String }),
    execute: () => Effect.succeed({ content: "extra" }),
  }) satisfies Parameters<Tool.Editor["add"]>[0]

describe("SessionPromptStart: a warm chat's start between two steps", () => {
  it.live("stays byte for byte when the agent's prompt changes, and one reminder gives the changed passage", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      yield* h.prompt("one")
      yield* h.prompted(BASE.replace("Work carefully.", "Work very carefully."))
      yield* h.prompt("two")
      yield* h.prompt("three")
      const [first, second, third] = h.requests()
      expect(systemOf(first)).toBe(BASE)
      expect(startOf(second)).toBe(startOf(first))
      expect(startOf(third)).toBe(startOf(first))
      const reminders = yield* h.reminders()
      expect(reminders).toHaveLength(1)
      expect(reminders[0]).toStartWith(`${header}\n\nThe agent's prompt changed; the new passages apply from now on.`)
      expect(reminders[0]).toContain("-Work carefully.\n+Work very carefully.")
      // After the history, in the step that follows the change and in every one after it.
      // A synthetic message, it reaches the model inside `<system-reminder>` (spec checkpoint, section 1).
      const sent = `<system-reminder>\n${reminders[0]}\n</system-reminder>`
      expect(texts(second)).toEqual(["one", "two", sent])
      expect(texts(third)).toEqual(["one", "two", sent, "three"])
    }),
  )

  // Workspace spec compaction-threshold-per-client, section 3: the point says when to compact, nothing a step sends.
  it.live("stays byte for byte when the model's compaction point moves, with no reminder", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      yield* h.prompt("one")
      point.compact = 150_000
      yield* h.prompt("two")
      point.compact = 120_000
      yield* h.prompt("three")
      const [first, second, third] = h.requests()
      expect(startOf(second)).toBe(startOf(first))
      expect(startOf(third)).toBe(startOf(first))
      expect(second?.maxTokens).toEqual(first?.maxTokens)
      expect(third?.maxTokens).toEqual(first?.maxTokens)
      expect(texts(third)).toEqual(["one", "two", "three"])
      expect(yield* h.reminders()).toEqual([])
    }).pipe(Effect.ensuring(Effect.sync(() => delete point.compact))),
  )

  it.live("gives the whole new prompt when that is shorter than the changes", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      yield* h.prompt("one")
      yield* h.prompted("Be brief.")
      yield* h.prompt("two")
      expect(startOf(h.requests()[1])).toBe(startOf(h.requests()[0]))
      expect(yield* h.reminders()).toEqual([`${header}\n\nThe agent's prompt changed; from now on it is:\nBe brief.`])
    }),
  )

  it.live("stays when a tool comes, goes or changes its description; each reminder covers what changed since", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      yield* h.prompt("one")
      yield* h.tools((editor) => editor.add(extra()))
      yield* h.prompt("two")
      yield* h.tools((editor) => editor.update("echo", (tool) => (tool.description = "Echo text, loudly")))
      yield* h.prompt("three")
      yield* h.tools((editor) => editor.remove("echo"))
      yield* h.prompt("four")
      const requests = h.requests()
      expect(names(requests[0])).toEqual(["echo", "execute"])
      for (const request of requests.slice(1)) expect(startOf(request)).toBe(startOf(requests[0]))
      expect(yield* h.reminders()).toEqual([
        `${header}\n\nA new tool, extra, comes with this chat's next cold point (such as a compaction); until then it is in no list you have.`,
        `${header}\n\nThe tool echo changed; its calls follow this from now on:\nDescription: Echo text, loudly\nInput: ${schemaOf(requests[0], "echo")}`,
        `${header}\n\nThe tool echo is gone: its calls answer that it is unavailable.`,
      ])
      // The text gives only the new description and input; the person's view compares them with the earlier ones.
      expect(yield* h.reminderMetadata()).toEqual([
        { promptStart: true },
        {
          promptStart: true,
          tools: {
            echo: {
              description: "Echo text",
              fields: Object.keys(JSON.parse(schemaOf(requests[0], "echo")).properties),
            },
          },
        },
        { promptStart: true },
      ])
    }),
  )

  it.live("gives no reminder when a reload hands new definitions that read the same", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      yield* h.prompt("one")
      yield* h.tools((editor) => editor.update("echo", (tool) => (tool.description = "Echo text, loudly")))
      yield* h.tools((editor) => editor.update("echo", (tool) => (tool.description = "Echo text")))
      yield* h.prompt("two")
      yield* h.prompt("three")
      for (const request of h.requests().slice(1)) expect(startOf(request)).toBe(startOf(h.requests()[0]))
      expect(yield* h.reminders()).toEqual([])
    }),
  )

  it.live("gives two changes before one step in one reminder", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      yield* h.prompt("one")
      yield* h.prompted("Be brief.")
      yield* h.tools((editor) => editor.add(extra()))
      yield* h.prompt("two")
      expect(startOf(h.requests()[1])).toBe(startOf(h.requests()[0]))
      expect(yield* h.reminders()).toEqual([
        [
          header,
          "The agent's prompt changed; from now on it is:\nBe brief.",
          "A new tool, extra, comes with this chat's next cold point (such as a compaction); until then it is in no list you have.",
        ].join("\n\n"),
      ])
    }),
  )

  it.live("keeps a tool removed meanwhile, whose call answers that it is unavailable", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      yield* h.prompt("one")
      yield* h.tools((editor) => editor.remove("echo"))
      yield* h.llm.push(TestLLM.toolCall("call-1", "echo", { text: "hi" }), TestLLM.text("done", "text-done"))
      yield* h.prompt("two")
      const requests = h.requests()
      expect(names(requests[1])).toContain("echo")
      expect(startOf(requests[2])).toBe(startOf(requests[0]))
      expect(JSON.stringify(requests[2]?.messages)).toContain('No tool named \\"echo\\" is currently available')
    }),
  )

  it.live("keeps a tool denied meanwhile, and denies its calls", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      yield* h.prompt("one")
      yield* h.session.setPermissions({
        sessionID: h.sessionID,
        permissions: [{ action: "echo", resource: "*", effect: "deny" }],
      })
      yield* h.llm.push(TestLLM.toolCall("call-1", "echo", { text: "hi" }), TestLLM.text("done", "text-done"))
      yield* h.prompt("two")
      const requests = h.requests()
      expect(startOf(requests[1])).toBe(startOf(requests[0]))
      expect(startOf(requests[2])).toBe(startOf(requests[0]))
      expect(JSON.stringify(requests[2]?.messages)).toContain("Permission denied: echo")
    }),
  )
})

describe("SessionPromptStart: the changes at the chat's next cold point", () => {
  it.live("after a compaction, with no reminder repeating them", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      yield* h.prompt("one")
      yield* h.prompted("Be brief.")
      yield* h.tools((editor) => editor.add(extra()))
      yield* h.llm.push(TestLLM.text("Two.", "two"))
      yield* h.prompt("two")
      yield* h.compact
      yield* h.prompt("three")
      yield* h.prompt("four")
      const requests = h.requests()
      const [three, four] = requests.slice(-2)
      expect(systemOf(three)).toBe("Be brief.")
      expect(names(three)).toEqual(["echo", "extra", "execute"])
      expect(startOf(four)).toBe(startOf(three))
      expect(yield* h.reminders()).toHaveLength(1)
      expect(texts(four).filter((text) => text.startsWith(header))).toEqual([])
    }),
  )

  it.live("after CLIProxyPacer reports the chat cold, and not while it reports it warm", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: cpp })
      yield* h.prompt("one")
      yield* h.prompted("Be brief.")
      // A view read after the step that says the cache is warm for another five minutes.
      yield* warmth.set({ sessionID: h.sessionID, warm: true, warmUntil: Date.now() + 300_000, asOf: Date.now() + 1 })
      yield* h.prompt("two")
      expect(startOf(h.requests()[1])).toBe(startOf(h.requests()[0]))
      yield* h.prompted("Be very brief.")
      yield* warmth.set({ sessionID: h.sessionID, warm: false, asOf: Date.now() + 1 })
      yield* h.prompt("three")
      expect(systemOf(h.requests()[2])).toBe("Be very brief.")
      // The cold step holds the change: only the warm one before it was told.
      expect(yield* h.reminders()).toHaveLength(1)
    }),
  )

  it.effect("after the provider's cache time without CLIProxyPacer", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      yield* h.prompt("one")
      yield* h.prompted("Be brief.")
      yield* TestClock.adjust("4 minutes")
      yield* h.prompt("two")
      expect(systemOf(h.requests()[1])).toBe(BASE)
      yield* h.prompted("Be very brief.")
      yield* TestClock.adjust("5 minutes")
      yield* h.prompt("three")
      expect(systemOf(h.requests()[2])).toBe("Be very brief.")
    }),
  )

  it.live("after a model switch", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      yield* h.prompt("one")
      yield* h.prompted("Be brief.")
      yield* h.prompt("two")
      expect(systemOf(h.requests()[1])).toBe(BASE)
      yield* h.session.switchModel({
        sessionID: h.sessionID,
        model: Model.Ref.make({ providerID: Provider.ID.make("fake"), id: Model.ID.make("other-model") }),
      })
      yield* h.prompt("three")
      expect(systemOf(h.requests()[2])).toBe("Be brief.")
      // The warm step was told; the switch's step holds the change and is told nothing.
      expect(yield* h.reminders()).toHaveLength(1)
    }),
  )

  it.live("after an agent switch", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      yield* h.prompt("one")
      yield* h.tools((editor) => editor.add(extra()))
      yield* h.prompt("two")
      expect(names(h.requests()[1])).toEqual(["echo", "execute"])
      yield* h.session.switchAgent({ sessionID: h.sessionID, agent: Agent.ID.make("plan") })
      yield* h.prompt("three")
      expect(systemOf(h.requests()[2])).toBe("You are the plan agent.")
      expect(names(h.requests()[2])).toEqual(["echo", "extra", "execute"])
      expect(yield* h.reminders()).toHaveLength(1)
    }),
  )

  it.live("in a new chat, which gets no reminder", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      yield* h.prompt("one")
      const k = yield* setup()
      yield* k.prompted("Be brief.")
      yield* k.tools((editor) => editor.add(extra()))
      yield* k.prompt("one")
      expect(systemOf(k.requests()[0])).toBe("Be brief.")
      expect(names(k.requests()[0])).toEqual(["echo", "extra", "execute"])
      expect(yield* k.reminders()).toEqual([])
      // The chat that ran before the change is told of it at its next step.
      yield* h.prompt("two")
      expect(yield* h.reminders()).toHaveLength(1)
    }),
  )

  it.live("a subagent's chat keeps a start of its own", () =>
    Effect.gen(function* () {
      const lead = yield* setup()
      yield* lead.prompt("one")
      const child = yield* setup({ parent: lead.sessionID })
      yield* child.prompt("look")
      yield* lead.tools((editor) => editor.add(extra()))
      yield* child.prompt("look again")
      yield* lead.prompt("two")
      const childRequests = child.requests().filter((request) => systemOf(request) === "You explore.")
      expect(childRequests).toHaveLength(2)
      expect(startOf(childRequests[1])).toBe(startOf(childRequests[0]))
      expect(names(childRequests[0])).not.toContain("extra")
      expect(yield* child.reminders()).toHaveLength(1)
      expect(yield* lead.reminders()).toHaveLength(1)
    }),
  )
})

describe("SessionPromptStart's switch", () => {
  it.live("off by config: each step takes what is current, with no reminder; turned on, it keeps that start", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      const off = new Document({ type: "document", info: new Info({ freeze_prompt: false }) })
      yield* config.setEntries([off])
      yield* h.prompt("one")
      yield* h.prompted("Be brief.")
      yield* h.prompt("two")
      expect(systemOf(h.requests()[1])).toBe("Be brief.")
      yield* config.setEntries([])
      yield* h.prompted("Be very brief.")
      yield* h.prompt("three")
      yield* h.prompted("Be terse.")
      yield* h.prompt("four")
      const requests = h.requests()
      expect(systemOf(requests[2])).toBe("Be very brief.")
      expect(startOf(requests[3])).toBe(startOf(requests[2]))
      expect(yield* h.reminders()).toHaveLength(1)
    }),
  )

  it.live("off by CLIProxyPacer's capabilities for a chat on it, whatever openforge's config says", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: cpp })
      yield* SubscriptionRef.set(catalogRef, catalogOf(false))
      yield* h.prompt("one")
      yield* h.prompted("Be brief.")
      yield* h.prompt("two")
      expect(systemOf(h.requests()[1])).toBe("Be brief.")
      expect(yield* h.reminders()).toEqual([])
      yield* SubscriptionRef.set(catalogRef, catalogOf(true))
      yield* h.prompt("three")
      yield* h.prompted("Be terse.")
      yield* h.prompt("four")
      expect(startOf(h.requests()[3])).toBe(startOf(h.requests()[2]))
    }),
  )
})

describe("SessionPromptStart's record", () => {
  it.live("survives a restart: a new instance sends the stored start, decoded from the database", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      yield* h.prompt("one")
      const first = h.requests()[0]
      const instance = Effect.fnUntraced(function* () {
        const context = yield* Layer.build(
          SessionPromptStart.layer.pipe(
            Layer.provide(Layer.succeed(PacerWarmth.Service, warmth)),
            Layer.provide(catalogs),
          ),
        )
        return Context.get(context, SessionPromptStart.Service)
      })
      const restarted = yield* instance()
      const resolved = yield* restarted.resolve({
        kind: "primary",
        sessionID: h.sessionID,
        agent: Agent.ID.make("build"),
        model: { providerID: "fake", id: "fake-model" },
        system: [SystemPart.make("Something else.")],
        definitions: [],
      })
      expect(JSON.stringify(resolved.system)).toBe(JSON.stringify(first?.system))
      // The request keeps the freeform format, as before the restart; since upstream 2.4 the ai package drops it when
      // it lowers the request for a model that can't take one. The request lists each definition's fields in its
      // schema's order, the record in the registry's: the same fields, which the provider's request is built from.
      expect(JSON.parse(JSON.stringify(resolved.definitions))).toEqual(JSON.parse(JSON.stringify(first?.tools)))
    }),
  )
})

// 2026-11-16: only the agent's prompt and the definitions before the hooks were recorded, so whatever the running
// release's hooks and transforms put after them reached every warm chat at its next step (0.0.50's line in
// tool/plugin/opencode.ts missed every warm chat's cache). Each change here is one a release or a setting makes.
type ContextEvent = PluginHooks.Domains["session"]["context"]
const changes: ReadonlyArray<{
  readonly name: string
  readonly before: string
  readonly after: string
  readonly edit: (event: ContextEvent, value: string) => void
  /** What the reminder says of it. */
  readonly told: string
}> = [
  {
    name: "a part a context hook adds",
    before: "consider using `execute` to call `tools.opencode.session_move`",
    after: "consider using `execute` to call `tools.openforge.session_move`",
    edit: (event, value) => {
      event.system.push(SystemPart.make(value))
    },
    told: "of the system prompt changed",
  },
  {
    name: "the model's name in # Your Model",
    before: "Claude Opus 5",
    after: "Claude Opus 5.5",
    edit: (event, value) => {
      event.system.splice(1, 0, SystemPart.make(IdentityPlugin.identity({ name: value, ref: event.model })))
    },
    told: "Part 2 of the system prompt changed",
  },
  {
    name: "the prompt appended to the agent's for Claude (anthropic.txt)",
    before: PROMPT_ANTHROPIC,
    after: `${PROMPT_ANTHROPIC}\nOne more rule of the new release.`,
    edit: (event, value) => {
      const first = event.system[0]
      if (first) event.system[0] = { ...first, text: `${first.text}\n\n${value}` }
    },
    told: "The agent's prompt changed",
  },
  {
    name: "a tool a hook reshapes",
    before: "Echo text, in the shell bash",
    after: "Echo text, in the shell zsh",
    edit: (event, value) => {
      const tool = event.tools.echo
      if (tool) tool.description = value
    },
    told: "The tool echo changed",
  },
]
/** A text as it reads inside a request's JSON. */
const inJson = (text: string) => JSON.stringify(text).slice(1, -1)

describe("SessionPromptStart: the start as sent, after every transform and hook", () => {
  for (const change of changes)
    it.live(`stays byte for byte when ${change.name} changes, with one reminder; the next cold point holds it`, () =>
      Effect.gen(function* () {
        const h = yield* setup()
        const release = { value: change.before }
        yield* h.hook((event) => change.edit(event, release.value))
        yield* h.prompt("one")
        release.value = change.after
        yield* h.llm.push(TestLLM.text("Two.", "two"))
        yield* h.prompt("two")
        yield* h.prompt("three")
        const [one, two, three] = h.requests()
        expect(startOf(one)).toContain(inJson(change.before))
        expect(startOf(two)).toBe(startOf(one))
        expect(startOf(three)).toBe(startOf(one))
        const reminders = yield* h.reminders()
        expect(reminders).toHaveLength(1)
        expect(reminders[0]).toStartWith(header)
        expect(reminders[0]).toContain(change.told)
        yield* h.compact
        // The compaction sends the recorded start too, though its own hooks don't run this one.
        expect(startOf(h.requests()[3])).toBe(startOf(one))
        yield* h.prompt("four")
        yield* h.prompt("five")
        const [four, five] = h.requests().slice(-2)
        expect(startOf(four)).toContain(inJson(change.after))
        expect(startOf(four)).not.toBe(startOf(one))
        expect(startOf(five)).toBe(startOf(four))
        expect(yield* h.reminders()).toHaveLength(1)
      }),
    )

  it.live("gives a part a hook adds meanwhile, and one it no longer adds, in one reminder each", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      const release = { parts: ["Rule A of the release."] }
      yield* h.hook((event) => {
        for (const text of release.parts) event.system.push(SystemPart.make(text))
      })
      yield* h.prompt("one")
      release.parts = ["Rule A of the release.", "Rule B of the release."]
      yield* h.prompt("two")
      release.parts = ["Rule B of the release."]
      yield* h.prompt("three")
      for (const request of h.requests().slice(1)) expect(startOf(request)).toBe(startOf(h.requests()[0]))
      const reminders = yield* h.reminders()
      expect(reminders).toHaveLength(2)
      expect(reminders[0]).toMatch(
        /Part \d of the system prompt is new, and applies from now on:\nRule B of the release\./,
      )
      expect(reminders[1]).toMatch(/Part \d of the system prompt no longer applies\. It was:\nRule A of the release\./)
    }),
  )

  it.live("stays when an instruction file changes, which its own reminder tells, as before", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      const file = { text: "Use tabs." }
      sources.discovery = Instructions.make({
        key: Instructions.Key.make("project/agents.md"),
        codec: Schema.toCodecJson(Schema.String),
        read: Effect.sync(() => file.text),
        render: {
          initial: (text) => `Instructions from AGENTS.md:\n${text}`,
          changed: (_previous, text) => `Instructions from AGENTS.md are now:\n${text}`,
        },
      })
      yield* h.prompt("one")
      file.text = "Use spaces."
      yield* h.prompt("two")
      yield* h.prompt("three")
      const [one, two, three] = h.requests()
      expect(startOf(one)).toContain("Use tabs.")
      expect(startOf(two)).toBe(startOf(one))
      expect(startOf(three)).toBe(startOf(one))
      expect(JSON.stringify(two?.messages)).toContain("Instructions from AGENTS.md are now:\\nUse spaces.")
      expect(yield* h.reminders()).toEqual([])
    }).pipe(Effect.ensuring(Effect.sync(() => (sources.discovery = Instructions.empty)))),
  )

  it.effect("stays when the date changes, which its own reminder tells, as before", () =>
    Effect.gen(function* () {
      const builtins = Context.get(
        yield* Layer.build(
          AppNodeBuilder.build(InstructionBuiltIns.node, [
            Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
            Global.node.replace(Global.layerWith({})),
          ]),
        ),
        InstructionBuiltIns.Service,
      )
      sources.builtins = yield* builtins.load()
      // On CLIProxyPacer, whose view alone says a chat went cold: a day passes, and the chat is warm still.
      const h = yield* setup({ model: cpp })
      yield* h.prompt("one")
      yield* TestClock.adjust("1 day")
      yield* h.prompt("two")
      const [one, two] = h.requests()
      expect(startOf(one)).toContain("Today's date: Thu Jan 01 1970")
      expect(startOf(two)).toBe(startOf(one))
      expect(JSON.stringify(two?.messages)).toContain("Today's date is now: Fri Jan 02 1970")
      expect(yield* h.reminders()).toEqual([])
    }).pipe(Effect.ensuring(Effect.sync(() => (sources.builtins = Instructions.empty)))),
  )

  it.live("runs a tool's current implementation when its recorded definition differs", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      yield* h.prompt("one")
      yield* h.tools((editor) =>
        editor.update("echo", (tool) => {
          tool.description = "Echo text, loudly"
          tool.execute = ({ text }) => Effect.succeed({ output: { text }, content: `${text.toUpperCase()}!` })
        }),
      )
      yield* h.llm.push(TestLLM.toolCall("call-1", "echo", { text: "hi" }), TestLLM.text("done", "text-done"))
      yield* h.prompt("two")
      const requests = h.requests()
      expect(startOf(requests[1])).toBe(startOf(requests[0]))
      expect(startOf(requests[2])).toBe(startOf(requests[0]))
      expect(JSON.stringify(requests[2]?.messages)).toContain("HI!")
    }),
  )
})

describe("SessionPromptStart: a cold point records the start as it is then, after every hook", () => {
  const coldPoints: ReadonlyArray<{
    readonly name: string
    readonly model?: Model.Ref
    readonly cool: (h: Effect.Success<ReturnType<typeof setup>>) => Effect.Effect<void, unknown>
  }> = [
    { name: "a compaction", cool: (h) => h.compact },
    {
      name: "a model switch",
      cool: (h) =>
        h.session
          .switchModel({
            sessionID: h.sessionID,
            model: Model.Ref.make({ providerID: Provider.ID.make("fake"), id: Model.ID.make("other-model") }),
          })
          .pipe(Effect.asVoid),
    },
    {
      name: "an agent switch",
      cool: (h) => h.session.switchAgent({ sessionID: h.sessionID, agent: Agent.ID.make("plan") }).pipe(Effect.asVoid),
    },
    {
      name: "CLIProxyPacer reporting the chat cold",
      model: cpp,
      cool: (h) => warmth.set({ sessionID: h.sessionID, warm: false, asOf: Date.now() + 1 }),
    },
  ]
  for (const point of coldPoints)
    it.live(`after ${point.name}`, () =>
      Effect.gen(function* () {
        const h = yield* setup(point.model ? { model: point.model } : {})
        const release = { line: "Line of release one." }
        yield* h.hook((event) => {
          event.system.push(SystemPart.make(release.line))
        })
        yield* h.prompt("one")
        release.line = "Line of release two."
        // An answer to compact.
        yield* h.llm.push(TestLLM.text("Two.", "two"))
        yield* h.prompt("two")
        expect(startOf(h.requests()[1])).toBe(startOf(h.requests()[0]))
        yield* point.cool(h)
        yield* h.prompt("three")
        const three = h.requests().at(-1)
        expect(three?.system.map((part) => part.text)).toContain("Line of release two.")
        expect(three?.system.map((part) => part.text)).not.toContain("Line of release one.")
        // Told once, at the warm step; the cold one holds the change.
        expect(yield* h.reminders()).toHaveLength(1)
      }),
    )

  it.live("in a new chat, with no reminder", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      const release = { line: "Line of release one." }
      yield* h.hook((event) => {
        event.system.push(SystemPart.make(release.line))
      })
      yield* h.prompt("one")
      release.line = "Line of release two."
      const k = yield* setup()
      yield* k.prompt("one")
      expect(k.requests()[0]?.system.map((part) => part.text)).toContain("Line of release two.")
      expect(yield* k.reminders()).toEqual([])
    }),
  )

  for (const body of [
    {
      error: {
        code: "prompt_refused",
        message: "The provider refused this prompt.",
        type: "invalid_request_error",
      },
    },
    {
      error: {
        message: "Antigravity refused this request without using quota: RESOURCE_EXHAUSTED",
        type: "invalid_request_error",
      },
    },
  ])
    it.live(`after CLIProxyPacer answers that the provider refused the prompt (${body.error.message})`, () =>
      Effect.gen(function* () {
        const h = yield* setup({ model: cpp })
        const release = { line: "call `tools.opencode.session_move`" }
        yield* h.hook((event) => {
          event.system.push(SystemPart.make(release.line))
        })
        yield* h.prompt("one")
        release.line = "call `tools.openforge.session_move`"
        yield* h.llm.push(Stream.fail(refusal(body)))
        yield* h.prompt("two").pipe(Effect.ignore)
        yield* h.prompt("three")
        const [one, two, three] = h.requests()
        // The refused step still sent the recorded start; the next records the current one.
        expect(startOf(two)).toBe(startOf(one))
        expect(three?.system.map((part) => part.text)).toContain("call `tools.openforge.session_move`")
        expect(startOf(three)).not.toContain("tools.opencode.")
      }),
    )

  it.live("but not after another 400", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: cpp })
      const release = { line: "Line of release one." }
      yield* h.hook((event) => {
        event.system.push(SystemPart.make(release.line))
      })
      yield* h.prompt("one")
      release.line = "Line of release two."
      yield* h.llm.push(
        Stream.fail(refusal({ error: { message: "max_tokens is too large", type: "invalid_request_error" } })),
      )
      yield* h.prompt("two").pipe(Effect.ignore)
      yield* h.prompt("three")
      const [one, two, three] = h.requests()
      expect(startOf(two)).toBe(startOf(one))
      expect(startOf(three)).toBe(startOf(one))
    }),
  )
})

/** CPP's 400, as the route's executor turns it into a failure. */
function refusal(body: unknown) {
  const rawBody = JSON.stringify(body)
  return new AIError({
    reason: classifyProviderFailure({
      message: `HTTP 400: ${rawBody}`,
      status: 400,
      rawBody,
      http: new HttpContext({ url: "https://cpp.test/v1/chat/completions", status: 400, headers: {} }),
    }),
  })
}

describe("SessionPromptStart: a record from before the system parts", () => {
  // 0.0.50 recorded the agent's prompt and the definitions before the hooks, and sent
  // `[recorded system[0], ...current system[1..]]` through the current hooks with the recorded definitions. The release
  // that records the parts builds such a chat's first step the same way, so the upgrade misses nothing.
  it.live(
    "sends the start as 0.0.50 built it from the record, records it, and tells what differs in one reminder",
    () =>
      Effect.gen(function* () {
        const appended = "Rules a hook appends for Claude."
        const shape = (event: ContextEvent) => {
          const first = event.system[0]
          if (first) event.system[0] = { ...first, text: `${first.text}\n\n${appended}` }
          event.system.push(SystemPart.make("A line a hook adds."))
        }
        // Another chat's request gives the definitions as the registry has them now.
        const other = yield* setup()
        yield* other.prompt("one")
        const tools = (other.requests()[0]?.tools ?? []).map((tool) =>
          tool.type === "tool" && tool.name === "echo"
            ? { ...tool, description: "Echo text, as 0.0.50 recorded it" }
            : tool,
        )
        const h = yield* setup()
        yield* h.hook(shape)
        const old = "You are the build agent, as 0.0.50 recorded it."
        const { db } = yield* Database.Service
        yield* db
          .insert(PromptToolsTable)
          .values({ hash: `legacy-${h.sessionID}`, value: JSON.stringify(tools) })
          .run()
          .pipe(Effect.orDie)
        yield* db
          .insert(PromptStartTable)
          .values({
            session_id: h.sessionID,
            agent: "build",
            provider_id: "fake",
            model_id: "fake-model",
            system: old,
            tools: `legacy-${h.sessionID}`,
            told_system: old,
            told_tools: `legacy-${h.sessionID}`,
            compaction: null,
            time_created: Date.now(),
          })
          .run()
          .pipe(Effect.orDie)
        yield* h.prompt("one")
        yield* h.prompt("two")
        const [one, two] = h.requests()
        // 0.0.50's path: the recorded prompt first, through the hooks; the parts after it as they are.
        expect(one?.system.map((part) => part.text)).toEqual([
          `${old}\n\n${appended}`,
          ...(other
            .requests()[0]
            ?.system.slice(1)
            .map((part) => part.text) ?? []),
          "A line a hook adds.",
        ])
        expect(one?.tools.find((tool) => tool.type === "tool" && tool.name === "echo")).toMatchObject({
          description: "Echo text, as 0.0.50 recorded it",
        })
        // Recorded as sent: the next step sends the same.
        expect(startOf(two)).toBe(startOf(one))
        const row = yield* db
          .select()
          .from(PromptStartTable)
          .where(eq(PromptStartTable.session_id, h.sessionID))
          .get()
          .pipe(Effect.orDie)
        expect(row?.parts).not.toBeNull()
        const reminders = yield* h.reminders()
        expect(reminders).toHaveLength(1)
        expect(reminders[0]).toContain("The agent's prompt changed")
        expect(reminders[0]).toContain("You are the build agent.")
        expect(reminders[0]).toContain(
          "The tool echo changed; its calls follow this from now on:\nDescription: Echo text\n",
        )
        expect(texts(one).at(-1)).toBe(`<system-reminder>\n${reminders[0]}\n</system-reminder>`)
      }),
  )
})

// 2026-11-16 (`run/evidence/cold-points/live-refused/`): the instructions part (Code Mode's catalog, skills, AGENTS.md
// and the other instruction files, the date, the environment) is rendered from the chat's instruction baseline, which
// only a completed compaction moved. Every other cold point recorded the old instructions again, so a chat the provider
// refused for a text in them was refused at every step.
describe("SessionPromptStart: a cold point takes the instructions as they are then", () => {
  /** An AGENTS.md as instruction discovery gives it, its text as the test sets it. */
  const agentsFile = (file: { text: string }) =>
    Instructions.make({
      key: Instructions.Key.make("project/agents.md"),
      codec: Schema.toCodecJson(Schema.String),
      read: Effect.sync(() => file.text),
      render: {
        initial: (text) => `Instructions from AGENTS.md:\n${text}`,
        changed: (_previous, text) => `Instructions from AGENTS.md are now:\n${text}`,
      },
    })
  const promptRefused = () =>
    Stream.fail(
      refusal({
        error: { code: "prompt_refused", message: "The provider refused this prompt.", type: "invalid_request_error" },
      }),
    )
  /** The system parts of the chat's record, as stored. */
  const recorded = Effect.fnUntraced(function* (sessionID: Session.ID) {
    const { db } = yield* Database.Service
    const row = yield* db
      .select({ value: PromptSystemTable.value })
      .from(PromptStartTable)
      .innerJoin(PromptSystemTable, eq(PromptSystemTable.hash, PromptStartTable.parts))
      .where(eq(PromptStartTable.session_id, sessionID))
      .get()
      .pipe(Effect.orDie)
    return row?.value ?? ""
  })
  /** The instruction updates a request carries after the history ("The instructions changed"). */
  const notices = (request: LLMRequest | undefined) =>
    (request?.messages ?? []).flatMap((message) =>
      message.role === "system" ? message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])) : [],
    )
  const reset = Effect.ensuring(Effect.sync(() => (sources.discovery = Instructions.empty)))

  it.live("after the provider refused the prompt for the instructions: the next step sends AGENTS.md as it is", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: cpp })
      const file = { text: "Marker: refuse-me-e8b3e6fc097c" }
      sources.discovery = agentsFile(file)
      yield* h.prompt("one")
      file.text = "No marker."
      yield* h.llm.push(promptRefused())
      yield* h.prompt("two").pipe(Effect.ignore)
      yield* h.prompt("three")
      const [one, two, three] = h.requests()
      expect(startOf(one)).toContain("refuse-me-e8b3e6fc097c")
      // The refused step sent the recorded start; the step after it is a cold point.
      expect(startOf(two)).toBe(startOf(one))
      expect(startOf(three)).not.toContain("refuse-me-e8b3e6fc097c")
      expect(startOf(three)).toContain(inJson("Instructions from AGENTS.md:\nNo marker."))
      expect(yield* recorded(h.sessionID)).toContain(inJson("Instructions from AGENTS.md:\nNo marker."))
      expect(yield* recorded(h.sessionID)).not.toContain("refuse-me-e8b3e6fc097c")
    }).pipe(reset),
  )

  it.live("after the provider refused the prompt for the instructions: a compaction sends AGENTS.md as it is", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: cpp })
      const file = { text: "Marker: refuse-me-e8b3e6fc097c" }
      sources.discovery = agentsFile(file)
      yield* h.prompt("one")
      file.text = "No marker."
      yield* h.llm.push(promptRefused())
      yield* h.prompt("two").pipe(Effect.ignore)
      yield* h.compact
      yield* h.prompt("three")
      const [, , compaction, three] = h.requests()
      expect(startOf(compaction)).not.toContain("refuse-me-e8b3e6fc097c")
      expect(startOf(compaction)).toContain(inJson("Instructions from AGENTS.md:\nNo marker."))
      expect(startOf(three)).not.toContain("refuse-me-e8b3e6fc097c")
    }).pipe(reset),
  )

  const points: ReadonlyArray<{
    readonly name: string
    readonly model?: Model.Ref
    /** Whether the test moves the clock (`it.effect`) rather than running on the real one. */
    readonly clock?: boolean
    readonly cool: (h: Effect.Success<ReturnType<typeof setup>>) => Effect.Effect<void, unknown>
  }> = [
    {
      name: "the provider refused the prompt",
      model: cpp,
      cool: (h) => h.llm.push(promptRefused()).pipe(Effect.andThen(h.prompt("refused").pipe(Effect.ignore))),
    },
    {
      name: "a model switch",
      cool: (h) =>
        h.session
          .switchModel({
            sessionID: h.sessionID,
            model: Model.Ref.make({ providerID: Provider.ID.make("fake"), id: Model.ID.make("other-model") }),
          })
          .pipe(Effect.asVoid),
    },
    {
      name: "an agent switch",
      cool: (h) => h.session.switchAgent({ sessionID: h.sessionID, agent: Agent.ID.make("plan") }).pipe(Effect.asVoid),
    },
    {
      name: "the provider's cache time",
      clock: true,
      cool: () => TestClock.adjust("5 minutes"),
    },
    {
      name: "CLIProxyPacer reporting the chat cold",
      model: cpp,
      cool: (h) => warmth.set({ sessionID: h.sessionID, warm: false, asOf: Date.now() + 1 }),
    },
    { name: "a compaction", cool: (h) => h.compact },
  ]
  for (const point of points)
    (point.clock ? it.effect : it.live)(
      `after ${point.name}: the instructions as they are, recorded, sent unchanged after it; a later change is told`,
      () =>
        Effect.gen(function* () {
          const h = yield* setup(point.model ? { model: point.model } : {})
          const file = { text: "Marker: refuse-me-ed6fee50ca28" }
          sources.discovery = agentsFile(file)
          yield* h.prompt("one")
          file.text = "Told while warm."
          // An answer to compact.
          yield* h.llm.push(TestLLM.text("Two.", "two"))
          yield* h.prompt("two")
          const [one, two] = h.requests()
          expect(startOf(two)).toBe(startOf(one))
          expect(notices(two)).toContain("Instructions from AGENTS.md are now:\nTold while warm.")
          yield* point.cool(h)
          file.text = "Folded in at the cold point."
          yield* h.prompt("three")
          const three = h.requests().at(-1)
          expect(startOf(three)).not.toContain("refuse-me-ed6fee50ca28")
          expect(startOf(three)).toContain(inJson("Instructions from AGENTS.md:\nFolded in at the cold point."))
          // The system part holds every change, so no update goes with it: not the new one, nor one told before,
          // which would read as later than it.
          expect(notices(three)).toEqual([])
          const record = yield* recorded(h.sessionID)
          expect(record).toContain(inJson("Instructions from AGENTS.md:\nFolded in at the cold point."))
          yield* h.prompt("four")
          const four = h.requests().at(-1)
          expect(startOf(four)).toBe(startOf(three))
          // The history the cold step sent is the warm one's start too.
          expect(JSON.stringify(four?.messages.slice(0, three?.messages.length))).toBe(JSON.stringify(three?.messages))
          expect(notices(four)).toEqual(notices(three))
          expect(yield* h.reminders()).toEqual([])
          file.text = "Changed after it."
          yield* h.prompt("five")
          const five = h.requests().at(-1)
          expect(startOf(five)).toBe(startOf(three))
          expect(notices(five)).toEqual([...notices(three), "Instructions from AGENTS.md are now:\nChanged after it."])
          expect(yield* recorded(h.sessionID)).toBe(record)
          expect(yield* h.reminders()).toEqual([])
        }).pipe(reset),
    )
})

// openforge (task 2hgt965q1ket): a warm chat's pictures are never cut, so its cached prefix holds however many it has;
// they are cut only at its cold points, or while warm only once the request is over its provider's published limits.
// The workspace's spec `docs/specs/replies-to-person.md`: a top-level chat in a project is told which headers reach the
// person. A chat that already ran hears of them where its start is recorded anew, so no cache is read in twice for it.
describe("SessionPromptStart: the headers of a reply for the person", () => {
  // On unless a home's config says otherwise.
  const off = [new Document({ type: "document", info: new Info({ experimental: { replies_to_person: false } }) })]
  const inProject = <A, E, R>(test: Effect.Effect<A, E, R>) =>
    Effect.sync(() => {
      outside.project = true
    }).pipe(
      Effect.andThen(test),
      Effect.ensuring(
        Effect.sync(() => {
          outside.entries = []
          delete outside.project
        }),
      ),
    )
  const all = (request: LLMRequest | undefined) => JSON.stringify([request?.system, request?.messages])
  const told = (request: LLMRequest | undefined) => startOf(request).includes("[person: look]")

  it.live(
    "are in a new chat's start, and in none of a subagent's, a chat outside a project or with the switch off",
    () =>
      inProject(
        Effect.gen(function* () {
          outside.entries = off
          const without = yield* setup()
          yield* without.prompt("one")
          expect(all(without.requests()[0])).not.toContain("[person:")
          outside.entries = []
          const lead = yield* setup()
          yield* lead.prompt("one")
          expect(told(lead.requests()[0])).toBe(true)
          const child = yield* setup({ parent: lead.sessionID })
          yield* child.prompt("one")
          expect(all(child.requests()[0])).not.toContain("[person:")
          outside.project = false
          const elsewhere = yield* setup()
          yield* elsewhere.prompt("one")
          expect(all(elsewhere.requests()[0])).not.toContain("[person:")
        }),
      ),
  )

  for (const model of ["fake-model", "claude-opus-5-6"])
    it.live(`reach a running chat on ${model} with its next compaction, every byte before it unchanged`, () =>
      inProject(
        Effect.gen(function* () {
          const h = yield* setup({
            model: Model.Ref.make({ providerID: Provider.ID.make("fake"), id: Model.ID.make(model) }),
          })
          const ask = (text: string) =>
            h.llm.push(TestLLM.text(`Re: ${text}`, `re-${text}`)).pipe(Effect.andThen(h.prompt(text)))
          // As a release from before the switch was on by default left it.
          outside.entries = off
          yield* ask("one")
          outside.entries = []
          yield* ask("two")
          yield* ask("three")
          const [one, two, three] = h.requests()
          expect([startOf(two), startOf(three)]).toEqual([startOf(one), startOf(one)])
          expect(all(three)).not.toContain("[person:")
          expect(yield* h.reminders()).toEqual([])
          yield* h.compact
          yield* ask("four")
          yield* ask("five")
          const [four, five] = h.requests().slice(-2)
          expect(told(four)).toBe(true)
          expect(startOf(five)).toBe(startOf(four))
        }),
      ),
    )

  it.live("stay in a running chat as an older release worded them, until its next compaction", () =>
    inProject(
      Effect.gen(function* () {
        const h = yield* setup()
        const { db } = yield* Database.Service
        yield* h.prompt("one")
        // As a release from before the options were numbered told it and recorded its start.
        const added = " Number the options you offer: they answer with a number or in their own words."
        const older = PersonHeaders.text.replace(added, "")
        const hash = Instructions.hash(older)
        yield* db.insert(InstructionBlobTable).values({ hash, value: older }).run()
        const state = yield* db
          .select()
          .from(InstructionStateTable)
          .where(eq(InstructionStateTable.session_id, h.sessionID))
          .get()
        const values = { ...state!.initial_values, [PersonHeaders.key]: hash }
        yield* db
          .update(InstructionStateTable)
          .set({ initial_values: values, current_values: values })
          .where(eq(InstructionStateTable.session_id, h.sessionID))
          .run()
        const start = yield* db
          .select({ value: PromptSystemTable.value })
          .from(PromptStartTable)
          .innerJoin(PromptSystemTable, eq(PromptSystemTable.hash, PromptStartTable.parts))
          .where(eq(PromptStartTable.session_id, h.sessionID))
          .get()
        const value = start!.value.replace(added, "")
        const parts = createHash("sha256").update(value).digest("hex")
        yield* db.insert(PromptSystemTable).values({ hash: parts, value }).run()
        yield* db
          .update(PromptStartTable)
          .set({ parts, told_parts: parts })
          .where(eq(PromptStartTable.session_id, h.sessionID))
          .run()
        yield* h.prompt("two")
        yield* h.prompt("three")
        const [one, two, three] = h.requests()
        expect(startOf(one)).toContain(added)
        expect(startOf(two)).toBe(startOf(one).replace(added, ""))
        expect(startOf(three)).toBe(startOf(two))
        expect(JSON.stringify(three?.messages)).not.toContain("[person:")
        yield* h.compact
        yield* h.prompt("four")
        expect(startOf(h.requests().at(-1))).toContain(added)
      }),
    ),
  )

  it.live("are taken back in words when the switch goes off, the start unchanged", () =>
    inProject(
      Effect.gen(function* () {
        const h = yield* setup()
        yield* h.prompt("one")
        outside.entries = off
        yield* h.prompt("two")
        const [one, two] = h.requests()
        expect(startOf(two)).toBe(startOf(one))
        expect(JSON.stringify(two?.messages)).toContain(PersonHeaders.gone)
      }),
    ),
  )
})

describe("SessionPromptStart: a chat's pictures", () => {
  const MiB = 1024 * 1024
  /** Each user prompt `n` carries a picture of 9 MiB, as a hook puts it in the step's messages. */
  const pictures = (event: { messages: Array<Message> }) => {
    event.messages.forEach((message, index) => {
      if (message.role !== "user") return
      const text = message.content.find((part) => part.type === "text")
      if (text?.type !== "text" || !/^picture \d+$/.test(text.text)) return
      const picture = Message.user({
        type: "media",
        media: Media.base64("a".repeat(9 * MiB), "image/png"),
        filename: `${text.text}.png`,
      })
      event.messages[index] = Message.make({ ...message, content: [...message.content, ...picture.content] })
    })
  }
  const removed = (request: LLMRequest | undefined) =>
    JSON.stringify(request?.messages ?? []).split("This image was removed").length - 1
  const shown = (request: LLMRequest | undefined) =>
    (request?.messages ?? []).reduce(
      (count, message) => count + message.content.filter((part) => part.type === "media").length,
      0,
    )
  /** Whether `next` sends `previous`'s messages unchanged before its own: the cached prefix holds. */
  const extends_ = (previous: LLMRequest | undefined, next: LLMRequest | undefined) =>
    JSON.stringify(next?.messages.slice(0, previous?.messages.length ?? 0)) === JSON.stringify(previous?.messages)
  const astra = Model.Ref.make({ providerID: Provider.ID.make("openai"), id: Model.ID.make("gpt-6.3-astra") })

  it.effect("a warm chat over 25 MiB of pictures keeps every picture, and every request extends the one before", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: astra })
      yield* h.hook(pictures)
      for (const n of [1, 2, 3, 4, 5]) {
        yield* TestClock.adjust("1 minute")
        yield* h.prompt(`picture ${n}`)
      }
      const requests = h.requests()
      // 45 MiB of pictures by the fifth: upstream's cut began at 25 MiB.
      expect(requests.map(shown)).toEqual([1, 2, 3, 4, 5])
      expect(requests.map(removed)).toEqual([0, 0, 0, 0, 0])
      for (const [index, request] of requests.slice(1).entries()) expect(extends_(requests[index], request)).toBe(true)
    }),
  )

  it.effect("at a cold point the oldest go down to 15 MiB, and the cut then holds while warm", () =>
    Effect.gen(function* () {
      const h = yield* setup({
        model: Model.Ref.make({ providerID: Provider.ID.make("openai"), id: Model.ID.make("gpt-6.1") }),
      })
      yield* h.hook(pictures)
      for (const n of [1, 2, 3]) yield* h.prompt(`picture ${n}`)
      // The provider's cache time passes: a cold point, where a cut costs nothing.
      yield* TestClock.adjust("6 minutes")
      yield* h.prompt("picture 4")
      yield* TestClock.adjust("1 minute")
      yield* h.prompt("picture 5")
      yield* TestClock.adjust("1 minute")
      yield* h.prompt("picture 6")
      const [, , three, four, five, six] = h.requests()
      expect(removed(three)).toBe(0)
      // 36 MiB at the cold point, replayed as they came: past 25 MiB the oldest go down to 15 MiB, so two go.
      expect([removed(four), shown(four)]).toEqual([2, 2])
      expect([removed(five), shown(five)]).toEqual([2, 3])
      expect([removed(six), shown(six)]).toEqual([2, 4])
      expect(extends_(four, five)).toBe(true)
      expect(extends_(five, six)).toBe(true)
    }),
  )

  it.effect("a model without published limits is cut while warm once its pictures pass 25 MiB, as before", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      yield* h.hook(pictures)
      for (const n of [1, 2, 3]) yield* h.prompt(`picture ${n}`)
      expect(h.requests().map(removed)).toEqual([0, 0, 2])
    }),
  )
})

// The owner, 2026-12-22 (spec frozen-prefix): Claude from 5.1, GPT from 6.2 and Gemini tie a chat's reasoning to its
// start, so such a chat keeps it until it is compacted, and what changed reaches it at the end.
describe("SessionPromptStart: a chat on a tied model keeps its start until it is compacted", () => {
  const ref = (id: string, providerID = "fake") =>
    Model.Ref.make({ providerID: Provider.ID.make(providerID), id: Model.ID.make(id) })
  const opus = ref("claude-opus-5-6")
  const sonnet = ref("claude-sonnet-5-6")
  const sol = ref("gpt-6.2-sol")
  const neon = ref("gemini-4-neon-xhigh")
  const until =
    "This chat's system prompt and tool list stay as they were sent until it is compacted; these changes apply from now on:"
  type Harness = Effect.Success<ReturnType<typeof setup>>

  /** A request as its provider gets it, its newest cache markers aside: what comes before the messages, and those. */
  const wire = Effect.fnUntraced(function* (request: LLMRequest | undefined) {
    if (!request) throw new Error("no such request")
    const body = JSON.parse(
      JSON.stringify((yield* compileRequest(request)).body, (key, value) =>
        key === "cache_control" || key === "prompt_cache_breakpoint" ? undefined : value,
      ),
    )
    const { messages, input, system, instructions, tools } = body
    return {
      start: JSON.stringify({ system, instructions, tools }),
      tools: (tools ?? []).map((tool: any) => tool.name) as string[],
      sent: (messages ?? input) as any[],
    }
  })
  type Wire = Effect.Success<ReturnType<typeof wire>>
  /** Every request begins with the one before, byte for byte. */
  const appendOnly = (requests: ReadonlyArray<Wire>) => {
    for (const [index, next] of requests.slice(1).entries()) {
      const before = requests[index]!
      expect(next.start).toBe(before.start)
      expect(JSON.stringify(next.sent.slice(0, before.sent.length))).toBe(JSON.stringify(before.sent))
    }
  }
  const all = (h: Harness) => Effect.forEach(h.requests(), wire)
  /** The definitions and names a request's tool messages bring, in order. */
  const placed = (request: Wire) =>
    request.sent.flatMap((item) => {
      if (item.type === "additional_tools") return item.tools.map((tool: any) => `+${tool.name}: ${tool.description}`)
      if (item.role !== "system" || !Array.isArray(item.content)) return []
      return item.content.flatMap((block: any) =>
        block.type === "tool_addition"
          ? [`+${block.tool.definition.name}: ${block.tool.definition.description}`]
          : block.type === "tool_removal"
            ? [`-${block.tool.name}`]
            : [],
      )
    })
  const cold = TestClock.adjust("10 minutes")
  /** A prompt the model answers, by which its step's messages stay where they were sent. */
  const ask = (h: Harness, text: string) =>
    h.llm.push(TestLLM.text(`Re: ${text}`, `re-${text}`)).pipe(Effect.andThen(h.prompt(text)))
  const file = { text: "Use tabs." }
  const agentsFile = Instructions.make({
    key: Instructions.Key.make("project/agents.md"),
    codec: Schema.toCodecJson(Schema.String),
    read: Effect.sync(() => file.text),
    render: {
      initial: (text) => `Instructions from AGENTS.md:\n${text}`,
      changed: (_previous, text) => `Instructions from AGENTS.md are now:\n${text}`,
    },
  })
  const withFile = <A, E, R>(test: Effect.Effect<A, E, R>) =>
    Effect.sync(() => {
      file.text = "Use tabs."
      sources.discovery = agentsFile
    }).pipe(Effect.andThen(test), Effect.ensuring(Effect.sync(() => (sources.discovery = Instructions.empty))))

  for (const [model, sibling] of [
    [opus, sonnet],
    [sol, ref("gpt-6.3-astra")],
  ] as const)
    it.effect(`${model.id}: each request begins with the one before, over every kind of change, warm and cold`, () =>
      withFile(
        Effect.gen(function* () {
          const h = yield* setup({ model })
          const release = { line: "Line of release one." }
          yield* h.hook((event) => {
            event.system.push(SystemPart.make(release.line))
          })
          yield* ask(h, "one")
          yield* h.prompted(BASE.replace("Work carefully.", "Work very carefully."))
          yield* cold
          yield* ask(h, "two")
          file.text = "Use spaces."
          yield* cold
          yield* ask(h, "three")
          yield* h.tools((editor) => editor.add(extra()))
          yield* cold
          yield* h.llm.push(TestLLM.toolCall("call-1", "extra", { value: "x" }), TestLLM.text("Ran.", "ran"))
          yield* h.prompt("four")
          yield* h.tools((editor) => editor.update("extra", (tool) => (tool.description = "An extra tool, louder")))
          yield* ask(h, "five")
          yield* h.tools((editor) => editor.update("echo", (tool) => (tool.description = "Echo text, loudly")))
          yield* cold
          yield* ask(h, "six")
          yield* h.tools((editor) => editor.remove("extra"))
          yield* h.llm.push(TestLLM.toolCall("call-2", "extra", { value: "y" }), TestLLM.text("Gone.", "gone"))
          yield* h.prompt("seven")
          release.line = "Line of release two."
          yield* h.session.switchModel({ sessionID: h.sessionID, model: sibling })
          yield* ask(h, "eight")
          yield* cold
          yield* h.session.switchModel({ sessionID: h.sessionID, model })
          yield* ask(h, "nine")
          const requests = yield* all(h)
          expect(requests).toHaveLength(11)
          appendOnly(requests)
          const last = requests.at(-1)!
          expect(last.tools).toEqual(["echo", "execute"])
          expect(placed(last)).toEqual([
            "+extra: An extra tool",
            "+extra: An extra tool, louder",
            "+echo: Echo text, loudly",
            ...(model === opus ? ["-extra"] : []),
          ])
          const text = JSON.stringify(last.sent)
          expect(text).toContain("+Work very carefully.")
          expect(text).toContain("Instructions from AGENTS.md are now:\\nUse spaces.")
          expect(text).toContain("Line of release two.")
          expect(text).toContain("is currently available. Please use a tool from the available tool list")
          // One message a change: the file's own update, and a reminder for each of the others.
          const reminders = yield* h.reminders()
          expect(reminders).toHaveLength(6)
          for (const reminder of reminders) expect(reminder).toStartWith(until)
          expect(reminders[1]).toBe(`${until}\n\nA new tool, extra, can be called from now on.`)
          // A changed tool's definition is said once, by the tool message after its reminder.
          expect(reminders[2]).toBe(
            `${until}\n\nThe tool extra changed; its calls follow its new definition from now on. Its description is new.`,
          )
          expect(text.split("An extra tool, louder").length - 1).toBe(1)
          expect(text.split("Echo text, loudly").length - 1).toBe(1)
          expect(text).not.toContain("cold point")
        }),
      ),
    )

  // The owner's rule: a chat's start changes only when it is compacted. A server connects, drops out and changes its
  // skills whenever it likes, so each running chat would lose its cache at every reconnect.
  for (const model of [opus, sol])
    it.live(
      `${model.id}: an MCP server that connects late, drops out and returns with other skills changes no start`,
      () =>
        Effect.gen(function* () {
          const mcp = yield* Mcp.Service
          const skills = yield* Skill.Service
          const server = yield* serve({ era: "legacy", skills: true })
          const down = { value: true }
          // Down, it knows no session and opens none.
          server.intercept((request) =>
            down.value && request.headers.get("mcp-session-id") === null
              ? new Response(null, { status: 501 })
              : undefined,
          )
          const status = mcp
            .servers()
            .pipe(Effect.map((servers) => servers.find((item) => item.name === "team")?.status.status))
          const listed = skills.list().pipe(Effect.map((list) => list.map((skill) => String(skill.id))))
          yield* McpSkillPlugin.Plugin.effect(host())
          yield* mcp.transform((editor) => editor.set("team", remote(server.url)))
          yield* eventually("the server to fail", status, (value) => value === "failed")

          const h = yield* setup({ model })
          yield* ask(h, "one")
          down.value = false
          yield* mcp.connect("team")
          yield* eventually("its skills", listed, (ids) => ids.includes("team:deploy"))
          yield* ask(h, "two")
          yield* ask(h, "three")
          down.value = true
          yield* server.restart()
          yield* mcp.callTool({ server: "team", name: "echo" }).pipe(Effect.flip)
          yield* eventually("the server to drop out", status, (value) => value === "failed")
          yield* ask(h, "four")
          down.value = false
          server.state.skills = [{ path: "release" }]
          yield* mcp.connect("team")
          yield* eventually("its other skills", listed, (ids) => ids.includes("team:release") && ids.length === 1)
          yield* ask(h, "five")

          const requests = yield* all(h)
          expect(requests).toHaveLength(5)
          appendOnly(requests)
          const told = requests.map((request) => JSON.stringify(request.sent))
          expect(requests[0]!.start).not.toContain("team")
          expect(told[0]).not.toContain("team")
          expect(told[1]).toContain("- team:deploy: ")
          // Said once: nothing more while it stays connected, and its skills stay listed while it is down.
          for (const text of told.slice(1)) expect(text.split("- team:deploy: ").length - 1).toBe(1)
          expect(told[3]).not.toContain("no longer available and must not be used")
          expect(told[4]).toContain("- team:release: release")
          expect(told[4]).toContain("no longer available and must not be used")

          // A chat that starts now has them in its start.
          const fresh = yield* setup({ model })
          yield* ask(fresh, "one")
          expect(startOf(fresh.requests()[0])).toContain("- team:release: release")
        }),
    )

  it.effect("runs a tool added mid-chat at that very step", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: opus })
      yield* ask(h, "one")
      yield* h.tools((editor) => editor.add(extra()))
      yield* h.llm.push(TestLLM.toolCall("call-1", "extra", { value: "x" }), TestLLM.text("Ran.", "ran"))
      yield* h.prompt("two")
      const requests = yield* all(h)
      appendOnly(requests)
      const result = requests[2]!.sent.flatMap((item) => (Array.isArray(item.content) ? item.content : []))
      expect(JSON.stringify(result.filter((block: any) => block.type === "tool_result"))).toContain("extra")
      expect(placed(requests[1]!)).toEqual(["+extra: An extra tool"])
    }),
  )

  it.effect("takes the changes into its start at a compaction, with no tool message left", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: opus })
      yield* ask(h, "one")
      yield* h.prompted("Be brief.")
      yield* h.tools((editor) => editor.add(extra()))
      yield* h.llm.push(TestLLM.text("Two.", "two"))
      yield* cold
      yield* h.prompt("two")
      yield* h.compact
      yield* ask(h, "three")
      const requests = yield* all(h)
      // The summary's request sends the chat as its steps do.
      appendOnly(requests.slice(0, 3))
      const last = requests.at(-1)!
      expect(last.tools).toEqual(["echo", "extra", "execute"])
      expect(last.start).toContain("Be brief.")
      expect(placed(last)).toEqual([])
      expect(yield* h.reminders()).toHaveLength(1)
    }),
  )

  for (const point of [
    {
      name: "a switch of agent",
      model: opus,
      act: (h: Harness) => h.session.switchAgent({ sessionID: h.sessionID, agent: Agent.ID.make("plan") }),
      holds: "You are the plan agent.",
    },
    {
      name: "a switch to another maker's model",
      model: opus,
      act: (h: Harness) => h.session.switchModel({ sessionID: h.sessionID, model: sol }),
      holds: undefined,
    },
    {
      name: "a switch to a model that is not tied",
      model: sol,
      act: (h: Harness) => h.session.switchModel({ sessionID: h.sessionID, model: ref("gpt-6.1") }),
      holds: undefined,
    },
  ])
    it.effect(`records its start anew after ${point.name}, the tools in it`, () =>
      Effect.gen(function* () {
        const h = yield* setup({ model: point.model })
        yield* ask(h, "one")
        yield* h.tools((editor) => editor.add(extra()))
        yield* ask(h, "two")
        yield* point.act(h)
        yield* ask(h, "three")
        const last = (yield* all(h)).at(-1)!
        expect(last.tools).toEqual(["echo", "extra", "execute"])
        expect(placed(last)).toEqual([])
        if (point.holds) expect(last.start).toContain(point.holds)
        // Back on the first model, whose start went with the switch.
        yield* h.session.switchModel({ sessionID: h.sessionID, model: point.model })
        yield* ask(h, "four")
        const back = (yield* all(h)).at(-1)!
        expect(back.tools).toEqual(["echo", "extra", "execute"])
        expect(placed(back)).toEqual([])
      }),
    )

  it.effect("a chat told of a changed tool in full, as before this release, sends that message as it was", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: opus })
      const { db } = yield* Database.Service
      yield* ask(h, "one")
      yield* h.tools((editor) => editor.update("echo", (tool) => (tool.description = "Echo text, loudly")))
      yield* ask(h, "two")
      const schema = schemaOf(h.requests()[0], "echo")
      const old = `${until}\n\nThe tool echo changed; its calls follow this from now on:\nDescription: Echo text, loudly\nInput: ${schema}`
      // The release before this one stored the reminder so; the message after it is the same.
      yield* db
        .update(SessionMessageTable)
        .set({ data: sql`json_set(${SessionMessageTable.data}, '$.text', ${old})` })
        .where(
          and(
            eq(SessionMessageTable.session_id, h.sessionID),
            sql`json_extract(${SessionMessageTable.data}, '$.metadata.promptStart') = 1`,
          ),
        )
        .run()
        .pipe(Effect.orDie)
      expect(yield* h.reminders()).toEqual([old])
      yield* ask(h, "three")
      yield* cold
      yield* h.tools((editor) => editor.update("echo", (tool) => (tool.description = "Echo text, softly")))
      yield* ask(h, "four")
      yield* ask(h, "five")
      const requests = (yield* all(h)).slice(2)
      appendOnly(requests)
      for (const request of requests) {
        const texts = request.sent
          .flatMap((item) => (Array.isArray(item.content) ? item.content : []))
          .map((block: any) => block.text)
        expect(texts).toContain(`<system-reminder>\n${old}\n</system-reminder>`)
      }
      expect(placed(requests.at(-1)!)).toEqual(["+echo: Echo text, loudly", "+echo: Echo text, softly"])
      expect((yield* h.reminders())[1]).not.toContain("Input: {")
    }),
  )

  it.effect("gives any number of changes in one message, none when they cancel out", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: opus })
      yield* ask(h, "one")
      yield* h.tools((editor) => editor.add(extra()))
      yield* h.tools((editor) => editor.remove("extra"))
      yield* h.prompted("Be brief.")
      yield* h.prompted(BASE)
      yield* cold
      yield* ask(h, "two")
      expect(yield* h.reminders()).toEqual([])
      yield* h.tools((editor) => editor.add(extra()))
      yield* h.tools((editor) => editor.update("echo", (tool) => (tool.description = "Echo text, loudly")))
      yield* h.prompted("Be brief.")
      yield* ask(h, "three")
      yield* ask(h, "four")
      expect(yield* h.reminders()).toHaveLength(1)
      const requests = yield* all(h)
      appendOnly(requests)
      expect(placed(requests.at(-1)!)).toEqual(["+echo: Echo text, loudly", "+extra: An extra tool"])
    }),
  )

  it.effect("tells a change again after a revert past it, and keeps what came before", () =>
    withFile(
      Effect.gen(function* () {
        const h = yield* setup({ model: opus })
        yield* ask(h, "one")
        file.text = "Use spaces."
        yield* h.prompted("Be brief.")
        yield* ask(h, "two")
        const kept = yield* all(h)
        const prompt = SessionMessage.ID.create()
        file.text = "Use neither."
        yield* h.tools((editor) => editor.add(extra()))
        yield* h.llm.push(TestLLM.text("Three.", "three"))
        yield* h.session.prompt({ sessionID: h.sessionID, id: prompt, text: "three", resume: false })
        yield* h.session.resume(h.sessionID)
        yield* h.session.revert.stage({ sessionID: h.sessionID, messageID: prompt })
        yield* h.session.revert.commit(h.sessionID)
        yield* ask(h, "three again")
        const last = (yield* all(h)).at(-1)!
        appendOnly([...kept, last])
        expect(placed(last)).toEqual(["+extra: An extra tool"])
        const text = JSON.stringify(last.sent)
        expect(text.split("Use spaces.").length - 1).toBe(1)
        expect(text.split("Use neither.").length - 1).toBe(1)
        expect(text.split("from now on it is:\\nBe brief.").length - 1).toBe(1)
      }),
    ),
  )

  it.effect("gives a fork its parent's start, and tells it what changed since", () =>
    withFile(
      Effect.gen(function* () {
        const h = yield* setup({ model: opus })
        yield* ask(h, "one")
        file.text = "Use spaces."
        yield* h.tools((editor) => editor.add(extra()))
        yield* ask(h, "two")
        const fork = yield* h.session.fork({ sessionID: h.sessionID })
        yield* h.prompted("Be brief.")
        yield* cold
        yield* h.llm.push(TestLLM.text("Three.", "three"), TestLLM.text("Two again.", "two-again"))
        yield* h.session.prompt({ sessionID: fork.id, text: "three", resume: false })
        yield* h.session.resume(fork.id)
        const requests = yield* all(h)
        expect(requests).toHaveLength(3)
        appendOnly(requests)
        expect(placed(requests[2]!)).toEqual(["+extra: An extra tool"])
        expect(JSON.stringify(requests[2]!.sent)).toContain("Be brief.")
        // One from before the changes has none of them, and is told of them all.
        const first = (yield* h.session.messages({ sessionID: h.sessionID, order: "asc" })).filter(
          (message) => message.type === "user",
        )[1]!
        const early = yield* h.session.fork({ sessionID: h.sessionID, before: first.id })
        yield* h.session.prompt({ sessionID: early.id, text: "two, differently", resume: false })
        yield* h.session.resume(early.id)
        const last = (yield* all(h)).at(-1)!
        expect(last.start).toBe(requests[0]!.start)
        expect(placed(last)).toEqual(["+extra: An extra tool"])
      }),
    ),
  )

  it.effect("goes on when the provider refuses a tool message: once anew, with the tools in its start", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: opus })
      yield* ask(h, "one")
      yield* h.tools((editor) => editor.add(extra()))
      yield* h.llm.push(
        Stream.fail(refusal({ error: { type: "invalid_request_error", message: "messages.2: unexpected role" } })),
        TestLLM.text("Two.", "two"),
      )
      yield* h.prompt("two")
      yield* ask(h, "three")
      const requests = yield* all(h)
      expect(requests).toHaveLength(4)
      expect(placed(requests[1]!)).toEqual(["+extra: An extra tool"])
      expect(requests[2]!.tools).toEqual(["echo", "extra", "execute"])
      expect(placed(requests[2]!)).toEqual([])
      appendOnly(requests.slice(2))
    }),
  )

  it.effect("has a changed tool's definition in its start when the provider refuses the tool message", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: opus })
      yield* ask(h, "one")
      yield* h.tools((editor) => editor.update("echo", (tool) => (tool.description = "Echo text, loudly")))
      yield* h.llm.push(
        Stream.fail(refusal({ error: { type: "invalid_request_error", message: "messages.2: unexpected role" } })),
        TestLLM.text("Two.", "two"),
      )
      yield* h.prompt("two")
      yield* ask(h, "three")
      const requests = yield* all(h)
      expect(requests).toHaveLength(4)
      expect(placed(requests[1]!)).toEqual(["+echo: Echo text, loudly"])
      expect(requests[1]!.start).not.toContain("Echo text, loudly")
      for (const request of requests.slice(2)) {
        expect(placed(request)).toEqual([])
        expect(request.start).toContain("Echo text, loudly")
      }
      appendOnly(requests.slice(2))
    }),
  )

  it.effect("on Gemini a changed tool's definition is in words, as no tool message brings it", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: neon })
      yield* ask(h, "one")
      yield* h.tools((editor) => editor.update("echo", (tool) => (tool.description = "Echo text, loudly")))
      yield* ask(h, "two")
      const requests = yield* all(h)
      appendOnly(requests)
      expect(placed(requests[1]!)).toEqual([])
      expect(yield* h.reminders()).toEqual([
        `${until}\n\nThe tool echo changed; its calls follow this from now on:\nDescription: Echo text, loudly\nInput: ${schemaOf(h.requests()[0], "echo")}`,
      ])
    }),
  )

  it.effect("keeps a tool denied meanwhile, says nothing of it, and denies its calls", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: opus })
      yield* ask(h, "one")
      yield* h.session.setPermissions({
        sessionID: h.sessionID,
        permissions: [{ action: "echo", resource: "*", effect: "deny" }],
      })
      yield* h.llm.push(TestLLM.toolCall("call-1", "echo", { text: "hi" }), TestLLM.text("done", "text-done"))
      yield* h.prompt("two")
      const requests = yield* all(h)
      appendOnly(requests)
      expect(placed(requests.at(-1)!)).toEqual([])
      expect(yield* h.reminders()).toEqual([])
      expect(JSON.stringify(requests.at(-1)!.sent)).toContain("Permission denied: echo")
    }),
  )

  it.effect("on Gemini a new tool waits for the compaction, as its message says", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: neon })
      yield* ask(h, "one")
      yield* h.tools((editor) => editor.add(extra()))
      yield* h.llm.push(TestLLM.text("Two.", "two"))
      yield* cold
      yield* h.prompt("two")
      expect(yield* h.reminders()).toEqual([
        `${until}\n\nA new tool, extra, comes with this chat's next compaction; until then it is in no list you have.`,
      ])
      const before = yield* all(h)
      appendOnly(before)
      expect(before[1]!.tools).toEqual(["echo", "execute"])
      expect(placed(before[1]!)).toEqual([])
      yield* h.compact
      yield* ask(h, "three")
      expect((yield* all(h)).at(-1)!.tools).toEqual(["echo", "extra", "execute"])
    }),
  )

  it.live("on CLIProxyPacer only with a server that keeps its own parts too", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: ref("claude-opus-5-6", "cliproxypacer") })
      yield* SubscriptionRef.set(catalogRef, catalogOf(true))
      const cools = Effect.suspend(() =>
        warmth
          .set({ sessionID: h.sessionID, warm: false, asOf: Date.now() + 1 })
          .pipe(Effect.andThen(Effect.sleep("5 millis"))),
      )
      yield* ask(h, "one")
      yield* h.tools((editor) => editor.add(extra()))
      yield* ask(h, "two")
      expect(placed((yield* all(h))[1]!)).toEqual([])
      expect((yield* h.reminders())[0]).toStartWith(header)
      expect(h.requests()[1]?.http?.headers?.["X-Pacer-Compact"]).toBe("auto, cold, before-cold")
      // The server is upgraded: the tool it was only told of comes at the end.
      yield* SubscriptionRef.set(catalogRef, catalogOf(true, ["auto", "cold", "before-cold", "start"]))
      yield* cools
      yield* ask(h, "three")
      yield* cools
      yield* ask(h, "four")
      const requests = yield* all(h)
      appendOnly(requests)
      expect(placed(requests[3]!)).toEqual(["+extra: An extra tool"])
      expect(h.requests()[3]?.http?.headers?.["X-Pacer-Compact"]).toBe("auto, cold, before-cold, start")
      // openforge was started again and goes on before CLIProxyPacer's first answer.
      yield* SubscriptionRef.set(catalogRef, undefined)
      yield* cools
      yield* ask(h, "four and a half")
      appendOnly(yield* all(h))
      expect((yield* all(h)).at(-1)!.tools).toEqual(["echo", "execute"])
      // An older one again: the start is recorded with the tool in it.
      yield* SubscriptionRef.set(catalogRef, catalogOf(true))
      yield* ask(h, "five")
      const last = (yield* all(h)).at(-1)!
      expect(last.tools).toEqual(["echo", "extra", "execute"])
      expect(placed(last)).toEqual([])
      expect(h.requests().at(-1)?.http?.headers?.["X-Pacer-Compact"]).toBe("auto, cold, before-cold")
      // Once: the steps after it go on from that start, also with a tool changed since.
      yield* h.tools((editor) => editor.add(extra("An extra tool, reworded")))
      yield* ask(h, "six")
      yield* ask(h, "seven")
      const since = (yield* all(h)).slice(-3)
      appendOnly(since)
      expect(since.flatMap(placed)).toEqual([])
    }),
  )

  // Workspace spec `docs/specs/ping-patterns.md`: who sent a turn is told in a header (`SessionSender`). Its mark on a
  // stored message reaches no request's body, or it would cost a running chat its cache and its reasoning.
  it.live("who sent each turn changes a header only: the bytes are those of a chat where nobody says", () =>
    Effect.gen(function* () {
      const model = ref("claude-opus-5-6", "cliproxypacer")
      const marked = yield* setup({ model })
      const plain = yield* setup({ model })
      yield* SubscriptionRef.set(catalogRef, catalogOf(true, ["auto", "cold", "before-cold", "start"]))
      const key = modelOf("claude-opus-5-6", "cliproxypacer").api.metadataKey ?? "anthropic"
      const turn = (text: string, sender?: "person" | "script" | "agent") =>
        Effect.forEach([marked, plain], (h) =>
          h.llm
            .push(
              TestLLM.stop(
                StreamEvent.reasoningStart({ id: "r" }),
                StreamEvent.reasoningDelta({ id: "r", text: "Hm." }),
                StreamEvent.reasoningEnd({ id: "r", native: { [key]: { signature: `proof ${text}` } } }),
                StreamEvent.textStart({ id: "t" }),
                StreamEvent.textDelta({ id: "t", text: "Yes." }),
                StreamEvent.textEnd({ id: "t" }),
              ),
            )
            .pipe(
              Effect.andThen(
                h.session.prompt({
                  sessionID: h.sessionID,
                  text,
                  resume: false,
                  ...(h === marked && sender ? { sender } : {}),
                }),
              ),
              Effect.andThen(h.session.resume(h.sessionID)),
            ),
        )
      // A chat from before messages were marked goes on, by a person, a script, an agent and an older client.
      yield* turn("one")
      yield* turn("two", "person")
      yield* marked.tools((editor) => editor.add(extra()))
      yield* turn("three", "script")
      yield* turn("four", "agent")
      yield* turn("five")
      yield* turn("six", "person")
      const of = (h: Harness) =>
        marked.requests().filter((request) => request.http?.headers?.["x-opencode-session-id"] === h.sessionID)
      const sent = yield* Effect.forEach(of(marked), wire)
      expect(of(marked).map((request) => request.http?.headers?.["X-Pacer-Sender"])).toEqual([
        undefined,
        "person",
        "script",
        "agent",
        undefined,
        "person",
      ])
      // Nor does who sent each text (`X-Pacer-Senders`), which each step lists anew.
      const listed = (h: Harness) =>
        of(h).map((request) => request.http?.headers?.["X-Pacer-Senders"]?.replaceAll(/:[0-9a-f]{16}/g, ""))
      expect(listed(marked)[3]).toBe("v1, unknown, person, script, agent, agent")
      expect(listed(plain)[3]).toBe("v1, unknown, unknown, unknown, agent, unknown")
      appendOnly(sent)
      expect(sent).toEqual(yield* Effect.forEach(of(plain), wire))
      expect(placed(sent.at(-1)!)).toEqual(["+extra: An extra tool"])
      expect(JSON.stringify(sent.at(-1))).toContain("proof five")
    }),
  )

  it.live("a server that keeps no starts yet costs no chat its start, nor does its first one that does", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: ref("claude-opus-5-6", "cliproxypacer") })
      yield* SubscriptionRef.set(catalogRef, catalogOf(true))
      const key = modelOf("claude-opus-5-6", "cliproxypacer").api.metadataKey ?? "anthropic"
      yield* h.llm.push(
        TestLLM.stop(
          StreamEvent.reasoningStart({ id: "r" }),
          StreamEvent.reasoningDelta({ id: "r", text: "Hm." }),
          StreamEvent.reasoningEnd({ id: "r", native: { [key]: { signature: "proof" } } }),
          StreamEvent.textStart({ id: "t" }),
          StreamEvent.textDelta({ id: "t", text: "Yes." }),
          StreamEvent.textEnd({ id: "t" }),
        ),
      )
      yield* h.prompt("one")
      yield* h.session.switchModel({ sessionID: h.sessionID, model: ref("claude-fable-5-1", "cliproxypacer") })
      yield* ask(h, "two")
      // openforge is upgraded to a release with a reworded tool, and the chat goes on before the server's first answer.
      yield* SubscriptionRef.set(catalogRef, undefined)
      yield* h.tools((editor) => editor.add(extra()))
      yield* ask(h, "three")
      yield* SubscriptionRef.set(catalogRef, catalogOf(true))
      yield* ask(h, "four")
      appendOnly((yield* all(h)).slice(1))
      expect((yield* all(h)).flatMap(placed)).toEqual([])
      // The server keeps starts from now on: the messages stay as they were sent, the first model's reasoning left out.
      yield* SubscriptionRef.set(catalogRef, catalogOf(true, ["auto", "cold", "before-cold", "start"]))
      yield* ask(h, "five")
      const requests = (yield* all(h)).slice(1)
      appendOnly(requests)
      expect(placed(requests.at(-1)!)).toEqual(["+extra: An extra tool"])
      expect(JSON.stringify(requests)).not.toContain("proof")
    }),
  )

  it.effect("tells a cold point from a return whose start stays, where CLIProxyPacer's list is read again too", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: opus })
      const context = yield* Layer.build(
        SessionPromptStart.layer.pipe(
          Layer.provide(Layer.succeed(PacerWarmth.Service, warmth)),
          Layer.provide(catalogs),
        ),
      )
      const starts = Context.get(context, SessionPromptStart.Service)
      const point = (id: string, agent = "build") =>
        starts.point(
          SessionPromptStart.chat(h.sessionID, Agent.ID.make(agent), {
            ref: ref(id),
            model: modelOf(id, "fake"),
          }),
        )
      expect(yield* point("claude-opus-5-6")).toEqual({ cold: true, returned: false, shares: true })
      yield* ask(h, "one")
      expect(yield* point("claude-opus-5-6")).toEqual({ cold: false, returned: false, shares: true })
      yield* cold
      expect(yield* point("claude-opus-5-6")).toEqual({ cold: false, returned: true, shares: true })
      expect(yield* point("claude-opus-5-6", "plan")).toMatchObject({ cold: true, returned: false })
      expect(yield* point("gpt-6.2-sol")).toMatchObject({ cold: true, returned: false })
      expect(yield* point("fake-model")).toEqual({ cold: true, returned: false, shares: false })
    }),
  )

  it.effect("an upgrade keeps the start the release before it recorded, warm and cold", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: opus })
      const release = { parts: ["Line of release one.", "Another line."] }
      yield* h.hook((event) => {
        event.system.push(...release.parts.map((text) => SystemPart.make(text)))
      })
      yield* ask(h, "one")
      // As the release before wrote it.
      const { db } = yield* Database.Service
      yield* db
        .update(PromptStartTable)
        .set({ marks: null, shares: null })
        .where(eq(PromptStartTable.session_id, h.sessionID))
        .run()
        .pipe(Effect.orDie)
      // The new one words, orders and splits the parts differently, and changes a tool.
      release.parts = ["Another line.", "Line of release two,", "in two parts."]
      yield* h.tools((editor) => editor.update("echo", (tool) => (tool.description = "Echo text, loudly")))
      yield* ask(h, "two")
      yield* cold
      yield* ask(h, "three")
      const requests = yield* all(h)
      appendOnly(requests)
      expect(yield* h.reminders()).toHaveLength(1)
      expect(placed(requests[2]!)).toEqual(["+echo: Echo text, loudly"])
    }),
  )

  it.effect("compacts where its pictures would have to be cut, and cuts none at a cold return", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: opus })
      const picture = Message.user({ type: "media", media: Media.base64("a".repeat(9 * 1024 * 1024), "image/png") })
      yield* h.hook((event) => {
        event.messages.forEach((message, index) => {
          const text = message.role === "user" ? message.content.find((part) => part.type === "text") : undefined
          if (text?.type !== "text" || !/^picture \d+$/.test(text.text)) return
          event.messages[index] = Message.make({
            ...message,
            content: [...message.content, ...picture.content],
          } as Message)
        })
      })
      const shown = (request: LLMRequest | undefined) =>
        (request?.messages ?? []).flatMap((message) => message.content.filter((part) => part.type === "media")).length
      // 113 MB of the 120 a request may carry; at a cold return an untied chat would go down to 15 MiB.
      const fits = Array.from({ length: 12 }, (_, index) => index + 1)
      for (const n of fits) {
        yield* ask(h, `picture ${n}`)
        yield* cold
      }
      expect(h.requests().map(shown)).toEqual(fits)
      yield* h.llm.push(TestLLM.text("## Objective\n- summary", "summary"), TestLLM.text("Seen 13.", "seen-13"))
      yield* h.prompt("picture 13")
      const messages = yield* h.session.messages({ sessionID: h.sessionID, order: "asc" })
      expect(messages.some((message) => message.type === "compaction" && message.status === "completed")).toBe(true)
      expect(shown(h.requests().at(-1))).toBe(1)
    }),
  )

  // A chat that ran on the release before goes on with this one: its next request begins with the bytes of its last. The
  // store is one 0.0.166 wrote (`fixtures/running-chats/`), its migrations run here as at an update.
  // RUNNING_CHATS_WRITE=1 on a release's source writes the store and the requests its chats sent last.
  describe("a chat that ran on 0.0.166 goes on", () => {
    const folder = path.join(import.meta.dir, "fixtures/running-chats")
    const running = [
      { name: "claude", model: ref("claude-opus-5-6", "cliproxypacer") },
      { name: "gpt", model: ref("gpt-6.3-astra", "cliproxypacer") },
      { name: "gemini", model: ref("gemini-4-neon", "cliproxypacer") },
      { name: "claude-summary", model: ref("claude-opus-5-6", "cliproxypacer") },
    ]
    const dot =
      "data:image/png;base64,iVBORw0KGgoAAAANSUhEUgAAAAEAAAABCAYAAAAfFcSJAAAADUlEQVR42mP8z8BQDwAEhQGAhKmMIQAAAABJRU5ErkJggg=="
    /** What changed while the chats ran, which the release that goes on with them has too. */
    const changes = (h: Harness) =>
      h
        .prompted(BASE.replace("Work carefully.", "Work very carefully."))
        .pipe(Effect.andThen(h.tools((editor) => editor.add(extra()))))
    const last = (h: Harness, sessionID: Session.ID) =>
      wire(h.requests().findLast((request) => request.http?.headers?.["x-opencode-session-id"] === sessionID))

    if (process.env.RUNNING_CHATS_WRITE === "1")
      it.live("writes the store", () =>
        Effect.gen(function* () {
          yield* SubscriptionRef.set(catalogRef, catalogOf(true))
          const chats = yield* Effect.forEach(running, (chat) =>
            Effect.map(setup({ model: chat.model }), (h) => ({ ...chat, h })),
          )
          yield* SubscriptionRef.set(catalogRef, catalogOf(true))
          for (const { h, model } of chats) {
            yield* h.llm.push(TestLLM.toolCall("call-1", "echo", { text: "hi" }), TestLLM.text("Echoed.", "echoed"))
            yield* h.prompt("one")
            const key = modelOf(model.id, model.providerID).api.metadataKey ?? "anthropic"
            const left = model.id.startsWith("claude")
              ? { signature: "proof" }
              : { itemId: "rs_1", reasoningEncryptedContent: "sealed" }
            yield* h.llm.push(
              TestLLM.stop(
                StreamEvent.reasoningStart({ id: "r" }),
                StreamEvent.reasoningDelta({ id: "r", text: "Hm." }),
                StreamEvent.reasoningEnd({ id: "r", native: { [key]: left } }),
                StreamEvent.textStart({ id: "t" }),
                StreamEvent.textDelta({ id: "t", text: "Yes." }),
                StreamEvent.textEnd({ id: "t" }),
              ),
            )
            yield* h.prompt("two")
          }
          yield* changes(chats[0]!.h)
          for (const { h, name } of chats) {
            yield* h.llm.push(TestLLM.toolCall("call-2", "extra", { value: 1 }), TestLLM.text("It failed.", "failed"))
            yield* h.session.prompt({
              sessionID: h.sessionID,
              text: "three [Image 1]",
              files: [{ uri: dot, name: "dot.png" }],
              resume: false,
            })
            yield* h.session.resume(h.sessionID)
            if (name === "claude-summary") yield* h.compact
            yield* ask(h, "four")
          }
          const sent = yield* Effect.forEach(chats, ({ h, name }) =>
            Effect.map(last(h, h.sessionID), (request) => ({ name, sessionID: h.sessionID, ...request })),
          )
          yield* Effect.promise(() => mkdir(folder, { recursive: true }))
          const store = path.join(folder, "store.sqlite")
          yield* (yield* Database.Service).db.run(sql.raw(`VACUUM INTO '${store}'`))
          yield* Effect.promise(async () => {
            await Bun.write(`${store}.gz`, Bun.gzipSync(await Bun.file(store).bytes(), { level: 9 }))
            await rm(store)
            await Bun.write(path.join(folder, "sent.json"), `${JSON.stringify(sent, null, 2)}\n`)
          })
        }),
      )

    it.live("with the bytes it had sent", () =>
      Effect.gen(function* () {
        const temporary = yield* Effect.acquireRelease(
          Effect.promise(() => mkdtemp(path.join(tmpdir(), "running-chats-"))),
          (directory) => Effect.promise(() => rm(directory, { recursive: true, force: true })),
        )
        const store = path.join(temporary, "store.sqlite")
        const before: ReadonlyArray<Wire & { readonly name: string; readonly sessionID: string }> =
          yield* Effect.promise(async () => {
            await Bun.write(store, Bun.gunzipSync(await Bun.file(path.join(folder, "store.sqlite.gz")).bytes()))
            return Bun.file(path.join(folder, "sent.json")).json()
          })
        yield* Layer.build(Database.layer({ path: store }).pipe(Layer.provide(Global.layerWith({})))).pipe(
          Effect.scoped,
        )
        const { db } = yield* Database.Service
        yield* db.run(sql.raw("PRAGMA foreign_keys = OFF"))
        yield* db.run(sql.raw(`ATTACH '${store}' AS ran`))
        const tables = yield* db.all<{ name: string }>(
          sql.raw("SELECT name FROM ran.sqlite_master WHERE type = 'table' AND name NOT LIKE 'sqlite_%'"),
        )
        for (const { name } of tables) {
          const columns = yield* db.all<{ name: string }>(sql.raw(`SELECT name FROM pragma_table_info('${name}')`))
          const list = columns.map((column) => `"${column.name}"`).join(", ")
          yield* db.run(sql.raw(`INSERT OR REPLACE INTO main."${name}" (${list}) SELECT ${list} FROM ran."${name}"`))
        }
        yield* db.run(sql.raw("DETACH ran"))
        yield* db.run(sql.raw("PRAGMA foreign_keys = ON"))

        const h = yield* setup()
        yield* SubscriptionRef.set(catalogRef, catalogOf(true))
        yield* changes(h)
        expect(before.map((chat) => chat.name)).toEqual(running.map((chat) => chat.name))
        for (const chat of before) {
          const sessionID = Session.ID.make(chat.sessionID)
          yield* h.llm.push(TestLLM.text("Went on.", "went-on"))
          yield* h.session.prompt({ sessionID, text: "go on", resume: false })
          yield* h.session.resume(sessionID)
          const next = yield* last(h, sessionID)
          expect(next.sent.length).toBeGreaterThan(chat.sent.length)
          appendOnly([chat, next])
        }
      }),
    )
  })
})
