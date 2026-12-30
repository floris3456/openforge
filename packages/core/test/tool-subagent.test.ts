import { afterAll, describe, expect } from "bun:test"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Schema, Scope, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { TestClock } from "effect/testing"
import { eq } from "drizzle-orm"
import { AIError, StreamEvent } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import path from "path"
import { Money } from "@opencode/schema/money"
import type { ConfigAgent } from "@opencode/schema/config/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { Database } from "@opencode/core/database/database"
import { Bus } from "@opencode/core/bus"
import { SessionContinuity } from "@opencode/core/continuity"
import { Flag } from "@opencode/core/flag"
import { Config } from "@opencode/core/config"
import { Location } from "@opencode/core/location"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Agent } from "@opencode/core/agent"
import { Job } from "@opencode/core/job"
import { JobTable } from "@opencode/core/job/sql"
import { KV } from "@opencode/core/kv"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Session } from "@opencode/core/session"
import { SessionArrivals } from "@opencode/core/session/arrivals"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionPlaceInstructions } from "@opencode/core/session/place-instructions"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionNamedModel } from "@opencode/core/session/runner/named-model"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { SubagentEnded } from "@opencode/core/session/subagent-ended"
import { SubagentCaps } from "@opencode/core/session/subagent-caps"
import { MemoryHeld } from "@opencode/core/memory/held"
import { MemoryOrders } from "@opencode/core/memory/orders"
import { MemoryTask } from "@opencode/core/memory/task"
import { MemoryClient } from "@opencode/core/memory/client"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerHttp } from "@opencode/core/pacer/http"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerNews } from "@opencode/core/pacer/news"
import { PacerSessionID } from "@opencode/core/pacer/session-id"
import { SessionTable } from "@opencode/core/session/sql"
import { catalogOf, closedCatalog, endpointAt, poll, startProxied } from "./memory/fixture"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Permission } from "@opencode/core/permission"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { ToolRefusal } from "@opencode/core/tool/refusal"
import { Tool } from "@opencode/core/tool"
import { tmpdir, tmpdirScoped } from "./fixture/tmpdir"
import { initGit } from "./fixture/git"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"
import { languageModel } from "../../ai/test/lib/model"

const childText = "child final response"
const completedOutput = (sessionID: Session.ID) =>
  `<subagent sessionID="${sessionID}" state="completed">\n${childText}\n</subagent>`
const childModel = Model.Ref.make({ id: Model.ID.make("child"), providerID: Provider.ID.make("test") })
const parentModel = Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") })
const overrideModel = Model.Ref.make({
  id: Model.ID.make("override"),
  providerID: Provider.ID.make("test"),
  variant: Model.VariantID.make("fast"),
})
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }

const outputSessionID = (value: unknown) =>
  Schema.decodeUnknownSync(Schema.Struct({ sessionID: Session.ID }))(value).sessionID

/** The chats the fake execution says are working now, and those it was asked to wake (the caps' tests). */
const working = new Set<Session.ID>()
const woken: Session.ID[] = []

const executionNode = makeGlobalNode({
  service: SessionExecution.Service,
  layer: Layer.effect(
    SessionExecution.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const store = yield* SessionStore.Service
      const db = (yield* Database.Service).db
      // One completed answer per admitted prompt batch: a continuation adds a user prompt, so it
      // must produce a fresh answer instead of reusing the first turn's.
      const completedInbox = new Map<Session.ID, number>()
      const complete = Effect.fn("SubagentTest.complete")(function* (sessionID: Session.ID) {
        const admitted = (yield* SessionInbox.list(db, sessionID)).filter((item) => item.type === "user").length
        if (completedInbox.get(sessionID) === admitted) return
        if ((yield* store.get(sessionID))?.title?.includes("fail")) {
          yield* new SessionRunnerModel.ModelNotSelectedError({ sessionID })
          return
        }
        completedInbox.set(sessionID, admitted)
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID,
          assistantMessageID,
          agent: Agent.ID.make("reviewer"),
          model: childModel,
          started: 0,
        })
        yield* bus.publish(SessionEvent.Text.Started, {
          sessionID,
          assistantMessageID,
          ordinal: 0,
        })
        yield* bus.publish(SessionEvent.Text.Ended, {
          sessionID,
          assistantMessageID,
          ordinal: 0,
          text: childText,
        })
        yield* bus.publish(SessionEvent.Step.Ended, {
          sessionID,
          assistantMessageID,
          finish: "stop",
          cost: Money.USD.zero,
          tokens,
        })
      })
      return SessionExecution.Service.of({
        active: Effect.sync(() => new Set(working)),
        isActive: () => Effect.succeed(false),
        resume: complete,
        wake: (sessionID) => Effect.sync(() => void woken.push(sessionID)),
        // openforge: since v2.6.7 a stored notice pokes its chat, where it woke it: both start the chat's run.
        poke: (sessionID) => Effect.sync(() => void woken.push(sessionID)),
        interrupt: () => Effect.succeed(false),
        awaitIdle: (sessionID) => complete(sessionID).pipe(Effect.exit, Effect.asVoid),
      })
    }),
  ),
  deps: [Bus.node, Database.node, SessionStore.node],
})

const subagentPluginSupervisor = makeLocationNode({
  name: "test/subagent-plugins",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* registerToolPlugin(SubagentTool.Plugin, {}, (name, callback) => hooks.register("tool", name, callback))
    }),
  ),
  deps: [
    Agent.node,
    Config.node,
    Flag.node,
    Model.node,
    Permission.node,
    Session.node,
    SessionPlaceInstructions.node,
    Job.node,
    SessionArrivals.node,
    SubagentJob.node,
    MemoryTask.node,
    MemoryHeld.node,
    MemoryOrders.node,
    PacerModels.node,
    SessionNamedModel.node,
    SubagentEnded.node,
    SubagentCaps.node,
    Tool.node,
    PluginHooks.node,
    SessionContinuity.node,
  ],
})

const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  Job.node,
  Session.node,
  SessionExecution.node,
  LocationServiceMap.node,
  SessionStore.node,
  SubagentCaps.node,
])
const replacements = [
  SessionExecution.node.replace(executionNode),
  Global.node.replace(tempGlobalLayer),
  offlineModels,
] satisfies LayerNode.Replacements
const productionIt = testEffect(AppNodeBuilder.build(nodes, replacements))
const it = testEffect(
  AppNodeBuilder.build(nodes, [...replacements, PluginSupervisor.node.replace(subagentPluginSupervisor)]),
)
/** A folder on a machine whose `.opencode` has a subagent the home hasn't (workspace spec enter-remote-folder, 4). */
const folder = { machine: "devbox", folder: AbsolutePath.make("/root/app") }
const deployer = {
  ...Agent.Info.default(Agent.ID.make("deployer")),
  mode: "subagent" as const,
  description: "Deploys the app.",
}
const insideIt = testEffect(
  AppNodeBuilder.build(nodes, [
    ...replacements,
    PluginSupervisor.node.replace(subagentPluginSupervisor),
    SessionPlaceInstructions.node.replace(
      Layer.mock(SessionPlaceInstructions.Service, {
        agent: (inside, id) =>
          Effect.succeed(inside?.folder === folder.folder && id === deployer.id ? deployer : undefined),
      }),
    ),
  ]),
)
const childRunnerModel = SessionRunnerModel.resolved(
  languageModel({
    id: "child",
    provider: "test",
    api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
  }),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 200_000, output: 32_000 },
  },
)
const completionLLM = TestLLM.layer({ fallback: TestLLM.text(`[parent: done] ${childText}`, "completion") })
const completionIt = testEffect(
  Layer.merge(
    completionLLM,
    AppNodeBuilder.build(LayerNode.group([nodes, SessionRestart.node, KV.node]), [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      PluginSupervisor.node.replace(subagentPluginSupervisor),
      LayerNodePlatform.aiClient.replace(completionLLM),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: () => Effect.succeed(childRunnerModel),
        }),
      ),
    ]),
  ),
)

// Tasks: the small memory server behind its proxy, and a catalog that says it has tasks.
const tasksServer = startProxied()
afterAll(() => tasksServer.stop())
/** Where CPP is: the proxy, unless a test points it at an address where nothing listens. */
const tasksAt = { origin: tasksServer.origin }
const tasksEndpoint = Layer.succeed(
  PacerEndpoint.Service,
  PacerEndpoint.Service.of({ get: () => Effect.sync(() => endpointAt(tasksAt.origin)), changes: () => Stream.empty }),
)
const tasksReplacements = [
  MemoryClient.node.replace(
    MemoryClient.layer.pipe(
      Layer.provide(PacerHttp.layer.pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(tasksEndpoint))),
    ),
  ),
  PacerModels.node.replace(
    Layer.succeed(
      PacerModels.Service,
      PacerModels.Service.of({
        get: () => Effect.succeed(catalogOf(true)),
        changes: () => Stream.empty,
        refresh: () => Effect.void,
      }),
    ),
  ),
] satisfies LayerNode.Replacements
const tasksIt = testEffect(
  AppNodeBuilder.build(nodes, [
    ...replacements,
    PluginSupervisor.node.replace(subagentPluginSupervisor),
    ...tasksReplacements,
  ]),
)
// A background child reports through the real execution, as in production.
const tasksReportIt = testEffect(
  Layer.merge(
    completionLLM,
    AppNodeBuilder.build(LayerNode.group([nodes, SessionRestart.node, KV.node]), [
      Global.node.replace(tempGlobalLayer),
      offlineModels,
      PluginSupervisor.node.replace(subagentPluginSupervisor),
      LayerNodePlatform.aiClient.replace(completionLLM),
      SessionRunnerModel.node.replace(
        Layer.succeed(SessionRunnerModel.Service, {
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          resolve: () => Effect.succeed(childRunnerModel),
        }),
      ),
      ...tasksReplacements,
    ]),
  ),
)

const withSubagent = (location: Location.Ref) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(locations.get(location)))
    yield* Provider.Service.use((providers) =>
      providers.transform((editor) => {
        editor.models.update(overrideModel.providerID, overrideModel.id, (model) => {
          model.variants = [{ id: Model.VariantID.make("fast") }]
        })
        editor.models.update(Provider.ID.make("test"), Model.ID.make("plain"), () => {})
        editor.models.update(Provider.ID.make("test"), Model.ID.make("painter"), (model) => {
          model.type = "image"
        })
        editor.models.update(Provider.ID.make("test"), Model.ID.make("classifier"), (model) => {
          model.type = "decision"
        })
      }),
    ).pipe(Effect.provide(locations.get(location)))
    yield* Agent.Service.use((agents) =>
      agents.transform((editor) => {
        // The caller identity used by executeTool; subagent permission asserts against it.
        editor.update(toolIdentity.agent, (agent) => {
          agent.mode = "primary"
          agent.permissions.push({ action: "*", resource: "*", effect: "allow" })
        })
        editor.update(Agent.ID.make("reviewer"), (agent) => {
          agent.mode = "subagent"
          agent.model = childModel
        })
        editor.update(Agent.ID.make("fallback"), (agent) => {
          agent.mode = "subagent"
        })
        editor.update(Agent.ID.make("primary"), (agent) => {
          agent.mode = "primary"
        })
      }),
    ).pipe(Effect.provide(locations.get(location)))
  })

/** The agents of a tree: a primary planner, a lead and a worker, and a stager, each with the given `subagents`. */
const withTree = (location: Location.Ref, subagents: Partial<Record<string, ConfigAgent.Subagents>>) =>
  Effect.gen(function* () {
    const locations = yield* LocationServiceMap.Service
    yield* Agent.Service.use((agents) =>
      agents.transform((editor) => {
        for (const id of ["planner", "lead", "worker", "stager"]) {
          editor.update(Agent.ID.make(id), (agent) => {
            agent.mode = id === "planner" ? "primary" : "subagent"
            const own = subagents[id]
            if (own) agent.subagents = { ...own, ...(own.roles ? { roles: { ...own.roles } } : {}) }
          })
        }
      }),
    ).pipe(Effect.provide(locations.get(location)))
  })

