import { afterAll, describe, expect } from "bun:test"
import path from "path"
import { type LLMRequest } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { ConfigAgentSources } from "@opencode/core/config/agent-sources"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { InstructionDiscovery } from "@opencode/core/instruction-discovery"
import { InstructionBuiltIns } from "@opencode/core/instructions/builtins"
import { Instructions } from "@opencode/core/instructions/index"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { McpInstructions } from "@opencode/core/mcp/instructions"
import { Model } from "@opencode/core/model"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerTools } from "@opencode/core/pacer/tools"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { ReferenceInstructions } from "@opencode/core/reference/instructions"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunCoordinator } from "@opencode/core/session/run-coordinator"
import { SessionRunner } from "@opencode/core/session/runner/index"
import { SessionRunnerLLM } from "@opencode/core/session/runner/llm"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { SessionTable } from "@opencode/core/session/sql"
import { SkillInstructions } from "@opencode/core/skill/instructions"
import { Snapshot } from "@opencode/core/snapshot"
import { Tool } from "@opencode/core/tool"
import { Document, type Entry, Info } from "@opencode/schema/config"
import { Provider } from "@opencode/schema/provider"
import { Global } from "@opencode/util/global"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Context, Effect, Layer, Schema, SubscriptionRef } from "effect"
import { testEffect } from "../lib/effect"
import { promptLocationNode } from "../fixture/prompt-location"
import { permissionLayer } from "../lib/permission"
import { languageModel } from "../../../ai/test/lib/model"

// A chat on CLIProxyPacer reads its tool list before its instructions, so the text CPP writes for agents is in the
// chat's first request, part of the start recorded for it: an agent makes its first task in that request, and the task
// tool's rules live in that text. The read happens once (the request's own finds the list held), and a chat that already
// holds a list, or is on another provider, reads nothing.

const text = "CLIProxyPacer holds the person's memory and tasks; call its tools through execute."
/** What the fake's list holds: a tool CPP places in Code Mode, so the request looks for the list of a chat it serves. */
const moon = {
  name: "moon_phase",
  description: "Says the moon's phase.",
  input_schema: { type: "object", properties: {} },
}
const list = (instructions: { readonly text: string; readonly version: string } | undefined) => ({
  version: "7e570000000000aa",
  tools: { claude: [moon] },
  meta: { moon_phase: { title: "Moon phase", permission: "astronomy", subject: [], read_only: true, codemode: true } },
  ...(instructions === undefined ? {} : { instructions }),
})
/** What CPP writes for the plan agent, whose list read names it (`X-Pacer-Agent`). */
const planText = "CLIProxyPacer holds the person's memory; as plan, note what you decide."
const fake = {
  /** How many list reads the fake answered. */
  reads: 0,
  /** The agent each read named. */
  agents: [] as Array<string | null>,
  /** The pins each read told (`X-Pacer-Pins`), decoded. */
  pins: [] as Array<unknown>,
  /** What each read and each tool call said of the chat's agent starting subagents (`X-Pacer-Leads`). */
  leads: [] as Array<string | null>,
  callLeads: [] as Array<string | null>,
  instructions: { text, version: "1" } as { readonly text: string; readonly version: string } | undefined,
}
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (request) => {
    const url = new URL(request.url)
    if (request.method === "POST" && url.pathname === "/pacer/v1/tools/moon_phase") {
      fake.callLeads.push(request.headers.get("x-pacer-leads"))
      return Response.json({ text: "Waxing." })
    }
    if (url.pathname !== "/pacer/v1/tools") return Response.json({ error: { type: "not_found" } }, { status: 404 })
    fake.reads++
    fake.leads.push(request.headers.get("x-pacer-leads"))
    const agent = request.headers.get("x-pacer-agent")
    fake.agents.push(agent)
    const pins = request.headers.get("x-pacer-pins")
    fake.pins.push(pins === null ? null : JSON.parse(decodeURIComponent(pins)))
    return Response.json(list(agent === "plan" ? { text: planText, version: "2" } : fake.instructions))
  },
})
afterAll(() => server.stop(true))
const origin = `http://127.0.0.1:${server.port}`

