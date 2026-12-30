import { SessionContinuity } from "@opencode/core/continuity"
import { describe, expect } from "bun:test"
import { MemoryHeld } from "@opencode/core/memory/held"
import { MemoryOrders } from "@opencode/core/memory/orders"
import { MemoryTask } from "@opencode/core/memory/task"
import { PacerModels } from "@opencode/core/pacer/models"
import { SubagentEnded } from "@opencode/core/session/subagent-ended"
import { SubagentCaps } from "@opencode/core/session/subagent-caps"
import path from "path"
import { eq, sql } from "drizzle-orm"
import { AI } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestLLM } from "@opencode/ai/testing"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { SubagentProject } from "@opencode/core/session/execution/subagent-project"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Job } from "@opencode/core/job"
import { JobTable } from "@opencode/core/job/sql"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Plugin } from "@opencode/core/plugin"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionArrivals } from "@opencode/core/session/arrivals"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { SessionNamedModel } from "@opencode/core/session/runner/named-model"
import { Shell } from "@opencode/core/shell"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { Tool } from "@opencode/core/tool"
import { Config } from "@opencode/core/config"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { ShellSelect } from "@opencode/core/shell/select"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Logger, Ref, Schedule, Schema, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"
import { languageModel } from "../../ai/test/lib/model"

const e2e = testEffect(Layer.empty)

const pluginSupervisor = makeLocationNode({
  name: "test/subagent-idle-plugins",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* registerToolPlugin(SubagentTool.Plugin, {}, (name, callback) => hooks.register("tool", name, callback))
      yield* registerToolPlugin(ShellTool.Plugin)
    }),
  ),
  deps: [
    Agent.node,
    Config.node,
    Environment.node,
    FileAccess.node,
    Flag.node,
    Job.node,
    SessionArrivals.node,
    Location.node,
    Model.node,
    Permission.node,
    PluginHooks.node,
    Session.node,
    Shell.node,
    RipgrepBinary.node,
    ShellSelect.node,
    Bus.node,
    SubagentJob.node,
    MemoryTask.node,
    MemoryHeld.node,
    MemoryOrders.node,
    PacerModels.node,
    SessionNamedModel.node,
    SubagentEnded.node,
    SubagentCaps.node,
    SessionContinuity.node,
    Tool.node,
  ],
})

const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  Job.node,
  Session.node,
  SessionExecution.node,
  SessionRestart.node,
  LocationServiceMap.node,
  SessionStore.node,
  KV.node,
])