describe("SubagentTool", () => {
  completionIt.live("admits one durable completion across live delivery and restart replay", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({
            location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
            model: parentModel,
            title: "Completion recipient",
          })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const jobs = yield* Job.Service
          const bus = yield* Bus.Service
          const admitted = yield* Deferred.make<Job.Background>()
          const notifications: SessionMessage.ID[] = []
          yield* bus.project(SessionEvent.InboxEnqueued, (event) =>
            Effect.gen(function* () {
              if (event.data.sessionID !== parent.id || event.data.item.type !== "synthetic") return
              notifications.push(event.data.inboxID)
              const marker = (yield* jobs.pendingBackground).find((job) => job.notificationID === event.data.inboxID)
              // The marker must survive until admission commits, not merely until delivery starts.
              expect(marker?.status).toBe("completed")
              if (marker) yield* Deferred.succeed(admitted, marker)
            }),
          )

          // The job's row goes before the parent is woken, so only the parent's own turn says that it has the message.
          const told = yield* bus.subscribe(SessionEvent.Execution.Succeeded).pipe(
            Stream.filter((event) => event.data.sessionID === parent.id),
            Stream.take(1),
            Stream.runDrain,
            Effect.forkScoped({ startImmediately: true }),
          )
          const result = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-completion-replay",
              name: SubagentTool.name,
              input: { background: true, agent: "reviewer", description: "background review", prompt: "review" },
            },
          })
          const marker = yield* Deferred.await(admitted)
          yield* jobs.pendingBackground.pipe(Effect.repeat({ until: (pending) => pending.length === 0 }))
          yield* Fiber.join(told)
          yield* sessions.wait(parent.id)
          const messages = (yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")
          expect(messages).toEqual([
            expect.objectContaining({
              id: marker.notificationID,
              description: "background review · done",
              text: `<background-result kind="subagent" sessionID="${outputSessionID(result.metadata)}" state="completed" description="background review">\n${childText}\n</background-result>`,
              metadata: {
                source: "subagent",
                childID: outputSessionID(result.metadata),
                agent: "reviewer",
                state: "completed",
                reply: "done",
              },
            }),
          ])

          // Reproduce a crash after admission but before acknowledgment using the real persisted row.
          const database = yield* Database.Service
          yield* database.db
            .insert(JobTable)
            .values({
              notification_id: marker.notificationID,
              id: marker.id,
              session_id: parent.id,
              child_session_id: outputSessionID(result.metadata),
              kind: marker.recovery.kind,
              title: "background review",
              status: marker.status,
              output: marker.output ?? null,
              error: marker.error ?? null,
              recovery: marker.recovery,
            })
            .run()
          const restart = yield* SessionRestart.Service
          yield* restart.resumeSuspendedSessions
          yield* sessions.wait(parent.id)
          expect(notifications).toEqual([marker.notificationID])
          expect((yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")).toEqual(
            messages,
          )
          expect(yield* jobs.pendingBackground).toEqual([])
        }),
      ),
    ),
  )

  productionIt.live("registers globally while resolving agents from the caller location", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const session = yield* Session.Service
          const parent = yield* session.create({ location })
          yield* withSubagent(parent.location)

          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          expect((yield* registry.snapshot()).definitions.map((tool) => tool.name)).toContain(SubagentTool.name)
          const definition = (yield* registry.snapshot()).definitions.find((tool) => tool.name === SubagentTool.name)
          const fields = (definition?.inputSchema as { properties: Record<string, { description?: string }> })
            .properties
          expect(fields.taskID?.description).toBe(
            "Give it whenever the work is a task (task tool): for a plan's step, the subtask's id, since your own task's id is refused while you are on one of its steps.",
          )
          expect(
            yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-primary",
                name: SubagentTool.name,
                input: { agent: "primary", description: "primary", prompt: "should fail" },
              },
            }),
          ).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: expect.stringMatching(
                /^Agent primary is a primary agent and cannot run as a subagent\. You may start: (\w+, )*reviewer(, \w+)*\.$/,
              ),
            },
          })
        }),
      ),
    ),
  )

  // openforge (the workspace's task apwm0ahjafbz): the description and schema say what a caller needs and no more. On
  // 0.0.119 they were 2,850 bytes; the findings (the workspace's run/evidence/nd9r3mreg2xz/find, item 4) put about 900
  // of them as user-facing guidance a refusal now gives and repeated background wording.
  productionIt.live("keeps its definition to what a caller needs", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const parent = yield* (yield* Session.Service).create({
            location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
          })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const definition = (yield* registry.snapshot()).definitions.find((tool) => tool.name === SubagentTool.name)!
          expect(JSON.stringify(definition).length).toBeLessThanOrEqual(1_950)
          const text = JSON.stringify(definition)
          for (const fact of [
            "follow-up to one you started (sessionID)",
            "fresh context",
            "waits for the child's final answer",
            "background: true",
            '<background-result kind=\\"subagent\\">',
            "a reply marked for you (done, blocked, a decision or a question)",
            "its other replies stay in its own chat",
            "Don't sleep or poll",
            "joins its run",
            "most likely means a model",
            "providerID/modelID#variant",
          ])
            expect(text).toContain(fact)
        }),
      ),
    ),
  )

  it.live("prevents subagents from launching subagents by default", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const root = yield* sessions.create({ location })
          const parent = yield* sessions.create({ parentID: root.id, title: "parent" })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))

          expect(
            yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-nested-subagent",
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "nested", prompt: "should fail" },
              },
            }),
          ).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              // openforge: the helper is told what to do; the setting is the owner's (workspace task yw7ks4m68tt9).
              message:
                "Subagent depth limit reached (1): a subagent can't start its own subagents here, as the top chat's agent build sets no `subagents.depth`, so the default, 1, counts. Do this work yourself, or tell your lead what needs another helper.",
            },
          })
          expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(0)
        }),
      ),
    ),
  )

  // openforge: a refusal by design is marked apart from a failure, so that CLIProxyPacer's health sweep doesn't count
  // it as one (workspace task 1mksecrpzhkv).
  it.live("marks the depth limit's refusal as refused, not as a failure", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const root = yield* sessions.create({ location })
          const parent = yield* sessions.create({ parentID: root.id, title: "parent" })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const failure = yield* registry.snapshot(undefined).pipe(
            Effect.flatMap((tools) =>
              tools.execute({
                sessionID: parent.id,
                ...toolIdentity,
                call: {
                  type: "tool-call",
                  id: "call-refused-subagent",
                  name: SubagentTool.name,
                  input: { agent: "reviewer", description: "nested", prompt: "should be refused" },
                },
              }),
            ),
            Effect.flip,
          )
          expect(ToolRefusal.of(failure.metadata)).toBe("depth limit")
        }),
      ),
    ),
  )

  it.live("refuses subagents beyond the configured depth", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Bun.write(path.join(dir.path, "opencode.json"), JSON.stringify({ experimental: { subagent_depth: 1 } })),
          )
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const root = yield* sessions.create({ location })
          const parent = yield* sessions.create({ parentID: root.id, title: "parent" })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))

          expect(
            yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-nested-subagent",
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "nested", prompt: "should fail" },
              },
            }),
          ).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: expect.stringContaining("Subagent depth limit reached (1)"),
            },
          })
          expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(0)
        }),
      ),
    ),
  )

  it.live("allows nested subagents up to the configured depth", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Bun.write(path.join(dir.path, "opencode.json"), JSON.stringify({ experimental: { subagent_depth: 2 } })),
          )
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const root = yield* sessions.create({ location })
          const parent = yield* sessions.create({ parentID: root.id, title: "parent", model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))

          const settled = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-configured-nested-subagent",
              name: SubagentTool.name,
              input: { background: true, agent: "reviewer", description: "nested", prompt: "should run" },
            },
          })

          expect(settled).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { status: "running" },
            content: [{ type: "text", text: expect.stringContaining("working in the background") }],
          })
          expect(settled.metadata).toEqual({
            sessionID: outputSessionID(settled.metadata),
            status: "running",
          })
          expect((yield* sessions.get(outputSessionID(settled.metadata))).parentID).toBe(parent.id)

          const deepest = yield* sessions.create({ parentID: parent.id, title: "deepest", model: parentModel })
          expect(
            yield* executeTool(registry, {
              sessionID: deepest.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-deepest-subagent",
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "nested", prompt: "nested review" },
              },
            }),
          ).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: expect.stringContaining("Subagent depth limit reached (2)"),
            },
          })
          expect((yield* sessions.list({ parentID: deepest.id })).data).toHaveLength(0)
        }),
      ),
    ),
  )

  // Workspace spec nested-agents, section 2: the depth is read from the tree's top chat's agent, and a subagent's own
  // only lowers it. An agent without `subagents` keeps today's limit (the two tests above).
  it.live("with a planner at depth 2, its lead starts a worker, and the worker can't start one", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const planner = yield* sessions.create({ location, agent: Agent.ID.make("planner"), model: parentModel })
          const lead = yield* sessions.create({ parentID: planner.id, title: "lead", agent: Agent.ID.make("lead") })
          yield* withSubagent(location)
          yield* withTree(location, { planner: { depth: 2 } })
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(location)))

          const started = yield* executeTool(registry, {
            sessionID: lead.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-lead-worker",
              name: SubagentTool.name,
              input: { background: true, agent: "worker", description: "worker", prompt: "build it" },
            },
          })
          expect(started).toMatchObject({ status: "completed", output: { status: "running" } })
          const worker = outputSessionID(started.metadata)
          expect((yield* sessions.get(worker)).parentID).toBe(lead.id)

          expect(
            yield* executeTool(registry, {
              sessionID: worker,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-worker-helper",
                name: SubagentTool.name,
                input: { agent: "worker", description: "helper", prompt: "should fail" },
              },
            }),
          ).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message:
                "Subagent depth limit reached (2): a subagent can't start its own subagents here, as the top chat's agent planner sets `subagents.depth` to 2. Do this work yourself, or tell your lead what needs another helper.",
            },
          })
          expect((yield* sessions.list({ parentID: worker })).data).toHaveLength(0)
        }),
      ),
    ),
  )

  // On 23 Dec 2026 a top chat went from a planner at depth 2 to an agent without a depth, and its leads could no longer
  // write to the workers they had.
  it.live("a follow-up to a worker passes whatever depth the top chat's agent has, as it adds no level", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const top = yield* sessions.create({ location, model: parentModel })
          const lead = yield* sessions.create({ parentID: top.id, title: "lead", agent: Agent.ID.make("lead") })
          const worker = yield* sessions.create({ parentID: lead.id, title: "worker", agent: Agent.ID.make("worker") })
          yield* withSubagent(location)
          yield* withTree(location, {})
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(location)))
          const call = (id: string, input: object) =>
            executeTool(registry, {
              sessionID: lead.id,
              ...toolIdentity,
              call: { type: "tool-call", id, name: SubagentTool.name, input },
            })
          expect(
            yield* call("call-follow-up", {
              background: true,
              agent: "worker",
              description: "worker",
              prompt: "go on",
              sessionID: worker.id,
            }),
          ).toMatchObject({ status: "completed", output: { sessionID: worker.id, status: "running" } })
          // Another worker would be a new child at that level.
          expect(
            yield* call("call-new-worker", { agent: "worker", description: "another", prompt: "should fail" }),
          ).toMatchObject({
            status: "error",
            error: {
              message:
                "Subagent depth limit reached (1): a subagent can't start its own subagents here, as the top chat's agent build sets no `subagents.depth`, so the default, 1, counts. Do this work yourself, or tell your lead what needs another helper. The subagents you have still take messages: name one by its sessionID.",
            },
          })
          expect((yield* sessions.list({ parentID: lead.id })).data).toHaveLength(1)
        }),
      ),
    ),
  )

  it.live("a top chat switched to an agent of a lower depth keeps the levels it had, by today's settings", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const top = yield* sessions.create({ location, agent: Agent.ID.make("planner"), model: parentModel })
          const lead = yield* sessions.create({ parentID: top.id, title: "lead", agent: Agent.ID.make("lead") })
          yield* withSubagent(location)
          yield* withTree(location, { planner: { depth: 2 } })
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(location)))
          const start = (sessionID: Session.ID, id: string) =>
            executeTool(registry, {
              sessionID,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id,
                name: SubagentTool.name,
                input: { background: true, agent: "worker", description: "worker", prompt: "build it" },
              },
            })
          // Twice, as on 23 Dec: the planner is no longer the agent before this one.
          yield* sessions.switchAgent({ sessionID: top.id, agent: Agent.ID.make("build") })
          yield* sessions.switchAgent({ sessionID: top.id, agent: Agent.ID.make("plan") })

          const started = yield* start(lead.id, "call-after-switch")
          expect(started).toMatchObject({ status: "completed", output: { status: "running" } })
          expect(yield* start(outputSessionID(started.metadata), "call-too-deep")).toMatchObject({
            status: "error",
            error: {
              message:
                "Subagent depth limit reached (2): a subagent can't start its own subagents here, as the top chat's earlier agent planner sets `subagents.depth` to 2. Do this work yourself, or tell your lead what needs another helper.",
            },
          })

          // A limit lowered in the config counts for a tree at work too.
          yield* withTree(location, { planner: { depth: 1 } })
          expect(yield* start(lead.id, "call-lowered")).toMatchObject({
            status: "error",
            error: { message: expect.stringMatching(/^Subagent depth limit reached \(1\):/) },
          })
        }),
      ),
    ),
  )

  it.live("a lead's own depth 0 stops it starting any, below a planner at depth 2", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const planner = yield* sessions.create({ location, agent: Agent.ID.make("planner") })
          const lead = yield* sessions.create({ parentID: planner.id, title: "lead", agent: Agent.ID.make("lead") })
          yield* withSubagent(location)
          yield* withTree(location, { planner: { depth: 2 }, lead: { depth: 0 } })
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(location)))

          expect(
            yield* executeTool(registry, {
              sessionID: lead.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-lead-none",
                name: SubagentTool.name,
                input: { agent: "worker", description: "worker", prompt: "should fail" },
              },
            }),
          ).toMatchObject({
            status: "error",
            error: { message: expect.stringMatching(/^Subagent depth limit reached \(0\):/) },
          })
          expect((yield* sessions.list({ parentID: lead.id })).data).toHaveLength(0)
        }),
      ),
    ),
  )

  // openforge (the workspace's task 91hkcb8qbn5c): on 11 Dec TheorySnap's planner (depth 2, `subagent general` allowed)
  // started a general, and that general four more, under a config that allows `* *`.
  productionIt.live("a planner's general can't start a general, though the config allows everything", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          yield* Effect.promise(() =>
            Bun.write(
              path.join(dir.path, "opencode.json"),
              JSON.stringify({
                permissions: [{ action: "*", resource: "*", effect: "allow" }],
                agents: {
                  planner: {
                    mode: "primary",
                    subagents: { depth: 2 },
                    permissions: [
                      { action: "subagent", resource: "*", effect: "deny" },
                      { action: "subagent", resource: "general", effect: "allow" },
                    ],
                  },
                },
              }),
            ),
          )
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const planner = yield* sessions.create({ location, agent: Agent.ID.make("planner"), model: parentModel })
          const general = yield* sessions.create({
            parentID: planner.id,
            title: "general",
            agent: Agent.ID.make("general"),
            model: parentModel,
          })
          yield* withSubagent(location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(location)))

          expect(
            yield* executeTool(registry, {
              sessionID: general.id,
              ...toolIdentity,
              agent: Agent.ID.make("general"),
              call: {
                type: "tool-call",
                id: "call-general-general",
                name: SubagentTool.name,
                input: { background: true, agent: "general", description: "nested general", prompt: "should fail" },
              },
            }),
          ).toMatchObject({
            status: "error",
            error: {
              type: "permission.rejected",
              message: expect.stringMatching(/^Permission denied: subagent\b.*The rule `subagent \*: deny` refuses it/),
            },
          })
          expect((yield* sessions.list({ parentID: general.id })).data).toHaveLength(0)
        }),
      ),
    ),
  )

  it.live("starts a child session and returns the running handle", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const progress: Tool.Metadata[] = []

          const settled = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            progress: (update) => Effect.sync(() => progress.push(update)),
            call: {
              type: "tool-call",
              id: "call-subagent",
              name: SubagentTool.name,
              input: {
                background: true,
                agent: "reviewer",
                description: "review",
                prompt: "review this",
                model: "",
                sessionID: "",
              },
            },
          })

          expect(settled).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { status: "running" },
            content: [{ type: "text", text: expect.stringContaining("working in the background") }],
          })
          const child = yield* sessions.get(outputSessionID(settled.metadata))
          expect(settled.output).toMatchObject({ sessionID: child.id, status: "running" })
          expect(settled.output.output).toContain(`sessionID: ${child.id}`)
          expect(settled.metadata).toEqual({ sessionID: child.id, status: "running" })
          expect(progress[0]).toEqual({ sessionID: child.id, status: "running" })
          expect(child).toMatchObject({
            parentID: parent.id,
            location: parent.location,
            agent: "reviewer",
            model: childModel,
          })
          expect((yield* sessions.inbox(child.id)).find((message) => message.type === "user")?.payload.text).toBe(
            "You are a subagent spawned by another session.\nreview this",
          )

          const fallback = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-subagent-fallback",
              name: SubagentTool.name,
              input: { background: true, agent: "fallback", description: "fallback", prompt: "fallback" },
            },
          })
          const fallbackChild = yield* sessions.get(outputSessionID(fallback.metadata))
          expect(fallbackChild).toMatchObject({ parentID: parent.id, model: parentModel })
        }),
      ),
    ),
  )

  insideIt.live("inside a folder, starts the folder's subagent by its name, inside the same folder", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel, inside: folder })
          const home = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const start = (sessionID: Session.ID) =>
            executeTool(registry, {
              sessionID,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: `call-deployer-${sessionID}`,
                name: SubagentTool.name,
                input: { background: true, agent: "deployer", description: "deploy", prompt: "deploy it" },
              },
            })

          const started = yield* start(parent.id)
          expect(started).toMatchObject({ status: "completed", output: { status: "running" } })
          const child = yield* sessions.get(outputSessionID(started.metadata))
          expect(child).toMatchObject({ parentID: parent.id, agent: "deployer", inside: folder })

          // At home the folder's agent is none of the chat's.
          const refused = yield* start(home.id)
          expect(refused).toMatchObject({ status: "error" })
          expect(JSON.stringify(refused)).toContain("Unknown agent: deployer")
        }),
      ),
    ),
  )

  // Workspace spec `docs/specs/enter-remote-folder.md`, section 3: a subagent started inside a folder on a machine starts
  // in the same folder, with its parent's home as its own; the parent leaving doesn't move it, and it may leave alone.
  insideIt.live(
    "starts a child inside its parent's folder, at its parent's home, and the parent leaving doesn't move it",
    () =>
      tmpdirScoped().pipe(
        Effect.flatMap((dir) =>
          Effect.gen(function* () {
            const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
            const inside = {
              ...folder,
              project: { id: "p1", name: "App" },
            }
            const sessions = yield* Session.Service
            const parent = yield* sessions.create({ location, model: parentModel, inside })
            yield* withSubagent(parent.location)
            const locations = yield* LocationServiceMap.Service
            const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))

            const settled = yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-subagent-inside",
                name: SubagentTool.name,
                input: { background: true, agent: "deployer", description: "deploy inside", prompt: "review" },
              },
            })
            const child = yield* sessions.get(outputSessionID(settled.metadata))
            expect(child).toMatchObject({ parentID: parent.id, location: parent.location, inside })

            yield* sessions.setPlace({ sessionID: parent.id, inside: undefined })
            expect((yield* sessions.get(parent.id)).inside).toBeUndefined()
            expect((yield* sessions.get(child.id)).inside).toEqual(inside)

            yield* sessions.setPlace({ sessionID: child.id, inside: undefined })
            expect((yield* sessions.get(child.id)).inside).toBeUndefined()
            expect((yield* sessions.get(child.id)).location).toEqual(parent.location)
          }),
        ),
      ),
  )

  it.live("runs a foreground child session and returns the final assistant text", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const progress: Tool.Metadata[] = []

          const settled = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            progress: (update) => Effect.sync(() => progress.push(update)),
            call: {
              type: "tool-call",
              id: "call-subagent",
              name: SubagentTool.name,
              input: { agent: "reviewer", description: "review", prompt: "review this", model: "", sessionID: "" },
            },
          })

          expect(settled).toMatchObject({
            status: "completed",
            metadata: { status: "completed" },
            content: [{ type: "text", text: expect.stringContaining(childText) }],
          })
          const child = yield* sessions.get(outputSessionID(settled.metadata))
          expect(settled.content).toEqual([{ type: "text", text: completedOutput(child.id) }])
          expect(settled.metadata).toEqual({ sessionID: child.id, status: "completed" })
          expect(progress[0]).toEqual({ sessionID: child.id, status: "running" })
          // The call took the answer: the parent gets no <subagent> report of it.
          expect((yield* sessions.inbox(parent.id)).filter((item) => item.type === "synthetic")).toEqual([])
          expect((yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")).toEqual([])
          expect(child).toMatchObject({
            parentID: parent.id,
            location: parent.location,
            agent: "reviewer",
            model: childModel,
          })
          expect((yield* sessions.inbox(child.id)).find((message) => message.type === "user")?.payload.text).toBe(
            "You are a subagent spawned by another session.\nreview this",
          )

          const fallback = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-subagent-fallback",
              name: SubagentTool.name,
              input: { agent: "fallback", description: "fallback", prompt: "fallback" },
            },
          })
          const fallbackChild = yield* sessions.get(outputSessionID(fallback.metadata))
          expect(fallbackChild).toMatchObject({ parentID: parent.id, model: parentModel })
        }),
      ),
    ),
  )

  it.live("returns child runner failures as tool errors", () =>
    Effect.acquireRelease(
      Effect.promise(() => tmpdir()),
      (dir) => Effect.promise(() => dir[Symbol.asyncDispose]()),
    ).pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))

          expect(
            yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-subagent-failure",
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "fail review", prompt: "please fail" },
              },
            }),
          ).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: expect.stringContaining("No model is available for session"),
            },
          })
        }),
      ),
    ),
  )

  it.live("continues an existing child session", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))

          const first = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-subagent-first",
              name: SubagentTool.name,
              input: { background: true, agent: "reviewer", description: "review", prompt: "review this" },
            },
          })
          const childID = outputSessionID(first.metadata)
          const second = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-subagent-second",
              name: SubagentTool.name,
              input: {
                background: true,
                agent: "reviewer",
                description: "follow up",
                prompt: "continue this",
                sessionID: childID,
                model: "",
              },
            },
          })

          expect(outputSessionID(second.metadata)).toBe(childID)
          expect((yield* sessions.list({ parentID: parent.id })).data).toHaveLength(1)
          expect((yield* sessions.get(childID)).title).toBe("review")
          expect(
            (yield* sessions.inbox(childID)).flatMap((message) =>
              message.type === "user" ? [message.payload.text] : [],
            ),
          ).toEqual(["You are a subagent spawned by another session.\nreview this", "continue this"])
          expect(second).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { sessionID: childID, status: "running" },
          })
        }),
      ),
    ),
  )

  it.live("steers a running child session in the background", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          const child = yield* sessions.create({
            parentID: parent.id,
            title: "review",
            agent: Agent.ID.make("reviewer"),
            model: childModel,
          })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const jobs = yield* Job.Service
          yield* jobs.start({ id: child.id, type: SubagentTool.name, run: Effect.never })

          const result = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-running-subagent",
              name: SubagentTool.name,
              input: {
                background: true,
                agent: "reviewer",
                description: "follow up",
                prompt: "continue while running",
                sessionID: child.id,
              },
            },
          })

          expect(result).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { sessionID: child.id, status: "running" },
          })
          expect((yield* sessions.inbox(child.id)).find((message) => message.type === "user")?.payload.text).toBe(
            "continue while running\n\nThis came while you were working. Answer what it asks, then go on with your task, unless it tells you to stop.",
          )
          expect((yield* jobs.get(child.id))?.status).toBe("running")
          yield* jobs.cancel(child.id)
        }),
      ),
    ),
  )

  completionIt.live("follow-ups to a running child return immediately, and each marked reply notifies once", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const jobs = yield* Job.Service
          const bus = yield* Bus.Service
          const llm = yield* TestLLM.Test
          const gate = yield* llm.gate()
          const delivered = yield* bus.subscribe(SessionEvent.InboxDelivered).pipe(
            Stream.filter((event) => event.data.sessionID === parent.id),
            Stream.take(2),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          )
          const call = (id: string, input: { sessionID?: Session.ID }) =>
            executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id,
                name: SubagentTool.name,
                input: { background: true, agent: "reviewer", description: "review", prompt: id, ...input },
              },
            }).pipe(Effect.timeout("2 seconds"))

          const launched = yield* call("call-launch", {})
          const childID = outputSessionID(launched.metadata)
          yield* gate.started
          const steered = yield* call("call-steer", { sessionID: childID })
          const followed = yield* call("call-steer-again", { sessionID: childID })
          ;[launched, steered, followed].forEach((result) =>
            expect(result).toMatchObject({ metadata: { sessionID: childID, status: "running" } }),
          )

          yield* gate.release
          yield* Fiber.join(delivered).pipe(Effect.timeout("2 seconds"))
          yield* sessions.wait(parent.id)
          const notices = (yield* sessions.context(parent.id))
            .filter((message) => message.type === "synthetic")
            .filter((message) => message.metadata?.source === "subagent")
          // openforge: the reply the follow-ups crossed, and the one that answers them.
          expect(notices).toHaveLength(2)
          notices.forEach((notice) =>
            expect(notice.text).toContain(
              `<background-result kind="subagent" sessionID="${childID}" state="completed"`,
            ),
          )
          expect(yield* jobs.pendingBackground).toEqual([])
        }),
      ),
    ),
  )

  it.live("rejects unrelated children", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          const otherParent = yield* sessions.create({ location, model: parentModel })
          const unrelated = yield* sessions.create({
            parentID: otherParent.id,
            title: "other review",
            agent: Agent.ID.make("reviewer"),
          })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const call = (sessionID: Session.ID, id: string) =>
            executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call" as const,
                id,
                name: SubagentTool.name,
                input: { background: true, agent: "reviewer", description: "follow up", prompt: "continue", sessionID },
              },
            })

          const missing = Session.ID.create()
          expect(yield* call(missing, "call-missing-child")).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: `Subagent session not found: ${missing}`,
            },
          })
          expect(
            yield* executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call",
                id: "call-malformed-child-id",
                name: SubagentTool.name,
                input: { agent: "reviewer", description: "follow up", prompt: "continue", sessionID: "placeholder" },
              },
            }),
          ).toMatchObject({
            status: "error",
            error: { message: expect.stringContaining('sessionID: Expected a string starting with "ses"') },
          })
          expect(yield* call(parent.id, "call-parent-id")).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: `Session ${parent.id} is not a child of the current session`,
            },
          })
          expect(yield* call(unrelated.id, "call-unrelated-child")).toEqual({
            status: "error",
            error: {
              type: "tool.execution",
              message: `Session ${unrelated.id} is not a child of the current session`,
            },
          })
        }),
      ),
    ),
  )

  it.live("runs the child on an explicitly requested model", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location, model: parentModel })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const call = (id: string, input: Record<string, unknown>) =>
            executeTool(registry, {
              sessionID: parent.id,
              ...toolIdentity,
              call: {
                type: "tool-call" as const,
                id,
                name: SubagentTool.name,
                input: { background: true, agent: "reviewer", description: "review", prompt: "review this", ...input },
              },
            })

          // The requested model beats the agent's configured model.
          const spawned = yield* call("call-override", { model: "test/override#fast", sessionID: "" })
          expect(spawned).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { status: "running" },
          })
          const child = yield* sessions.get(outputSessionID(spawned.metadata))
          expect(child).toMatchObject({ agent: "reviewer", model: overrideModel })

          // Continuing with a model switches the existing child even when the agent is unchanged.
          const continued = yield* call("call-override-continue", { sessionID: child.id, model: "test/override" })
          expect(continued).toMatchObject({
            status: "completed",
            output: { status: "running" },
            metadata: { sessionID: child.id, status: "running" },
          })
          expect((yield* sessions.get(child.id)).model).toEqual({
            id: overrideModel.id,
            providerID: overrideModel.providerID,
            variant: Model.VariantID.make("default"),
          })

          const failures = [
            ["not-a-ref", 'Invalid model "not-a-ref". Use "providerID/modelID" or "providerID/modelID#variant".'],
            ["test/missing", 'Model "test/missing" is not available. Use the models tool to see what is available.'],
            ["test/override#slow", 'Variant "slow" is not available for "test/override". Available: fast.'],
            ["test/plain#high", 'Model "test/plain" has no variants. Omit the variant.'],
            [
              "test/painter",
              'Model "test/painter" is an image model; subagents need a chat model. Use the models tool to find one.',
            ],
            [
              "test/classifier",
              'Model "test/classifier" is a decision model; subagents need a chat model. Use the models tool to find one.',
            ],
          ] as const
          for (const [model, message] of failures) {
            expect(yield* call(`call-${model}`, { model })).toEqual({
              status: "error",
              error: { type: "tool.execution", message },
            })
          }
        }),
      ),
    ),
  )

  completionIt.live("notifies once when background work completes", () =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
          const sessions = yield* Session.Service
          const parent = yield* sessions.create({ location })
          yield* withSubagent(parent.location)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          const jobs = yield* Job.Service
          const bus = yield* Bus.Service
          const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === parent.id && event.data.item.type === "synthetic"),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          )
          const delivered = yield* bus.subscribe(SessionEvent.InboxDelivered).pipe(
            Stream.filter((event) => event.data.sessionID === parent.id),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          )

          const settled = yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-background-subagent",
              name: SubagentTool.name,
              input: { background: true, agent: "reviewer", description: "background review", prompt: "review" },
            },
          })
          const childID = outputSessionID(settled.metadata)
          expect(settled.metadata).toMatchObject({
            status: "running",
          })
          expect(settled.metadata).toEqual({ sessionID: childID, status: "running" })
          expect(settled.content).toEqual([{ type: "text", text: expect.stringContaining(`sessionID: ${childID}`) }])

          const admission = Array.from(yield* Fiber.join(admitted))[0]
          expect(admission?.data.item.type).toBe("synthetic")
          if (admission?.data.item.type !== "synthetic") return yield* Effect.die("Expected synthetic inbox item")
          expect(admission?.data.item.payload.text).toContain(
            `<background-result kind="subagent" sessionID="${childID}" state="completed"`,
          )
          expect(admission?.data.item.payload).toMatchObject({
            description: "background review · done",
            metadata: {
              source: "subagent",
              childID,
              agent: "reviewer",
              state: "completed",
            },
          })
          yield* Fiber.join(delivered).pipe(Effect.timeout("2 seconds"))
          yield* sessions.wait(parent.id)
          const synthetic = (yield* sessions.context(parent.id)).filter((message) => message.type === "synthetic")
          expect(synthetic).toHaveLength(1)
          expect(synthetic[0]?.text).toContain(
            `<background-result kind="subagent" sessionID="${childID}" state="completed"`,
          )
          expect(synthetic[0]?.text).toContain(childText)
          expect(yield* jobs.pendingBackground).toEqual([])
        }),
      ),
    ),
  )

  describe("with a task", () => {
    const maker = { role: "build", chat: "ses_maker" }
    /** Calls the memory server itself, as another chat would. */
    const store = (method: string, path: string, body?: unknown) =>
      fetch(`${tasksServer.store.url}${path}`, {
        method,
        headers: { authorization: "Bearer memory-client-key-f1", "content-type": "application/json" },
        ...(body === undefined ? {} : { body: JSON.stringify(body) }),
      }).then((response) => response.json() as Promise<{ task: { id: string; state: string; worker: unknown } }>)

    const prepare = Effect.fnUntraced(function* (
      dir: { readonly path: string },
      /** A git repository unless told, whose project config names unless told. */
      where: { readonly git?: boolean; readonly named?: boolean } = {},
    ) {
      const project = `subagent-tasks-${crypto.randomUUID().slice(0, 8)}`
      // A git repository, the only folder whose chats have a project; config names it.
      if (where.git !== false) yield* Effect.promise(() => initGit(dir.path))
      if (where.named !== false)
        yield* Effect.promise(() =>
          Bun.write(path.join(dir.path, "opencode.json"), JSON.stringify({ memory: { project } })),
        )
      const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({ location, model: parentModel })
      yield* withSubagent(parent.location)
      const locations = yield* LocationServiceMap.Service
      const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
      const base = `/pacer/v1/memory/${project}`
      const make = (title: string, parentID?: string) =>
        Effect.promise(() => store("POST", `${base}/tasks`, { title, parent: parentID ?? null, by: maker })).pipe(
          Effect.map((answer) => answer.task),
        )
      const read = (id: string) =>
        Effect.promise(() => store("GET", `${base}/tasks/${id}`)).pipe(Effect.map((answer) => answer.task))
      /** What the child does with its task while it runs: the state set right after CPP set it active. */
      const meanwhile = (next: { readonly state: string; readonly note?: string } | undefined) => {
        tasksServer.control.answer = async (request) => {
          const answer = await tasksServer.pass(request)
          if (next && request.path.endsWith("/start"))
            await store("POST", request.path.replace(/\/start$/, "/state"), {
              ...next,
              by: { role: request.pacer["x-pacer-agent"], chat: request.pacer["x-pacer-chat"] },
            })
          return answer
        }
      }
      const run = (input: Record<string, unknown>, id = "call-task-subagent") =>
        executeTool(registry, {
          sessionID: parent.id,
          ...toolIdentity,
          call: { type: "tool-call", id, name: SubagentTool.name, input },
        })
      const children = Effect.gen(function* () {
        const database = yield* Database.Service
        return yield* database.db
          .select({ id: SessionTable.id })
          .from(SessionTable)
          .where(eq(SessionTable.parent_id, parent.id))
          .all()
          .pipe(Effect.orDie)
      })
      return { sessions, parent, make, read, meanwhile, run, children, base }
    })
    const withDir = <A, E, R>(body: (dir: { readonly path: string }) => Effect.Effect<A, E, R>) =>
      Effect.acquireRelease(
        Effect.promise(() => tmpdir()),
        (dir) =>
          Effect.promise(() => dir[Symbol.asyncDispose]()).pipe(
            Effect.ensuring(
              Effect.sync(() => {
                tasksServer.reset()
                tasksAt.origin = tasksServer.origin
              }),
            ),
          ),
      ).pipe(Effect.flatMap(body))

    tasksIt.live(
      "a child started with taskID is inside the task, which is active in its name before its first step",
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const h = yield* prepare(dir)
            const task = yield* h.make("Move the checks")
            const bus = yield* Bus.Service
            // The child's prompt is admitted only after its task is active: its first step comes after that.
            const before: string[] = []
            yield* bus.project(SessionEvent.InboxEnqueued, (event) =>
              Effect.sync(() => {
                if (event.data.sessionID === h.parent.id) return
                before.push(
                  ...tasksServer
                    .calls()
                    .filter((call) => call.path.startsWith(`${h.base}/tasks/${task.id}/`))
                    .map((call) => call.path.slice(`${h.base}/tasks/${task.id}/`.length)),
                )
              }),
            )
            h.meanwhile(undefined)
            const settled = yield* h.run({ agent: "reviewer", description: "checks", prompt: "do it", taskID: task.id })
            const child = yield* h.sessions.get(outputSessionID(settled.metadata))
            expect(settled.content).toEqual([{ type: "text", text: completedOutput(child.id) }])
            expect(child.metadata).toEqual({ memory: { task: task.id } })
            // Asked as the lead, then started as the child.
            expect(before).toEqual(["assign", "start"])
            expect(yield* h.read(task.id)).toMatchObject({
              state: "active",
              worker: { person: "floris", role: "reviewer", chat: child.id },
            })
          }),
        ),
    )

    tasksIt.live("a follow-up refused for its agent leaves the task it names as it was", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const h = yield* prepare(dir)
          const task = yield* h.make("Name the chats")
          const child = yield* h.sessions.create({
            parentID: h.parent.id,
            title: "names",
            agent: Agent.ID.make("fallback"),
          })
          const settled = yield* h.run({
            agent: "reviewer",
            description: "names",
            prompt: "do it",
            sessionID: child.id,
            taskID: task.id,
          })
          expect(settled).toMatchObject({ status: "error", error: { message: expect.stringContaining("Not sent") } })
          expect(yield* h.read(task.id)).toMatchObject({ state: "todo" })
          expect((yield* h.sessions.get(child.id)).metadata).toBeUndefined()
        }),
      ),
    )

    tasksIt.live("reads the task as the parent, and sets it active as the child with its parent's", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const h = yield* prepare(dir)
          const task = yield* h.make("Name the chats")
          h.meanwhile({ state: "done" })
          const settled = yield* h.run({ agent: "reviewer", description: "names", prompt: "do it", taskID: task.id })
          const child = yield* h.sessions.get(outputSessionID(settled.metadata))
          const chats = (sessionID: Session.ID, parentID?: Session.ID) => ({
            "x-pacer-session": PacerSessionID.make(sessionID),
            ...(parentID ? { "x-pacer-parent-session": PacerSessionID.make(parentID) } : {}),
          })
          const calls = tasksServer.calls().filter((call) => call.path.startsWith(`${h.base}/tasks/${task.id}`))
          expect(
            calls.map((call) => [
              call.method,
              call.path.slice(h.base.length),
              Object.fromEntries(Object.entries(call.pacer).filter(([name]) => name.endsWith("session"))),
            ]),
          ).toEqual([
            ["POST", `/tasks/${task.id}/assign`, chats(h.parent.id)],
            ["POST", `/tasks/${task.id}/start`, chats(child.id, h.parent.id)],
            ["GET", `/tasks/${task.id}/ended`, chats(h.parent.id)],
          ])
          expect(calls.every((call) => call.pacer["x-pacer-project"] !== undefined)).toBe(true)
          // Who asks: the lead, then the child as its role and by its own ID.
          expect(calls.map((call) => [call.pacer["x-pacer-agent"], call.pacer["x-pacer-chat"]])).toEqual([
            ["build", h.parent.id],
            ["reviewer", child.id],
            ["build", h.parent.id],
          ])
        }),
      ),
    )

    tasksIt.live("on a subtask's id the child is inside its task and the subtask, and the subtask is active", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const h = yield* prepare(dir)
          const task = yield* h.make("The task")
          const sub = yield* h.make("A part", task.id)
          h.meanwhile(undefined)
          const settled = yield* h.run({ agent: "reviewer", description: "part", prompt: "do it", taskID: sub.id })
          const child = yield* h.sessions.get(outputSessionID(settled.metadata))
          expect(child.metadata).toEqual({ memory: { task: task.id, subtask: sub.id } })
          expect(yield* h.read(sub.id)).toMatchObject({ state: "active", worker: { chat: child.id } })
          expect((yield* h.read(task.id)).state).toBe("todo")
        }),
      ),
    )

    // The overnight tests of 2026-11-15: 2 of 3 leads gave their task's id for one step; the step cannot be told (its
    // own, or the next one: recheck 2 handed a child the lead's own step while it did the next).
    tasksIt.live(
      "on the task's id while its lead is on one of its steps, it is refused with the open steps and no child is made",
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const h = yield* prepare(dir)
            const task = yield* h.make("The task")
            const sub = yield* h.make("A part", task.id)
            const other = yield* h.make("Another part", task.id)
            yield* Effect.promise(() =>
              store("POST", `${h.base}/tasks/${sub.id}/state`, {
                state: "active",
                by: { role: "build", chat: h.parent.id, task: task.id, subtask: sub.id },
              }),
            )
            h.meanwhile(undefined)
            const settled = yield* h.run({ agent: "reviewer", description: "part", prompt: "do it", taskID: task.id })
            expect(settled.status).toBe("error")
            // CPP's refusal, in its words.
            expect(settled.error?.message).toBe(`You are on step ${sub.id} of ${task.id} (fake): name the step.`)
            expect(yield* h.children).toEqual([])
            expect(yield* h.read(sub.id)).toMatchObject({ state: "active", worker: { chat: h.parent.id } })
            expect((yield* h.read(other.id)).state).toBe("todo")
            // The step's own id goes ahead.
            const started = yield* h.run({ agent: "reviewer", description: "part", prompt: "do it", taskID: other.id })
            const child = yield* h.sessions.get(outputSessionID(started.metadata))
            expect(child.metadata).toEqual({ memory: { task: task.id, subtask: other.id } })
          }),
        ),
    )

    tasksIt.live("an unknown task id is refused and no child is made", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const h = yield* prepare(dir)
          const settled = yield* h.run({ agent: "reviewer", description: "x", prompt: "x", taskID: "000000000000" })
          expect(settled.status).toBe("error")
          expect(settled.error?.message).toBe("No task 000000000000 (fake).")
          expect(yield* h.children).toEqual([])
        }),
      ),
    )

    // The lead's call of 2026-11-28 ~01:43 CET (workspace task ty33nrb3v69n): CPP's start hung, and the lead read that
    // the work went on without memory while nothing had been sent.
    const failed = (call: string, id: string, reason: string) =>
      `Nothing was sent to the subagent: ${call} failed (${reason}). Send it again, or send it without taskID and tell the subagent to set task ${id} active itself.`
    /** What the child got: its queued and its delivered messages. */
    const received = (sessions: Session.Interface, id: Session.ID) =>
      Effect.all([sessions.inbox(id), sessions.context(id)]).pipe(Effect.map((both) => both.flat()))
    /** CPP's answer to the requests whose path ends with `suffix` waits until released, then is a 503 or `then`'s. */
    const stall = (
      suffix: string,
      then: (request: Parameters<typeof tasksServer.pass>[0]) => Response | Promise<Response> = () =>
        Response.json({ error: { type: "unavailable", message: "too late" } }, { status: 503 }),
    ) => {
      const gate = Promise.withResolvers<void>()
      tasksServer.control.answer = async (request) => {
        if (!request.path.endsWith(suffix)) return tasksServer.pass(request)
        await gate.promise
        return then(request)
      }
      return gate.resolve
    }

    /** The assign of a call on task `id` waits for CPP until PacerHttp's 10 s are over, its start until its own 45 s. */
    const late = Effect.fnUntraced(function* (
      h: Effect.Success<ReturnType<typeof prepare>>,
      id: string,
      call: "assign" | "start",
    ) {
      const release = stall(`/${call}`)
      const fiber = yield* h
        .run({ agent: "reviewer", description: "late", prompt: "do it", taskID: id }, `call-late-${call}`)
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* poll(`the ${call} request arrived`, () =>
        tasksServer.calls().some((item) => item.path === `${h.base}/tasks/${id}/${call}`),
      )
      yield* TestClock.adjust(call === "assign" ? "10 seconds" : "45 seconds")
      const settled = yield* Fiber.join(fiber)
      release()
      return settled
    })
    /** A call whose start CPP answers with `then` 30 s after it came, as while it checks the work against the rulings. */
    const checked = Effect.fnUntraced(function* (
      h: Effect.Success<ReturnType<typeof prepare>>,
      id: string,
      then: Parameters<typeof stall>[1],
    ) {
      const release = stall("/start", then)
      const fiber = yield* h
        .run({ agent: "reviewer", description: "checked", prompt: "do it", taskID: id }, "call-checked")
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* poll("the start request arrived", () =>
        tasksServer.calls().some((item) => item.path === `${h.base}/tasks/${id}/start`),
      )
      yield* TestClock.adjust("30 seconds")
      for (const child of yield* h.children) expect(yield* received(h.sessions, child.id)).toEqual([])
      release()
      return yield* Fiber.join(fiber)
    })
    /** An address where nothing listens. */
    const nowhere = Effect.promise(async () => {
      const away = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response() })
      const origin = `http://127.0.0.1:${away.port}`
      await away.stop(true)
      return origin
    })
    /** The words for `call` with the network's reason, whose wording is the runtime's; it names the address. */
    const unreachable = (message: string | undefined, call: string, id: string, address: string) => {
      const shape = /^Nothing was sent to the subagent: .+? failed \((CLIProxyPacer is unreachable: .+)\)\. Send/
      expect(message).toMatch(shape)
      const reason = message?.match(shape)?.[1] ?? ""
      expect(reason).toContain(address)
      expect(message).toBe(failed(call, id, reason))
    }

    tasksIt.effect(
      "when CPP does not answer the assign in time, the lead is told so, why and the way on; no child",
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const h = yield* prepare(dir)
            const task = yield* h.make("Waits on CPP")
            const settled = yield* late(h, task.id, "assign")
            expect(settled.status).toBe("error")
            expect(settled.error?.message).toBe(
              failed(`assigning task ${task.id} to it`, task.id, "CLIProxyPacer is unreachable: no answer within 10s"),
            )
            expect(yield* h.children).toEqual([])
            expect(tasksServer.calls().some((item) => item.path === `${h.base}/tasks/${task.id}/start`)).toBe(false)
            expect((yield* h.read(task.id)).state).toBe("todo")
          }),
        ),
    )

    tasksIt.effect(
      "when CPP does not answer the start in time, the lead is told so, why and the way on; the child made gets nothing",
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const h = yield* prepare(dir)
            const task = yield* h.make("Waits on CPP")
            const settled = yield* late(h, task.id, "start")
            expect(settled.status).toBe("error")
            expect(settled.error?.message).toBe(
              failed(
                `setting task ${task.id} active for it`,
                task.id,
                "CLIProxyPacer is unreachable: no answer within 45s",
              ),
            )
            // The child's session was made before the start; it got no message.
            const made = yield* h.children
            expect(made).toHaveLength(1)
            for (const child of made) expect(yield* received(h.sessions, child.id)).toEqual([])
            expect((yield* h.read(task.id)).state).toBe("todo")
          }),
        ),
    )

    tasksIt.effect("a start CPP answers after 30 s is a start like any other", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const h = yield* prepare(dir)
          const task = yield* h.make("Checked for a while")
          const settled = yield* checked(h, task.id, tasksServer.pass)
          expect(settled.error).toBeUndefined()
          const child = outputSessionID(settled.metadata)
          expect(settled.content).toEqual([{ type: "text", text: completedOutput(child) }])
          expect(yield* h.children).toEqual([{ id: child }])
          expect(yield* h.read(task.id)).toMatchObject({ state: "active", worker: { chat: child } })
          expect(tasksServer.calls().filter((item) => item.path === `${h.base}/tasks/${task.id}/start`)).toHaveLength(1)
        }),
      ),
    )

    tasksIt.effect("a start CPP holds after 30 s is told in CPP's words, and the child made gets nothing", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const h = yield* prepare(dir)
          const task = yield* h.make("Ruled out")
          const words = "Not started: the person ruled this out (fake)."
          const settled = yield* checked(h, task.id, () =>
            Response.json({ text: words, error: { code: "held", message: "held" }, place: null }),
          )
          expect(settled.status).toBe("error")
          expect(settled.error?.message).toBe(words)
          const made = yield* h.children
          expect(made).toHaveLength(1)
          for (const child of made) expect(yield* received(h.sessions, child.id)).toEqual([])
        }),
      ),
    )

    tasksIt.effect(
      "a start whose answer comes after its call ended starts nothing, and the call sent again starts one child",
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const h = yield* prepare(dir)
            const task = yield* h.make("Answered too late")
            const input = { agent: "reviewer", description: "again", prompt: "do it", taskID: task.id }
            const starts = () => tasksServer.calls().filter((item) => item.path === `${h.base}/tasks/${task.id}/start`)
            const answered = Promise.withResolvers<void>()
            const release = stall("/start", async (request) => {
              const answer = await tasksServer.pass(request)
              answered.resolve()
              return answer
            })
            const fiber = yield* h.run(input, "call-stopped").pipe(Effect.forkChild({ startImmediately: true }))
            yield* poll("the start request arrived", () => starts().length === 1)
            // The person stops the call while it waits.
            yield* TestClock.adjust("20 seconds")
            yield* Fiber.interrupt(fiber)
            const [first] = yield* h.children
            release()
            yield* Effect.promise(() => answered.promise)
            expect(yield* h.read(task.id)).toMatchObject({ state: "active", worker: { chat: first!.id } })
            expect(yield* received(h.sessions, first!.id)).toEqual([])

            const settled = yield* h.run(input, "call-again")
            const second = outputSessionID(settled.metadata)
            expect(second).not.toBe(first!.id)
            expect(settled.content).toEqual([{ type: "text", text: completedOutput(second) }])
            expect(yield* h.read(task.id)).toMatchObject({ state: "active", worker: { chat: second } })
            expect(yield* received(h.sessions, first!.id)).toEqual([])
            expect(yield* h.children).toHaveLength(2)
            expect(starts()).toHaveLength(2)
          }),
        ),
    )

    tasksIt.live("when CPP is unreachable at the assign, the lead is told so, why and the way on; no child", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const h = yield* prepare(dir)
          const task = yield* h.make("CPP is away")
          tasksAt.origin = yield* nowhere
          const settled = yield* h.run({ agent: "reviewer", description: "away", prompt: "do it", taskID: task.id })
          expect(settled.status).toBe("error")
          unreachable(settled.error?.message, `assigning task ${task.id} to it`, task.id, tasksAt.origin)
          expect(yield* h.children).toEqual([])
        }),
      ),
    )

    tasksIt.live(
      "when CPP is unreachable or busy at the start, the lead is told so, why and the way on; the children made get nothing",
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const h = yield* prepare(dir)
            const task = yield* h.make("CPP is away")
            const input = { agent: "reviewer", description: "away", prompt: "do it", taskID: task.id }
            const address = yield* nowhere
            // CPP goes away between the assign and the start.
            tasksServer.control.answer = async (request) => {
              const answer = await tasksServer.pass(request)
              if (request.path.endsWith("/assign")) tasksAt.origin = address
              return answer
            }
            const away = yield* h.run(input, "call-away-start")
            expect(away.status).toBe("error")
            unreachable(away.error?.message, `setting task ${task.id} active for it`, task.id, address)

            tasksAt.origin = tasksServer.origin
            tasksServer.control.answer = (request) =>
              request.path.endsWith("/start")
                ? Response.json(
                    { error: { type: "busy", message: "no free turn" } },
                    { status: 503, headers: { "retry-after": "1" } },
                  )
                : tasksServer.pass(request)
            const busy = yield* h.run(input, "call-busy-start")
            expect(busy.status).toBe("error")
            expect(busy.error?.message).toBe(
              failed(`setting task ${task.id} active for it`, task.id, "CLIProxyPacer is unreachable: no free turn"),
            )

            const made = yield* h.children
            expect(made).toHaveLength(2)
            for (const child of made) expect(yield* received(h.sessions, child.id)).toEqual([])
            expect((yield* h.read(task.id)).state).toBe("todo")
          }),
        ),
    )

    tasksIt.live("CPP's own refusal of the start keeps its words", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const h = yield* prepare(dir)
          const task = yield* h.make("Refused at the start")
          const input = { agent: "reviewer", description: "refused", prompt: "do it", taskID: task.id }
          const answers: ReadonlyArray<readonly [() => Response, string]> = [
            [
              () =>
                Response.json({ text: "Not now (fake).", error: { code: "refused", message: "not now" }, place: null }),
              "Not now (fake).",
            ],
            [
              () => Response.json({ error: { type: "not_found", message: "no such task" } }, { status: 404 }),
              `There is no task ${task.id} in this project's memory.`,
            ],
            [
              () =>
                Response.json({ error: { type: "invalid_request", message: "Not a step (fake)." } }, { status: 409 }),
              "Not a step (fake).",
            ],
          ]
          for (const [index, [answer, words]] of answers.entries()) {
            tasksServer.control.answer = (request) =>
              request.path.endsWith("/start") ? answer() : tasksServer.pass(request)
            const settled = yield* h.run(input, `call-refused-${index}`)
            expect(settled.status).toBe("error")
            expect(settled.error?.message).toBe(words)
          }
        }),
      ),
    )

    tasksIt.live("a chat outside git is told it has no task board, memory.project notwithstanding; no child", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const h = yield* prepare(dir, { git: false })
          const asked = tasksServer.received.length
          const settled = yield* h.run({ agent: "reviewer", description: "x", prompt: "x", taskID: "k3f9x2m7q4tz" })
          expect(settled.status).toBe("error")
          expect(settled.error?.message).toBe(
            "There is no task k3f9x2m7q4tz, so no subagent was started. This chat's folder is not in a git repository, so it has no project, memory or task board. A chat started inside a git repository has one.",
          )
          expect(yield* h.children).toEqual([])
          expect(tasksServer.received.slice(asked).filter((item) => item.path.includes("/tasks/"))).toEqual([])
        }),
      ),
    )

    tasksIt.live("a chat in a repository without a commit or a remote is told so; no child", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const h = yield* prepare(dir, { named: false })
          const settled = yield* h.run({ agent: "reviewer", description: "x", prompt: "x", taskID: "k3f9x2m7q4tz" })
          expect(settled.status).toBe("error")
          expect(settled.error?.message).toBe(
            "There is no task k3f9x2m7q4tz, so no subagent was started. This chat's git repository has no commit and no remote yet, so it has no project, memory or task board. It gets one with its first commit, or the setting memory.project can name one.",
          )
          expect(yield* h.children).toEqual([])
        }),
      ),
    )

    tasksIt.live(
      "the maker's answer ends with the task's state when it is blocked, review or done, and not when active",
      () =>
        withDir((dir) =>
          Effect.gen(function* () {
            const h = yield* prepare(dir)
            for (const [next, line] of [
              [{ state: "blocked", note: "the file is not there" }, (id: string) => `Task ${id} is blocked (fake).`],
              [{ state: "review" }, (id: string) => `Task ${id} is review (fake).`],
              [{ state: "done", note: "merged" }, (id: string) => `Task ${id} is done (fake).`],
              [undefined, undefined],
            ] as const) {
              const task = yield* h.make(`Ends ${next?.state ?? "active"}`)
              h.meanwhile(next)
              const settled = yield* h.run(
                { agent: "reviewer", description: "work", prompt: "do it", taskID: task.id },
                `call-${next?.state ?? "active"}`,
              )
              const childID = outputSessionID(settled.metadata)
              expect(settled.content).toEqual([
                {
                  type: "text",
                  text: line
                    ? `<subagent sessionID="${childID}" state="completed">\n${childText}\n${line(task.id)}\n</subagent>`
                    : completedOutput(childID),
                },
              ])
            }
          }),
        ),
    )

    tasksReportIt.live("a background child's notice ends with the task's state", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const h = yield* prepare(dir)
          const task = yield* h.make("In the background")
          const bus = yield* Bus.Service
          const admitted = yield* bus.subscribe(SessionEvent.InboxEnqueued).pipe(
            Stream.filter((event) => event.data.sessionID === h.parent.id && event.data.item.type === "synthetic"),
            Stream.take(1),
            Stream.runCollect,
            Effect.forkScoped({ startImmediately: true }),
          )
          h.meanwhile({ state: "review", note: "ready" })
          const settled = yield* h.run({
            agent: "reviewer",
            description: "background work",
            prompt: "do it",
            taskID: task.id,
            background: true,
          })
          const childID = outputSessionID(settled.metadata)
          const admission = Array.from(yield* Fiber.join(admitted))[0]
          if (admission?.data.item.type !== "synthetic") return yield* Effect.die("Expected synthetic inbox item")
          expect(admission.data.item.payload.text).toBe(
            `<background-result kind="subagent" sessionID="${childID}" state="completed" description="background work">\n${childText}\nTask ${task.id} is review (fake).\n</background-result>`,
          )
        }),
      ),
    )

    tasksIt.live("a child started without taskID inherits its parent's task, and nothing is set or added", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const h = yield* prepare(dir)
          const task = yield* h.make("The parent's task")
          yield* h.sessions.setMetadata({ sessionID: h.parent.id, metadata: { memory: { task: task.id } } })
          h.meanwhile(undefined)
          const settled = yield* h.run({ agent: "reviewer", description: "helper", prompt: "help" })
          const child = yield* h.sessions.get(outputSessionID(settled.metadata))
          expect(child.metadata).toEqual({ memory: { task: task.id } })
          expect(settled.content).toEqual([{ type: "text", text: completedOutput(child.id) }])
          expect((yield* h.read(task.id)).state).toBe("todo")
          expect(tasksServer.calls().filter((call) => call.path.includes(task.id))).toEqual([])
        }),
      ),
    )

    tasksIt.live("a child continued with a taskID moves into that task, active in its name, as a new child does", () =>
      withDir((dir) =>
        Effect.gen(function* () {
          const h = yield* prepare(dir)
          const first = yield* h.make("The first job")
          const second = yield* h.make("The next job")
          h.meanwhile(undefined)
          const started = yield* h.run({ agent: "reviewer", description: "job", prompt: "do it", taskID: first.id })
          const id = outputSessionID(started.metadata)
          const settled = yield* h.run(
            { agent: "reviewer", description: "job", prompt: "now this", sessionID: id, taskID: second.id },
            "call-task-subagent-2",
          )
          expect(outputSessionID(settled.metadata)).toBe(id)
          expect((yield* h.sessions.get(id)).metadata).toEqual({ memory: { task: second.id } })
          expect(
            tasksServer
              .calls()
              .filter((call) => call.path.startsWith(`${h.base}/tasks/${second.id}/`))
              .map((call) => call.path.slice(`${h.base}/tasks/${second.id}/`.length)),
          ).toEqual(["assign", "start", "ended"])
          expect(yield* h.read(second.id)).toMatchObject({
            state: "active",
            worker: { person: "floris", role: "reviewer", chat: id },
          })
        }),
      ),
    )
  })
})