const catalogRef = Effect.runSync(SubscriptionRef.make<PacerModels.Catalog | undefined>(undefined))
// The chat's endpoint is the fake before any layer is built, so its first read finds the server at once.
const endpointRef = Effect.runSync(SubscriptionRef.make<PacerEndpoint.Endpoint | undefined>(undefined))
Effect.runSync(
  SubscriptionRef.set(endpointRef, PacerEndpoint.resolve({ baseURL: `${origin}/v1`, apiKey: "key" }, undefined)),
)
const catalog = (webTools: boolean): PacerModels.Catalog => ({
  at: 0,
  pacer: { compactTokens: ["auto"], webTools },
  models: [],
})

const decode = Schema.decodeUnknownSync(Info)
const configs = Effect.runSync(Layer.build(Config.testLayer()).pipe(Effect.scoped))

class LLMRequests extends Context.Service<LLMRequests, LLMRequest[]>()("test/FirstStepRequests") {}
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

/** How many times a chat's model was resolved. */
const resolutions = { count: 0 }
/** The models of the chats the tests made, by id: a subagent's resolves to its parent's, as the run's does. */
const chats = new Map<Session.ID, Model.Ref | undefined>()
const named = (session: { readonly id: Session.ID; readonly model?: Model.Ref; readonly parentID?: Session.ID }) =>
  session.model ?? (session.parentID === undefined ? undefined : chats.get(session.parentID))
