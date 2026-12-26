import { describe, expect, test } from "bun:test"
import fs from "fs"
import path from "path"
import { Clock, Context, DateTime, Deferred, Effect, Exit, Fiber, Layer, Schema, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { AI, StreamEvent, type LLMRequest } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestAI, TestLLM } from "@opencode/ai/testing"
import { SessionArrival } from "@opencode/schema/session-arrival"
import { makeGlobalNode, makeLocationNode, tags } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { CodeModeJob } from "@opencode/core/codemode/job"
import { Config } from "@opencode/core/config"
import { SessionContinuity } from "@opencode/core/continuity"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Environment } from "@opencode/core/environment/index"
import { FileAccess } from "@opencode/core/file-access"
import { Flag } from "@opencode/core/flag"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { MemoryHeld } from "@opencode/core/memory/held"
import { MemoryOrders } from "@opencode/core/memory/orders"
import { MemoryTask } from "@opencode/core/memory/task"
import { Model } from "@opencode/core/model"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerHttp } from "@opencode/core/pacer/http"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerNews } from "@opencode/core/pacer/news"
import { PacerNewsWaking } from "@opencode/core/pacer/news-waking"
import { Permission } from "@opencode/core/permission"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionArrivals } from "@opencode/core/session/arrivals"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SubagentProject } from "@opencode/core/session/execution/subagent-project"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SubagentCaps } from "@opencode/core/session/subagent-caps"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"
import { SubagentEnded } from "@opencode/core/session/subagent-ended"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { RipgrepBinary } from "@opencode/core/ripgrep/binary"
import { SessionNamedModel } from "@opencode/core/session/runner/named-model"
import { Shell } from "@opencode/core/shell"
import { ShellSelect } from "@opencode/core/shell/select"
import { Tool } from "@opencode/core/tool"
import { ToolOutput } from "@opencode/core/tool-output"
import { ShellTool } from "@opencode/core/tool/plugin/shell"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { record } from "./fixture/continuity"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { advance, trackSleeps } from "./lib/clock"
import { TestDatabase } from "./lib/database"
import { testEffect } from "./lib/effect"
import { noToolCalls, registerToolPlugin } from "./lib/tool"
import { languageModel } from "../../ai/test/lib/model"

// Messages reach busy agents (the workspace's spec docs/specs/messages-reach-busy-agents.md). The grace a call gets is
// held on the test's clock, never waited for. A command's restart in between is in continuity-shell.test.ts, a chat on a
// machine in machine-path.test.ts.

const model = Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("test") })

/** A tool that ends when the test says so, and has nothing that could go on in the background. */
const HOLD = "hold"
const held = { started: Deferred.makeUnsafe<void>(), release: Deferred.makeUnsafe<void>() }
const HoldTool = {
  id: "test.hold",
  effect: Effect.fn("HoldTool")(function* (ctx: Parameters<typeof ShellTool.Plugin.effect>[0]) {
    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name: HOLD,
          options: { codemode: false },
          description: "Waits for the test",
          input: Schema.Struct({}),
          output: Schema.String,
          execute: () =>
            Deferred.succeed(held.started, undefined).pipe(
              Effect.andThen(Deferred.await(held.release)),
              Effect.as({ output: "held", content: "held" }),
            ),
        }),
      )
      .pipe(Effect.orDie)
  }),
}

const plugins = makeLocationNode({
  name: "test/session-arrivals-plugins",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const agents = yield* Agent.Service
      const select = yield* ShellSelect.Service
      yield* select.transform((editor) => editor.configure("sh"))
      yield* registerToolPlugin(SubagentTool.Plugin, {}, (name, callback) => hooks.register("tool", name, callback))
      yield* registerToolPlugin(ShellTool.Plugin)
      yield* registerToolPlugin(HoldTool)
      yield* agents.transform((editor) => {
        for (const id of ["build", "reviewer", "helper"])
          editor.update(Agent.ID.make(id), (agent) => {
            agent.mode = id === "build" ? "primary" : "subagent"
            agent.permissions.push({ action: "*", resource: "*", effect: "allow" })
            if (id === "build") agent.subagents = { depth: 2 }
          })
      })
    }),
  ),
  deps: [
    Agent.node,
    Bus.node,
    Config.node,
    Environment.node,
    FileAccess.node,
    Flag.node,
    Job.node,
    Location.node,
    MemoryHeld.node,
    MemoryOrders.node,
    MemoryTask.node,
    Model.node,
    PacerModels.node,
    SessionNamedModel.node,
    Permission.node,
    PluginHooks.node,
    Session.node,
    SessionArrivals.node,
    SessionContinuity.node,
    RipgrepBinary.node,
    Shell.node,
    ShellSelect.node,
    SubagentCaps.node,
    SubagentEnded.node,
    SubagentJob.node,
    Tool.node,
  ],
})