/** A parent with the subagent tool registered, its child calls, and every synthetic notice it received. */
const reportingFixture = () =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({ location, model: parentModel })
    yield* withSubagent(parent.location)
    const locations = yield* LocationServiceMap.Service
    const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
    const call = (id: string, input: Record<string, unknown> = {}) =>
      executeTool(registry, {
        sessionID: parent.id,
        ...toolIdentity,
        call: {
          type: "tool-call" as const,
          id,
          name: SubagentTool.name,
          input: { background: true, agent: "reviewer", description: "review", prompt: "review this", ...input },
        },
      })
    // A notice is either still queued or already delivered to the parent; count both.
    const notices = Effect.gen(function* () {
      const pending = (yield* sessions.inbox(parent.id)).flatMap((item) =>
        item.type === "synthetic" ? [{ text: item.payload.text, metadata: item.payload.metadata }] : [],
      )
      const delivered = (yield* sessions.context(parent.id)).flatMap((message) =>
        message.type === "synthetic" ? [{ text: message.text, metadata: message.metadata }] : [],
      )
      return [...pending, ...delivered]
    })
    return { parent, sessions, call, notices }
  })

// Workspace spec nested-agents, section 2: an agent's caps count its chat's children working now, itself or through a
// chat below it, and stop only its own starts and follow-ups through the subagent tool.
// openforge (the workspace's task apwm0ahjafbz): a refused start says why and which subagents the caller may start.
describe("SubagentTool refusals", () => {
  /** The caller's rules: every subagent denied but those it names. */
  const only = (location: Location.Ref, allowed: ReadonlyArray<string>, message?: string) =>
    Effect.gen(function* () {
      const locations = yield* LocationServiceMap.Service
      yield* Agent.Service.use((agents) =>
        agents.transform((editor) =>
          editor.update(toolIdentity.agent, (agent) => {
            agent.permissions.push({
              action: "subagent",
              resource: "*",
              effect: "deny",
              ...(message === undefined ? {} : { message }),
            })
            for (const id of allowed) agent.permissions.push({ action: "subagent", resource: id, effect: "allow" })
          }),
        ),
      ).pipe(Effect.provide(locations.get(location)))
    })
  const start = (agent: string, allowed: ReadonlyArray<string>, message?: string) =>
    tmpdirScoped().pipe(
      Effect.flatMap((dir) =>
        Effect.gen(function* () {
          const parent = yield* (yield* Session.Service).create({
            location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
          })
          yield* withSubagent(parent.location)
          yield* only(parent.location, allowed, message)
          const locations = yield* LocationServiceMap.Service
          const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
          return yield* executeTool(registry, {
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: `call-refused-${agent}`,
              name: SubagentTool.name,
              input: { agent, description: "refused", prompt: "should fail" },
            },
          })
        }),
      ),
    )

  it.live("a denied agent: the rule that denies it, and the subagents the caller may start", () =>
    Effect.gen(function* () {
      expect(yield* start("fallback", ["reviewer"])).toEqual({
        status: "error",
        error: {
          type: "permission.rejected",
          message:
            "Permission denied: subagent `fallback`. The rule `subagent *: deny` refuses it. You may start: reviewer.",
        },
      })
      expect(yield* start("fallback", [])).toEqual({
        status: "error",
        error: {
          type: "permission.rejected",
          message:
            "Permission denied: subagent `fallback`. The rule `subagent *: deny` refuses it. You may start no subagent: do this work yourself.",
        },
      })
      // The rule's own message comes last (workspace spec `docs/specs/rule-messages.md`).
      expect((yield* start("fallback", ["reviewer"], "Reviews only.")).error?.message).toBe(
        "Permission denied: subagent `fallback`. The rule `subagent *: deny` refuses it. You may start: reviewer. Reviews only.",
      )
    }),
  )

  it.live("an unknown agent, and a primary one, name the subagents the caller may start", () =>
    Effect.gen(function* () {
      expect(yield* start("nobody", ["reviewer", "fallback"])).toEqual({
        status: "error",
        error: { type: "tool.execution", message: "Unknown agent: nobody. You may start: fallback, reviewer." },
      })
      expect(yield* start("primary", ["reviewer"])).toEqual({
        status: "error",
        error: {
          type: "tool.execution",
          message: "Agent primary is a primary agent and cannot run as a subagent. You may start: reviewer.",
        },
      })
    }),
  )
})

