import { describe, expect, test } from "bun:test"
import fs from "fs"
import path from "path"
import { Clock, Context, DateTime, Deferred, Effect, Fiber, Layer, Schema, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { LanguageModel, type LLMEvent, type LLMRequest } from "@opencode/ai/effect"
import { OpenAIChat } from "@opencode/ai/protocols"
import { LLMClient } from "@opencode/ai/route"
import { TestLLM } from "@opencode/ai/testing"
import { SessionArrival } from "@opencode/schema/session-arrival"
import { makeLocationNode } from "@opencode/util/effect/app-node"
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
import { MemoryTask } from "@opencode/core/memory/task"
import { Model } from "@opencode/core/model"
import { PacerModels } from "@opencode/core/pacer/models"
import { Permission } from "@opencode/core/permission"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionArrivals } from "@opencode/core/session/arrivals"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SubagentProject } from "@opencode/core/session/execution/subagent-project"
import { SessionInbox } from "@opencode/core/session/inbox"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SubagentCaps } from "@opencode/core/session/subagent-caps"
import { SubagentCompletion } from "@opencode/core/session/subagent-completion"
import { SubagentEnded } from "@opencode/core/session/subagent-ended"
import { SubagentJob } from "@opencode/core/session/subagent-job"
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
import { testEffect } from "./lib/effect"
import { noToolCalls, registerToolPlugin } from "./lib/tool"

// Messages reach busy agents (the workspace's spec docs/specs/messages-reach-busy-agents.md). The grace a call gets is
// held on the test's clock, never waited for. A restart in between is in continuity-shell.test.ts, a chat on a machine
// in machine-path.test.ts.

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
        for (const id of ["build", "reviewer"])
          editor.update(Agent.ID.make(id), (agent) => {
            agent.mode = id === "build" ? "primary" : "subagent"
            agent.permissions.push({ action: "*", resource: "*", effect: "allow" })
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
    MemoryTask.node,
    Model.node,
    PacerModels.node,
    Permission.node,
    PluginHooks.node,
    Session.node,
    SessionArrivals.node,
    SessionContinuity.node,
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
    resolve: () =>
      Effect.succeed(
        SessionRunnerModel.resolved(LanguageModel.make({ id: "model", provider: "test", route: OpenAIChat.route }), {
          capabilities: { tools: true, input: ["text"], output: ["text"] },
          cost: [],
          limit: { context: 200_000, output: 32_000 },
        }),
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
  LocationServiceMap.node,
])

const it = testEffect(Layer.mergeAll(TestLLM.testLayer(), tempGlobalLayer))

/** A service and a chat in a folder of its own. In a project, where a reply's header decides what reaches the parent. */
const setup = (flags = "message_moves") =>
  Effect.gen(function* () {
    const llm = yield* TestLLM.Test
    const global = yield* Global.Service
    const context = yield* Layer.buildWithScope(
      AppNodeBuilder.build(nodes, [
        Global.node.replace(Layer.succeed(Global.Service, global)),
        LayerNodePlatform.llmClient.replace(Layer.succeed(LLMClient.Service, llm)),
        PluginSupervisor.node.replace(plugins),
        SubagentProject.node.replace(Layer.succeed(SubagentProject.Service, SubagentProject.fixed(true))),
        offlineModels,
        fixedModel,
      ]).pipe(Layer.provide(Layer.succeed(Flag.Overrides, flags))),
      yield* Effect.scope,
    )
    const dir = yield* tmpdirScoped()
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
    }
  })

type App = Effect.Success<ReturnType<typeof setup>>

const isChild = (request: LLMRequest) => request.headers?.["x-opencode-parent-session-id"] !== undefined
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
const later = (release: Deferred.Deferred<void>, events: ReadonlyArray<LLMEvent>) =>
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

  it.effect("does nothing while the flag is off: the message waits for the command, as before", () =>
    Effect.gen(function* () {
      const app = yield* setup("-message_moves")
      const command = gated(app.dir, 0)
      const seen = requests(app)
      yield* seen.serve([
        TestLLM.toolCall("call_shell", "shell", { command: command.command, timeout: LIMIT }),
        TestLLM.text("read both", "p2"),
      ])
      yield* app.sessions.prompt({ sessionID: app.session.id, text: "run it" })
      yield* advance(command.started)
      yield* app.sessions.prompt({ sessionID: app.session.id, text: "use the other branch" })
      yield* TestClock.adjust("1 minute")
      expect(seen.count()).toBe(1)
      command.release()
      yield* succeeded(app, 1)
      expect(seen.text(1)).toContain(quoted("before\nafter\n"))
      expect(seen.text(1)).not.toContain("moved to the background")
      expect(seen.text(1)).toContain("use the other branch")
    }),
  )
})

const GRACE = `${SessionArrival.GRACE} millis` as const

/** Calls that wait for jobs the test ends, their watch on the test's clock with its sleeps counted. */
const waits = Effect.gen(function* () {
  const app = yield* setup()
  const flags = yield* Layer.build(Flag.testLayer([], { overrides: "message_moves" }))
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
      .during(chat, app.jobs.block({ id, sessionID: chat }))
      .pipe(
        Effect.provide(flags),
        Effect.provideService(Clock.Clock, sleeps.clock),
        Effect.forkScoped({ startImmediately: true }),
      )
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
  /** Until `count` watches have begun the grace of their call. */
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
      yield* app.inGrace(2)
      yield* TestClock.adjust(GRACE)
      expect((yield* one.result)?.type).toBe("backgrounded")
      expect((yield* two.result)?.type).toBe("backgrounded")
      yield* settle
      yield* TestClock.adjust(GRACE)
      expect(elsewhere.waiting.pollUnsafe()).toBeUndefined()
      expect((yield* app.jobs.pendingBackground).map((row) => row.id).toSorted()).toEqual(["one", "two"])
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
      yield* settle
      expect(app.sleeps.total()).toBe(0)
      yield* app.inbox.steer(item)
      yield* app.inGrace()
      yield* TestClock.adjust(GRACE)
      expect((yield* call.result)?.type).toBe("backgrounded")
    }),
  )

  it.effect("a script that runs as a job moves with its own answer, and its result follows", () =>
    Effect.gen(function* () {
      const app = yield* waits
      const flags = yield* Layer.build(
        Layer.merge(
          Flag.testLayer([], { overrides: "full_codemode,message_moves" }),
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
          text: `Script ${id} moved to the background. A message for you arrived while it ran; it follows. The script goes on: don't start it again. Its result will reach you as a message when it ends.`,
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