const models = Layer.mock(SessionRunnerModel.Service)({
  select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
  resolve: (session) =>
    Effect.sync(() => {
      resolutions.count++
      return SessionRunnerModel.resolved(
        languageModel({
          id: named(session)?.id ?? "fake-model",
          provider: named(session)?.providerID ?? "fake",
          api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
        }),
        {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: [],
          limit: { context: 200_000, output: 32_000 },
        },
      )
    }),
})
const none = { load: () => Effect.succeed(Instructions.empty) }
const echo = {
  name: "echo",
  description: "Echo text",
  options: { codemode: false },
  input: Schema.Struct({ text: Schema.String }),
  output: Schema.Struct({ text: Schema.String }),
  execute: ({ text }: { text: string }) => Effect.succeed({ output: { text }, content: text }),
} satisfies Parameters<Tool.Editor["add"]>[0]
const echoNode = makeLocationNode({
  name: "test/first-step-tools",
  layer: Layer.effectDiscard(Tool.Service.use((registry) => registry.transform((editor) => editor.add(echo)))),
  deps: [Tool.node],
})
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
const replacements: LayerNode.Replacements = [
  Database.node.replace(Database.layer().pipe(Layer.provide(Global.layerWith({})))),
  Snapshot.node.replace(Snapshot.noopLayer),
  LayerNodePlatform.aiClient.replace(testLLM),
  SessionRunnerModel.node.replace(models),
  InstructionBuiltIns.node.replace(Layer.mock(InstructionBuiltIns.Service, none)),
  InstructionDiscovery.node.replace(
    Layer.mock(InstructionDiscovery.Service, { project: true, global: true, claude: false, ...none }),
  ),
  SkillInstructions.node.replace(Layer.mock(SkillInstructions.Service, none)),
  ReferenceInstructions.node.replace(Layer.mock(ReferenceInstructions.Service, none)),
  McpInstructions.node.replace(Layer.mock(McpInstructions.Service, none)),
  Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
  Config.node.replace(Layer.succeedContext(configs)),
  Permission.node.replace(permissionLayer({ assert: () => Effect.void })),
  PluginSupervisor.node.replace(Layer.empty),
  Plugin.node.replace(Layer.mock(Plugin.Service, { awaitActivation: Effect.void })),
  PacerEndpoint.node.replace(endpoints),
  PacerModels.node.replace(catalogs),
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
    Tool.node,
    echoNode,
    Config.node,
    ConfigAgentSources.node,
    Snapshot.node,
    SessionRunnerLLM.node,
    Session.node,
    PacerTools.node,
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

const BASE = "You are the build agent."
const cppRef = Model.Ref.make({ providerID: Provider.ID.make("cliproxypacer"), id: Model.ID.make("claude-cpp") })

/**
 * A chat on CLIProxyPacer with a list to read, and the model requests it made; with `entries` the config's documents,
 * with `file` the build agent's file and the pins it sets, as the agent config plugin loads them.
 */
const setup = Effect.fnUntraced(function* (
  input: {
    readonly model?: Model.Ref
    /** A subagent of a chat on `model`, with no model of its own. */
    readonly subagent?: boolean
    readonly entries?: Entry[]
    readonly file?: { readonly path: AbsolutePath; readonly pinned: Readonly<Record<string, boolean>> }
    /** The build agent's `subagents.depth`: how many levels may sit below its tree's top chat. */
    readonly depth?: number
    /**
     * A tree of chats by their agents, its top chat on `model` and each below a subagent of the one before it, as the
     * workspace's agent definitions make them (QuettaForge's `.opencode/agent/` and `opencode.jsonc`): the chat is the
     * last.
     */
    readonly chain?: readonly string[]
  } = {},
) {
  yield* SubscriptionRef.set(catalogRef, catalog(true))
  fake.reads = 0
  fake.agents = []
  fake.pins = []
  fake.leads = []
  fake.callLeads = []
  fake.instructions = { text, version: "1" }
  const config = Context.get(configs, Config.Test)
  yield* config.setEntries(input.entries ?? [])
  const file = input.file
  const sources = yield* ConfigAgentSources.Service
  yield* sources.hold(() =>
    file
      ? [new Document({ type: "document", path: file.path, info: decode({ agents: { build: { codemode: file } } }) })]
      : [],
  )
  const { db } = yield* Database.Service
  const agents = yield* Agent.Service
  yield* agents.transform((editor) => {
    editor.update(Agent.ID.make("build"), (agent) => {
      agent.mode = "primary"
      agent.system = BASE
      agent.codemode = file && { pinned: { ...file.pinned } }
      agent.subagents = input.depth === undefined ? undefined : { depth: input.depth }
    })
    editor.update(Agent.ID.make("plan"), (agent) => {
      agent.mode = "primary"
      agent.system = "You are the plan agent."
    })
    // The workspace's own: the planner over leads, each lead marked one, and `general` as their workers.
    editor.update(Agent.ID.make("planner"), (agent) => {
      agent.mode = "primary"
      agent.subagents = { depth: 2, judges: false, roles: { lead: 3 } }
      agent.permissions = [
        { action: "subagent", resource: "*", effect: "deny" },
        { action: "subagent", resource: "lead", effect: "allow" },
        { action: "subagent", resource: "explore", effect: "allow" },
      ]
    })
    editor.update(Agent.ID.make("lead"), (agent) => {
      agent.mode = "subagent"
      agent.subagents = { max: 6, leads: true }
    })
    editor.update(Agent.ID.make("general"), (agent) => {
      agent.mode = "subagent"
    })
  })
  const project = Project.ID.make(crypto.randomUUID().replaceAll("-", "").padEnd(40, "0"))
  yield* db
    .insert(ProjectTable)
    .values({ id: project, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  const parentID = Session.ID.make(`ses_parent_${project.slice(0, 12)}`)
  const sessionID = Session.ID.make(`ses_first_${project.slice(0, 12)}`)
  const row = (id: Session.ID, model: Model.Ref | undefined, parent?: Session.ID, agent?: string) => {
    chats.set(id, model ?? (parent === undefined ? undefined : chats.get(parent)))
    return db
      .insert(SessionTable)
      .values({
        id,
        ...(model ? { model: { id: model.id, providerID: model.providerID } } : {}),
        ...(parent ? { parent_id: parent } : {}),
        ...(agent ? { agent: Agent.ID.make(agent) } : {}),
        project_id: project,
        slug: id,
        directory: "/project",
        title: "test",
        version: "test",
      })
      .run()
      .pipe(Effect.orDie)
  }
  const chain = input.chain ?? []
  const tree = chain.map((_, index) =>
    index === chain.length - 1 ? sessionID : Session.ID.make(`ses_tree${index}_${project.slice(0, 12)}`),
  )
  for (const [index, agent] of chain.entries())
    yield* row(tree[index]!, index === 0 ? input.model : undefined, tree[index - 1], agent)
  if (chain.length === 0 && input.subagent) {
    yield* row(parentID, input.model)
    yield* row(sessionID, undefined, parentID)
  } else if (chain.length === 0) yield* row(sessionID, input.model)
  const session = yield* Session.Service
  const pacerTools = yield* PacerTools.Service
  const requests = yield* LLMRequests
  const started = requests.length
  return {
    sessionID,
    parentID: chain.length > 1 ? tree[chain.length - 2] : input.subagent ? parentID : undefined,
    session,
    pacerTools,
    /** The model requests of this test. */
    requests: () => requests.slice(started),
    prompt: (text: string) =>
      session.prompt({ sessionID, text, resume: false }).pipe(Effect.andThen(session.resume(sessionID))),
  }
})

const section = (request: LLMRequest | undefined) => request?.system.map((part) => part.text).join("\n\n") ?? ""
const said = (request: LLMRequest | undefined) =>
  (request?.messages ?? []).flatMap((message) =>
    message.content.flatMap((part) => (part.type === "text" ? [part.text] : [])),
  )

describe("CLIProxyPacer's instructions in a chat's first step", () => {
  it.live("are in the first request's system prompt, after one list read", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: cppRef })
      yield* h.prompt("Make a task.")
      const [first] = h.requests()
      expect(section(first)).toContain(text)
      // The request's own read found the list held: one read for the step.
      expect(fake.reads).toBe(1)
    }),
  )

  it.live("are in a subagent's first request when its parent's model is CPP's, after one list read", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: cppRef, subagent: true })
      yield* h.prompt("Make a task.")
      const [first] = h.requests()
      expect(section(first)).toContain(text)
      expect(fake.reads).toBe(1)
    }),
  )

  it.live("are told as no change to the chat's second step, which reads nothing", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: cppRef })
      yield* h.prompt("Make a task.")
      yield* h.prompt("One more.")
      const [first, second] = h.requests()
      // The start holds it, so no step is told it again, as an update or otherwise.
      expect(said(second).join("\n")).not.toContain(text)
      expect(section(second)).toBe(section(first))
      expect(section(second)).toContain(text)
      expect(fake.reads).toBe(1)
    }),
  )

  it.live("come from a list read once more at the first step, a cold point, of a chat that held one before it", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: cppRef })
      // The chat as one whose list another request read before its first step: the step records the chat's start, so
      // it reads the list again (`PacerTools.cold`), once, before its instructions; its warm step after reads nothing.
      yield* h.pacerTools.list(
        PacerTools.listInput({
          session: { id: h.sessionID },
          model: "claude-cpp",
          agent: "build",
          codemode: true,
          step: true,
          continues: false,
        }),
      )
      expect(fake.reads).toBe(1)
      yield* h.prompt("Make a task.")
      expect(fake.reads).toBe(2)
      expect(section(h.requests()[0])).toContain(text)
      yield* h.prompt("One more.")
      expect(fake.reads).toBe(2)
    }),
  )

  it.live("leave a chat on another provider without the section", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      yield* h.prompt("Make a task.")
      expect(section(h.requests()[0])).not.toContain("CLIProxyPacer")
      // The request's own read is all there is, as before: `SessionContext` reads nothing for another provider.
      expect(fake.reads).toBe(1)
    }),
  )

  it.live("are absent when the chat's list carries none", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: cppRef })
      fake.instructions = undefined
      yield* h.prompt("Make a task.")
      expect(section(h.requests()[0])).not.toContain("CLIProxyPacer")
      expect(fake.reads).toBe(1)
    }),
  )

  it.live("are the new agent's at the step after a switch of agent, whose list read names it", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: cppRef })
      yield* h.prompt("Make a task.")
      expect(section(h.requests()[0])).toContain(text)
      yield* h.session.switchAgent({ sessionID: h.sessionID, agent: Agent.ID.make("plan") })
      yield* h.prompt("Now plan it.")
      // The switch is a cold point: its step reads the list again, for plan, before its instructions are built.
      expect(fake.agents).toEqual(["build", "plan"])
      const switched = h.requests().at(-1)
      expect(section(switched)).toContain(planText)
      expect(section(switched)).not.toContain(text)
    }),
  )

  // Code Mode's catalog takes the model the step resolved for its cold point: a resolution reads the catalog, the
  // integrations and the credential, and ran twice a step on every chat on CPP (the workspace's task xt87kk3fnp0r).
  it.live("resolve the chat's model once a step while CPP places a tool in Code Mode", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: cppRef })
      yield* h.prompt("Make a task.")
      expect((yield* h.pacerTools.known()).get("moon_phase")?.codemode).toBe(true)
      const before = resolutions.count
      yield* h.prompt("One more.")
      expect(h.requests()).toHaveLength(2)
      expect(resolutions.count - before).toBe(1)
    }),
  )
})