// The owner, 24 Dec 2026: "build a switch for models and providers that will deny it being started by another agent" (the
// workspace's task 9fycf86rnkvv). CLIProxyPacer refuses the request; the tool says so before it makes a chat.
describe("SubagentTool with a model closed to agents", () => {
  const catalog = closedCatalog("shut-1")
  const closedIt = testEffect(
    AppNodeBuilder.build(nodes, [
      ...replacements,
      PluginSupervisor.node.replace(subagentPluginSupervisor),
      PacerModels.node.replace(catalog.layer),
    ]),
  )
  const pacer = (id: string) =>
    Model.Ref.make({ id: Model.ID.make(id), providerID: Provider.ID.make("cliproxypacer") })
  const refusal = (message: string) => ({
    status: "error",
    error: { type: "tool.execution", message },
    metadata: ToolRefusal.metadata("closed model"),
  })
  const why = "Shut 1 is closed to agents: only a chat the person starts can use it."
  const setup = Effect.gen(function* () {
    catalog.state.opened = false
    catalog.state.closed = true
    catalog.state.reads = 0
    const dir = yield* tmpdirScoped()
    const sessions = yield* Session.Service
    // The person's own chat may run on it; what it starts may not.
    const parent = yield* sessions.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
      model: pacer("shut-1"),
    })
    yield* withSubagent(parent.location)
    const locations = yield* LocationServiceMap.Service
    const place = locations.get(parent.location)
    yield* Provider.Service.use((providers) =>
      providers.transform((editor) => {
        for (const id of ["shut-1", "open-1"]) editor.models.update(pacer(id).providerID, pacer(id).id, () => {})
      }),
    ).pipe(Effect.provide(place))
    const registry = yield* Tool.Service.pipe(Effect.provide(place))
    // `executeTool` leaves out a failure's metadata, which holds the refusal's mark.
    const call = (id: string, input: Record<string, unknown>) =>
      registry.snapshot(undefined).pipe(
        Effect.flatMap((tools) =>
          tools.execute({
            sessionID: parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id,
              name: SubagentTool.name,
              input: { background: true, agent: "reviewer", description: "review", prompt: "review this", ...input },
            },
          }),
        ),
        Effect.map((result) => ({ status: "completed" as const, ...result })),
        Effect.catchTag("Tool.Error", (failure) =>
          Effect.succeed({ status: "error" as const, error: toSessionError(failure), metadata: failure.metadata }),
        ),
      )
    const children = sessions.list({ parentID: parent.id }).pipe(Effect.map((page) => page.data))
    return { sessions, call, children }
  })

  closedIt.live("starts no chat on it, whether the caller names it or the chat would inherit it", () =>
    Effect.gen(function* () {
      const { call, children } = yield* setup
      expect(yield* call("call-named", { model: "cliproxypacer/shut-1" })).toMatchObject(
        refusal(`Not started: ${why} Leave out model, or name one the models tool lists.`),
      )
      // `fallback` has no model of its own, so it would run on its parent's.
      expect(yield* call("call-inherited", { agent: "fallback" })).toMatchObject(
        refusal(`Not started: ${why} Name another model, one the models tool lists, or do this work yourself.`),
      )
      expect(yield* children).toEqual([])
      // Any other model starts as ever, and costs no read of the list.
      catalog.state.reads = 0
      expect(yield* call("call-open", { agent: "fallback", model: "cliproxypacer/open-1" })).toMatchObject({
        status: "completed",
      })
      expect(yield* call("call-own", {})).toMatchObject({ status: "completed" })
      expect(catalog.state.reads).toBe(0)
    }),
  )

  closedIt.live("sends nothing to a chat that runs on it, nor switches one to it", () =>
    Effect.gen(function* () {
      const { sessions, call, children } = yield* setup
      yield* call("call-start", {})
      const child = (yield* children)[0]!
      expect(yield* call("call-switch", { sessionID: child.id, model: "cliproxypacer/shut-1" })).toMatchObject(
        refusal(`Not sent: ${why} Leave out model, or name one the models tool lists.`),
      )
      expect(child.model).toMatchObject(childModel)
      expect((yield* sessions.get(child.id)).model).toEqual(child.model)
      yield* sessions.switchModel({ sessionID: child.id, model: pacer("shut-1") })
      expect(yield* call("call-follow-up", { sessionID: child.id })).toMatchObject(
        refusal(`Not sent: ${why} Name another model, one the models tool lists, or do this work yourself.`),
      )
      expect(yield* call("call-moved", { sessionID: child.id, model: "cliproxypacer/open-1" })).toMatchObject({
        status: "completed",
      })
    }),
  )

  closedIt.live("starts one once the person has opened it, though the list read last says closed", () =>
    Effect.gen(function* () {
      const { call } = yield* setup
      catalog.state.opened = true
      expect(yield* call("call-opened", { model: "cliproxypacer/shut-1" })).toMatchObject({ status: "completed" })
      expect(catalog.state.reads).toBe(1)
    }),
  )
})