const modelLayer = Layer.succeed(
  SessionRunnerModel.Service,
  SessionRunnerModel.Service.of({
    select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
    resolve: (_session, _available, request) =>
      Effect.succeed(
        SessionRunnerModel.resolved(
          languageModel({
            id: request.agent,
            provider: "test",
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
)

const llmLayer = TestLLM.layer({ fallback: TestLLM.text("parent ack", "parent-ack") })

/** Dies on the first synthetic admission, as if the process died after the child's terminal commit. */
const crashInbox = (crashed: Deferred.Deferred<void>) =>
  makeGlobalNode({
    service: SessionInbox.Service,
    layer: Layer.effect(
      SessionInbox.Service,
      (SessionInbox.make() as unknown as Effect.Effect<SessionInbox.Interface>).pipe(
        Effect.map((inner) => {
          // Capture the original method before overriding the same object; calling `inner.admit`
          // from the wrapper would recurse into itself.
          const original = inner.admit
          const fired = Ref.makeUnsafe(false)
          const admit = (request: {
            readonly id: SessionMessage.ID
            readonly sessionID: Session.ID
            readonly item: SessionInbox.Item
          }) =>
            Effect.gen(function* () {
              if (request.item.type === "synthetic" && !(yield* Ref.get(fired))) {
                yield* Ref.set(fired, true)
                yield* Deferred.succeed(crashed, undefined)
                return yield* Effect.die(new Error("simulated crash before subagent report delivery"))
              }
              return yield* original(request)
            })
          return Object.assign(inner, { admit })
        }),
      ),
    ),
    deps: [Database.node, Bus.node],
  })

/** Holds the first subagent report admission until released, keeping its child in the settlement window. */
const holdInbox = (reached: Deferred.Deferred<void>, release: Deferred.Deferred<void>) =>
  makeGlobalNode({
    service: SessionInbox.Service,
    layer: Layer.effect(
      SessionInbox.Service,
      (SessionInbox.make() as unknown as Effect.Effect<SessionInbox.Interface>).pipe(
        Effect.map((inner) => {
          const original = inner.admit
          const held = Ref.makeUnsafe(false)
          const admit = (request: {
            readonly id: SessionMessage.ID
            readonly sessionID: Session.ID
            readonly item: SessionInbox.Item
          }) =>
            Effect.gen(function* () {
              if (request.item.type === "synthetic" && !(yield* Ref.getAndSet(held, true))) {
                yield* Deferred.succeed(reached, undefined)
                yield* Deferred.await(release)
              }
              return yield* original(request)
            })
          return Object.assign(inner, { admit })
        }),
      ),
    ),
    deps: [Database.node, Bus.node],
  })

type InboxNode = ReturnType<typeof crashInbox>

/** Holds an execution of `stop.sessionID` where it starts, before its claim, as if the process died there. */
const heldStart = (stop: {
  sessionID?: Session.ID
  readonly reached: Deferred.Deferred<void>
  readonly release: Deferred.Deferred<void>
}) =>
  Job.node.mapLayer((layer) =>
    Layer.effect(
      Job.Service,
      Effect.map(Job.Service, (jobs) =>
        Job.Service.of({
          ...jobs,
          currentGeneration: (id) =>
            id === stop.sessionID
              ? Deferred.succeed(stop.reached, undefined).pipe(
                  Effect.andThen(Deferred.await(stop.release)),
                  Effect.andThen(jobs.currentGeneration(id)),
                )
              : jobs.currentGeneration(id),
        }),
      ),
    ).pipe(Layer.provide(layer)),
  )

type JobNode = ReturnType<typeof heldStart>

// Keep the SQLite image at acknowledgement, before the caller can ring the parent's doorbell.
const snapshotOnAck = (file: string) =>
  makeGlobalNode({
    service: Job.Service,
    deps: [Database.node],
    layer: Layer.effect(
      Job.Service,
      Effect.gen(function* () {
        const jobs = yield* Job.make
        const database = yield* Database.Service
        return Job.Service.of({
          ...jobs,
          completeBackground: (...args) =>
            jobs
              .completeBackground(...args)
              .pipe(Effect.andThen(database.db.run(sql`VACUUM INTO ${file}`).pipe(Effect.orDie)), Effect.asVoid),
        })
      }),
    ),
  })

type Response = ReturnType<typeof TestLLM.text>

const script = (responses: Record<string, ReadonlyArray<Response>>) => {
  const queues = new Map(Object.entries(responses).map(([agent, queue]) => [agent, [...queue]]))
  return (request: { readonly model: { readonly id: string } }) => {
    const next = queues.get(request.model.id)?.shift()
    if (next) return next
    return TestLLM.text("unexpected request", "unexpected")
  }
}

const boot = (
  scope: Scope.Scope,
  input: {
    readonly database: string
    readonly global: Context.Context<Global.Service>
    readonly llm: Context.Context<AI.Service>
    readonly inbox?: InboxNode
    readonly jobs?: JobNode
    readonly snapshotOnAck?: string
  },
) =>
  Effect.gen(function* () {
    const context = yield* Layer.buildWithScope(
      AppNodeBuilder.build(nodes, [
        Database.node.replace(Database.configured({ path: input.database })),
        Global.node.replace(Layer.succeedContext(input.global)),
        offlineModels,
        PluginSupervisor.node.replace(pluginSupervisor),
        LayerNodePlatform.aiClient.replace(Layer.succeedContext(input.llm)),
        SessionRunnerModel.node.replace(modelLayer),
        // As in a project, where a reply's header decides what reaches the parent (`SubagentProject`).
        SubagentProject.node.replace(Layer.succeed(SubagentProject.Service, SubagentProject.fixed(true, true))),
        ...(input.inbox ? [SessionInbox.node.replace(input.inbox)] : []),
        ...(input.jobs ? [Job.node.replace(input.jobs)] : []),
        ...(input.snapshotOnAck ? [Job.node.replace(snapshotOnAck(input.snapshotOnAck))] : []),
      ]),
      scope,
    )
    return {
      context,
      sessions: Context.get(context, Session.Service),
      execution: Context.get(context, SessionExecution.Service),
      jobs: Context.get(context, Job.Service),
      restart: Context.get(context, SessionRestart.Service),
      database: Context.get(context, Database.Service),
      store: Context.get(context, SessionStore.Service),
      locations: Context.get(context, LocationServiceMap.Service),
    }
  })

type HarnessInput = {
  readonly snapshotOnAck?: string
  readonly config?: Record<string, unknown>
  readonly database?: string
  readonly inbox?: InboxNode
}

const setup = Effect.fnUntraced(function* (input?: HarnessInput) {
  const dir = yield* tmpdirScoped()
  if (input?.config)
    yield* Effect.promise(() => Bun.write(path.join(dir.path, "opencode.json"), JSON.stringify(input.config)))
  const location = Location.Ref.make({ directory: AbsolutePath.make(dir.path) })
  const global = yield* Layer.buildWithScope(tempGlobalLayer, yield* Effect.scope)
  const llmContext = yield* Layer.buildWithScope(llmLayer, yield* Effect.scope)
  return {
    dir,
    location,
    global,
    llmContext,
    llm: Context.get(llmContext, TestLLM.Test),
    database: input?.database ?? ":memory:",
  }
})

const prepareLocation = (
  app: { readonly locations: Context.Service.Shape<typeof LocationServiceMap.Service> },
  location: Location.Ref,
) =>
  Effect.gen(function* () {
    yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(app.locations.get(location)))
    yield* Agent.Service.use((agents) =>
      agents.transform((editor) => {
        for (const id of ["build", "reviewer", "fallback"]) {
          editor.update(Agent.ID.make(id), (agent) => {
            agent.permissions.push({ action: "*", resource: "*", effect: "allow" })
          })
        }
        editor.update(toolIdentity.agent, (agent) => {
          agent.mode = "primary"
        })
        for (const id of ["reviewer", "fallback"]) {
          editor.update(Agent.ID.make(id), (agent) => {
            agent.mode = "subagent"
          })
        }
      }),
    ).pipe(Effect.provide(app.locations.get(location)))
  })

const harness = Effect.fnUntraced(function* (input?: HarnessInput) {
  const base = yield* setup(input)
  const app = yield* boot(yield* Effect.scope, {
    database: base.database,
    global: base.global,
    llm: base.llmContext,
    inbox: input?.inbox,
    snapshotOnAck: input?.snapshotOnAck,
  })
  yield* prepareLocation(app, base.location)
  const registry = yield* Tool.Service.pipe(Effect.provide(app.locations.get(base.location)))
  const parent = yield* app.sessions.create({
    location: base.location,
    model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
  })
  const call = (id: string, input: Record<string, unknown> = {}, sessionID = parent.id) =>
    executeTool(registry, {
      sessionID,
      ...toolIdentity,
      call: {
        type: "tool-call" as const,
        id,
        name: SubagentTool.name,
        input: { background: true, agent: "reviewer", description: "review", prompt: "review this", ...input },
      },
    })
  return { ...base, ...app, registry, parent, call }
})

const outputSessionID = (value: unknown) =>
  Schema.decodeUnknownSync(Schema.Struct({ sessionID: Session.ID }))(value).sessionID

const deliveredReports = (app: { readonly sessions: Session.Interface }, sessionID: Session.ID) =>
  app.sessions
    .context(sessionID)
    .pipe(
      Effect.map((messages) =>
        messages.flatMap((message) =>
          message.type === "synthetic" && message.metadata?.source === "subagent"
            ? [{ id: message.id, text: message.text, description: message.description, metadata: message.metadata }]
            : [],
        ),
      ),
    )

const claims = (app: { readonly database: Database.Interface }) =>
  app.database.db
    .select({ id: SessionTable.id, claimed: SessionTable.time_suspended })
    .from(SessionTable)
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => Object.fromEntries(rows.map((row) => [row.id, row.claimed !== null]))),
    )

const doorbellOf = (app: { readonly database: Database.Interface }, sessionID: Session.ID) =>
  app.database.db
    .select({ doorbell: SessionTable.doorbell })
    .from(SessionTable)
    .where(eq(SessionTable.id, sessionID))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row?.doorbell ?? false),
    )

const waitForReports = Effect.fnUntraced(function* (
  app: { readonly sessions: Session.Interface },
  sessionID: Session.ID,
  count: number,
) {
  const reports = yield* deliveredReports(app, sessionID).pipe(
    Effect.repeat({ until: (reports) => reports.length >= count, times: 500, schedule: Schedule.spaced(20) }),
  )
  expect(
    reports.length,
    `Session ${sessionID}: expected at least ${count} reports, got ${reports.length}`,
  ).toBeGreaterThanOrEqual(count)
  yield* app.sessions.wait(sessionID)
})

describe("Code Mode session jobs", () => {
  const launch = Effect.fnUntraced(function* (enabled: boolean) {
    const h = yield* harness({ config: { experimental: { full_codemode: enabled } } })
    const started = yield* Deferred.make<void>()
    const release = yield* Deferred.make<void>()
    yield* h.registry.transform((editor) =>
      editor.add({
        name: "hold",
        description: "Wait for release",
        input: Schema.Struct({}),
        execute: () =>
          Deferred.succeed(started, undefined).pipe(
            Effect.andThen(Deferred.await(release)),
            Effect.as({ content: "done" }),
          ),
      }),
    )
    yield* h.llm.push(
      TestLLM.toolCall("call-execute", "execute", {
        code: 'const prefix = "result: "; return prefix + await tools.hold({})',
      }),
      TestLLM.text("Finished the step", "receipt"),
      TestLLM.text("Received the result", "ack"),
    )
    yield* h.sessions.prompt({ sessionID: h.parent.id, text: "Run the script" })
    yield* Deferred.await(started)
    const state = h.sessions
      .context(h.parent.id)
      .pipe(
        Effect.map((messages) =>
          messages
            .flatMap((message) => (message.type === "assistant" ? message.content : []))
            .find((part) => part.type === "tool" && part.id === "call-execute"),
        ),
      )
    return { h, state, release: Deferred.succeed(release, undefined), idle: h.sessions.wait(h.parent.id) }
  })

  for (const [name, enabled] of [
    ["a fast script returns normally", true],
    ["a slow script stays in the foreground with the flag off", false],
  ] as const) {
    e2e.effect(name, () =>
      Effect.gen(function* () {
        const s = yield* launch(enabled)
        if (!enabled) {
          yield* TestClock.adjust("121 seconds")
          expect(yield* s.state).toMatchObject({ state: { status: "running" } })
        }
        yield* s.release
        yield* s.idle
        expect(yield* s.state).toMatchObject({
          state: { status: "completed", content: [{ type: "text", text: "result: done" }] },
        })
        expect(yield* s.h.jobs.pendingBackground).toEqual([])
      }),
    )
  }

  // openforge: 2.6.7 takes the tool away at the depth limit. A follow-up adds no level, so who has a subagent keeps it.
  e2e.live("a chat at its depth limit keeps the subagent tool as long as it has subagents", () =>
    Effect.gen(function* () {
      const h = yield* harness({ config: { experimental: { subagent_depth: 0 } } })
      const tools = Effect.fnUntraced(function* (sessionID: Session.ID) {
        const before = (yield* h.llm.requests()).length
        yield* h.sessions.prompt({ sessionID, text: "go on" })
        yield* h.sessions.wait(sessionID)
        const request = (yield* h.llm.requests())
          .slice(before)
          .find((request) => String(request.model.id) === toolIdentity.agent)
        if (!request) return yield* Effect.die(new Error("the chat asked no model"))
        return request.tools.map((tool) => tool.name)
      })
      const create = Effect.fnUntraced(function* () {
        const chat = yield* h.sessions.create({ location: h.location, agent: toolIdentity.agent })
        // Without Code Mode every tool is in the request itself.
        yield* h.sessions.setPermissions({
          sessionID: chat.id,
          permissions: [{ action: "execute", resource: "*", effect: "deny" }],
        })
        return chat.id
      })
      expect(yield* tools(yield* create())).toEqual(["shell"])

      // Another chat: one that began keeps the tools its first request had.
      const lead = yield* create()
      yield* h.sessions.create({ parentID: lead, agent: Agent.ID.make("reviewer") })
      expect(yield* tools(lead)).toEqual(["shell", "subagent"])
    }),
  )

  e2e.effect("a slow script returns a receipt, then wakes its session with the result", () =>
    Effect.gen(function* () {
      const s = yield* launch(true)
      yield* TestClock.adjust("2 minutes")
      yield* s.idle
      const [job] = yield* s.h.jobs.pendingBackground
      expect(job).toMatchObject({ status: "running", recovery: { kind: "codemode", sessionID: s.h.parent.id } })
      expect(yield* s.state).toMatchObject({
        state: {
          status: "completed",
          content: [
            {
              type: "text",
              text: expect.stringContaining(job.id),
            },
          ],
        },
      })
      const delivered = yield* Context.get(s.h.context, Bus.Service)
        .subscribe(SessionEvent.InboxDelivered)
        .pipe(
          Stream.filter((event) => event.data.inboxID === job.notificationID),
          Stream.runHead,
          Effect.forkScoped({ startImmediately: true }),
        )
      yield* s.release
      yield* Fiber.join(delivered)
      yield* s.idle
      expect(yield* s.h.jobs.pendingBackground).toEqual([])
      // openforge: a synthetic notice reaches the model inside <system-reminder> (spec checkpoint).
      const text = `<system-reminder>\n<background-result kind="codemode" id="${job.id}" state="completed">\nresult: done\n</background-result>\n</system-reminder>`
      expect((yield* s.h.llm.requests()).at(-1)?.messages).toContainEqual(
        expect.objectContaining({ content: expect.arrayContaining([expect.objectContaining({ type: "text", text })]) }),
      )
    }),
  )
})

describe("subagent idle reports end to end", () => {
  // openforge (workspace spec `docs/specs/replies-to-parent.md`): a reply without a header reaches no one, also while
  // the child's own work still runs; the headed finish after the shell exits wakes the parent once.
  e2e.live(
    "an update without a header reaches no one, and the headed finish after the shell exits wakes the parent once",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const release = path.join(h.dir.path, "release")
        const command =
          process.platform === "win32"
            ? `while (!(Test-Path -LiteralPath '${release}')) { Start-Sleep -Milliseconds 25 }; Write-Output done`
            : `while [ ! -e '${release}' ]; do sleep 0.025; done; printf done`
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.toolCall("call-shell", "shell", { command, background: true }),
              TestLLM.text("Started tests", "turn-1"),
              TestLLM.text("[parent: done] Tests green", "turn-2"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const parentRequests = Effect.map(
          h.llm.requests(),
          (requests) => requests.filter((request) => request.model.id === "build").length,
        )

        const launched = yield* h.call("call-launch")
        expect(launched).toMatchObject({ status: "completed", metadata: { status: "running" } })
        const childID = outputSessionID(launched.metadata)
        yield* h.sessions.wait(childID)
        expect(yield* h.sessions.inbox(h.parent.id)).toEqual([])
        expect(yield* deliveredReports(h, h.parent.id)).toEqual([])
        expect(yield* parentRequests).toBe(0)

        yield* Effect.promise(() => Bun.write(release, "go"))
        yield* waitForReports(h, h.parent.id, 1)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]?.text).toContain(
          `<background-result kind="subagent" sessionID="${childID}" state="completed"`,
        )
        expect(reports[0]?.metadata).toMatchObject({ state: "completed", reply: "done" })
        expect(reports[0]!.text).toContain("Tests green")
        expect(reports[0]!.text).not.toContain("[parent:")
        expect(reports[0]!.text).not.toContain("Started tests")
        expect(yield* parentRequests).toBe(1)
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )

  // openforge: a turn the person prompts in the child's chat reaches the parent only with a header, as any other.
  e2e.live(
    "a turn the person prompts in a finished background child reaches the parent only with a header",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const quote = "The report used this heading:\n\nBackground work still running:\n- shell (sh_1): bun test"
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.text(`[parent: done] ${quote}`, "turn-1"),
              TestLLM.text("second answer", "turn-2"),
              TestLLM.text("[parent: decision] third answer", "turn-3"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const launched = yield* h.call("call-launch")
        const childID = outputSessionID(launched.metadata)
        yield* waitForReports(h, h.parent.id, 1)
        const text = `<background-result kind="subagent" sessionID="${childID}" state="completed" description="review">\n${quote}\n</background-result>`
        expect((yield* deliveredReports(h, h.parent.id))[0]).toMatchObject({
          text,
          description: "review · done",
          metadata: { source: "subagent", childID, agent: "reviewer", state: "completed", reply: "done" },
        })
        const parentRequests = Effect.map(
          h.llm.requests(),
          (requests) => requests.filter((request) => request.model.id === "build").length,
        )
        const parent = (yield* h.llm.requests()).find((request) => request.model.id === "build")
        // The model gets the report inside <system-reminder> (spec checkpoint); the stored text is the report alone.
        expect(parent?.messages).toContainEqual(
          expect.objectContaining({
            content: expect.arrayContaining([
              expect.objectContaining({ type: "text", text: `<system-reminder>\n${text}\n</system-reminder>` }),
            ]),
          }),
        )
        yield* h.sessions.wait(childID)
        yield* h.jobs.wait({ id: childID })
        yield* h.sessions.wait(h.parent.id)
        const asked = yield* parentRequests

        yield* h.sessions.prompt({ sessionID: childID, text: "Follow up" })
        yield* h.sessions.wait(childID)
        // Idle without a header: a silent note waits for the parent's next request.
        expect(yield* h.sessions.inbox(h.parent.id)).toMatchObject([
          {
            payload: {
              text: `review is idle and sent no report. Its last reply: recall({query: "", kinds: ["replies"], session: "${childID}"}).`,
              metadata: { silent: true },
            },
          },
        ])
        expect(yield* parentRequests).toBe(asked)

        yield* h.sessions.prompt({ sessionID: childID, text: "Follow up again" })
        yield* waitForReports(h, h.parent.id, 3)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports).toHaveLength(3)
        expect(reports[1]).toMatchObject({ description: "review · idle", metadata: { silent: true } })
        expect(reports[2]).toMatchObject({ description: "review · decision", metadata: { reply: "decision" } })
        expect(reports[2]!.text).toContain("Suggested, not verified:\n\nthird answer")
        expect(reports[2]!.text).not.toContain("second answer")
        expect(yield* parentRequests).toBe(asked + 1)
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )

  e2e.live(
    "reports once for each background follow-up to an idle child",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.text("[parent: done] first answer", "turn-1"),
              TestLLM.text("[parent: done] second answer", "turn-2"),
              TestLLM.text("[parent: done] third answer", "turn-3"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const launched = yield* h.call("call-launch")
        const childID = outputSessionID(launched.metadata)
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(childID)
        yield* h.jobs.wait({ id: childID })

        const second = yield* h.call("call-follow-up", { sessionID: childID })
        expect(second).toMatchObject({ metadata: { sessionID: childID, status: "running" } })
        yield* waitForReports(h, h.parent.id, 2)
        expect((yield* deliveredReports(h, h.parent.id))[1]!.text).toContain("second answer")

        const third = yield* h.call("call-follow-up-again", { sessionID: childID })
        expect(third).toMatchObject({ metadata: { sessionID: childID, status: "running" } })
        yield* waitForReports(h, h.parent.id, 3)
        expect((yield* deliveredReports(h, h.parent.id))[2]!.text).toContain("third answer")
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )

  // openforge: each level's reply without a header stays in its chat; a headed finish wakes only its parent, and the
  // chats above hear of it from their own subagent's headed reply.
  e2e.live(
    "a follow-up sent while the child settles reports once and leaves no outbox row",
    () =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const h = yield* harness({ inbox: holdInbox(reached, release) })
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.text("[parent: done] first answer", "turn-1"),
              TestLLM.text("[parent: done] second answer", "turn-2"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const launched = yield* h.call("call-launch")
        const childID = outputSessionID(launched.metadata)
        // The child's turn ended and its report is being delivered: it still owns its execution.
        yield* Deferred.await(reached)
        expect(yield* h.execution.isActive(childID)).toBe(true)

        const followUp = yield* h.call("call-follow-up", { sessionID: childID })
        expect(followUp).toMatchObject({ metadata: { sessionID: childID, status: "running" } })
        yield* Deferred.succeed(release, undefined)

        yield* waitForReports(h, h.parent.id, 2)
        yield* h.sessions.wait(childID)
        yield* h.jobs.wait({ id: childID })
        yield* h.sessions.wait(h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports.map((report) => report.text.includes("second answer"))).toEqual([false, true])
        expect(yield* h.jobs.pendingBackground).toEqual([])

        // Nothing is left for a restart to replay as another report.
        yield* h.restart.resumeSuspendedSessions
        yield* h.sessions.wait(h.parent.id)
        expect(yield* deliveredReports(h, h.parent.id)).toHaveLength(2)
      }),
    30_000,
  )

  e2e.live(
    "a follow-up the lead waits for, sent while the child settles, returns its own answer, not the one before",
    () =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const h = yield* harness({ inbox: holdInbox(reached, release) })
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.text("[parent: done] first answer", "turn-1"),
              TestLLM.text("[parent: done] second answer", "turn-2"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const childID = outputSessionID((yield* h.call("call-launch")).metadata)
        yield* Deferred.await(reached)
        const before = yield* h.jobs.currentGeneration(childID)

        const followUp = yield* h
          .call("call-follow-up", { sessionID: childID, background: false })
          .pipe(Effect.forkScoped)
        yield* h.jobs.currentGeneration(childID).pipe(
          Effect.repeat({
            until: (job) => job?.generation !== before?.generation,
            times: 500,
            schedule: Schedule.spaced(20),
          }),
        )
        yield* Deferred.succeed(release, undefined)

        expect(JSON.stringify(yield* Fiber.join(followUp))).toContain("second answer")
        yield* h.sessions.wait(childID)
      }),
    30_000,
  )

  e2e.live(
    "a follow-up sent while the child settles reports once and leaves no outbox row",
    () =>
      Effect.gen(function* () {
        const reached = yield* Deferred.make<void>()
        const release = yield* Deferred.make<void>()
        const h = yield* harness({ inbox: holdInbox(reached, release) })
        yield* h.llm.serve(
          script({
            reviewer: [TestLLM.text("first answer", "turn-1"), TestLLM.text("second answer", "turn-2")],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const launched = yield* h.call("call-launch")
        const childID = outputSessionID(launched.metadata)
        // The child's turn ended and its report is being delivered: it still owns its execution.
        yield* Deferred.await(reached)
        expect(yield* h.execution.isActive(childID)).toBe(true)

        const followUp = yield* h.call("call-follow-up", { sessionID: childID })
        expect(followUp).toMatchObject({ metadata: { sessionID: childID, status: "running" } })
        yield* Deferred.succeed(release, undefined)

        yield* waitForReports(h, h.parent.id, 2)
        yield* h.sessions.wait(childID)
        yield* h.jobs.wait({ id: childID })
        yield* h.sessions.wait(h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports.map((report) => report.text.includes("second answer"))).toEqual([false, true])
        expect(yield* h.jobs.pendingBackground).toEqual([])

        // Nothing is left for a restart to replay as another report.
        yield* h.restart.resumeSuspendedSessions
        yield* h.sessions.wait(h.parent.id)
        expect(yield* deliveredReports(h, h.parent.id)).toHaveLength(2)
      }),
    30_000,
  )

  e2e.live(
    "nested subagents report one level at a time",
    () =>
      Effect.gen(function* () {
        const h = yield* harness({
          config: {
            // openforge: one level of subagents by default, where upstream allows two.
            experimental: { subagent_depth: 2 },
            permissions: [{ action: "*", resource: "*", effect: "allow" }],
          },
        })
        const release = path.join(h.dir.path, "release")
        const command =
          process.platform === "win32"
            ? `while (!(Test-Path -LiteralPath '${release}')) { Start-Sleep -Milliseconds 25 }; Write-Output done`
            : `while [ ! -e '${release}' ]; do sleep 0.025; done; printf done`
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.toolCall("call-grandchild", SubagentTool.name, {
                agent: "fallback",
                description: "grandchild review",
                prompt: "review the grandchild fixture",
                background: true,
              }),
              TestLLM.text("child launched grandchild", "child-turn-1"),
              TestLLM.text("[parent: done] child saw grandchild finish", "child-turn-2"),
            ],
            fallback: [
              TestLLM.toolCall("call-grandchild-shell", ShellTool.name, { command, background: true }),
              TestLLM.text("grandchild started tests", "grandchild-turn-1"),
              TestLLM.text("[parent: done] grandchild finished", "grandchild-turn-2"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const requests = (model: string) =>
          Effect.map(h.llm.requests(), (all) => all.filter((request) => request.model.id === model).length)

        const launched = yield* h.call("call-child", { description: "child review" })
        const childID = outputSessionID(launched.metadata)
        yield* Effect.gen(function* () {
          return (yield* requests("fallback")) >= 2
        }).pipe(Effect.repeat({ until: (done) => done, times: 500, schedule: Schedule.spaced(20) }))
        yield* h.sessions.wait(childID)
        // Neither update reached the chat above it.
        expect(yield* h.sessions.inbox(h.parent.id)).toEqual([])
        expect(yield* h.sessions.inbox(childID)).toEqual([])
        expect(yield* requests("build")).toBe(0)
        expect(yield* requests("reviewer")).toBe(2)

        // The grandchild's finish wakes the child; the child's finish then wakes the root once.
        yield* Effect.promise(() => Bun.write(release, "go"))
        yield* waitForReports(h, childID, 1)
        yield* waitForReports(h, h.parent.id, 1)
        const childReports = yield* deliveredReports(h, childID)
        const rootReports = yield* deliveredReports(h, h.parent.id)
        expect(childReports).toHaveLength(1)
        expect(childReports[0]!.text).toContain("grandchild finished")
        expect(rootReports).toHaveLength(1)
        expect(rootReports[0]!.text).toContain("child saw grandchild finish")
        expect(rootReports[0]!.metadata?.childID).toBe(childID)
        expect(yield* requests("build")).toBe(1)
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )

  // On 23 Dec 2026 a top chat went from an agent with a depth of 2 to one without, and its leads could no longer write to
  // the workers they had (workspace task t1ze533rtfta).
  e2e.live(
    "a lead's messages reach its worker, idle or at work, whatever agent the top chat is switched to",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* Agent.Service.use((agents) =>
          agents.transform((editor) =>
            editor.update(toolIdentity.agent, (agent) => {
              agent.subagents = { depth: 2 }
            }),
          ),
        ).pipe(Effect.provide(h.locations.get(h.location)))
        yield* h.llm.serve((request) => TestLLM.text(`${request.model.id} works`, `${request.model.id}-turn`))
        const asked = (text: string) =>
          Effect.map(h.llm.requests(), (all) =>
            all.some((request) => request.model.id === "fallback" && JSON.stringify(request.messages).includes(text)),
          )
        const reached = (text: string) =>
          asked(text).pipe(
            Effect.repeat({ until: (done) => done, times: 250, schedule: Schedule.spaced(20) }),
            Effect.tap((done) => Effect.sync(() => expect(done).toBe(true))),
          )
        const lead = outputSessionID((yield* h.call("call-lead", { description: "lead" })).metadata)
        yield* h.sessions.wait(lead)
        const write = (id: string, prompt: string, sessionID?: Session.ID) =>
          h.call(id, { agent: "fallback", description: "worker", prompt, ...(sessionID ? { sessionID } : {}) }, lead)
        const worker = outputSessionID((yield* write("call-worker", "Lay the first stone.")).metadata)
        yield* reached("Lay the first stone.")

        for (const agent of ["plan", "build"]) {
          yield* h.sessions.wait(worker)
          yield* h.jobs.wait({ id: worker })
          yield* h.sessions.switchAgent({ sessionID: h.parent.id, agent: Agent.ID.make(agent) })

          const gate = yield* h.llm.gate()
          const idle = yield* write(`call-idle-${agent}`, `Idle under ${agent}.`, worker)
          expect(idle).toMatchObject({ status: "completed", metadata: { sessionID: worker, status: "running" } })
          yield* gate.started
          const working = yield* write(`call-working-${agent}`, `At work under ${agent}.`, worker)
          expect(working).toMatchObject({ status: "completed", metadata: { sessionID: worker, status: "running" } })
          yield* gate.release
          yield* reached(`Idle under ${agent}.`)
          yield* reached(`At work under ${agent}.`)
        }
        expect((yield* h.sessions.list({ parentID: lead })).data).toHaveLength(1)
      }),
    30_000,
  )

  for (const replay of [false, true]) {
    e2e.live(`recovers the parent wake after ${replay ? "replayed" : "live"} report acknowledgement`, () =>
      Effect.gen(function* () {
        const dir = yield* tmpdirScoped()
        const database = path.join(dir.path, "ack.sqlite")
        const crashed = yield* Deferred.make<void>()
        const h = yield* harness({ snapshotOnAck: database, inbox: replay ? crashInbox(crashed) : undefined })
        const launched = yield* h.call("launch")
        const child = outputSessionID(launched.metadata)
        yield* h.execution.awaitIdle(child)
        yield* h.jobs.wait({ id: child })
        if (replay) yield* h.restart.resumeSuspendedSessions
        yield* h.execution.awaitIdle(h.parent.id)

        const next = yield* boot(yield* Effect.scope, { database, global: h.global, llm: h.llmContext })
        yield* prepareLocation(next, h.location)
        const pending = yield* next.sessions.inbox(h.parent.id)
        expect(pending).toMatchObject([{ type: "synthetic", payload: { metadata: { childID: child } } }])
        expect(yield* next.jobs.pendingBackground).toEqual([])
        expect(yield* next.store.listSuspended()).toEqual([])
        // The admission rang the parent's doorbell in its own transaction, before the acknowledgement.
        expect(yield* doorbellOf(next, h.parent.id)).toBe(true)
        const parked = yield* next.sessions.create({ location: h.location })
        yield* next.sessions.synthetic({
          sessionID: parked.id,
          text: "admit only",
          metadata: { source: "subagent" },
          resume: false,
        })
        yield* next.restart.resumeSuspendedSessions
        yield* next.execution.awaitIdle(h.parent.id)
        expect((yield* deliveredReports(next, h.parent.id)).map((notice) => notice.id)).toEqual([pending[0]!.id])
        expect(yield* next.sessions.inbox(h.parent.id)).toEqual([])
        expect(yield* next.sessions.inbox(parked.id)).toHaveLength(1)
      }),
    )
  }

  e2e.live(
    "cancelling a held child's blocking inbox rows one by one holds until the last and reports to the parent",
    () =>
      Effect.gen(function* () {
        const h = yield* harness({ config: { experimental: { subagent_join: true } } })
        yield* h.llm.serve(
          script({
            reviewer: [TestLLM.text("held child answer", "turn-1")],
            build: [TestLLM.text("parent ack", "parent-1")],
          }),
        )
        const child = yield* h.sessions.create({
          parentID: h.parent.id,
          title: "join child",
          agent: Agent.ID.make("reviewer"),
          model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
        })
        const grandchild = yield* h.sessions.create({
          parentID: child.id,
          title: "blocker",
          model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
        })
        const blocker = yield* h.sessions.prompt({
          sessionID: grandchild.id,
          id: SessionMessage.ID.make("msg_blocker"),
          text: "blocking pending prompt",
          delivery: "queue",
          resume: false,
        })

        const launched = yield* h.call("call-launch", { description: "join review", sessionID: child.id })
        expect(launched).toMatchObject({ status: "completed", metadata: { status: "running" } })
        yield* h.execution.awaitIdle(child.id)
        expect(yield* h.jobs.get(child.id)).toMatchObject({ status: "running" })
        expect(yield* deliveredReports(h, h.parent.id)).toEqual([])

        const childBlocker = yield* h.sessions.prompt({
          sessionID: child.id,
          id: SessionMessage.ID.make("msg_blocker_child"),
          text: "child pending prompt",
          delivery: "queue",
          resume: false,
        })

        yield* h.sessions.cancelInbox({ sessionID: grandchild.id, inboxID: blocker.id })
        yield* h.execution.awaitIdle(child.id)
        expect(yield* h.jobs.get(child.id)).toMatchObject({ status: "running" })
        expect(yield* deliveredReports(h, h.parent.id)).toEqual([])
        expect((yield* h.llm.requests()).filter((request) => request.model.id === "reviewer")).toHaveLength(1)
        expect(yield* h.sessions.inbox(child.id)).toMatchObject([{ id: childBlocker.id }])
        expect(yield* h.sessions.inbox(grandchild.id)).toEqual([])

        yield* h.sessions.cancelInbox({ sessionID: child.id, inboxID: childBlocker.id })
        yield* waitForReports(h, h.parent.id, 1)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]!.text).toContain("held child answer")
        expect(reports[0]!.metadata).toMatchObject({ source: "subagent", childID: child.id, state: "completed" })
        yield* h.jobs.wait({ id: child.id })
        expect(yield* h.jobs.get(child.id)).toBeUndefined()
        expect(yield* h.jobs.pendingBackground).toEqual([])
        expect(yield* h.sessions.inbox(child.id)).toEqual([])
        expect(yield* h.sessions.inbox(grandchild.id)).toEqual([])
      }),
    30_000,
  )

  e2e.live(
    "replays the report committed before a crash without running the child again",
    () =>
      Effect.gen(function* () {
        const crashed = yield* Deferred.make<void>()
        const h = yield* harness({ inbox: crashInbox(crashed) })
        yield* h.llm.serve(
          script({
            reviewer: [TestLLM.text("[parent: done] crash-safe answer", "turn-1")],
            build: [TestLLM.text("parent ack", "parent-1")],
          }),
        )

        const launched = yield* h.call("call-launch")
        const childID = outputSessionID(launched.metadata)
        yield* Deferred.await(crashed)
        yield* h.sessions.wait(childID)
        yield* h.jobs.wait({ id: childID })

        // The terminal transaction released the claim and persisted the report,
        // but delivery never happened.
        expect((yield* h.sessions.context(h.parent.id)).filter((message) => message.type === "synthetic")).toEqual([])
        expect(yield* h.jobs.pendingBackground).toMatchObject([
          { id: childID, status: "completed", output: "crash-safe answer", recovery: { outstanding: [] } },
        ])
        expect(yield* claims(h)).toEqual({ [h.parent.id]: false, [childID]: false })
        const requests = yield* h.llm.requests()
        const childRequests = requests.filter((request) => request.model.id === "reviewer").length
        expect(childRequests).toBe(1)

        yield* h.restart.resumeSuspendedSessions
        yield* waitForReports(h, h.parent.id, 1)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports[0]!.text).toContain("crash-safe answer")
        expect(yield* h.jobs.pendingBackground).toEqual([])
        expect((yield* h.llm.requests()).filter((request) => request.model.id === "reviewer")).toHaveLength(
          childRequests,
        )
        expect((yield* h.sessions.context(h.parent.id)).filter((message) => message.type === "synthetic")).toHaveLength(
          1,
        )

        // A second sweep is idempotent.
        yield* h.restart.resumeSuspendedSessions
        expect(yield* deliveredReports(h, h.parent.id)).toHaveLength(1)
      }),
    30_000,
  )

  e2e.live(
    "resumes a background child killed mid-turn and reports exactly once",
    () =>
      Effect.gen(function* () {
        const base = yield* setup()
        const database = path.join(base.dir.path, "restart.sqlite")
        const firstScope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(firstScope, Exit.void))
        const first = yield* boot(firstScope, {
          database,
          global: base.global,
          llm: base.llmContext,
        })
        yield* prepareLocation(first, base.location)
        const registry = yield* Tool.Service.pipe(Effect.provide(first.locations.get(base.location)))
        const parent = yield* first.sessions.create({
          location: base.location,
          model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
        })
        yield* base.llm.serve(
          script({
            reviewer: [
              TestLLM.text("[parent: done] interrupted answer", "turn-1"),
              TestLLM.text("[parent: done] recovered answer", "turn-2"),
            ],
            build: [TestLLM.text("parent ack", "parent-1")],
          }),
        )
        const gate = yield* base.llm.gate()
        const launched = yield* executeTool(registry, {
          sessionID: parent.id,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "call-launch",
            name: SubagentTool.name,
            input: { background: true, agent: "reviewer", description: "restart review", prompt: "review this" },
          },
        })
        const childID = outputSessionID(launched.metadata)
        yield* gate.started
        expect(yield* first.jobs.pendingBackground).toMatchObject([{ id: childID, status: "running" }])
        expect((yield* claims(first))[childID]).toBe(true)

        // Crash the first process mid-turn: the claim and running outbox row survive.
        yield* Scope.close(firstScope, Exit.void)
        yield* gate.release

        const secondScope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(secondScope, Exit.void))
        const second = yield* boot(secondScope, {
          database,
          global: base.global,
          llm: base.llmContext,
        })
        yield* prepareLocation(second, base.location)
        expect((yield* claims(second))[childID]).toBe(true)
        expect(yield* second.jobs.pendingBackground).toMatchObject([{ id: childID, status: "running" }])
        expect((yield* second.sessions.get(childID)).parentID).toBe(parent.id)
        yield* second.restart.resumeSuspendedSessions

        yield* waitForReports(second, parent.id, 1)
        const reports = yield* deliveredReports(second, parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]!.text).toContain("recovered answer")
        expect(reports[0]!.text).not.toContain("interrupted answer")
        expect(yield* second.jobs.pendingBackground).toEqual([])
        expect((yield* claims(second))[childID]).toBe(false)
        const reviewerRequests = (yield* base.llm.requests()).filter((request) => request.model.id === "reviewer")
        expect(reviewerRequests).toHaveLength(2)

        yield* second.restart.resumeSuspendedSessions
        expect(yield* deliveredReports(second, parent.id)).toHaveLength(1)
      }),
    30_000,
  )

  // openforge (workspace task bckrrvjt4aeh): only the run's last reply was reported, so a message that waited for the child
  // took a marked reply's place, and its parent heard of it with the child's next report, or never.
  e2e.live(
    "a marked reply reaches the parent once when a message waits and the run goes on, and so does the next one",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        const turns = yield* Effect.forEach(
          [
            "[parent: done] first answer",
            "Noted, it changes nothing.",
            "[parent: decision] second answer",
            "Nothing more.",
          ],
          (text) =>
            Effect.all({ text: Effect.succeed(text), started: Deferred.make<void>(), release: Deferred.make<void>() }),
        )
        const asked = { count: 0 }
        yield* h.llm.serve((request) => {
          const turn = request.model.id === "reviewer" ? turns[asked.count++] : undefined
          if (!turn) return TestLLM.text("parent ack", `parent-${crypto.randomUUID()}`)
          return Stream.unwrap(
            Deferred.succeed(turn.started, undefined).pipe(
              Effect.andThen(Deferred.await(turn.release)),
              Effect.as(Stream.fromIterable(TestLLM.text(turn.text, `turn-${asked.count}`))),
            ),
          )
        })
        const launched = yield* h.call("call-launch")
        const childID = outputSessionID(launched.metadata)
        // Each message comes while the child writes, so its run goes on after the reply.
        const goOn = Effect.fnUntraced(function* (turn: (typeof turns)[number]) {
          yield* Deferred.await(turn.started)
          yield* h.sessions.synthetic({ sessionID: childID, text: "A command ended." })
          yield* Deferred.succeed(turn.release, undefined)
        })
        yield* goOn(turns[0]!)
        yield* Deferred.await(turns[1]!.started)
        // The first reply is there before the child has answered the message.
        yield* waitForReports(h, h.parent.id, 1)
        expect(yield* deliveredReports(h, h.parent.id)).toMatchObject([
          { description: "review · done", metadata: { childID, state: "completed", reply: "done" } },
        ])
        yield* goOn(turns[1]!)
        yield* goOn(turns[2]!)
        yield* Deferred.succeed(turns[3]!.release, undefined)
        yield* waitForReports(h, h.parent.id, 2)
        yield* h.sessions.wait(childID)
        yield* h.jobs.wait({ id: childID })
        yield* h.sessions.wait(h.parent.id)

        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports.map((report) => report.description)).toEqual(["review · done", "review · decision"])
        expect(reports[0]!.text).toContain("first answer")
        expect(reports[1]!.text).toContain("second answer")
        // The parent has its word: the end without a header is a silent note, which wakes nobody.
        expect(yield* h.sessions.inbox(h.parent.id)).toMatchObject([
          { payload: { description: "review · idle", metadata: { silent: true } } },
        ])
        expect(asked.count).toBe(4)
        expect((yield* h.llm.requests()).filter((request) => request.model.id === "build")).toHaveLength(2)
        expect(yield* h.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )

  e2e.live(
    "a marked reply reaches the parent once when a plugin's message at the end of the run makes it go on",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.text("[parent: done] first answer", "turn-1"),
              TestLLM.text("It is set done.", "turn-2"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const hooks = yield* PluginHooks.Service.pipe(Effect.provide(h.locations.get(h.location)))
        const checked = new Set<Session.ID>()
        yield* hooks.register("session", "experimental.idle", (event) =>
          Effect.gen(function* () {
            if (event.sessionID === h.parent.id || checked.has(event.sessionID)) return
            checked.add(event.sessionID)
            yield* h.sessions.synthetic({ sessionID: event.sessionID, text: "Is it done?" }).pipe(Effect.orDie)
          }),
        )
        const launched = yield* h.call("call-launch")
        const childID = outputSessionID(launched.metadata)
        yield* waitForReports(h, h.parent.id, 1)
        yield* h.sessions.wait(childID)
        yield* h.jobs.wait({ id: childID })
        yield* h.sessions.wait(h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(checked.has(childID)).toBe(true)
        expect(reports.filter((report) => report.text.includes("first answer"))).toMatchObject([
          { description: "review · done", metadata: { childID, reply: "done" } },
        ])
        expect((yield* h.llm.requests()).filter((request) => request.model.id === "reviewer")).toHaveLength(2)
      }),
    30_000,
  )

  e2e.live(
    "a follow-up of the parent's that a marked reply crossed is still owed its answer",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.text("[parent: done] first answer", "turn-1"),
              TestLLM.text("The follow-up's answer", "turn-2"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const gate = yield* h.llm.gate()
        const launched = yield* h.call("call-launch")
        const childID = outputSessionID(launched.metadata)
        yield* gate.started
        yield* h.call("call-follow-up", { sessionID: childID })
        yield* gate.release
        yield* waitForReports(h, h.parent.id, 2)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports.map((report) => report.description)).toEqual(["review · done", expect.any(String)])
        expect(reports[0]!.text).toContain("first answer")
      }),
    30_000,
  )

  e2e.live(
    "a call that waits for the child gets a marked reply the run went on past as a message, and its last answer",
    () =>
      Effect.gen(function* () {
        const h = yield* harness()
        yield* h.llm.serve(
          script({
            reviewer: [
              TestLLM.text("[parent: question] first answer", "turn-1"),
              TestLLM.text("last answer", "turn-2"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const gate = yield* h.llm.gate()
        const call = yield* h.call("call-wait", { background: false }).pipe(Effect.forkScoped)
        yield* gate.started
        const [child] = (yield* h.sessions.list({ parentID: h.parent.id })).data
        yield* h.sessions.synthetic({ sessionID: child!.id, text: "A command ended." })
        yield* gate.release
        const answer = yield* Fiber.join(call)
        yield* h.sessions.wait(child!.id)
        yield* h.sessions.wait(h.parent.id)
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports[0]).toMatchObject({ description: "review · question" })
        expect(reports[0]!.text).toContain("first answer")
        // The last answer is the call's, or a message where the first one moved the call to the background.
        const all = [JSON.stringify(answer.content), ...reports.map((report) => report.text)].join("\n")
        expect(all.split("first answer")).toHaveLength(2)
        expect(all.split("last answer")).toHaveLength(2)
      }),
    30_000,
  )

  e2e.live(
    "a marked reply recorded before a crash is sent by the next start, once, though its run goes on",
    () =>
      Effect.gen(function* () {
        const crashed = yield* Deferred.make<void>()
        const base = yield* setup()
        const input = { database: path.join(base.dir.path, "ahead.sqlite"), global: base.global, llm: base.llmContext }
        const firstScope = yield* Scope.make()
        yield* Effect.addFinalizer(() => Scope.close(firstScope, Exit.void))
        const first = yield* boot(firstScope, { ...input, inbox: crashInbox(crashed) })
        yield* prepareLocation(first, base.location)
        const registry = yield* Tool.Service.pipe(Effect.provide(first.locations.get(base.location)))
        const parent = yield* first.sessions.create({
          location: base.location,
          model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
        })
        yield* base.llm.serve(
          script({
            reviewer: [
              TestLLM.text("[parent: done] crash-safe answer", "turn-1"),
              TestLLM.text("cut off", "turn-2"),
              TestLLM.text("Nothing more.", "turn-3"),
            ],
            build: [TestLLM.text("parent ack", "parent-1"), TestLLM.text("parent ack", "parent-2")],
          }),
        )
        const gate = yield* base.llm.gate()
        const launched = yield* executeTool(registry, {
          sessionID: parent.id,
          ...toolIdentity,
          call: {
            type: "tool-call",
            id: "call-launch",
            name: SubagentTool.name,
            input: { background: true, agent: "reviewer", description: "review", prompt: "review this" },
          },
        })
        const childID = outputSessionID(launched.metadata)
        yield* gate.started
        yield* first.sessions.prompt({ sessionID: childID, text: "And the doors?" })
        const second = yield* base.llm.gate()
        yield* gate.release
        yield* Deferred.await(crashed)
        yield* second.started
        expect(yield* deliveredReports(first, parent.id)).toEqual([])
        yield* Scope.close(firstScope, Exit.void)
        yield* second.release

        const next = yield* boot(yield* Effect.scope, input)
        yield* prepareLocation(next, base.location)
        yield* next.restart.resumeSuspendedSessions
        yield* waitForReports(next, parent.id, 1)
        yield* next.sessions.wait(childID)
        yield* next.sessions.wait(parent.id)
        yield* next.restart.resumeSuspendedSessions
        yield* next.sessions.wait(parent.id)
        const reports = yield* deliveredReports(next, parent.id)
        expect(reports.filter((report) => report.text.includes("crash-safe answer"))).toHaveLength(1)
        expect(yield* next.jobs.pendingBackground).toEqual([])
      }),
    30_000,
  )

  e2e.live(
    "deleting a parent mid-run settles cleanly without leftover job rows",
    () => {
      const errors: string[] = []
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Error") errors.push(String(message))
      })
      return Effect.gen(function* () {
        const h = yield* harness()
        yield* h.llm.serve(
          script({
            reviewer: [TestLLM.text("never delivered", "turn-1")],
            build: [TestLLM.text("parent ack", "parent-1")],
          }),
        )
        const gate = yield* h.llm.gate()
        const launched = yield* h.call("call-launch")
        const childID = outputSessionID(launched.metadata)
        yield* gate.started
        expect((yield* claims(h))[childID]).toBe(true)

        expect(Exit.isSuccess(yield* h.sessions.remove(h.parent.id).pipe(Effect.exit))).toBe(true)
        yield* h.execution.awaitIdle(h.parent.id)
        yield* gate.release
        expect(yield* h.sessions.get(h.parent.id).pipe(Effect.exit)).toMatchObject({ _tag: "Failure" })
        expect(yield* h.sessions.get(childID).pipe(Effect.exit)).toMatchObject({ _tag: "Failure" })
        expect(yield* h.jobs.pendingBackground).toEqual([])
        expect(yield* h.jobs.get(childID)).toBeUndefined()
        expect(yield* h.database.db.select().from(JobTable).all().pipe(Effect.orDie)).toEqual([])
        expect(errors).toEqual([])
      }).pipe(Effect.provide(Logger.layer([logger])))
    },
    30_000,
  )

  e2e.live(
    "deleting a child mid-run settles cleanly and clears its job",
    () => {
      const errors: string[] = []
      const logger = Logger.make(({ logLevel, message }) => {
        if (logLevel === "Error") errors.push(String(message))
      })
      return Effect.gen(function* () {
        const h = yield* harness()
        yield* h.llm.serve(
          script({
            reviewer: [TestLLM.text("never delivered", "turn-1")],
            build: [TestLLM.text("parent ack", "parent-1")],
          }),
        )
        const gate = yield* h.llm.gate()
        const launched = yield* h.call("call-launch")
        const childID = outputSessionID(launched.metadata)
        yield* gate.started

        expect(Exit.isSuccess(yield* h.sessions.remove(childID).pipe(Effect.exit))).toBe(true)
        yield* gate.release
        yield* h.sessions.wait(h.parent.id)
        expect(yield* h.sessions.get(childID).pipe(Effect.exit)).toMatchObject({ _tag: "Failure" })
        expect(yield* h.sessions.get(h.parent.id)).toMatchObject({ id: h.parent.id })
        expect(yield* h.jobs.pendingBackground).toEqual([])
        expect(yield* h.jobs.get(childID)).toBeUndefined()
        expect(yield* h.database.db.select().from(JobTable).all().pipe(Effect.orDie)).toEqual([])
        const reports = yield* deliveredReports(h, h.parent.id)
        expect(reports).toHaveLength(1)
        expect(reports[0]!.metadata).toMatchObject({ source: "subagent", childID, state: "cancelled" })
        expect(errors).toEqual([])
      }).pipe(Effect.provide(Logger.layer([logger])))
    },
    30_000,
  )
})