const fixedModel = SessionRunnerModel.node.replace(
  Layer.succeed(SessionRunnerModel.Service, {
    select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
    // Each request says by its model whose it is.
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

const nodes = LayerNode.group([
  Database.node,
  Bus.node,
  Job.node,
  Session.node,
  SessionArrivals.node,
  SessionInbox.node,
  SessionExecution.node,
  SessionRestart.node,
  PacerNews.node,
  LocationServiceMap.node,
])

/** The board's side of a chat's news: what a claim answers, and what was claimed and told. */
const board = () => {
  const claims: unknown[] = []
  const told: string[] = []
  const items: PacerNews.Item[] = []
  const endpoint: PacerEndpoint.Endpoint = {
    origin: "http://127.0.0.1:1",
    root: "http://127.0.0.1:1",
    baseURL: "http://127.0.0.1:1/v1",
    key: "test",
    keyFrom: "config",
  }
  const http = Layer.mock(PacerHttp.Service, {
    post: (path: string, body: unknown) =>
      Effect.sync(() => {
        if (!path.endsWith("/told")) claims.push(body)
        else told.push(...(body as { ids: string[] }).ids)
        return { body: path.endsWith("/told") ? { told: 1 } : { items: items.splice(0) } } as never
      }),
  })
  const layer = PacerNews.layer.pipe(
    Layer.provide(http),
    Layer.provide(
      Layer.succeed(PacerEndpoint.Service, { get: () => Effect.succeed(endpoint), changes: () => Stream.never }),
    ),
  )
  return {
    claims,
    told,
    items,
    replacement: PacerNews.node.replace(
      makeGlobalNode({ service: PacerNews.Service, layer, deps: [Bus.node, Database.node, PacerNewsWaking.node] }),
    ),
  }
}

const it = testEffect(Layer.mergeAll(TestLLM.layer(), tempGlobalLayer))

/** The SQL each service in memory has sent. */
const statements: string[] = []

/** A service and a chat in a folder of its own. In a project, where a reply's header decides what reaches the parent. */
const setup = (
  options: {
    readonly board?: ReturnType<typeof board>
    /** A service that starts again on its store, in the folder of the one before it. */
    readonly service?: { readonly database: string; readonly directory: string; readonly scope: Scope.Scope }
  } = {},
) =>
  Effect.gen(function* () {
    const llm = yield* TestLLM.Test
    const global = yield* Global.Service
    const context = yield* Layer.buildWithScope(
      AppNodeBuilder.build(nodes, [
        Global.node.replace(Layer.succeed(Global.Service, global)),
        LayerNodePlatform.aiClient.replace(Layer.succeed(AI.Service, TestAI.make(llm))),
        PluginSupervisor.node.replace(plugins),
        SubagentProject.node.replace(Layer.succeed(SubagentProject.Service, SubagentProject.fixed(true))),
        offlineModels,
        fixedModel,
        ...(options.board ? [options.board.replacement] : []),
        Database.node.replace(
          options.service
            ? Database.configured({ path: options.service.database })
            : Layer.suspend(() => TestDatabase.recording(statements)),
        ),
      ]),
      options.service?.scope ?? (yield* Effect.scope),
    )
    const dir = options.service ? { path: options.service.directory } : yield* tmpdirScoped()
    const sessions = Context.get(context, Session.Service)
    const events = yield* record(Context.get(context, Bus.Service))
    const session = yield* sessions.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
      model,
      title: "arrivals",
    })
    return {
      llm,
      dir: dir.path,
      sessions,
      events,
      session,
      jobs: Context.get(context, Job.Service),
      inbox: Context.get(context, SessionInbox.Service),
      arrivals: Context.get(context, SessionArrivals.Service),
      news: Context.get(context, PacerNews.Service),
      restart: Context.get(context, SessionRestart.Service),
    }
  })

type App = Effect.Success<ReturnType<typeof setup>>

const isChild = (request: LLMRequest) => request.http?.headers?.["x-opencode-parent-session-id"] !== undefined
const json = (value: unknown) => JSON.stringify(value)
/** `text` as it reads inside a JSON string. */
const quoted = (text: string) => JSON.stringify(text).slice(1, -1)

/** The chat's model requests so far, each as one string to look for text in. */
const requests = (app: App) => {
  const all: LLMRequest[] = []
  return {
    serve: (parent: TestLLM.Response[], child: TestLLM.Response[] = []) =>
      app.llm.serve((request) => {
        if (!isChild(request)) all.push(request)
        const next = (isChild(request) ? child : parent).shift()
        if (next === undefined) throw new Error(`unexpected ${isChild(request) ? "child" : "parent"} model request`)
        return next
      }),
    count: () => all.length,
    text: (index: number) => json(all[index]),
  }
}

/** Resolves once the chat's execution has succeeded `count` times. */
const succeeded = (app: App, count: number) =>
  app.events.waitFor(
    SessionEvent.Execution.Succeeded,
    () =>
      app.events.of(SessionEvent.Execution.Succeeded).filter((event) => event.data.sessionID === app.session.id)
        .length >= count,
  )

/**
 * A command's own limit, out of reach of `advance`, which steps the clock while real work goes on: under load it steps
 * through many seconds before a message is seen.
 */
const LIMIT = 24 * 3_600_000

/** A command that prints, waits for the test, prints again and fails. */
const gated = (directory: string, code = 3) => {
  const started = path.join(directory, "started")
  const release = path.join(directory, "release")
  return {
    command: `echo before; : > '${started}'; while [ ! -e '${release}' ]; do sleep 0.02; done; echo after; exit ${code}`,
    started: () => fs.existsSync(started),
    release: () => fs.writeFileSync(release, ""),
  }
}

/** A reply that waits for `release` before all but its first event. */
const later = (release: Deferred.Deferred<void>, events: ReadonlyArray<StreamEvent>) =>
  Stream.concat(
    Stream.fromIterable(events.slice(0, 1)),
    Stream.fromEffect(Deferred.await(release)).pipe(Stream.flatMap(() => Stream.fromIterable(events.slice(1)))),
  )

describe("a message during a foreground call", () => {
  it.effect(
    "moves the command: the agent answers before it ends, and later gets its full output and its own exit code",
    () =>
      Effect.gen(function* () {
        const app = yield* setup()
        const command = gated(app.dir)
        const seen = requests(app)
        yield* seen.serve([
          TestLLM.toolCall("call_shell", "shell", { command: command.command, timeout: LIMIT }),
          TestLLM.text("on the other branch", "p2"),
          TestLLM.text("read its end", "p3"),
        ])
        yield* app.sessions.prompt({ sessionID: app.session.id, text: "run it" })
        const started = yield* app.events.waitFor(Shell.Event.Created)
        yield* advance(command.started)
        yield* app.sessions.prompt({ sessionID: app.session.id, text: "use the other branch" })
        yield* advance(() => seen.count() === 2)
        yield* succeeded(app, 1)

        const id = started.data.info.id
        expect(seen.text(1)).toContain(
          quoted(
            `Command moved to the background (shell ID: ${id}).\nA message for you arrived while it ran; it follows. The command goes on: don't start it again. Its output and exit code will reach you as a message when it ends.\nPID: `,
          ),
        )
        expect(seen.text(1).indexOf("use the other branch")).toBeGreaterThan(
          seen.text(1).indexOf("don't start it again"),
        )
        // The person's own move adds a note of its own; this one says it in the answer only.
        expect(seen.text(1)).not.toContain("User requested")
        expect((yield* app.jobs.get(id))?.status).toBe("running")

        // Its limit said how long to wait for it in the foreground.
        yield* TestClock.adjust(LIMIT * 2)
        expect((yield* app.jobs.get(id))?.status).toBe("running")
        expect(app.events.of(Shell.Event.Exited)).toEqual([])

        command.release()
        yield* succeeded(app, 2)
        expect(seen.text(2)).toContain(quoted("before\nafter\n\n\nExit code: 3"))
        expect(seen.count()).toBe(3)
      }),
  )

  it.effect("moves a subagent call: the subagent goes on, and its answer arrives without a header too", () =>
    Effect.gen(function* () {
      const app = yield* setup()
      const release = yield* Deferred.make<void>()
      const seen = requests(app)
      yield* seen.serve(
        [
          TestLLM.toolCall("call_sub", "subagent", { agent: "reviewer", description: "review", prompt: "check it" }),
          TestLLM.text("went on", "p2"),
          TestLLM.text("read the answer", "p3"),
        ],
        [later(release, TestLLM.text("the plain answer", "c1"))],
      )
      yield* app.sessions.prompt({ sessionID: app.session.id, text: "delegate" })
      yield* app.llm.wait(2)
      yield* app.sessions.prompt({ sessionID: app.session.id, text: "one more thing" })
      yield* advance(() => seen.count() === 2)
      yield* succeeded(app, 1)
      expect(seen.text(1)).toContain(
        "A message for you arrived while it ran; it follows. The subagent goes on: don't start it again.",
      )
      expect(seen.text(1)).toContain("one more thing")

      yield* Deferred.succeed(release, undefined)
      yield* succeeded(app, 2)
      expect(seen.text(2)).toContain("the plain answer")
    }),
  )

  it.effect("a moved subagent's answer without a header reaches a parent that is busy when it comes", () =>
    Effect.gen(function* () {
      held.started = Deferred.makeUnsafe()
      held.release = Deferred.makeUnsafe()
      const app = yield* setup()
      const release = yield* Deferred.make<void>()
      const seen = requests(app)
      yield* seen.serve(
        [
          TestLLM.toolCall("call_sub", "subagent", { agent: "reviewer", description: "review", prompt: "check it" }),
          TestLLM.toolCall("call_hold", HOLD, {}),
          TestLLM.text("read the answer", "p3"),
        ],
        [later(release, TestLLM.text("the plain answer", "c1"))],
      )
      yield* app.sessions.prompt({ sessionID: app.session.id, text: "delegate" })
      yield* app.llm.wait(2)
      yield* app.sessions.prompt({ sessionID: app.session.id, text: "one more thing" })
      yield* advance(() => seen.count() === 2)
      yield* Deferred.await(held.started)
      yield* Deferred.succeed(release, undefined)
      yield* app.events.waitFor(
        SessionEvent.InboxEnqueued,
        (event) => event.data.item.type === "synthetic" && event.data.item.payload.metadata?.source === "subagent",
      )
      yield* Deferred.succeed(held.release, undefined)
      yield* succeeded(app, 1)
      expect(seen.text(2)).toContain("the plain answer")
    }),
  )

  it.effect(
    "tells a lead that its worker is in a call that can't move, and the worker reads the message after it",
    () =>
      Effect.gen(function* () {
        held.started = Deferred.makeUnsafe()
        held.release = Deferred.makeUnsafe()
        const app = yield* setup()
        const asked = { agent: "reviewer", description: "review", prompt: "check it", background: true }
        const parent = [TestLLM.toolCall("call_sub", "subagent", asked), TestLLM.text("started", "p2")]
        const child = [TestLLM.toolCall("call_hold", HOLD, {}), TestLLM.text("[parent: done] read it", "c2")]
        const seen = requests(app)
        yield* seen.serve(parent, child)
        yield* app.sessions.prompt({ sessionID: app.session.id, text: "delegate" })
        yield* Deferred.await(held.started)
        yield* succeeded(app, 1)

        const worker = (yield* app.sessions.list({ parentID: app.session.id })).data[0]!
        parent.push(
          TestLLM.toolCall("call_more", "subagent", { ...asked, prompt: "and this", sessionID: worker.id }),
          TestLLM.text("told", "p4"),
          TestLLM.text("done", "p5"),
        )
        yield* app.sessions.prompt({ sessionID: app.session.id, text: "tell it more" })
        yield* advance(() => seen.count() === 4)
        yield* succeeded(app, 2)
        expect(seen.text(3)).toContain("Busy with hold, which can't move to the background. Read when it ends.")
        yield* Deferred.succeed(held.release, undefined)
        yield* succeeded(app, 3)
        expect(seen.text(4)).toContain("read it")
      }),
  )
})

type Said = TestLLM.Response | (() => TestLLM.Response)

/** What each agent's model answers, in turn, then a word that ends its turn; and what each was asked. */
const team = Effect.fnUntraced(function* (app: App, said: Record<string, Said[]>) {
  const asked: { readonly agent: string; readonly text: string }[] = []
  yield* app.llm.serve((request) => {
    // The top chat alone is compacted here: its summary is one of its answers, whichever agent writes it.
    const agent = request.model.id === "compaction" ? "build" : request.model.id
    asked.push({ agent, text: json(request) })
    const next = said[agent]?.shift()
    if (next === undefined) return TestLLM.text("noted", `${agent}-${asked.length}`)
    return typeof next === "function" ? next() : next
  })
  const of = (agent: string) => asked.filter((request) => request.agent === agent).map((request) => request.text)
  return { count: (agent: string) => of(agent).length, text: (agent: string, index: number) => of(agent)[index] ?? "" }
})

const helperCall = (id: string, input: Record<string, unknown> = {}) =>
  TestLLM.toolCall(id, "subagent", { agent: "reviewer", description: "review", prompt: "check it", ...input })
const child = (app: App, parentID: Session.ID) =>
  app.sessions.list({ parentID }).pipe(Effect.map((page) => page.data[0]!.id))
/** The answers of its subagents that reached the chat with `text` in them. */
const answers = (app: App, sessionID: Session.ID, text: string) =>
  app.sessions
    .messages({ sessionID })
    .pipe(
      Effect.map((messages) =>
        messages.filter(
          (message) =>
            message.type === "synthetic" && message.metadata?.source === "subagent" && message.text.includes(text),
        ),
      ),
    )
/** The chats whose subagent's answer is still to come as a message. */
const moved = (app: App) => app.jobs.pendingBackground.pipe(Effect.map((rows) => rows.map((row) => row.id)))
/** A minute on the test's clock, with time for what is under way to answer it. */
const minute = Effect.gen(function* () {
  for (let round = 0; round < 12; round++) {
    yield* settle
    yield* TestClock.adjust("5 seconds")
  }
  yield* settle
})
const MESSAGE = quoted(SessionArrivals.MOVED.message)
const NEWS = quoted(SessionArrivals.MOVED.news)

// Workspace task 8akz9ekpk2a9: on 23 Dec 2026 a lead sat 24 minutes in a call to its helper while its planner's go
// waited.
describe("a call to a subagent", () => {
  for (const [name, header] of [
    ["with a header", "[parent: done] "],
    ["without one", ""],
  ] as const)
    it.effect(
      `each lead hears its own message at once; the helper's answer ${name} wakes the sleeping lead, once`,
      () =>
        Effect.gen(function* () {
          const app = yield* setup()
          const release = yield* Deferred.make<void>()
          const ids: { lead?: Session.ID; helper?: Session.ID } = {}
          const seen = yield* team(app, {
            build: [
              helperCall("call_lead", { description: "lead" }),
              () => helperCall("call_tell", { prompt: "builds are open", sessionID: ids.lead, background: true }),
            ],
            reviewer: [
              helperCall("call_first", { agent: "helper", prompt: "the first part" }),
              () => helperCall("call_second", { agent: "helper", prompt: "the second part", sessionID: ids.helper }),
              TestLLM.text("building; the helper still works", "l3"),
              TestLLM.text("[parent: done] all parts are in", "l4"),
            ],
            helper: [
              () => TestLLM.text("one", "h1"),
              later(release, TestLLM.text(`${header}the second part is ready`, "h2")),
            ],
          })
          yield* app.sessions.prompt({ sessionID: app.session.id, text: "lead the team" })
          yield* real(() => seen.count("helper") === 1)
          ids.lead = yield* child(app, app.session.id)
          ids.helper = yield* child(app, ids.lead)
          yield* real(() => seen.count("helper") === 2)
          expect(yield* moved(app)).toEqual([])

          // The person's word to the planner moves the planner's call only.
          yield* app.sessions.prompt({ sessionID: app.session.id, text: "mind the costs" })
          yield* settle
          expect(seen.count("build")).toBe(1)
          yield* advance(() => seen.count("build") >= 2)
          expect(seen.text("build", 1)).toContain(MESSAGE)
          expect(seen.text("build", 1).indexOf("mind the costs")).toBeGreaterThan(
            seen.text("build", 1).indexOf(MESSAGE),
          )
          expect(seen.text("build", 1)).not.toContain("still works")

          // The planner's word to its lead moves the lead's.
          yield* advance(() => seen.count("reviewer") >= 3)
          expect(seen.text("reviewer", 2)).toContain(MESSAGE)
          expect(seen.text("reviewer", 2).indexOf("builds are open")).toBeGreaterThan(
            seen.text("reviewer", 2).indexOf(MESSAGE),
          )
          expect((yield* app.jobs.get(ids.helper))?.status).toBe("running")
          yield* app.sessions.wait(ids.lead)
          expect(seen.count("reviewer")).toBe(3)

          yield* Deferred.succeed(release, undefined)
          yield* real(() => seen.count("reviewer") === 4)
          expect(seen.text("reviewer", 3)).toContain("the second part is ready")
          yield* app.sessions.wait(ids.lead)
          yield* minute
          expect(yield* answers(app, ids.lead, "the second part is ready")).toHaveLength(1)
          expect(seen.count("reviewer")).toBe(4)
          expect(seen.count("helper")).toBe(2)
          // The lead's own ends reached the planner, whose call had moved: the first without a header.
          expect(yield* answers(app, app.session.id, "the helper still works")).toHaveLength(1)
          expect(yield* answers(app, app.session.id, "all parts are in")).toHaveLength(1)
          expect(yield* moved(app)).toEqual([])
        }),
    )

  const news = (id: string): PacerNews.Item => ({
    id,
    kind: "item",
    task: "task-f",
    summary: "Item 3 was denied",
    text: "The board's news for this chat (CLIProxyPacer, not the person):\n- Item 3 was denied.",
  })
  for (const [name, when] of [
    ["named as the call begins", "first"],
    ["named a minute into the call", "later"],
    ["marked before the call began", "before"],
  ] as const)
    it.effect(`the board's news moves it: ${name}`, () =>
      Effect.gen(function* () {
        const its = board()
        const app = yield* setup({ board: its })
        const release = yield* Deferred.make<void>()
        const named = Effect.suspend(() => {
          its.items.push(news("news-1"))
          return app.news.defer(app.session.id, true)
        })
        const seen = yield* team(app, {
          build: [
            () => {
              // The step under way has taken what there was by now.
              if (when === "before") Effect.runSync(named)
              return helperCall("call_sub")
            },
          ],
          reviewer: [later(release, TestLLM.text("the plain answer", "c1"))],
        })
        yield* app.sessions.prompt({ sessionID: app.session.id, text: "delegate" })
        yield* real(() => seen.count("reviewer") === 1)
        expect(its.claims).toEqual([])
        if (when === "later") {
          // By then the call is watched and has found nothing: only hearing of the news moves it.
          yield* minute
          expect(yield* moved(app)).toEqual([])
          expect(seen.count("build")).toBe(1)
        }
        if (when !== "before") yield* named
        yield* advance(() => seen.count("build") >= 2)
        expect(seen.text("build", 1)).toContain(NEWS)
        expect(seen.text("build", 1).indexOf("Item 3 was denied")).toBeGreaterThan(seen.text("build", 1).indexOf(NEWS))
        expect(its.claims).toEqual([{ working: true, news: true }])
        expect(its.told).toEqual(["news-1"])

        yield* succeeded(app, 1)
        yield* Deferred.succeed(release, undefined)
        yield* real(() => seen.count("build") === 3)
        yield* succeeded(app, 2)
        expect(yield* answers(app, app.session.id, "the plain answer")).toHaveLength(1)
      }),
    )

  it.effect("the board's news an older server had claimed at once moves it too", () =>
    Effect.gen(function* () {
      const app = yield* setup()
      const seen = yield* team(app, { build: [helperCall("call_sub")], reviewer: [TestLLM.hangAfter()] })
      yield* app.sessions.prompt({ sessionID: app.session.id, text: "delegate" })
      yield* real(() => seen.count("reviewer") === 1)
      yield* PacerNews.admit(app.sessions, app.session.id, [news("news-1")])
      yield* advance(() => seen.count("build") >= 2)
      expect(seen.text("build", 1)).toContain(NEWS)
      expect(seen.text("build", 1)).toContain("Item 3 was denied")
    }),
  )

  it.effect("news held back, a scheduled prompt, a silent note and a command's end move nothing", () =>
    Effect.gen(function* () {
      const its = board()
      const app = yield* setup({ board: its })
      const release = yield* Deferred.make<void>()
      const seen = yield* team(app, {
        build: [helperCall("call_sub")],
        reviewer: [later(release, TestLLM.text("the plain answer", "c1"))],
      })
      yield* app.sessions.prompt({ sessionID: app.session.id, text: "delegate" })
      yield* real(() => seen.count("reviewer") === 1)

      its.items.push(news("news-1"))
      yield* app.news.defer(app.session.id)
      const admit = (item: SessionInbox.Item) =>
        app.inbox.admit({ id: SessionMessage.ID.create(), sessionID: app.session.id, item })
      yield* admit({
        type: "user",
        delivery: "steer",
        payload: SessionInbox.UserPayload.make({ text: "the hourly look", metadata: { automation: { id: "aut_1" } } }),
      })
      for (const metadata of [
        { source: "subagent", childID: "ses_1", silent: true },
        { source: "shell", shellID: "sh_1", state: "completed" },
      ])
        yield* admit({
          type: "synthetic",
          delivery: "steer",
          payload: SessionInbox.SyntheticPayload.make({ text: `a note of ${metadata.source}`, metadata }),
        })
      yield* minute
      expect(seen.count("build")).toBe(1)
      expect(yield* moved(app)).toEqual([])

      yield* Deferred.succeed(release, undefined)
      yield* real(() => seen.count("build") === 2)
      expect(seen.text("build", 1)).toContain("the plain answer")
      expect(seen.text("build", 1)).not.toContain("moved to the background")
      for (const text of ["Item 3 was denied", "the hourly look", "a note of subagent", "a note of shell"])
        expect(seen.text("build", 1)).toContain(text)
    }),
  )

  // The workspace's task y5030vqqa60c.
  it.effect("a quiet line moves nothing, and is in the step after the call", () =>
    Effect.gen(function* () {
      const its = board()
      const app = yield* setup({ board: its })
      const release = yield* Deferred.make<void>()
      const seen = yield* team(app, {
        build: [helperCall("call_sub")],
        reviewer: [later(release, TestLLM.text("the plain answer", "c1"))],
      })
      yield* app.sessions.prompt({ sessionID: app.session.id, text: "delegate" })
      yield* real(() => seen.count("reviewer") === 1)
      its.items.push(news("news-1"))
      yield* app.news.quiet(app.session.id)
      yield* minute
      expect(seen.count("build")).toBe(1)
      expect(yield* moved(app)).toEqual([])
      expect(its.claims).toEqual([])

      yield* Deferred.succeed(release, undefined)
      yield* real(() => seen.count("build") === 2)
      expect(seen.text("build", 1)).toContain("the plain answer")
      expect(seen.text("build", 1).split("Item 3 was denied")).toHaveLength(2)
      yield* app.sessions.wait(app.session.id)
      expect(its.claims).toEqual([{ working: true, news: true }])
      expect(seen.count("build")).toBe(2)
    }),
  )

  it.effect("a quiet line that comes during a compaction waits for the first step after it", () =>
    Effect.gen(function* () {
      const its = board()
      const app = yield* setup({ board: its })
      const summary = yield* Deferred.make<void>()
      const seen = yield* team(app, {
        build: [
          TestLLM.text("ready", "p1"),
          later(summary, TestLLM.text("## Objective\n- go on", "s1")),
          TestLLM.text("went on", "p2"),
        ],
        reviewer: [],
      })
      yield* app.sessions.prompt({ sessionID: app.session.id, text: "begin" })
      yield* app.sessions.wait(app.session.id)
      yield* app.sessions.compact({ sessionID: app.session.id })
      yield* real(() => seen.count("build") === 2)
      its.items.push(news("news-1"))
      yield* app.news.quiet(app.session.id)
      yield* Deferred.succeed(summary, undefined)
      yield* app.sessions.wait(app.session.id)
      yield* minute
      // The chat sleeps on, its line still with the board.
      expect(its.claims).toEqual([])
      expect(seen.count("build")).toBe(2)

      yield* app.sessions.prompt({ sessionID: app.session.id, text: "go on" })
      yield* real(() => seen.count("build") === 3)
      yield* app.sessions.wait(app.session.id)
      expect(its.told).toEqual(["news-1"])
      expect(seen.text("build", 2).split("Item 3 was denied")).toHaveLength(2)
      expect(seen.text("build", 2).indexOf("Item 3 was denied")).toBeGreaterThan(seen.text("build", 2).indexOf("go on"))
    }),
  )

  for (const [name, header] of [
    ["with a header", "[parent: done] "],
    ["without one", ""],
  ] as const)
    it.effect(
      `a helper that ends while its idle lead is compacted by hand: its answer ${name} comes once, after it`,
      () =>
        Effect.gen(function* () {
          const app = yield* setup()
          const release = yield* Deferred.make<void>()
          const summary = yield* Deferred.make<void>()
          const seen = yield* team(app, {
            build: [
              helperCall("call_sub"),
              TestLLM.text("on the message", "p2"),
              later(summary, TestLLM.text("## Objective\n- lead the helper", "s1")),
              TestLLM.text("read its answer", "p3"),
            ],
            reviewer: [later(release, TestLLM.text(`${header}the plain answer`, "c1"))],
          })
          yield* app.sessions.prompt({ sessionID: app.session.id, text: "delegate" })
          yield* real(() => seen.count("reviewer") === 1)
          yield* app.sessions.prompt({ sessionID: app.session.id, text: "one more thing" })
          yield* advance(() => seen.count("build") === 2)
          expect(seen.text("build", 1)).toContain(MESSAGE)
          yield* app.sessions.wait(app.session.id)

          yield* app.sessions.compact({ sessionID: app.session.id })
          yield* real(() => seen.count("build") === 3)
          yield* Deferred.succeed(release, undefined)
          yield* app.sessions.wait(yield* child(app, app.session.id))
          yield* settle
          yield* settle
          // It waits for the compaction, which goes on.
          expect(seen.count("build")).toBe(3)
          expect(
            (yield* app.sessions.inbox(app.session.id)).filter((item) => json(item).includes("the plain answer")),
          ).toHaveLength(1)

          yield* Deferred.succeed(summary, undefined)
          yield* real(() => seen.count("build") === 4)
          expect(seen.text("build", 3).split("the plain answer")).toHaveLength(2)
          yield* app.sessions.wait(app.session.id)
          yield* minute
          expect(yield* answers(app, app.session.id, "the plain answer")).toHaveLength(1)
          expect((yield* app.sessions.context(app.session.id)).some((message) => message.type === "compaction")).toBe(
            true,
          )
          expect(yield* app.sessions.inbox(app.session.id)).toEqual([])
          expect(seen.count("build")).toBe(4)
          expect(yield* moved(app)).toEqual([])
        }),
    )

  it.effect("the service stops right after the move: the answer arrives after its restart, once", () =>
    Effect.gen(function* () {
      const dir = (yield* tmpdirScoped()).path
      const service = { database: path.join(dir, "store.sqlite"), directory: dir }
      const first = yield* Scope.make()
      const app = yield* setup({ service: { ...service, scope: first } })
      const seen = yield* team(app, {
        build: [helperCall("call_sub"), TestLLM.text("on the message", "p2")],
        reviewer: [TestLLM.hangAfter(), TestLLM.text("the plain answer", "c2")],
      })
      yield* app.sessions.prompt({ sessionID: app.session.id, text: "delegate" })
      yield* real(() => seen.count("reviewer") === 1)
      yield* app.sessions.prompt({ sessionID: app.session.id, text: "one more thing" })
      yield* advance(() => seen.count("build") >= 2)
      expect(seen.text("build", 1)).toContain(MESSAGE)
      yield* succeeded(app, 1)
      yield* Scope.close(first, Exit.void)

      const again = yield* setup({ service: { ...service, scope: yield* Effect.scope } })
      yield* again.restart.resumeSuspendedSessions
      yield* real(() => seen.count("build") === 3)
      expect(seen.text("build", 2)).toContain("the plain answer")
      yield* again.sessions.wait(app.session.id)
      yield* again.restart.resumeSuspendedSessions
      yield* minute
      expect(yield* answers(again, app.session.id, "the plain answer")).toHaveLength(1)
      expect(seen.count("build")).toBe(3)
    }),
  )

  /** A step with a call to a subagent and one to a command, both at work. */
  const beside = Effect.gen(function* () {
    const its = board()
    const app = yield* setup({ board: its })
    const command = gated(app.dir, 0)
    const seen = yield* team(app, {
      build: [
        TestLLM.toolCalls(
          StreamEvent.toolCall({
            id: "call_sub",
            name: "subagent",
            input: { agent: "reviewer", description: "review", prompt: "check it" },
          }),
          StreamEvent.toolCall({
            id: "call_shell",
            name: "shell",
            input: { command: command.command, timeout: LIMIT },
          }),
        ),
      ],
      reviewer: [TestLLM.hangAfter()],
    })
    yield* app.sessions.prompt({ sessionID: app.session.id, text: "delegate and run" })
    yield* advance(() => command.started() && seen.count("reviewer") === 1)
    return { ...app, its, command, seen }
  })

  it.effect("beside a command: a message moves both, and the agent goes on at once", () =>
    Effect.gen(function* () {
      const app = yield* beside
      yield* app.sessions.prompt({ sessionID: app.session.id, text: "one more thing" })
      yield* advance(() => app.seen.count("build") === 2)
      expect(app.seen.text("build", 1).split(MESSAGE)).toHaveLength(3)
      expect(app.seen.text("build", 1)).toContain("one more thing")
      expect(yield* moved(app)).toHaveLength(2)
      app.command.release()
      yield* real(() => app.seen.count("build") === 3)
      expect(app.seen.text("build", 2)).toContain(quoted("before\nafter\n"))
    }),
  )

  it.effect("beside a command: the board's news moves it alone, and the step waits for the command", () =>
    Effect.gen(function* () {
      const app = yield* beside
      app.its.items.push(news("news-1"))
      yield* app.news.defer(app.session.id, true)
      yield* minute
      expect(yield* moved(app)).toEqual([yield* child(app, app.session.id)])
      expect(app.seen.count("build")).toBe(1)
      app.command.release()
      yield* real(() => app.seen.count("build") === 2)
      expect(app.seen.text("build", 1).split(NEWS)).toHaveLength(2)
      expect(app.seen.text("build", 1)).toContain(quoted("before\nafter\n"))
      expect(app.seen.text("build", 1)).toContain("Item 3 was denied")
    }),
  )
})

const GRACE = `${SessionArrival.GRACE} millis` as const

/** Calls that wait for jobs the test ends, their watch on the test's clock with its sleeps counted. */
const waits = Effect.gen(function* () {
  const app = yield* setup()
  const sleeps = yield* trackSleeps
  const sessionID = app.session.id
  const call = Effect.fnUntraced(function* (id: string, chat = sessionID) {
    const release = yield* Deferred.make<string>()
    yield* app.jobs.start({
      id,
      type: "shell",
      title: id,
      recovery: { kind: "shell", sessionID: chat, shellID: id, command: id },
      run: Deferred.await(release),
    })
    const waiting = yield* app.arrivals
      .during(chat, "shell", app.jobs.block({ id, sessionID: chat }))
      .pipe(Effect.provideService(Clock.Clock, sleeps.clock), Effect.forkScoped({ startImmediately: true }))
    return { release: Deferred.succeed(release, `end of ${id}`), result: Fiber.join(waiting), waiting }
  })
  const send = (delivery: SessionInbox.Delivery = "steer", chat = sessionID) => {
    const id = SessionMessage.ID.create()
    return app.inbox
      .admit({
        id,
        sessionID: chat,
        item: { type: "user", delivery, payload: SessionInbox.UserPayload.make({ text: "hear me" }) },
      })
      .pipe(Effect.as({ id, sessionID: chat }), Effect.orDie)
  }
  /** Until `count` calls stand in a grace: their own first two seconds, or those after something came. */
  const inGrace = (count = 1) => real(() => sleeps.pending() === count)
  return { ...app, sessionID, call, send, inGrace, sleeps }
})

/** Lets what is under way go on, in real time, until `condition` holds; the test's clock stands still. */
const real = (condition: () => boolean) =>
  Effect.gen(function* () {
    for (let round = 0; round < 15_000 && !condition(); round++)
      yield* Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 1)))
    expect(condition()).toBe(true)
  })
