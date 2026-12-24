import { describe, expect } from "bun:test"
import { Context, Effect, Exit, Layer, Scope, SubscriptionRef } from "effect"
import { AI } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestAI, TestLLM } from "@opencode/ai/testing"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { SessionContinuity } from "@opencode/core/continuity"
import { ServiceClient } from "@opencode/core/service-client"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerCalls } from "@opencode/core/pacer/calls"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerSessionID } from "@opencode/core/pacer/session-id"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { record } from "../fixture/continuity"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { catalogOf, endpointAt, key } from "../memory/fixture"
import { languageModel } from "../../../ai/test/lib/model"

// Each tool call's own start and end (workspace spec `docs/specs/measured-time-limits.md`, section 1) through the real
// session service, execution and runner: a fake CPP records each `POST /pacer/v1/chats/calls`.

const it = testEffect(Layer.mergeAll(AppNodeBuilder.build(Database.node), TestLLM.layer(), tempGlobalLayer))

interface Notice {
  readonly session: string | null
  readonly parent: string | null
  readonly authorization: string | null
  readonly body: unknown
}

const fakeCpp = Effect.acquireRelease(
  Effect.sync(() => {
    const notices: Notice[] = []
    const state = { hang: false }
    const server = Bun.serve({
      port: 0,
      hostname: "127.0.0.1",
      idleTimeout: 0,
      fetch: async (request) => {
        const url = new URL(request.url)
        if (request.method !== "POST" || url.pathname !== PacerCalls.PATH)
          return new Response("404 page not found", { status: 404 })
        notices.push({
          session: request.headers.get("x-pacer-session"),
          parent: request.headers.get("x-pacer-parent-session"),
          authorization: request.headers.get("authorization"),
          body: await request.json(),
        })
        if (state.hang) await new Promise(() => {})
        return new Response(null, { status: 204 })
      },
    })
    return { origin: `http://127.0.0.1:${server.port}`, notices, state, server }
  }),
  (cpp) => Effect.promise(() => cpp.server.stop(true)),
)

/** The chat's agent, as openforge's plugins leave it; with `steps`, its step allowance. */
const agentsWith = (steps?: number) =>
  makeLocationNode({
    name: `test/pacer-calls-agents-${steps ?? "any"}`,
    layer: Layer.effectDiscard(
      Agent.Service.use((agents) =>
        agents.transform((editor) => {
          editor.update(Agent.ID.make("build"), (agent) => {
            agent.mode = "primary"
            if (steps !== undefined) agent.steps = steps
          })
        }),
      ),
    ),
    deps: [Agent.node],
  })
const agents = agentsWith()
const oneStep = agentsWith(1)

const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  Job.node,
  KV.node,
  Session.node,
  SessionExecution.node,
  SessionContinuity.node,
  LocationServiceMap.node,
  LayerNodePlatform.aiClient,
  PacerCalls.node,
])

/** The services over the shared database, with CPP at `origin` and the chat's model of `provider`. */
const start = (input: {
  readonly origin: string
  readonly provider: string
  readonly catalog: PacerModels.Catalog
  /** Whether the chat's agent has one step, so that its first step is its last. */
  readonly oneStep?: boolean
}) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const llm = yield* TestLLM.Test
    const global = yield* Global.Service
    const endpoint = yield* SubscriptionRef.make<PacerEndpoint.Endpoint | undefined>(endpointAt(input.origin))
    const catalog = yield* SubscriptionRef.make<PacerModels.Catalog | undefined>(input.catalog)
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const context = yield* Layer.buildWithScope(
      AppNodeBuilder.build(nodes, [
        Database.node.replace(Layer.succeed(Database.Service, database)),
        Global.node.replace(Layer.succeed(Global.Service, global)),
        LayerNodePlatform.aiClient.replace(ServiceClient.llm(Layer.succeed(AI.Service, TestAI.make(llm)))),
        PluginSupervisor.node.replace(input.oneStep ? oneStep : agents),
        offlineModels,
        SessionRunnerModel.node.replace(
          Layer.succeed(SessionRunnerModel.Service, {
            select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
            resolve: () =>
              Effect.succeed(
                SessionRunnerModel.resolved(
                  languageModel({
                    id: "model",
                    provider: input.provider,
                    api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
                  }),
                  {
                    capabilities: { tools: true, input: ["text"], output: ["text"] },
                    cost: [],
                    limit: { context: 200_000, output: 32_000 },
                  },
                ),
              ),
          }),
        ),
        PacerEndpoint.node.replace(
          Layer.succeed(
            PacerEndpoint.Service,
            PacerEndpoint.Service.of({
              get: () => SubscriptionRef.get(endpoint),
              changes: () => SubscriptionRef.changes(endpoint),
            }),
          ),
        ),
        PacerModels.node.replace(
          Layer.succeed(
            PacerModels.Service,
            PacerModels.Service.of({
              get: () => SubscriptionRef.get(catalog),
              changes: () => SubscriptionRef.changes(catalog),
              refresh: () => Effect.void,
            }),
          ),
        ),
      ]),
      scope,
    )
    const events = yield* record(Context.get(context, Bus.Service)).pipe(Scope.provide(scope))
    const sessions = Context.get(context, Session.Service)
    const dir = yield* tmpdirScoped()
    const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
    const model = Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make(input.provider) })
    const create = (parentID?: Session.ID) =>
      parentID
        ? sessions.create({ parentID, model, title: "idle" })
        : sessions.create({ location, model, title: "idle" })
    return { llm, events, sessions, create }
  })