// A silent note may start a turn only when whoever wakes the chat decided that for it (tasks pjr42pjdptww and
// vv49m4kxhr7q). On the real runner and execution: a scripted runner takes every wake for a turn.
describe("silent notes end to end", () => {
  /** A lead with a finished turn, whose workers and own answers end when the test says so. */
  const lead = Effect.fnUntraced(function* (jobs?: JobNode) {
    const base = yield* setup()
    const input = { database: path.join(base.dir.path, "notes.sqlite"), global: base.global, llm: base.llmContext }
    const app = yield* boot(yield* Effect.scope, { ...input, jobs })
    yield* prepareLocation(app, base.location)
    const registry = yield* Tool.Service.pipe(Effect.provide(app.locations.get(base.location)))
    const parent = yield* app.sessions.create({
      location: base.location,
      model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
    })
    const workers = new Map<string, Deferred.Deferred<string>>()
    const next: { held?: Deferred.Deferred<void> } = {}
    const asked: string[] = []
    const after = (ready: Effect.Effect<string>, id: string) =>
      Stream.unwrap(ready.pipe(Effect.map((text) => Stream.fromIterable(TestLLM.text(text, id)))))
    yield* base.llm.serve((request) => {
      const said = JSON.stringify(request.messages)
      const worker = [...workers].find(([name]) => request.model.id === "reviewer" && said.includes(name))
      if (worker) return after(Deferred.await(worker[1]), worker[0])
      asked.push(said)
      const held = next.held
      next.held = undefined
      return after(
        (held ? Deferred.await(held) : Effect.void).pipe(Effect.as("## Objective\n- Wait for the kits")),
        `lead-${asked.length}`,
      )
    })
    const work = Effect.fnUntraced(function* (name: string) {
      const done = yield* Deferred.make<string>()
      workers.set(name, done)
      const launched = yield* executeTool(registry, {
        sessionID: parent.id,
        ...toolIdentity,
        call: {
          type: "tool-call",
          id: `call-${name}`,
          name: SubagentTool.name,
          input: { background: true, agent: "reviewer", description: name, prompt: `Build the ${name}` },
        },
      })
      const id = outputSessionID(launched.metadata)
      return {
        id,
        /** Ends the worker without a header. */
        end: Deferred.succeed(done, `The ${name} is built.`).pipe(
          Effect.andThen(app.sessions.wait(id)),
          Effect.andThen(app.jobs.wait({ id })),
        ),
      }
    })
    const hold = Effect.gen(function* () {
      next.held = yield* Deferred.make<void>()
      return Deferred.succeed(next.held, undefined)
    })
    const until = (condition: Effect.Effect<boolean, unknown>) =>
      condition.pipe(
        Effect.repeat({ until: (met) => met, times: 500, schedule: Schedule.spaced(20) }),
        Effect.tap((met) => Effect.sync(() => expect(met).toBe(true))),
      )
    /** The notes waiting for the lead's next request. */
    const waiting = Effect.map(app.sessions.inbox(parent.id), (items) =>
      items.map((item) => (item.type === "synthetic" ? item.payload.description : item.type)),
    )
    /** Nothing more starts by itself. */
    const settled = Effect.sleep(100).pipe(Effect.andThen(app.sessions.wait(parent.id)))
    yield* app.sessions.prompt({ sessionID: parent.id, text: "Get two kits built" })
    yield* app.sessions.wait(parent.id)
    expect(asked).toHaveLength(1)
    return { ...base, app, input, parent, asked, work, hold, until, waiting, settled }
  })
  const note = (name: string) => `${name} is idle and sent no report`
  const times = (text: string, part: string) => text.split(part).length - 1

  e2e.live(
    "a manual compaction of an idle lead starts no turn for the notes it waits with; its next prompt takes them along",
    () =>
      Effect.gen(function* () {
        const h = yield* lead()
        const doors = yield* h.work("door kit")
        yield* h.work("window kit")
        yield* doors.end
        // The lead gave the work and hasn't heard of it, but its other worker still runs.
        yield* h.until(Effect.map(h.waiting, (notes) => notes.length === 1))
        expect(yield* h.app.sessions.inbox(h.parent.id)).toMatchObject([
          { payload: { metadata: { silent: true, owed: true } } },
        ])

        yield* h.app.sessions.compact({ sessionID: h.parent.id })
        yield* h.app.sessions.wait(h.parent.id)
        yield* h.settled
        expect((yield* h.app.sessions.context(h.parent.id)).some((message) => message.type === "compaction")).toBe(true)
        expect(h.asked).toHaveLength(2)
        expect(yield* h.waiting).toEqual(["door kit · idle"])

        yield* h.app.sessions.prompt({ sessionID: h.parent.id, text: "How is it going?" })
        yield* h.app.sessions.wait(h.parent.id)
        yield* h.settled
        expect(h.asked).toHaveLength(3)
        expect(h.asked[2]).toContain(note("door kit"))
        expect(yield* h.waiting).toEqual([])
      }),
    30_000,
  )

  e2e.live(
    "a worker that ends in its lead's last step gives the lead one more turn, which reads the note",
    () =>
      Effect.gen(function* () {
        const h = yield* lead()
        const doors = yield* h.work("door kit")
        const finish = yield* h.hold
        yield* h.app.sessions.prompt({ sessionID: h.parent.id, text: "Anything new?" })
        yield* h.until(Effect.sync(() => h.asked.length === 2))
        yield* doors.end
        yield* h.until(Effect.map(h.waiting, (notes) => notes.length === 1))
        expect(h.asked).toHaveLength(2)

        yield* finish
        yield* h.until(Effect.sync(() => h.asked.length === 3))
        yield* h.app.sessions.wait(h.parent.id)
        yield* h.settled
        expect(h.asked).toHaveLength(3)
        expect(times(h.asked[2]!, note("door kit"))).toBe(1)
        expect(yield* h.waiting).toEqual([])
      }),
    30_000,
  )

  e2e.live(
    "a worker that ends while its idle lead is compacted by hand gives the lead one turn after it",
    () =>
      Effect.gen(function* () {
        const h = yield* lead()
        const doors = yield* h.work("door kit")
        const finish = yield* h.hold
        yield* h.app.sessions.compact({ sessionID: h.parent.id })
        yield* h.until(Effect.sync(() => h.asked.length === 2))
        yield* doors.end
        yield* h.until(Effect.map(h.waiting, (notes) => notes.length === 1))

        yield* finish
        yield* h.until(Effect.sync(() => h.asked.length === 3))
        yield* h.app.sessions.wait(h.parent.id)
        yield* h.settled
        expect(h.asked).toHaveLength(3)
        expect(times(h.asked[2]!, note("door kit"))).toBe(1)
        expect(yield* h.waiting).toEqual([])
      }),
    30_000,
  )

  e2e.live(
    "a lead the person stops doesn't go on for a silent note",
    () =>
      Effect.gen(function* () {
        const h = yield* lead()
        const doors = yield* h.work("door kit")
        yield* h.hold
        yield* h.app.sessions.prompt({ sessionID: h.parent.id, text: "Anything new?" })
        yield* h.until(Effect.sync(() => h.asked.length === 2))
        yield* doors.end
        yield* h.until(Effect.map(h.waiting, (notes) => notes.length === 1))

        // With `resume`, a stop goes on with what waits for the chat.
        yield* h.app.sessions.interrupt(h.parent.id, { resume: true })
        yield* h.app.sessions.wait(h.parent.id)
        yield* h.settled
        expect(h.asked).toHaveLength(2)
        expect(yield* h.waiting).toEqual(["door kit · idle"])
      }),
    30_000,
  )

  e2e.live(
    "a stop between the wake and the lead's turn loses nothing: the next start reads the note, once",
    () =>
      Effect.gen(function* () {
        const stop: Parameters<typeof heldStart>[0] = {
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        }
        const h = yield* lead(heldStart(stop))
        // The first process ends with the test; its held start must not keep it.
        yield* Effect.addFinalizer(() => Deferred.succeed(stop.release, undefined))
        const doors = yield* h.work("door kit")
        const finish = yield* h.hold
        yield* h.app.sessions.prompt({ sessionID: h.parent.id, text: "Anything new?" })
        yield* h.until(Effect.sync(() => h.asked.length === 2))
        yield* doors.end
        yield* h.until(Effect.map(h.waiting, (notes) => notes.length === 1))
        stop.sessionID = h.parent.id
        yield* finish
        yield* Deferred.await(stop.reached)
        expect((yield* claims(h.app))[h.parent.id]).toBe(false)

        const second = yield* boot(yield* Effect.scope, h.input)
        yield* prepareLocation(second, h.location)
        yield* second.restart.resumeSuspendedSessions
        yield* h.until(Effect.sync(() => h.asked.length === 3))
        yield* second.sessions.wait(h.parent.id)
        expect(times(h.asked[2]!, note("door kit"))).toBe(1)
        yield* second.restart.resumeSuspendedSessions
        yield* Effect.sleep(100)
        yield* second.sessions.wait(h.parent.id)
        expect(h.asked).toHaveLength(3)
        expect(yield* second.sessions.inbox(h.parent.id)).toEqual([])
      }),
    30_000,
  )
})