describe("SubagentTool with a model by another name, and one that is out", () => {
  const namedIt = testEffect(
    AppNodeBuilder.build(nodes, [
      ...replacements,
      PluginSupervisor.node.replace(subagentPluginSupervisor),
      SessionNamedModel.node.replace(
        Layer.succeed(
          SessionNamedModel.Service,
          SessionNamedModel.Service.of({
            wait: () => Effect.succeed(undefined),
            own: (asked) => Effect.succeed(asked.id === "old" ? overrideModel : undefined),
            why: (_, asked) => Effect.succeed(asked.id === "gone" ? "OUT, no end known: a reason" : undefined),
          }),
        ),
      ),
    ]),
  )
  namedIt.live("starts the chat on the model the name stands for, and says why one isn't there", () =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const sessions = yield* Session.Service
      const parent = yield* sessions.create({
        location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
        model: parentModel,
      })
      yield* withSubagent(parent.location)
      const locations = yield* LocationServiceMap.Service
      const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(parent.location)))
      const call = (id: string, model: string) =>
        executeTool(registry, {
          sessionID: parent.id,
          ...toolIdentity,
          call: {
            type: "tool-call" as const,
            id,
            name: SubagentTool.name,
            input: { background: true, agent: "reviewer", description: "review", prompt: "review this", model },
          },
        })
      const spawned = yield* call("call-old", "test/old")
      expect(yield* sessions.get(outputSessionID(spawned.metadata))).toMatchObject({ model: overrideModel })
      expect(yield* call("call-gone", "test/gone")).toEqual({
        status: "error",
        error: {
          type: "tool.execution",
          message:
            'Model "test/gone" is not available. OUT, no end known: a reason. Use the models tool to see what is available.',
        },
      })
    }),
  )
})