/** Long enough, in real time, for a watch to have seen a message if it were going to. */
const settle = Effect.promise(() => new Promise((resolve) => setTimeout(resolve, 50)))

describe("the grace a call gets", () => {
  it.effect("a call that ends within it isn't moved, and one that goes on is moved when it is over", () =>
    Effect.gen(function* () {
      const app = yield* waits
      const short = yield* app.call("short")
      yield* app.send()
      yield* app.inGrace()
      yield* TestClock.adjust(`${SessionArrival.GRACE - 1} millis`)
      yield* short.release
      expect(yield* short.result).toMatchObject({
        type: "finished",
        info: { status: "completed", output: "end of short" },
      })
      expect(yield* app.jobs.pendingBackground).toEqual([])

      const long = yield* app.call("long")
      yield* app.inGrace()
      yield* TestClock.adjust(`${SessionArrival.GRACE - 1} millis`)
      yield* settle
      expect(long.waiting.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 millis")
      expect(yield* long.result).toMatchObject({
        type: "backgrounded",
        info: { movedBy: "message", status: "running" },
      })
      yield* long.release
      expect((yield* app.jobs.wait({ id: "long" })).info).toMatchObject({ status: "completed", output: "end of long" })
    }),
  )

  it.effect("an end and a move at the same moment: one of them counts, never both and never neither", () =>
    Effect.gen(function* () {
      const app = yield* waits
      yield* app.send()
      const seen = { finished: 0, backgrounded: 0 }
      for (let round = 0; round < 60; round++) {
        const id = `call-${round}`
        const call = yield* app.call(id)
        yield* app.inGrace()
        const over = TestClock.adjust(GRACE)
        // Ends a few turns before, with or after the clock, by the round.
        const end = Effect.yieldNow.pipe(Effect.repeat({ times: round % 12 }), Effect.andThen(call.release))
        yield* Effect.all([over, end], { concurrency: "unbounded" })
        const result = yield* call.result
        seen[result!.type]++
        const info = (yield* app.jobs.wait({ id })).info
        expect(info).toMatchObject({ status: "completed", output: `end of ${id}` })
        // A moved call keeps the row its later report is made from; one that ended has none.
        const rows = (yield* app.jobs.pendingBackground).filter((row) => row.id === id)
        expect(rows.map((row) => row.status)).toEqual(result!.type === "backgrounded" ? ["completed"] : [])
      }
      expect(seen.finished + seen.backgrounded).toBe(60)
    }),
  )

  it.effect("all the chat's waiting calls move together, and none of another chat's", () =>
    Effect.gen(function* () {
      const app = yield* waits
      const other = yield* app.sessions.create({ location: app.session.location, model, title: "other" })
      const [one, two] = [yield* app.call("one"), yield* app.call("two")]
      const elsewhere = yield* app.call("elsewhere", other.id)
      yield* app.send()
      yield* app.send()
      yield* app.inGrace(3)
      yield* TestClock.adjust(GRACE)
      expect((yield* one.result)?.type).toBe("backgrounded")
      expect((yield* two.result)?.type).toBe("backgrounded")
      yield* settle
      yield* TestClock.adjust(GRACE)
      expect(elsewhere.waiting.pollUnsafe()).toBeUndefined()
      expect((yield* app.jobs.pendingBackground).map((row) => row.id).toSorted()).toEqual(["one", "two"])
    }),
  )

  it.effect("a call that ends in its first two seconds isn't watched: it reads no inbox", () =>
    Effect.gen(function* () {
      const app = yield* waits
      yield* app.send()
      const call = yield* app.call("call")
      yield* app.inGrace()
      statements.length = 0
      yield* TestClock.adjust(`${SessionArrival.GRACE - 1} millis`)
      yield* settle
      yield* call.release
      expect((yield* call.result)?.type).toBe("finished")
      expect(statements.filter((text) => text.includes("session_inbox"))).toEqual([])
    }),
  )

  it.effect("a message in the first two seconds of a call moves it two seconds after the message", () =>
    Effect.gen(function* () {
      const app = yield* waits
      const call = yield* app.call("call")
      yield* app.inGrace()
      yield* TestClock.adjust("1500 millis")
      yield* app.send()
      yield* TestClock.adjust("500 millis")
      yield* real(() => app.sleeps.total() === 2)
      yield* TestClock.adjust("1499 millis")
      yield* settle
      expect(call.waiting.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 millis")
      expect((yield* call.result)?.type).toBe("backgrounded")
    }),
  )

  it.effect("one that comes as another is taken back has two seconds of its own", () =>
    Effect.gen(function* () {
      const app = yield* waits
      const call = yield* app.call("call")
      yield* app.inGrace()
      yield* TestClock.adjust(GRACE)
      yield* real(() => app.sleeps.pending() === 0)
      const first = yield* app.send()
      yield* app.inGrace()
      yield* TestClock.adjust("1500 millis")
      yield* app.inbox.cancel(first)
      const before = app.sleeps.total()
      yield* app.send()
      yield* real(() => app.sleeps.total() > before && app.sleeps.pending() === 1)
      yield* TestClock.adjust("1999 millis")
      yield* settle
      expect(call.waiting.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 millis")
      expect((yield* call.result)?.type).toBe("backgrounded")
    }),
  )

  it.effect("a message there before the call waits counts from then", () =>
    Effect.gen(function* () {
      const app = yield* waits
      yield* app.send()
      yield* TestClock.adjust("1 hour")
      const call = yield* app.call("later")
      yield* app.inGrace()
      yield* TestClock.adjust(GRACE)
      expect((yield* call.result)?.type).toBe("backgrounded")
    }),
  )

  for (const [name, change] of [
    ["taken back", (app, item) => app.inbox.cancel(item)],
    ["put in the queue", (app, item) => app.inbox.queue(item)],
  ] as const satisfies ReadonlyArray<
    readonly [
      string,
      (app: App, item: { id: SessionMessage.ID; sessionID: Session.ID }) => Effect.Effect<void, unknown>,
    ]
  >)
    it.effect(`a message ${name} within it moves nothing; the next one does`, () =>
      Effect.gen(function* () {
        const app = yield* waits
        const call = yield* app.call("call")
        const item = yield* app.send()
        yield* app.inGrace()
        yield* change(app, item)
        yield* TestClock.adjust(GRACE)
        yield* real(() => app.sleeps.pending() === 0)
        yield* settle
        expect(call.waiting.pollUnsafe()).toBeUndefined()
        yield* app.send()
        yield* app.inGrace()
        yield* TestClock.adjust(GRACE)
        expect((yield* call.result)?.type).toBe("backgrounded")
      }),
    )

  it.effect("a queued message moves nothing until it is sent on", () =>
    Effect.gen(function* () {
      const app = yield* waits
      const call = yield* app.call("call")
      const item = yield* app.send("queue")
      yield* app.inGrace()
      yield* TestClock.adjust("1 hour")
      yield* real(() => app.sleeps.pending() === 0)
      yield* settle
      expect(app.sleeps.total()).toBe(1)
      // It counts from when it is sent on, not from when it was written.
      yield* app.inbox.steer(item)
      yield* app.inGrace()
      yield* TestClock.adjust(`${SessionArrival.GRACE - 1} millis`)
      yield* settle
      expect(call.waiting.pollUnsafe()).toBeUndefined()
      yield* TestClock.adjust("1 millis")
      expect((yield* call.result)?.type).toBe("backgrounded")
    }),
  )

  it.effect("a script that runs as a job moves with its own answer, and its result follows", () =>
    Effect.gen(function* () {
      const app = yield* waits
      const flags = yield* Layer.build(
        Layer.merge(
          Flag.testLayer([], { overrides: "full_codemode" }),
          Layer.mock(ToolOutput.Service, { truncate: (result) => Effect.succeed(result) }),
        ),
      )
      const notice = yield* Deferred.make<string>()
      const release = yield* Deferred.make<void>()
      const run = yield* CodeModeJob.make(
        app.jobs,
        (input) =>
          Deferred.succeed(notice, input.text).pipe(
            Effect.as({
              type: "synthetic" as const,
              payload: { text: input.text },
              delivery: "steer" as const,
              id: input.id ?? SessionMessage.ID.create(),
              sessionID: input.sessionID,
              time: { created: DateTime.makeUnsafe(0) },
            }),
          ),
        yield* Scope.make(),
        app.arrivals,
      ).pipe(Effect.provide(flags))
      const call = yield* run!(
        {
          sessionID: app.sessionID,
          agent: Agent.ID.make("build"),
          messageID: SessionMessage.ID.create(),
          id: Tool.CallID.make("call_script"),
          progress: () => Effect.void,
          tool: noToolCalls,
        },
        () =>
          Deferred.await(release).pipe(
            Effect.as<Tool.NormalizedResult>({
              content: [{ type: "text", text: "sum: 4" }],
              output: "sum: 4",
              metadata: {},
            }),
          ),
      ).pipe(
        Effect.provide(flags),
        Effect.provideService(Clock.Clock, app.sleeps.clock),
        Effect.forkScoped({ startImmediately: true }),
      )
      yield* app.send()
      // The script's own limit sleeps too.
      yield* app.inGrace(2)
      yield* TestClock.adjust(GRACE)
      const answer = yield* Fiber.join(call)
      const id = String(answer.metadata?.jobID)
      expect(answer.content).toEqual([
        {
          type: "text",
          // openforge: since v2.5.1 a script's result comes as a <background-result>, like every other work in the
          // background.
          text: `Script ${id} moved to the background. A message for you arrived while it ran; it follows. The script goes on: don't start it again. Its result will arrive as a <background-result> message when it ends.`,
        },
      ])
      yield* Deferred.succeed(release, undefined)
      expect(yield* Deferred.await(notice)).toContain("sum: 4")
    }),
  )
})

/** The metadata of the message a worker's end leaves its parent, as the real sender makes it. */
const report = (input: {
  readonly status?: "completed" | "error" | "cancelled"
  readonly reply?: "done" | "blocked" | "decision" | "question"
  readonly silent?: true
  readonly lone?: boolean
}) => {
  let metadata: Readonly<Record<string, unknown>> | undefined
  Effect.runSync(
    SubagentCompletion.deliver(
      { synthetic: (message) => Effect.sync(() => void (metadata = message.metadata)) },
      { completeBackground: () => Effect.void },
      {
        status: input.status ?? "completed",
        output: "answer",
        lone: input.lone,
        recovery: {
          kind: "subagent",
          parentSessionID: Session.ID.make("ses_parent"),
          childSessionID: Session.ID.make("ses_child"),
          agent: "worker",
          description: "work",
          ...(input.reply ? { reply: input.reply } : {}),
          ...(input.silent ? { silent: true } : {}),
        },
      },
    ),
  )
  return metadata
}

describe("which messages count", () => {
  test.each([
    ["the person's, and a lead's to its worker", "user", undefined, true],
    ["the person's answer to an open question", "synthetic", { source: "question", state: "answered" }, true],
    ["his dismissal of one", "synthetic", { source: "question", state: "dismissed" }, true],
    ["a worker that is done", "synthetic", report({ reply: "done" }), true],
    ["a worker that is blocked", "synthetic", report({ reply: "blocked" }), true],
    ["a worker's decision", "synthetic", report({ reply: "decision" }), true],
    ["a worker's question", "synthetic", report({ reply: "question" }), true],
    ["a worker that failed", "synthetic", report({ status: "error" }), true],
    ["a worker the person stopped", "synthetic", report({ status: "cancelled" }), true],
    ["a worker's end where headers aren't used", "synthetic", report({}), true],
    ["the silent line of an idle worker", "synthetic", report({ silent: true }), false],
    ["its reply without a header", "synthetic", report({ silent: true, lone: true }), false],
    ["a question withdrawn", "synthetic", { source: "question", state: "withdrawn" }, false],
    ["a background command's end", "synthetic", { source: "shell", shellID: "sh_1", state: "completed" }, false],
    ["a script's end", "synthetic", { source: "codemode", jobID: "cm_1", state: "completed" }, false],
    ["a picture's end", "synthetic", { source: "generate_image", state: "completed" }, false],
    ["news from the board", "synthetic", { source: "pacer.news", ids: ["1"] }, false],
    ["a scheduled prompt", "user", { automation: { id: "aut_1" } }, false],
    ["any other note", "synthetic", undefined, false],
    ["a compaction", "compaction", undefined, false],
    ["a move", "move", undefined, false],
  ] as const)("%s", (_name, type, metadata, expected) => {
    expect(SessionArrivals.counts(type, metadata)).toBe(expected)
  })
})

// Every chat's execution stands on it. With the connection it would read CPP's address and watch the config in each host
// of an execution, and share its HTTP client with one wired to another server.
test("it brings no connection to CLIProxyPacer along", () => {
  const brought = LayerNode.tagged(SessionArrivals.node, tags.values.global)
  expect(brought).toContain(PacerNewsWaking.node)
  expect(brought).not.toContain(PacerEndpoint.node)
  expect(brought).not.toContain(PacerHttp.node)
})

describe("SessionArrival", () => {
  const call = (name: string, status: string, metadata?: Record<string, unknown>) => ({
    name,
    state: { status, metadata },
  })
  test.each([
    ["a command that runs", call("shell", "running", { shellID: "sh_1" }), false],
    ["a command that waits for a permission", call("shell", "running"), true],
    ["a subagent at work", call("subagent", "running", { sessionID: "ses_1" }), false],
    ["a script that is a job", call("execute", "running", { background: true }), false],
    ["a script inside its call", call("execute", "running", { toolCalls: [] }), true],
    ["any other tool", call("websearch", "running"), true],
    ["one that ended", call("websearch", "completed"), false],
    ["one still being written", call("websearch", "streaming"), false],
  ] as const)("%s", (_name, part, expected) => {
    expect(SessionArrival.stays(part)).toBe(expected)
  })

  test("names each tool once", () => {
    expect(SessionArrival.busy(["websearch"])).toBe(
      "Busy with websearch, which can't move to the background. Read when it ends.",
    )
    expect(SessionArrival.busy(["websearch", "websearch", "read"])).toBe(
      "Busy with websearch and read, which can't move to the background. Read when they end.",
    )
  })
})