/** CPP's answers for this fake server: it has no tools list, only the calls' route answers. */
const timed = () => catalogOf(true, { callTimes: true, tools: false })
const cppModel = "cliproxypacer"

/** Waits until `count` notices arrived, at most 5 seconds. */
const arrived = (notices: ReadonlyArray<Notice>, count: number) =>
  Effect.gen(function* () {
    for (let waited = 0; notices.length < count; waited += 10) {
      if (waited > 5_000) throw new Error(`${notices.length} notices arrived, not ${count}`)
      yield* Effect.promise(() => Bun.sleep(10))
    }
  })

/** Lets anything a chat's end would send arrive. */
const settle = Effect.promise(() => Bun.sleep(300))

describe("tool calls' times", () => {
  it.live("a call's start and end go to CLIProxyPacer when the chat's next step starts, in the chat's name", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCpp
      const h = yield* start({ origin: cpp.origin, provider: cppModel, catalog: timed() })
      const chat = yield* h.create()
      const before = Date.now()
      yield* h.llm.push(TestLLM.toolCall("call-1", "read", { path: "README.md" }), TestLLM.text("Read it.", "read"))
      yield* h.sessions.prompt({ sessionID: chat.id, text: "read it", resume: false })
      yield* h.sessions.resume(chat.id)
      yield* arrived(cpp.notices, 1)
      yield* settle
      expect(cpp.notices).toHaveLength(1)
      expect(cpp.notices[0]).toMatchObject({ session: PacerSessionID.make(chat.id), authorization: `Bearer ${key}` })
      const calls = (cpp.notices[0]?.body as { calls: PacerCalls.Call[] }).calls
      expect(calls).toHaveLength(1)
      expect(calls[0]).toMatchObject({ id: "call-1", tool: "read" })
      expect(calls[0]!.start).toBeGreaterThanOrEqual(before)
      expect(calls[0]!.end).toBeGreaterThanOrEqual(calls[0]!.start)
      expect(calls[0]!.end).toBeLessThanOrEqual(Date.now())
      expect(calls[0]).not.toHaveProperty("command")
    }),
  )

  it.live("none go to a server without call times, nor for a chat whose model is not CPP's", () =>
    Effect.gen(function* () {
      for (const [provider, catalog] of [
        [cppModel, catalogOf(true, { tools: false })],
        ["other", timed()],
      ] as const) {
        const cpp = yield* fakeCpp
        const h = yield* start({ origin: cpp.origin, provider, catalog })
        const chat = yield* h.create()
        yield* h.llm.push(TestLLM.toolCall("call-1", "read", { path: "README.md" }), TestLLM.text("Read it.", "read"))
        yield* h.sessions.prompt({ sessionID: chat.id, text: "read it", resume: false })
        yield* h.sessions.resume(chat.id)
        yield* settle
        expect(cpp.notices).toEqual([])
      }
    }),
  )

  // A refusal by design (workspace task 1mksecrpzhkv) goes as refused beside its error; a failure as before.
  it.live("a call refused by design goes as refused, a failed one as failed", () =>
    Effect.sync(() => {
      const running = { tool: "subagent", start: 10 }
      expect(PacerCalls.ended("c1", running, { failed: true, metadata: { refused: "depth limit" } }, 20)).toEqual({
        id: "c1",
        tool: "subagent",
        start: 10,
        end: 20,
        error: true,
        refused: true,
      })
      expect(PacerCalls.ended("c2", running, { failed: true, metadata: { sessionID: "x" } }, 20)).toEqual({
        id: "c2",
        tool: "subagent",
        start: 10,
        end: 20,
        error: true,
      })
      expect(PacerCalls.ended("c3", { ...running, command: "ls" }, { failed: false }, 20)).toEqual({
        id: "c3",
        tool: "subagent",
        start: 10,
        end: 20,
        error: false,
        command: "ls",
      })
    }),
  )

  // CPP names a chained command by the command in it that took the time, which often stands past the first 500
  // characters: of the shell calls of a minute or more on 21 and 22 Dec 2026, two in three were longer.
  it.live("a call's command goes with it whole, a very long one cut with a mark", () =>
    Effect.sync(() => {
      expect(PacerCalls.commandOf({ command: "bin/cargo test -p cpa-pacer" })).toBe("bin/cargo test -p cpa-pacer")
      const chained = `git commit -qm "${"x".repeat(5_000)}"; python3 run.py`
      expect(PacerCalls.commandOf({ command: chained })).toBe(chained)
      const cut = PacerCalls.commandOf({ command: "x".repeat(PacerCalls.COMMAND + 1) })
      expect(cut).toHaveLength(PacerCalls.COMMAND)
      expect(cut?.endsWith("x…")).toBe(true)
      expect(PacerCalls.commandOf({ path: "README.md" })).toBeUndefined()
    }),
  )
})