// On 24 Dec 2026 a lead's message for one helper named another's chat, which went on as the first one's agent and lost its
// whole cache (the workspace's task eh82shdh0whc).
describe("SubagentTool follow-ups naming another agent than the chat's", () => {
  /** A lead with a chat for each `[title, agent]`; each call is a message of its own, unless it names one. */
  const lead = Effect.fnUntraced(function* (
    chats: ReadonlyArray<readonly [title: string, agent: string]>,
    options: { readonly model?: Model.Ref; readonly subagents?: ConfigAgent.Subagents } = {},
  ) {
    const dir = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
    const sessions = yield* Session.Service
    const parent = yield* sessions.create({ location, agent: Agent.ID.make("lead"), model: parentModel })
    yield* withSubagent(location)
    yield* withTree(location, options.subagents ? { lead: options.subagents } : {})
    const children = yield* Effect.forEach(chats, ([title, agent]) =>
      sessions.create({
        parentID: parent.id,
        title,
        agent: Agent.ID.make(agent),
        model: options.model ?? parentModel,
      }),
    )
    const registry = yield* Tool.Service.pipe(Effect.provide((yield* LocationServiceMap.Service).get(location)))
    const call = (
      sessionID: Session.ID,
      agent: string,
      input: Record<string, unknown> = {},
      messageID = SessionMessage.ID.create(),
    ) =>
      executeTool(registry, {
        sessionID: parent.id,
        ...toolIdentity,
        messageID,
        call: {
          type: "tool-call",
          id: `call-${messageID}`,
          name: SubagentTool.name,
          input: { background: true, agent, description: "go on", prompt: "Go on.", sessionID, ...input },
        },
      })
    /** The chat's agent and model, and how many messages it was sent. */
    const state = Effect.fnUntraced(function* (sessionID: Session.ID) {
      const session = yield* sessions.get(sessionID)
      return { agent: session.agent, model: session.model, sent: (yield* sessions.inbox(sessionID)).length }
    })
    return { sessions, parent, children, call, state }
  })
  const refusal = { status: "error", error: { message: expect.stringContaining("Not sent, and nothing changed") } }
  const sent = { status: "completed", output: { status: "running" } }

  it.live("is refused and changes nothing, saying whose chat it is, which were meant and how to go on", () =>
    Effect.gen(function* () {
      // Every place for a reviewer is taken: the refusal comes before the caps, and takes none.
      const h = yield* lead(
        [
          ["Stage 3", "stager"],
          ["Review 1", "reviewer"],
          ["Review 2", "reviewer"],
          ["Review 3", "reviewer"],
          ["Review 4", "reviewer"],
        ],
        { subagents: { roles: { reviewer: 1 } } },
      )
      const [stage, , second, third, fourth] = h.children
      working.add(fourth!.id)
      yield* Effect.addFinalizer(() => Effect.sync(() => working.clear()))
      const database = yield* Database.Service
      yield* Effect.forEach(h.children, (child, index) =>
        database.db
          .update(SessionTable)
          .set({ time_updated: 1_000 + index })
          .where(eq(SessionTable.id, child.id))
          .run()
          .pipe(Effect.orDie),
      )
      expect(yield* h.call(stage!.id, "reviewer")).toEqual({
        status: "error",
        error: {
          type: "tool.execution",
          message: `Not sent, and nothing changed: ${stage!.id} is "Stage 3", which runs as stager, not reviewer. Your reviewer chats, last used first: "Review 4" (${fourth!.id}), "Review 3" (${third!.id}), "Review 2" (${second!.id}). To go on with "Stage 3", name the agent stager. Only to make it a reviewer for good, which has it read its whole chat anew, send this same call once more.`,
        },
      })
      expect(yield* h.state(stage!.id)).toMatchObject({ agent: Agent.ID.make("stager"), model: parentModel, sent: 0 })
      expect(yield* h.call(stage!.id, "stager")).toMatchObject(sent)
      expect(yield* h.state(stage!.id)).toMatchObject({ agent: Agent.ID.make("stager"), model: parentModel, sent: 1 })
    }).pipe(Effect.scoped),
  )

  it.live("names no chat when the caller has none of that agent, and is marked as refused by design", () =>
    Effect.gen(function* () {
      const h = yield* lead([["Stage 3", "stager"]])
      const registry = yield* Tool.Service.pipe(
        Effect.provide((yield* LocationServiceMap.Service).get(h.parent.location)),
      )
      const failure = yield* registry.snapshot().pipe(
        Effect.flatMap((tools) =>
          tools.execute({
            sessionID: h.parent.id,
            ...toolIdentity,
            call: {
              type: "tool-call",
              id: "call-other-agent",
              name: SubagentTool.name,
              input: { agent: "worker", description: "go on", prompt: "Go on.", sessionID: h.children[0]!.id },
            },
          }),
        ),
        Effect.flip,
      )
      expect(failure).toMatchObject({
        message: expect.stringContaining("You have no worker chat: omit sessionID to start one."),
        metadata: { refused: "other agent" },
      })
    }).pipe(Effect.scoped),
  )

  it.live("switches the chat when the same call comes in a later message, once", () =>
    Effect.gen(function* () {
      const h = yield* lead([
        ["Stage 3", "stager"],
        ["Stage 4", "stager"],
      ])
      const [stage, other] = h.children
      const message = SessionMessage.ID.create()
      // Twice in one message is one slip, and another chat or agent is another one.
      expect(yield* h.call(stage!.id, "reviewer", {}, message)).toMatchObject(refusal)
      expect(yield* h.call(stage!.id, "reviewer", {}, message)).toMatchObject(refusal)
      expect(yield* h.call(other!.id, "reviewer")).toMatchObject(refusal)
      expect(yield* h.call(stage!.id, "worker")).toMatchObject(refusal)
      expect(yield* h.state(stage!.id)).toMatchObject({ agent: "stager", sent: 0 })

      expect(yield* h.call(stage!.id, "reviewer")).toMatchObject({
        ...sent,
        content: [{ type: "text", text: expect.stringMatching(/\nIt now runs as reviewer\.$/) }],
      })
      expect(yield* h.state(stage!.id)).toMatchObject({ agent: Agent.ID.make("reviewer"), model: childModel, sent: 1 })

      // Back again is a switch of its own. An agent without a model of its own keeps the chat's.
      expect(yield* h.call(stage!.id, "stager")).toMatchObject(refusal)
      expect(yield* h.call(stage!.id, "stager")).toMatchObject(sent)
      expect(yield* h.state(stage!.id)).toMatchObject({ agent: Agent.ID.make("stager"), model: childModel, sent: 2 })
      expect(yield* h.call(stage!.id, "reviewer")).toMatchObject(refusal)
    }).pipe(Effect.scoped),
  )

  it.live("is refused again once the caller wrote to another chat, as it had meant that one", () =>
    Effect.gen(function* () {
      const h = yield* lead([
        ["Stage 3", "stager"],
        ["Review 1", "reviewer"],
      ])
      const [stage, review] = h.children
      expect(yield* h.call(stage!.id, "reviewer")).toMatchObject(refusal)
      expect(yield* h.call(review!.id, "reviewer")).toMatchObject(sent)
      expect(yield* h.call(stage!.id, "reviewer")).toMatchObject(refusal)
      expect(yield* h.state(stage!.id)).toMatchObject({ agent: "stager", sent: 0 })
    }).pipe(Effect.scoped),
  )

  it.live("switches a chat whose agent is gone at once, and says so", () =>
    Effect.gen(function* () {
      const h = yield* lead([["Stage 3", "set-builder"]])
      const chat = h.children[0]!.id
      expect(yield* h.call(chat, "stager")).toMatchObject({
        ...sent,
        content: [
          {
            type: "text",
            text: expect.stringMatching(/\nIt now runs as stager, as there is no agent set-builder any more\.$/),
          },
        ],
      })
      expect(yield* h.state(chat)).toMatchObject({ agent: "stager", sent: 1 })
    }).pipe(Effect.scoped),
  )

  it.live("another model with the chat's own agent is no switch: it is sent at once, on that model", () =>
    Effect.gen(function* () {
      const h = yield* lead([["Stage 3", "stager"]])
      const chat = h.children[0]!.id
      const answer = yield* h.call(chat, "stager", { model: "test/plain" })
      expect(answer).toMatchObject(sent)
      expect(JSON.stringify(answer.content)).not.toContain("It now runs as")
      expect(yield* h.state(chat)).toMatchObject({
        agent: Agent.ID.make("stager"),
        model: Model.Ref.make({ providerID: Provider.ID.make("test"), id: Model.ID.make("plain") }),
        sent: 1,
      })
    }).pipe(Effect.scoped),
  )
})