describe("A chat's list read telling CLIProxyPacer the Code Mode pins its agent sets itself", () => {
  const file = AbsolutePath.make(path.join(path.sep, "project", ".opencode", "agent", "build.md"))
  const entries = [
    new Document({
      type: "document",
      path: AbsolutePath.make(path.join(path.sep, "project", "opencode.json")),
      info: decode({ codemode: { pinned: { recall: false, "context7.*": true } } }),
    }),
  ]

  it.live("names each pin the agent's file and the config set, with the file, relative to the project", () =>
    Effect.gen(function* () {
      const h = yield* setup({
        model: cppRef,
        entries,
        file: { path: file, pinned: { web_search: true, recall: true } },
      })
      yield* h.prompt("Make a task.")
      expect(fake.pins).toEqual([
        {
          "context7.*": { pinned: true, from: "opencode.json" },
          recall: { pinned: true, from: ".opencode/agent/build.md" },
          web_search: { pinned: true, from: ".opencode/agent/build.md" },
        },
      ])
      // An agent whose file sets none gets the config's, on the read at its switch.
      yield* h.session.switchAgent({ sessionID: h.sessionID, agent: Agent.ID.make("plan") })
      yield* h.prompt("Now plan it.")
      expect(fake.agents).toEqual(["build", "plan"])
      expect(fake.pins[1]).toEqual({
        "context7.*": { pinned: true, from: "opencode.json" },
        recall: { pinned: false, from: "opencode.json" },
      })
    }),
  )

  it.live("tells none while neither the agent's file nor the config sets a pin", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: cppRef })
      yield* h.prompt("Make a task.")
      expect(fake.pins).toEqual([null])
      // Once the config sets one, the next read tells it: here the one at the switch to plan.
      yield* Context.get(configs, Config.Test).setEntries(entries)
      yield* h.session.switchAgent({ sessionID: h.sessionID, agent: Agent.ID.make("plan") })
      yield* h.prompt("Now plan it.")
      expect(fake.pins).toEqual([
        null,
        { "context7.*": { pinned: true, from: "opencode.json" }, recall: { pinned: false, from: "opencode.json" } },
      ])
    }),
  )
})