// Background work that ends with a restart was to resume its chat (workspace task 6nv41bave6g4). On the real runner and
// execution: one chat of each family is told, and the subagents sleep on.
describe("background work a restart ended, end to end", () => {
  /** A first process with a top chat that finished a turn; `restart` ends it and starts the next. */
  const family = Effect.fnUntraced(function* () {
    const base = yield* setup()
    const input = { database: path.join(base.dir.path, "lost.sqlite"), global: base.global, llm: base.llmContext }
    const asked: { readonly model: string; readonly said: string }[] = []
    const next: { held?: Deferred.Deferred<void> } = {}
    yield* base.llm.serve((request) => {
      asked.push({ model: request.model.id, said: JSON.stringify(request.messages) })
      const held = next.held
      next.held = undefined
      return Stream.unwrap(
        (held ? Deferred.await(held) : Effect.void).pipe(
          Effect.as(Stream.fromIterable(TestLLM.text("Noted", `turn-${asked.length}`))),
        ),
      )
    })
    const start = Effect.fnUntraced(function* (jobs?: JobNode) {
      const scope = yield* Scope.make()
      yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
      const app = yield* boot(scope, { ...input, jobs })
      yield* prepareLocation(app, base.location)
      return { ...app, stop: Scope.close(scope, Exit.void) }
    })
    const first = yield* start()
    const chat = (title: string, parentID?: Session.ID) =>
      first.sessions
        .create({
          title,
          model: Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") }),
          ...(parentID ? { parentID, agent: Agent.ID.make("reviewer") } : { location: base.location }),
        })
        .pipe(Effect.map((session) => session.id))
    /** A command in the background that no process knows after the restart. */
    const command = Effect.fnUntraced(function* (sessionID: Session.ID, text: string) {
      const id = `sh_${text.replaceAll(" ", "_")}`
      yield* first.jobs.start({
        id,
        type: "shell",
        recovery: { kind: "shell", sessionID, shellID: id, command: text },
        run: Effect.never,
      })
      yield* first.jobs.background(id)
    })
    const until = (condition: Effect.Effect<boolean, unknown>) =>
      condition.pipe(
        Effect.repeat({ until: (met) => met, times: 500, schedule: Schedule.spaced(20) }),
        Effect.tap((met) => Effect.sync(() => expect(met).toBe(true))),
      )
    /** Nothing more starts by itself. */
    const settled = (app: { readonly sessions: Session.Interface }, sessionID: Session.ID) =>
      Effect.sleep(100).pipe(Effect.andThen(app.sessions.wait(sessionID)))
    const inbox = (app: { readonly sessions: Session.Interface }, sessionID: Session.ID) =>
      Effect.map(app.sessions.inbox(sessionID), (items) =>
        items.map((item) => (item.type === "synthetic" ? item.payload.description : item.type)),
      )
    const top = yield* chat("top")
    yield* first.sessions.prompt({ sessionID: top, text: "Get a house built" })
    yield* first.sessions.wait(top)
    expect(asked).toHaveLength(1)
    const hold = Effect.gen(function* () {
      const held = yield* Deferred.make<void>()
      // A process that ends with the test must not wait for it.
      yield* Effect.addFinalizer(() => Deferred.succeed(held, undefined))
      next.held = held
      return Deferred.succeed(held, undefined)
    })
    return { first, start, chat, command, until, settled, inbox, hold, top, asked }
  })
  const times = (text: string, part: string) => text.split(part).length - 1

  e2e.live(
    "the top chat is woken once for all its sleeping subagents, which sleep on, and no older notice wakes a chat",
    () =>
      Effect.gen(function* () {
        const h = yield* family()
        const doors = yield* h.chat("door kit", h.top)
        const hinges = yield* h.chat("hinge kit", doors)
        const windows = yield* h.chat("window kit", h.top)
        yield* h.command(hinges, "build hinges")
        yield* h.command(windows, "build frames")
        for (let pane = 1; pane <= 6; pane++) yield* h.command(windows, `cut pane ${pane}`)
        // What an earlier restart left: a waiting notice without a job.
        const other = yield* h.chat("another top chat")
        const helper = yield* h.chat("its helper", other)
        for (const sessionID of [other, helper])
          yield* h.first.sessions.synthetic({ sessionID, text: "Lost long ago", description: "old", resume: false })
        yield* h.first.stop

        const second = yield* h.start()
        yield* second.restart.resumeSuspendedSessions
        yield* h.until(Effect.sync(() => h.asked.length === 2))
        yield* h.settled(second, h.top)
        expect(h.asked.map((request) => request.model)).toEqual(["build", "build"])
        const { said } = h.asked[1]!
        for (const text of [
          `- hinge kit (reviewer, sessionID: ${hinges}, started by ${doors})`,
          `- window kit (reviewer, sessionID: ${windows})`,
          `(sh_build_hinges): build hinges`,
          `(sh_build_frames): build frames`,
          `(sh_cut_pane_4): cut pane 4`,
          `- and 2 more`,
        ])
          expect(times(said, text)).toBe(1)
        expect(yield* h.inbox(second, hinges)).toEqual(["build hinges"])
        expect(yield* h.inbox(second, windows)).toHaveLength(7)
        expect(yield* h.inbox(second, h.top)).toEqual([])
        for (const sessionID of [other, helper]) expect(yield* h.inbox(second, sessionID)).toEqual(["old"])
        expect(yield* second.jobs.pendingBackground).toEqual([])
        yield* second.stop

        const third = yield* h.start()
        yield* third.restart.resumeSuspendedSessions
        yield* h.settled(third, h.top)
        expect(h.asked).toHaveLength(2)
        expect(yield* h.inbox(third, h.top)).toEqual([])
      }),
    30_000,
  )

  e2e.live(
    "a chat the restart cut off reads of its subagents' lost work in the turn it resumes, and nobody above it is told",
    () =>
      Effect.gen(function* () {
        const h = yield* family()
        const lead = yield* h.chat("lead", h.top)
        const doors = yield* h.chat("door kit", lead)
        yield* h.command(doors, "build doors")
        yield* h.command(lead, "build walls")
        yield* h.hold
        yield* h.first.sessions.prompt({ sessionID: lead, text: "How far are the doors?" })
        yield* h.until(Effect.sync(() => h.asked.length === 2))
        yield* h.first.stop

        const second = yield* h.start()
        expect((yield* claims(second))[lead]).toBe(true)
        yield* second.restart.resumeSuspendedSessions
        yield* h.until(Effect.sync(() => h.asked.length === 3))
        yield* h.settled(second, lead)
        yield* h.settled(second, h.top)
        expect(h.asked.map((request) => request.model)).toEqual(["build", "reviewer", "reviewer"])
        expect(times(h.asked[2]!.said, `- door kit (reviewer, sessionID: ${doors})`)).toBe(1)
        expect(times(h.asked[2]!.said, "Command cancelled because the server restarted")).toBe(1)
        expect(yield* h.inbox(second, lead)).toEqual([])
        expect(yield* h.inbox(second, doors)).toEqual(["build doors"])
      }),
    30_000,
  )

  e2e.live(
    "a chat cut off whose restart budget is used up sleeps too: the chat above it is told of its work and its subagents'",
    () =>
      Effect.gen(function* () {
        const h = yield* family()
        const lead = yield* h.chat("lead", h.top)
        const doors = yield* h.chat("door kit", lead)
        yield* h.command(doors, "build doors")
        yield* h.command(lead, "build walls")
        yield* h.hold
        yield* h.first.sessions.prompt({ sessionID: lead, text: "How far are the doors?" })
        yield* h.until(Effect.sync(() => h.asked.length === 2))
        yield* h.first.database.db
          .update(SessionTable)
          .set({ resume_attempts: 10 })
          .where(eq(SessionTable.id, lead))
          .run()
          .pipe(Effect.orDie)
        yield* h.first.stop

        const second = yield* h.start()
        yield* second.restart.resumeSuspendedSessions
        yield* h.until(Effect.sync(() => h.asked.length === 3))
        yield* h.settled(second, h.top)
        yield* h.settled(second, lead)
        expect(h.asked.map((request) => request.model)).toEqual(["build", "reviewer", "build"])
        expect(times(h.asked[2]!.said, `- lead (reviewer, sessionID: ${lead})`)).toBe(1)
        expect(times(h.asked[2]!.said, `- door kit (reviewer, sessionID: ${doors}, started by ${lead})`)).toBe(1)
        expect(yield* h.inbox(second, lead)).toEqual(["build walls"])
        expect(yield* h.inbox(second, doors)).toEqual(["build doors"])
      }),
    30_000,
  )

  e2e.live(
    "two families are told apart: one message each, which names none of the other's subagents",
    () =>
      Effect.gen(function* () {
        const h = yield* family()
        const garden = yield* h.chat("garden")
        yield* h.command(yield* h.chat("door kit", h.top), "build doors")
        yield* h.command(yield* h.chat("fence kit", garden), "build fences")
        yield* h.first.stop

        const second = yield* h.start()
        yield* second.restart.resumeSuspendedSessions
        yield* h.until(Effect.sync(() => h.asked.length === 3))
        for (const sessionID of [h.top, garden]) yield* h.settled(second, sessionID)
        expect(h.asked).toHaveLength(3)
        const told = h.asked.slice(1).map((request) => request.said)
        for (const [own, other] of [
          ["door", "fence"],
          ["fence", "door"],
        ]) {
          const message = told.find((said) => said.includes(`- ${own} kit (`))
          expect(times(message ?? "", `build ${own}s`)).toBe(1)
          expect(message).not.toContain(other)
        }
      }),
    30_000,
  )

  for (const why of [undefined, "stopped", "archived", "is taking a change back in"] as const)
    e2e.live(
      why
        ? `a top chat the person ${why} isn't woken for lost work: what it is told waits for his next message`
        : "a top chat is woken once for lost work of its own",
      () =>
        Effect.gen(function* () {
          const h = yield* family()
          yield* h.command(h.top, "build walls")
          if (why) yield* h.command(yield* h.chat("door kit", h.top), "build doors")
          if (why === "stopped") {
            yield* h.hold
            yield* h.first.sessions.prompt({ sessionID: h.top, text: "Anything new?" })
            yield* h.until(Effect.sync(() => h.asked.length === 2))
            yield* h.first.sessions.interrupt(h.top)
            yield* h.first.sessions.wait(h.top)
          }
          if (why === "archived") yield* h.first.sessions.archive(h.top)
          if (why === "is taking a change back in") {
            const message = (yield* h.first.sessions.messages({ sessionID: h.top })).find(
              (item) => item.type === "user",
            )
            yield* h.first.sessions.revert.stage({ sessionID: h.top, messageID: message!.id, files: false })
          }
          const before = h.asked.length
          yield* h.first.stop

          for (let restart = 0; restart < 2; restart++) {
            const app = yield* h.start()
            yield* app.restart.resumeSuspendedSessions
            if (!why) yield* h.until(Effect.sync(() => h.asked.length === before + 1))
            yield* h.settled(app, h.top)
            expect(h.asked).toHaveLength(before + (why ? 0 : 1))
            expect(yield* h.inbox(app, h.top)).toEqual(
              why ? ["build walls", "1 sleeping subagent lost background work"] : [],
            )
            yield* app.stop
          }
          if (!why) expect(h.asked.at(-1)!.said).toContain("Command cancelled because the server restarted")
        }),
      30_000,
    )

  e2e.live(
    "a second stop while the restart tells the top chat, or before its turn, loses nothing and tells it once",
    () =>
      Effect.gen(function* () {
        const h = yield* family()
        const doors = yield* h.chat("door kit", h.top)
        yield* h.command(doors, "build doors")
        yield* h.command(doors, "build frames")
        yield* h.first.stop

        // The first ends as it hands the message over: neither the message nor the jobs' end is stored.
        const dying = yield* h.start(
          Job.node.mapLayer((layer) =>
            Layer.effect(
              Job.Service,
              Effect.map(Job.Service, (jobs) =>
                Job.Service.of({ ...jobs, deleteBackgroundRow: () => Effect.die(new Error("simulated stop")) }),
              ),
            ).pipe(Layer.provide(layer)),
          ),
        )
        yield* dying.restart.resumeSuspendedSessions
        yield* h.settled(dying, h.top)
        expect(h.asked).toHaveLength(1)
        expect(yield* h.inbox(dying, h.top)).toEqual([])
        expect(yield* h.inbox(dying, doors)).toHaveLength(2)
        expect(yield* dying.jobs.pendingBackground).toHaveLength(2)
        yield* dying.stop

        // The next ends with the message stored and the top chat's turn not begun.
        const stop: Parameters<typeof heldStart>[0] = {
          sessionID: h.top,
          reached: yield* Deferred.make<void>(),
          release: yield* Deferred.make<void>(),
        }
        const held = yield* h.start(heldStart(stop))
        yield* Effect.addFinalizer(() => Deferred.succeed(stop.release, undefined))
        yield* held.restart.resumeSuspendedSessions
        yield* Deferred.await(stop.reached)
        expect((yield* claims(held))[h.top]).toBe(false)
        expect(yield* h.inbox(held, h.top)).toEqual(["1 sleeping subagent lost background work"])
        expect(yield* held.jobs.pendingBackground).toEqual([])

        const last = yield* h.start()
        yield* last.restart.resumeSuspendedSessions
        yield* h.until(Effect.sync(() => h.asked.length === 2))
        yield* h.settled(last, h.top)
        yield* last.restart.resumeSuspendedSessions
        yield* h.settled(last, h.top)
        expect(h.asked).toHaveLength(2)
        expect(times(h.asked[1]!.said, `- door kit (reviewer, sessionID: ${doors})`)).toBe(1)
        expect(yield* h.inbox(last, doors)).toHaveLength(2)
      }),
    30_000,
  )
})