describe("SubagentTool caps", () => {
  /**
   * A lead with `subagents`, and its children `titles` as stagers; the first `busy` of them working. `agents` names
   * other agents for the parent and its children (a planner and its leads).
   */
  const capsFixture = (
    subagents: ConfigAgent.Subagents,
    titles: ReadonlyArray<string>,
    busy: number,
    agents = { parent: "lead", child: "stager" },
  ) =>
    Effect.gen(function* () {
      const dir = yield* tmpdirScoped()
      const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
      const sessions = yield* Session.Service
      const lead = yield* sessions.create({ location, agent: Agent.ID.make(agents.parent), model: parentModel })
      yield* withSubagent(location)
      yield* withTree(location, { [agents.parent]: subagents })
      const children = yield* Effect.forEach(titles, (title) =>
        sessions.create({ parentID: lead.id, title, agent: Agent.ID.make(agents.child) }),
      )
      children.slice(0, busy).forEach((child) => working.add(child.id))
      yield* Effect.addFinalizer(() => Effect.sync(() => working.clear()))
      const locations = yield* LocationServiceMap.Service
      const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(location)))
      const call = (id: string, input: Record<string, unknown>) =>
        executeTool(registry, {
          sessionID: lead.id,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id,
            name: SubagentTool.name,
            input: { background: true, agent: agents.child, description: "Stage more", prompt: "stage", ...input },
          },
        })
      return { lead, children, sessions, call }
    })

  const full = (children: ReadonlyArray<Session.Info>) =>
    `stager: 3 of 3 working (${children
      .slice(0, 3)
      .map((child) => `"${child.title}" (${child.id})`)
      .join(", ")}): wait for one to end.`

  it.live("with stager: 3, a fourth start is refused naming the three, and a new one starts once one ends", () =>
    Effect.gen(function* () {
      const fixture = yield* capsFixture({ roles: { stager: 3 } }, ["Stage 1", "Stage 2", "Stage 3"], 3)
      expect(yield* fixture.call("call-fourth", {})).toEqual({
        status: "error",
        error: { type: "tool.execution", message: full(fixture.children) },
      })
      expect((yield* fixture.sessions.list({ parentID: fixture.lead.id })).data).toHaveLength(3)

      working.delete(fixture.children[0]!.id)
      expect(yield* fixture.call("call-after", {})).toMatchObject({
        status: "completed",
        output: { status: "running" },
      })
      expect((yield* fixture.sessions.list({ parentID: fixture.lead.id })).data).toHaveLength(4)
    }).pipe(Effect.scoped),
  )

  it.live("a follow-up to an idle stager while three work is refused; one to a working stager joins its run", () =>
    Effect.gen(function* () {
      const fixture = yield* capsFixture({ roles: { stager: 3 } }, ["Stage 1", "Stage 2", "Stage 3", "Idle stage"], 3)
      const idle = fixture.children[3]!
      expect(yield* fixture.call("call-idle", { sessionID: idle.id })).toEqual({
        status: "error",
        error: { type: "tool.execution", message: full(fixture.children) },
      })
      expect(yield* fixture.call("call-working", { sessionID: fixture.children[1]!.id })).toMatchObject({
        status: "completed",
        output: { sessionID: fixture.children[1]!.id },
      })
    }).pipe(Effect.scoped),
  )

  // The workspace's task d1nf3z10qxkw (TheorySnap's issue 8ahn19y669tx): a worker woke from a board notice past its
  // lead's cap. The connection wakes a chat with its news through `SubagentCaps.wake`, which tells it whether there is
  // room: without, it claims only the news no agent caused (the person's verdict, which wakes it at once).
  it.live("news waking that idle stager waits while three work, one wake a chat, and runs once one ends", () =>
    Effect.gen(function* () {
      const fixture = yield* capsFixture({ roles: { stager: 3 } }, ["Stage 1", "Stage 2", "Stage 3", "Idle stage"], 3)
      const idle = fixture.children[3]!
      const caps = yield* SubagentCaps.Service
      const bus = yield* Bus.Service
      woken.length = 0
      const told: Array<[string, boolean]> = []
      const admit =
        (name: string): SubagentCaps.Admit =>
        (room) =>
          Effect.sync(() => void told.push([name, room])).pipe(
            Effect.andThen(
              room
                ? PacerNews.admit(fixture.sessions, idle.id, [
                    {
                      id: `news-${name}`,
                      kind: "note",
                      task: "t1",
                      summary: "A note on task t1",
                      text: "The board's news for this chat (CLIProxyPacer, not the person):\n- lead wrote on your task [t1] 'Stage': \"too dark\".",
                    },
                  ])
                : Effect.void,
            ),
            Effect.orDie,
          )
      yield* caps.wake(idle.id, admit("first"))
      yield* caps.wake(idle.id, admit("second"))
      expect(told).toEqual([
        ["first", false],
        ["second", false],
      ])
      expect(woken).not.toContain(idle.id)
      expect(yield* fixture.sessions.inbox(idle.id)).toEqual([])

      // One ends: once its run is over a place frees, and the wake waiting, the newer, runs with it.
      working.delete(fixture.children[0]!.id)
      yield* bus.publish(SessionEvent.Execution.Succeeded, { sessionID: fixture.children[0]!.id })
      // Until it has woken: the admission is told first, and its news is written and the chat woken after.
      yield* poll("the wake waiting run", () => told.length === 3 && woken.includes(idle.id))
      expect(told[2]).toEqual(["second", true])
      expect(woken).toContain(idle.id)
      expect((yield* fixture.sessions.inbox(idle.id)).map((item) => String(item.id))).toEqual([
        "msg_pacer_news_news-second",
      ])
      // A wake of a stager that works joins its run, at once, while three work.
      working.add(idle.id)
      yield* caps.wake(fixture.children[1]!.id, admit("working"))
      expect(told[3]).toEqual(["working", true])
    }).pipe(Effect.scoped),
  )

  it.live("a wake of a chat that is no subagent, or whose parent has no caps, runs at once", () =>
    Effect.gen(function* () {
      const fixture = yield* capsFixture({}, ["Stage 1", "Stage 2"], 2)
      const caps = yield* SubagentCaps.Service
      const told: Array<[string, boolean]> = []
      const admit =
        (name: string): SubagentCaps.Admit =>
        (room) =>
          Effect.sync(() => void told.push([name, room]))
      yield* caps.wake(fixture.lead.id, admit("lead"))
      yield* caps.wake(fixture.children[0]!.id, admit("stager"))
      expect(told).toEqual([
        ["lead", true],
        ["stager", true],
      ])
    }).pipe(Effect.scoped),
  )

  it.live("two starts side by side while two of three work: one goes, one is refused", () =>
    Effect.gen(function* () {
      const fixture = yield* capsFixture({ roles: { stager: 3 } }, ["Stage 1", "Stage 2"], 2)
      const results = yield* Effect.all(
        [
          fixture.call("call-side-a", { description: "Side A" }),
          fixture.call("call-side-b", { description: "Side B" }),
        ],
        { concurrency: "unbounded" },
      )
      expect(results.map((result) => result.status).toSorted()).toEqual(["completed", "error"])
      expect(results.find((result) => result.status === "error")).toMatchObject({
        error: { message: expect.stringMatching(/^stager: 3 of 3 working \(/) },
      })
    }).pipe(Effect.scoped),
  )

  const planner = { parent: "planner", child: "lead" }
  /** A worker of `lead`, working when `busy`. */
  const worker = (sessions: Session.Interface, lead: Session.Info, busy: boolean) =>
    sessions
      .create({ parentID: lead.id, title: `Worker of ${lead.title}`, agent: Agent.ID.make("worker") })
      .pipe(Effect.tap((child) => Effect.sync(() => busy && working.add(child.id))))
  const leadsFull = (leads: ReadonlyArray<Session.Info>) =>
    `lead: ${leads.length} of ${leads.length} working (${leads
      .map((lead) => `"${lead.title}" (${lead.id})`)
      .join(", ")}): wait for one to end.`

  it.live("a lead idle while its worker, or its worker's helper, works counts toward lead: 2", () =>
    Effect.gen(function* () {
      const fixture = yield* capsFixture({ roles: { lead: 2 } }, ["Lead A", "Lead B"], 0, planner)
      yield* worker(fixture.sessions, fixture.children[0]!, true)
      const idleWorker = yield* worker(fixture.sessions, fixture.children[1]!, false)
      yield* worker(fixture.sessions, idleWorker, true)
      expect(yield* fixture.call("call-third-lead", {})).toEqual({
        status: "error",
        error: { type: "tool.execution", message: leadsFull(fixture.children) },
      })
      expect((yield* fixture.sessions.list({ parentID: fixture.lead.id })).data).toHaveLength(2)
    }).pipe(Effect.scoped),
  )

  it.live("a lead idle while a background shell of its own runs (a render) counts", () =>
    Effect.gen(function* () {
      const fixture = yield* capsFixture({ roles: { lead: 1 } }, ["Lead A"], 0, planner)
      const jobs = yield* Job.Service
      const render = yield* jobs.start({
        id: "shell_render",
        type: "shell",
        background: true,
        recovery: {
          kind: "shell",
          sessionID: fixture.children[0]!.id,
          shellID: "shell_render",
          command: "blender -b scene.blend -a",
        },
        run: Effect.never,
      })
      yield* Effect.addFinalizer(() => jobs.cancel(render.id))
      expect(yield* fixture.call("call-second-lead", {})).toEqual({
        status: "error",
        error: { type: "tool.execution", message: leadsFull(fixture.children) },
      })
    }).pipe(Effect.scoped),
  )

  it.live("with lead: 2 full, a follow-up to the idle lead whose worker works joins its work", () =>
    Effect.gen(function* () {
      const fixture = yield* capsFixture({ roles: { lead: 2 } }, ["Lead A", "Lead B"], 1, planner)
      const idle = fixture.children[1]!
      yield* worker(fixture.sessions, idle, true)
      expect(yield* fixture.call("call-third-lead", {})).toEqual({
        status: "error",
        error: { type: "tool.execution", message: leadsFull(fixture.children) },
      })
      expect(yield* fixture.call("call-follow-up", { sessionID: idle.id })).toMatchObject({
        status: "completed",
        output: { sessionID: idle.id },
      })
    }).pipe(Effect.scoped),
  )

  it.live("a lead idle with nothing working below it doesn't count", () =>
    Effect.gen(function* () {
      const fixture = yield* capsFixture({ roles: { lead: 2 } }, ["Lead A", "Lead B"], 1, planner)
      yield* worker(fixture.sessions, fixture.children[1]!, false)
      expect(yield* fixture.call("call-third-lead", {})).toMatchObject({
        status: "completed",
        output: { status: "running" },
      })
      expect((yield* fixture.sessions.list({ parentID: fixture.lead.id })).data).toHaveLength(3)
    }).pipe(Effect.scoped),
  )

  it.live("max counts every role", () =>
    Effect.gen(function* () {
      const fixture = yield* capsFixture({ max: 2 }, ["Stage 1", "Stage 2"], 2)
      expect(yield* fixture.call("call-max", { agent: "worker" })).toEqual({
        status: "error",
        error: {
          type: "tool.execution",
          message: `subagents: 2 of 2 working (${fixture.children
            .map((child) => `stager "${child.title}" (${child.id})`)
            .join(", ")}): wait for one to end.`,
        },
      })
    }).pipe(Effect.scoped),
  )
})