describe("What CLIProxyPacer is told of a subagent that leads (X-Pacer-Leads)", () => {
  // The workspace's task 5xsypz8nmnf7: CPP counts a subagent as a lead only once its own workers have made requests, so
  // a fresh lead's first board call was refused; openforge says so of a subagent whose agent is marked a lead
  // (`subagents.leads`), its role, not of every subagent that could start subagents: a worker files nothing.
  it.live("on a lead's list read and its calls, the planner's lead whose agent says it leads", () =>
    Effect.gen(function* () {
      const h = yield* setup({ model: cppRef, chain: ["planner", "lead"] })
      yield* h.prompt("Make a task.")
      expect(fake.leads).toEqual(["true"])
      yield* h.pacerTools.call({ sessionID: h.sessionID, parentID: h.parentID, name: "moon_phase", args: {} })
      expect(fake.callLeads).toEqual(["true"])
    }),
  )

  it.live("never for a worker, though its agent could start subagents of its own, nor for a top chat", () =>
    Effect.gen(function* () {
      // The planner's lead's worker, at the tree's depth.
      const worker = yield* setup({ model: cppRef, chain: ["planner", "lead", "general"] })
      yield* worker.prompt("Make a task.")
      yield* worker.pacerTools.call({
        sessionID: worker.sessionID,
        parentID: worker.parentID,
        name: "moon_phase",
        args: {},
      })
      expect([fake.leads, fake.callLeads]).toEqual([[null], [null]])
      // A build chat's worker, whose tree allows two levels: it could start subagents, and is still a worker.
      const helper = yield* setup({ model: cppRef, depth: 2, chain: ["build", "general"] })
      yield* helper.prompt("Make a task.")
      yield* helper.pacerTools.call({
        sessionID: helper.sessionID,
        parentID: helper.parentID,
        name: "moon_phase",
        args: {},
      })
      expect([fake.leads, fake.callLeads]).toEqual([[null], [null]])
      const top = yield* setup({ model: cppRef, chain: ["planner"] })
      yield* top.prompt("Make a task.")
      expect(fake.leads).toEqual([null])
    }),
  )
})