describe("SubagentTool reporting", () => {
  completionIt.live("reports only the current busy period when an idle child is continued", () =>
    Effect.gen(function* () {
      const fixture = yield* reportingFixture()
      const llm = yield* TestLLM.Test
      yield* llm.push(TestLLM.text("[parent: done] first answer", "first"))

      const first = yield* fixture.call("call-first")
      const childID = outputSessionID(first.metadata)
      yield* fixture.sessions.wait(childID)
      yield* fixture.sessions.wait(fixture.parent.id)
      const firstReports = (yield* fixture.notices).filter((notice) => notice.metadata?.["source"] === "subagent")
      expect(firstReports).toHaveLength(1)
      expect(firstReports[0]?.text).toContain("first answer")

      const second = yield* fixture.call("call-second", { sessionID: childID })
      expect(second).toMatchObject({
        status: "completed",
        output: { status: "running" },
        metadata: { sessionID: childID, status: "running" },
      })
      yield* fixture.sessions.wait(childID)
      yield* fixture.sessions.wait(fixture.parent.id)

      const reports = (yield* fixture.notices).filter((notice) => notice.metadata?.["source"] === "subagent")
      expect(reports).toHaveLength(2)
      expect(reports[1]?.text).toContain(childText)
      expect(reports[1]?.text).not.toContain("first answer")
    }),
  )

  completionIt.live("reports a child runner failure to the parent", () =>
    Effect.gen(function* () {
      const fixture = yield* reportingFixture()
      const llm = yield* TestLLM.Test
      yield* llm.push(
        TestLLM.failAfter(
          new AIError({ reason: new AIError.InvalidRequest({ message: "provider exploded" }) }),
          StreamEvent.textStart({ id: "failed" }),
        ),
      )

      const settled = yield* fixture.call("call-failing-child", { description: "fail review" })
      const childID = outputSessionID(settled.metadata)
      expect(settled).toMatchObject({
        status: "completed",
        output: { status: "running" },
        metadata: { sessionID: childID, status: "running" },
      })
      yield* fixture.sessions.wait(childID)
      yield* fixture.sessions.wait(fixture.parent.id)

      const reports = (yield* fixture.notices).filter((notice) => notice.metadata?.["source"] === "subagent")
      expect(reports).toHaveLength(1)
      expect(reports[0]?.text).toContain(`<background-result kind="subagent" sessionID="${childID}" state="error"`)
      expect(reports[0]?.text).toContain("provider exploded")
    }),
  )
})

describe("SubagentJob cancellation", () => {
  it.live("interrupts the child only for an explicit cancel and preserves shutdown claims", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const scope = yield* Scope.make()
      const cancelStarted = yield* Deferred.make<void>()
      const shutdownStarted = yield* Deferred.make<void>()
      const cancelChild = Session.ID.make("ses_job_cancel_child")
      const shutdownChild = Session.ID.make("ses_job_shutdown_child")
      const interrupts: Session.ID[] = []
      const interrupted = new Set<Session.ID>()
      const claimed = new Set<Session.ID>()
      const execution = SessionExecution.Service.of({
        active: Effect.succeed(new Set<Session.ID>()),
        isActive: () => Effect.succeed(false),
        resume: (sessionID) =>
          Effect.sync(() => claimed.add(sessionID)).pipe(
            Effect.andThen(
              sessionID === cancelChild
                ? Deferred.succeed(cancelStarted, undefined)
                : Deferred.succeed(shutdownStarted, undefined),
            ),
            Effect.andThen(Effect.never),
            Effect.onInterrupt(() => Effect.sync(() => interrupted.add(sessionID))),
          ),
        wake: () => Effect.void,
        poke: () => Effect.void,
        interrupt: (sessionID) =>
          Effect.sync(() => {
            interrupts.push(sessionID)
            claimed.delete(sessionID)
            return true
          }),
        awaitIdle: () => Effect.void,
      })
      const jobs = yield* Job.make.pipe(Scope.provide(scope), Effect.provideService(Database.Service, database))
      const context = yield* Layer.buildWithScope(
        SubagentJob.layer.pipe(
          Layer.provide(Layer.succeed(SessionExecution.Service, execution)),
          Layer.provide(Layer.succeed(Job.Service, jobs)),
        ),
        scope,
      )
      const subagents = Context.get(context, SubagentJob.Service)
      const recovery = (parent: string, child: Session.ID) => ({
        kind: "subagent" as const,
        parentSessionID: Session.ID.make(parent),
        childSessionID: child,
        agent: "reviewer",
        description: "review",
      })

      yield* subagents.start(recovery("ses_job_cancel_parent", cancelChild))
      yield* Deferred.await(cancelStarted)
      yield* jobs.cancel(cancelChild)
      expect(interrupted.has(cancelChild)).toBe(true)
      expect(interrupts).toEqual([cancelChild])
      expect(claimed.has(cancelChild)).toBe(false)

      // A server shutdown interrupts the job fiber but must not release the child's claim.
      yield* subagents.start(recovery("ses_job_shutdown_parent", shutdownChild))
      yield* Deferred.await(shutdownStarted)
      yield* Scope.close(scope, Exit.void)
      expect(interrupted.has(shutdownChild)).toBe(true)
      expect(interrupts).toEqual([cancelChild])
      expect(claimed.has(shutdownChild)).toBe(true)
    }),
  )

  completionIt.live(
    "strips the inherited persistent variant for OpenAI subagents while preserving ordinary variants",
    () =>
      tmpdirScoped().pipe(
        Effect.flatMap((dir) =>
          Effect.gen(function* () {
            const sessions = yield* Session.Service
            const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
            const persistentParent = yield* sessions.create({
              location,
              model: Model.Ref.make({
                providerID: Provider.ID.openai,
                id: Model.ID.make("gpt-6.3-astra"),
                variant: Model.VariantID.make("persistent"),
              }),
              title: "Persistent parent",
            })
            const highParent = yield* sessions.create({
              location,
              model: Model.Ref.make({
                providerID: Provider.ID.openai,
                id: Model.ID.make("gpt-6.3-astra"),
                variant: Model.VariantID.make("high"),
              }),
              title: "High parent",
            })
            yield* withSubagent(location)
            const locations = yield* LocationServiceMap.Service
            const registry = yield* Tool.Service.pipe(Effect.provide(locations.get(location)))
            const snapshot = yield* registry.snapshot()

            const fromPersistent = yield* snapshot.execute({
              sessionID: persistentParent.id,
              agent: Agent.defaultID,
              messageID: SessionMessage.ID.create(),
              call: {
                type: "tool-call",
                id: "call-sub-persistent",
                name: SubagentTool.name,
                input: { agent: "fallback", description: "sub from persistent", prompt: "review" },
              },
            })
            const persistentChild = yield* sessions.get(outputSessionID(fromPersistent.metadata))
            expect(persistentChild.model).toEqual(
              Model.Ref.make({
                providerID: Provider.ID.openai,
                id: Model.ID.make("gpt-6.3-astra"),
                variant: Model.VariantID.make("default"),
              }),
            )

            const fromHigh = yield* snapshot.execute({
              sessionID: highParent.id,
              agent: Agent.defaultID,
              messageID: SessionMessage.ID.create(),
              call: {
                type: "tool-call",
                id: "call-sub-high",
                name: SubagentTool.name,
                input: { agent: "fallback", description: "sub from high", prompt: "review" },
              },
            })
            const highChild = yield* sessions.get(outputSessionID(fromHigh.metadata))
            expect(highChild.model).toEqual(
              Model.Ref.make({
                providerID: Provider.ID.openai,
                id: Model.ID.make("gpt-6.3-astra"),
                variant: Model.VariantID.make("high"),
              }),
            )
          }),
        ),
      ),
  )
})
