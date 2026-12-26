import { describe, expect } from "bun:test"
import fs from "fs"
import path from "path"
import { SubagentEnded } from "@opencode/core/session/subagent-ended"
import { SubagentCaps } from "@opencode/core/session/subagent-caps"
import { eq } from "drizzle-orm"
import { Context, Deferred, Effect, Exit, Layer, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { AI, type StreamEvent, type LLMRequest } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestAI, TestLLM } from "@opencode/ai/testing"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { SessionContinuity } from "@opencode/core/continuity"
import { PendingRequestTable } from "@opencode/core/continuity/sql"
import { ServiceClient } from "@opencode/core/service-client"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNodePlatform } from "@opencode/core/effect/app-node-platform"
import { Form } from "@opencode/core/form"
import { Job } from "@opencode/core/job"
import { KV } from "@opencode/core/kv"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { Model } from "@opencode/core/model"
import { Permission } from "@opencode/core/permission"
import { Plugin } from "@opencode/core/plugin"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginSupervisor } from "@opencode/core/plugin/supervisor"
import { Provider } from "@opencode/core/provider"
import { AbsolutePath } from "@opencode/core/schema"
import { Session } from "@opencode/core/session"
import { SessionArrivals } from "@opencode/core/session/arrivals"
import { SessionEvent } from "@opencode/core/session/event"
import { SessionExecution } from "@opencode/core/session/execution"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionTable } from "@opencode/core/session/sql"
import { SessionOpenQuestions } from "@opencode/core/session/open-questions"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { SessionNamedModel } from "@opencode/core/session/runner/named-model"
import { MemoryHeld } from "@opencode/core/memory/held"
import { MemoryOrders } from "@opencode/core/memory/orders"
import { MemoryQuestionCheck } from "@opencode/core/memory/question-check"
import { MemoryTask } from "@opencode/core/memory/task"
import { PacerModels } from "@opencode/core/pacer/models"
import { Tool } from "@opencode/core/tool"
import { QuestionTool } from "@opencode/core/tool/plugin/question"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { record, transcript } from "./fixture/continuity"
import { testEffect } from "./lib/effect"
import { catalogOf } from "./memory/fixture"
import { waitUntil } from "./lib/eventually"
import { registerToolPlugin } from "./lib/tool"
import { languageModel } from "../../ai/test/lib/model"

// Questions don't block (the workspace's spec docs/specs/questions-dont-block.md, section 4): with `question.wait:
// background`, the default, a chat's question stops holding the chat when one of its background subagents ends its
// turn; the call returns without an answer, the question stays shown, and the answer, or a dismissal, reaches the chat
// later as a message. A new question withdraws an open one. Without background work, and with `always`, a question waits
// as before. An open question and its answer survive a release switch. One service generation after another over the
// same database, as in continuity.test.ts; stopping a generation is what a SIGTERM does to the service.

const model = Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("test") })

const plugins = makeLocationNode({
  name: "test/question-wait-plugins",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const agents = yield* Agent.Service
      yield* registerToolPlugin(SubagentTool.Plugin, {}, (name, callback) => hooks.register("tool", name, callback))
      yield* registerToolPlugin(QuestionTool.Plugin, {}, (name, callback) => hooks.register("tool", name, callback))
      yield* agents.transform((editor) => {
        for (const id of ["build", "reviewer"]) {
          editor.update(Agent.ID.make(id), (agent) => {
            agent.mode = id === "build" ? "primary" : "subagent"
            agent.permissions.push({ action: "*", resource: "*", effect: "allow" })
          })
        }
      })
    }),
  ),
  deps: [
    Agent.node,
    Config.node,
    Model.node,
    Permission.node,
    Form.node,
    Session.node,
    SessionOpenQuestions.node,
    MemoryQuestionCheck.node,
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

/** A folder whose plugins, and with them its agents and tools, never get ready: `waits` once a turn waits for them. */
const unready = () => {
  const waits = Deferred.makeUnsafe<void>()
  const folder = { closing: Effect.void as Effect.Effect<void> }
  const replacements: LayerNode.Replacements = [
    PluginSupervisor.node.replace(
      makeLocationNode({
        name: "test/question-wait-unready",
        layer: Layer.effectDiscard(
          Effect.gen(function* () {
            const plugins = yield* Plugin.Service
            yield* plugins.hold()
            // The folder's other services close after its plugins, and the turns are only interrupted after them all.
            yield* Effect.addFinalizer(() => folder.closing)
            yield* Effect.addFinalizer(plugins.close)
          }),
        ),
        deps: [Plugin.node],
      }),
    ),
    Plugin.node.replace(
      Plugin.node.mapLayer((layer) =>
        layer.pipe(
          Layer.flatMap((context) => {
            const plugins = Context.get(context, Plugin.Service)
            const turn = Effect.currentSpan.pipe(
              Effect.filterOrFail((span) => span.name === "SessionRunner.drain"),
              Effect.andThen(Deferred.succeed(waits, undefined)),
              Effect.ignore,
            )
            return Layer.succeed(Plugin.Service, {
              ...plugins,
              awaitActivation: Effect.andThen(turn, plugins.awaitActivation),
            })
          }),
        ),
      ),
    ),
  ]
  return { waits, folder, replacements }
}

const fixedModel = SessionRunnerModel.node.replace(
  Layer.succeed(SessionRunnerModel.Service, {
    select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
    resolve: () =>
      Effect.succeed(
        SessionRunnerModel.resolved(
          languageModel({
            id: "model",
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
  KV.node,
  Session.node,
  SessionExecution.node,
  SessionRestart.node,
  SessionContinuity.node,
  LocationServiceMap.node,
  LayerNodePlatform.aiClient,
])

const it = testEffect(Layer.mergeAll(AppNodeBuilder.build(Database.node), TestLLM.layer(), tempGlobalLayer))

/** Starts a service generation over the shared database; `stop` is the SIGTERM. */
const start = (
  options: { readonly paused?: boolean; readonly keepGoing?: boolean; readonly replacements?: LayerNode.Replacements } = {},
) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const llm = yield* TestLLM.Test
    const global = yield* Global.Service
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const context = yield* Layer.buildWithScope(
      AppNodeBuilder.build(nodes, [
        Database.node.replace(Layer.succeed(Database.Service, database)),
        Global.node.replace(Layer.succeed(Global.Service, global)),
        LayerNodePlatform.aiClient.replace(ServiceClient.llm(Layer.succeed(AI.Service, TestAI.make(llm)))),
        SessionContinuity.node.replace(SessionContinuity.configured({ paused: options.paused })),
        PluginSupervisor.node.replace(plugins),
        ...(options.keepGoing
          ? [
              PacerModels.node.replace(
                Layer.mock(PacerModels.Service, {
                  get: () => Effect.succeed(catalogOf(true, { keepGoing: true })),
                  changes: () => Stream.empty,
                }),
              ),
            ]
          : []),
        offlineModels,
        fixedModel,
        ...(options.replacements ?? []),
      ]),
      scope,
    )
    const events = yield* record(Context.get(context, Bus.Service)).pipe(Scope.provide(scope))
    const continuity = Context.get(context, SessionContinuity.Service)
    const restart = Context.get(context, SessionRestart.Service)
    // As the server does: the restart sweep runs once the gate is open.
    yield* continuity.awaitOpen.pipe(Effect.andThen(restart.resumeSuspendedSessions), Effect.forkIn(scope))
    const locations = Context.get(context, LocationServiceMap.Service)
    return {
      events,
      continuity,
      sessions: Context.get(context, Session.Service),
      form: (location: Location.Ref) => Form.Service.use(Effect.succeed).pipe(Effect.provide(locations.get(location))),
      /** What the TUI's "Reload configuration" and `openforge reload` do: every loaded location's services anew. */
      reload: locations.reload,
      stop: continuity.stop.pipe(Effect.andThen(Scope.close(scope, Exit.void))),
    }
  })

type Generation = Effect.Success<ReturnType<typeof start>>

/** A chat in a folder of its own, whose `opencode.json` holds `config` when given. */
const createSession = (generation: Generation, config?: unknown) =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    if (config !== undefined) fs.writeFileSync(path.join(dir.path, "opencode.json"), JSON.stringify(config))
    return yield* generation.sessions.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
      model,
      title: "questions",
    })
  })

/** A reply that streams its first event, then waits for `release` before the rest. */
const held = (release: Deferred.Deferred<void>, events: ReadonlyArray<StreamEvent>) =>
  Stream.concat(
    Stream.fromIterable(events.slice(0, 1)),
    Stream.fromEffect(Deferred.await(release)).pipe(Stream.flatMap(() => Stream.fromIterable(events.slice(1)))),
  )

const isChild = (request: LLMRequest) => request.http?.headers?.["x-opencode-parent-session-id"] !== undefined

/** Answers the chat's requests and its subagent's from separate scripts; gives when each came, in clock time. */
const script = (llm: TestLLM.TestInterface, parent: TestLLM.Response[], child: TestLLM.Response[] = []) =>
  TestClock.testClockWith((clock) => {
    const times: { readonly child: boolean; readonly at: number }[] = []
    return llm
      .serve((request) => {
        times.push({ child: isChild(request), at: clock.currentTimeMillisUnsafe() })
        const next = (isChild(request) ? child : parent).shift()
        if (next === undefined) throw new Error(`unexpected ${isChild(request) ? "child" : "parent"} model request`)
        return next
      })
      .pipe(Effect.as(times))
  })

/** The chat's model requests so far, each as one string to look for text in. */
const parentRequests = (llm: TestLLM.TestInterface) =>
  llm.requests().pipe(Effect.map((requests) => requests.filter((request) => !isChild(request)).map(json)))

const json = (value: unknown) => JSON.stringify(value)
/** `text` as it reads inside a JSON string. */
const quoted = (text: string) => JSON.stringify(text).slice(1, -1)

/** Resolves once the chat's execution has succeeded `count` times. */
const succeededTimes = (generation: Generation, sessionID: Session.ID, count: number) =>
  generation.events.waitFor(
    SessionEvent.Execution.Succeeded,
    (event) =>
      event.data.sessionID === sessionID &&
      generation.events
        .of(SessionEvent.Execution.Succeeded)
        .filter((item) => item.data.sessionID === sessionID)
        .indexOf(event) ===
        count - 1,
  )

const question = {
  questions: [{ question: "Continue?", header: "Continue", options: [{ label: "Yes", description: "Go on" }] }],
}
const other = {
  questions: [{ question: "Which branch?", header: "Branch", options: [{ label: "main", description: "main" }] }],
}
const subagent = { agent: "reviewer", description: "review", prompt: "check it", background: true }

const OPEN =
  "No answer yet: the report of subagent \"review\" arrived while your question waited. Your question stays on the person's screen and the answer will reach you as a message. Go on with what doesn't depend on it; don't act on what it asks until the answer arrives."
const ANSWERED = 'The person answered your question "Continue?": Yes'
const DISMISSED = 'The person dismissed your question "Continue?".'
const RELOADED =
  'Your question "Continue?" was withdrawn: the configuration was reloaded. Ask again if you still need the answer.'

/** How many times `text` occurs in the chat's messages. */
const occurrences = (generation: Generation, sessionID: Session.ID, text: string) =>
  transcript(generation.sessions, sessionID).pipe(Effect.map((all) => all.split(quoted(text)).length - 1))

/** A chat that started a background subagent, asked, and went on when the subagent ended: its question is open. */
const openQuestion = Effect.gen(function* () {
  const llm = yield* TestLLM.Test
  const release = yield* Deferred.make<void>()
  yield* script(
    llm,
    [
      TestLLM.toolCall("call_sub", "subagent", subagent),
      TestLLM.toolCall("call_question", "question", question),
      TestLLM.text("went on", "p3"),
      TestLLM.text("read what came", "p4"),
    ],
    [held(release, TestLLM.text("[parent: done] child done", "c1"))],
  )
  const first = yield* start()
  const session = yield* createSession(first)
  yield* first.sessions.prompt({ sessionID: session.id, text: "delegate, then ask" })
  const asked = yield* first.events.waitFor(Form.Event.Created)
  yield* Deferred.succeed(release, undefined)
  yield* succeededTimes(first, session.id, 1)
  return { llm, first, session, id: asked.data.form.id }
})

/** Resolves once the question has been shown `count` times (each a `form.created`). */
const shownTimes = (generation: Generation, id: Form.ID, count: number) =>
  generation.events.waitFor(
    Form.Event.Created,
    (event) =>
      event.data.form.id === id &&
      generation.events.of(Form.Event.Created).filter((item) => item.data.form.id === id).length === count,
  )

describe("questions don't block", () => {
  it.effect(
    "a question returns without an answer when the chat's background subagent ends its turn; it stays shown, and the answer reaches the idle chat as a message",
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLM.Test
        const release = yield* Deferred.make<void>()
        const times = yield* script(
          llm,
          [
            TestLLM.toolCall("call_sub", "subagent", subagent),
            TestLLM.toolCall("call_question", "question", question),
            TestLLM.text("went on", "p3"),
            TestLLM.text("read the answer", "p4"),
          ],
          [held(release, TestLLM.text("[parent: done] child done", "c1"))],
        )

        const first = yield* start()
        const session = yield* createSession(first)
        yield* first.sessions.prompt({ sessionID: session.id, text: "delegate, then ask" })
        const asked = yield* first.events.waitFor(Form.Event.Created)
        yield* llm.wait(3)
        expect((yield* parentRequests(llm)).length).toBe(2)

        yield* Deferred.succeed(release, undefined)
        yield* succeededTimes(first, session.id, 1)
        const after = yield* parentRequests(llm)
        expect(after).toHaveLength(3)
        // The step after the question sees the call's result without an answer, and the subagent's report.
        expect(after[2]).toContain(quoted(OPEN))
        expect(after[2]).toContain("child done")
        // Within a second of the report: no clock time passed between the child's reply and the chat's next step.
        const childAt = times.find((time) => time.child)!.at
        expect(times.filter((time) => !time.child)[2]!.at - childAt).toBeLessThan(1_000)

        // Still on the person's screen, asked once: no second notification.
        const form = yield* first.form(session.location)
        expect((yield* form.list({ sessionID: session.id })).map((item) => item.id)).toEqual([asked.data.form.id])
        expect(first.events.of(Form.Event.Created)).toHaveLength(1)

        // The chat is idle; the answer wakes it.
        yield* form.reply({ id: asked.data.form.id, answer: { q0: "Yes" } })
        yield* succeededTimes(first, session.id, 2)
        const requests = yield* parentRequests(llm)
        expect(requests).toHaveLength(4)
        expect(requests[3]).toContain(quoted(ANSWERED))
        expect(yield* form.list({ sessionID: session.id })).toEqual([])
      }),
  )

  it.effect("the answer given while the chat goes on is taken in at its next step", () =>
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test
      const release = yield* Deferred.make<void>()
      const going = yield* Deferred.make<void>()
      yield* script(
        llm,
        [
          TestLLM.toolCall("call_sub", "subagent", subagent),
          TestLLM.toolCall("call_question", "question", question),
          held(going, TestLLM.text("went on", "p3")),
          TestLLM.text("read the answer", "p4"),
        ],
        [held(release, TestLLM.text("[parent: done] child done", "c1"))],
      )

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "delegate, then ask" })
      const asked = yield* first.events.waitFor(Form.Event.Created)
      yield* Deferred.succeed(release, undefined)
      yield* llm.wait(4)
      // The chat is in its next step when the person answers: the answer waits for the end of that step.
      const form = yield* first.form(session.location)
      yield* form.reply({ id: asked.data.form.id, answer: { q0: "Yes" } })
      expect((yield* parentRequests(llm)).length).toBe(3)
      yield* Deferred.succeed(going, undefined)
      yield* succeededTimes(first, session.id, 1)
      const requests = yield* parentRequests(llm)
      expect(requests).toHaveLength(4)
      expect(requests[2]).not.toContain(quoted(ANSWERED))
      expect(requests[3]).toContain(quoted(ANSWERED))
    }),
  )

  it.effect("a dismissal after the call returned reaches the chat as a message", () =>
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test
      const release = yield* Deferred.make<void>()
      yield* script(
        llm,
        [
          TestLLM.toolCall("call_sub", "subagent", subagent),
          TestLLM.toolCall("call_question", "question", question),
          TestLLM.text("went on", "p3"),
          TestLLM.text("noted the dismissal", "p4"),
        ],
        [held(release, TestLLM.text("[parent: done] child done", "c1"))],
      )

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "delegate, then ask" })
      const asked = yield* first.events.waitFor(Form.Event.Created)
      yield* Deferred.succeed(release, undefined)
      yield* succeededTimes(first, session.id, 1)

      const form = yield* first.form(session.location)
      yield* form.cancel(asked.data.form.id, { sessionID: session.id })
      yield* succeededTimes(first, session.id, 2)
      const requests = yield* parentRequests(llm)
      expect(requests).toHaveLength(4)
      expect(requests[3]).toContain(quoted(DISMISSED))
      expect(yield* transcript(first.sessions, session.id)).not.toContain("The user dismissed this question")
    }),
  )

  it.effect(
    "a second question while the first is open withdraws the first, which leaves the screen; the chat is told",
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLM.Test
        const release = yield* Deferred.make<void>()
        yield* script(
          llm,
          [
            TestLLM.toolCall("call_sub", "subagent", subagent),
            TestLLM.toolCall("call_question", "question", question),
            TestLLM.toolCall("call_question2", "question", other),
            TestLLM.text("read both", "p4"),
          ],
          [held(release, TestLLM.text("[parent: done] child done", "c1"))],
        )

        const first = yield* start()
        const session = yield* createSession(first)
        yield* first.sessions.prompt({ sessionID: session.id, text: "delegate, then ask" })
        const asked = yield* first.events.waitFor(Form.Event.Created)
        yield* Deferred.succeed(release, undefined)
        const second = yield* first.events.waitFor(
          Form.Event.Created,
          (event) => event.data.form.id !== asked.data.form.id,
        )

        // The first left the screen; only the second is shown.
        expect(first.events.of(Form.Event.Cancelled).map((event) => event.data.id)).toEqual([asked.data.form.id])
        const form = yield* first.form(session.location)
        expect((yield* form.list({ sessionID: session.id })).map((item) => item.id)).toEqual([second.data.form.id])

        // Nothing runs in the background any more: the second waits for its answer, as a question did before.
        yield* form.reply({ id: second.data.form.id, answer: { q0: "main" } })
        yield* succeededTimes(first, session.id, 1)
        const requests = yield* parentRequests(llm)
        expect(requests).toHaveLength(4)
        expect(requests[3]).toContain(quoted('"Which branch?"="main"'))
        expect(requests[3]).toContain(quoted('Your question "Continue?" was withdrawn'))
        expect(requests[3]).not.toContain(quoted(DISMISSED))
        // A late answer to the withdrawn one is refused: it is no longer asked.
        expect((yield* form.reply({ id: asked.data.form.id, answer: { q0: "Yes" } }).pipe(Effect.flip))._tag).toBe(
          "Form.AlreadySettledError",
        )
      }),
  )

  it.effect("without background work, a question waits for its answer as before", () =>
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_question", "question", question), TestLLM.text("thanks", "t1")])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "ask me" })
      const asked = yield* first.events.waitFor(Form.Event.Created)
      // A notice that is not background work arriving, and an hour passing, change nothing.
      yield* first.sessions.synthetic({ sessionID: session.id, text: "an unrelated notice", resume: false })
      yield* TestClock.adjust("1 hour")
      expect((yield* parentRequests(llm)).length).toBe(1)

      const form = yield* first.form(session.location)
      yield* form.reply({ id: asked.data.form.id, answer: { q0: "Yes" } })
      yield* succeededTimes(first, session.id, 1)
      const requests = yield* parentRequests(llm)
      expect(requests).toHaveLength(2)
      expect(requests[1]).toContain(quoted('User has answered your questions: "Continue?"="Yes"'))
      expect(requests[1]).not.toContain("No answer yet")
    }),
  )

  it.effect(
    "with question.wait always, a question waits even when the subagent ends its turn, and the report is taken in after the answer",
    () =>
      Effect.gen(function* () {
        const llm = yield* TestLLM.Test
        const release = yield* Deferred.make<void>()
        yield* script(
          llm,
          [
            TestLLM.toolCall("call_sub", "subagent", subagent),
            TestLLM.toolCall("call_question", "question", question),
            TestLLM.text("thanks", "p3"),
          ],
          [held(release, TestLLM.text("[parent: done] child done", "c1"))],
        )

        const first = yield* start()
        const session = yield* createSession(first, { question: { wait: "always" } })
        yield* first.sessions.prompt({ sessionID: session.id, text: "delegate, then ask" })
        const asked = yield* first.events.waitFor(Form.Event.Created)
        yield* Deferred.succeed(release, undefined)
        // The report is in the chat's inbox, and the question still holds the chat.
        yield* first.events.waitFor(
          SessionEvent.InboxEnqueued,
          (event) => event.data.sessionID === session.id && event.data.item.type === "synthetic",
        )
        yield* TestClock.adjust("1 minute")
        expect((yield* parentRequests(llm)).length).toBe(2)

        const form = yield* first.form(session.location)
        yield* form.reply({ id: asked.data.form.id, answer: { q0: "Yes" } })
        yield* succeededTimes(first, session.id, 1)
        const requests = yield* parentRequests(llm)
        expect(requests).toHaveLength(3)
        expect(requests[2]).toContain(quoted('User has answered your questions: "Continue?"="Yes"'))
        expect(requests[2]).toContain("child done")
        expect(requests[2]).not.toContain("No answer yet")
      }),
  )

  it.effect("an open question and its later answer survive a release switch", () =>
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test
      const release = yield* Deferred.make<void>()
      yield* script(
        llm,
        [
          TestLLM.toolCall("call_sub", "subagent", subagent),
          TestLLM.toolCall("call_question", "question", question),
          TestLLM.text("went on", "p3"),
          TestLLM.text("read the answer", "p4"),
        ],
        [held(release, TestLLM.text("[parent: done] child done", "c1"))],
      )

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "delegate, then ask" })
      const asked = yield* first.events.waitFor(Form.Event.Created)
      yield* Deferred.succeed(release, undefined)
      yield* succeededTimes(first, session.id, 1)
      expect((yield* first.continuity.pause()).paused).toBe(true)
      yield* first.stop

      const second = yield* start({ paused: true })
      yield* second.continuity.resume
      // Shown again with the same id, and answered there.
      const again = yield* second.events.waitFor(Form.Event.Created)
      expect(again.data.form.id).toBe(asked.data.form.id)
      const form = yield* second.form(session.location)
      expect((yield* form.list({ sessionID: session.id })).map((item) => item.id)).toEqual([asked.data.form.id])
      yield* form.reply({ id: asked.data.form.id, answer: { q0: "Yes" } })
      yield* succeededTimes(second, session.id, 1)
      const requests = yield* parentRequests(llm)
      expect(requests).toHaveLength(4)
      expect(requests[3]).toContain(quoted(ANSWERED))
    }),
  )

  // The turn it goes on with waits for its folder's plugins then; let go as they closed, it found no agent and failed.
  it.effect("a question survives a service that is stopped again before the folder's plugins were ready", () =>
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_question", "question", question), TestLLM.text("thanks", "t1")])
      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "ask me" })
      const asked = yield* first.events.waitFor(Form.Event.Created)
      expect((yield* first.continuity.pause()).paused).toBe(true)
      yield* first.stop

      const { waits, folder, replacements } = unready()
      const second = yield* start({ replacements })
      folder.closing = waitUntil(Effect.map(second.sessions.active, (active) => !active.has(session.id))).pipe(
        Effect.orDie,
      )
      yield* Deferred.await(waits)
      yield* second.stop
      // Kept for the next start: neither ended nor let go.
      const { db } = yield* Database.Service
      const kept = yield* db
        .select({ outcome: SessionTable.idle_outcome, claimed: SessionTable.time_suspended })
        .from(SessionTable)
        .where(eq(SessionTable.id, session.id))
        .get()
      expect(kept).toEqual({ outcome: null, claimed: expect.any(Number) })

      const third = yield* start()
      const again = yield* third.events.waitFor(Form.Event.Created)
      expect(again.data.form.id).toBe(asked.data.form.id)
      const form = yield* third.form(session.location)
      yield* form.reply({ id: again.data.form.id, answer: { q0: "Yes" } })
      yield* succeededTimes(third, session.id, 1)
      const requests = yield* parentRequests(llm)
      expect(requests).toHaveLength(2)
      expect(requests[1]).toContain(quoted('User has answered your questions: "Continue?"="Yes"'))
    }),
  )

  // A reload (the TUI's "Reload configuration", `openforge reload`) builds every location's services anew; an open
  // question outlives it as it outlives a restart.
  it.effect("a configuration reload keeps an open question on screen, and its later answer reaches the chat once", () =>
    Effect.gen(function* () {
      const { llm, first, session, id } = yield* openQuestion
      yield* first.reload
      // Not ended by the reload: no dismissal on screen, none told to the chat.
      expect(first.events.of(Form.Event.Cancelled)).toEqual([])
      yield* shownTimes(first, id, 2)
      const form = yield* first.form(session.location)
      expect((yield* form.list({ sessionID: session.id })).map((item) => item.id)).toEqual([id])
      expect((yield* parentRequests(llm)).length).toBe(3)

      yield* form.reply({ id, answer: { q0: "Yes" } })
      yield* succeededTimes(first, session.id, 2)
      const requests = yield* parentRequests(llm)
      expect(requests).toHaveLength(4)
      expect(requests[3]).toContain(quoted(ANSWERED))
      expect(requests[3]).not.toContain(quoted(DISMISSED))
      expect(yield* occurrences(first, session.id, ANSWERED)).toBe(1)
      expect(yield* form.list({ sessionID: session.id })).toEqual([])
    }),
  )

  it.effect("his dismissal of an open question after a configuration reload reaches the chat as his dismissal", () =>
    Effect.gen(function* () {
      const { llm, first, session, id } = yield* openQuestion
      yield* first.reload
      expect(first.events.of(Form.Event.Cancelled)).toEqual([])
      yield* shownTimes(first, id, 2)
      const form = yield* first.form(session.location)
      yield* form.cancel(id, { sessionID: session.id })
      yield* succeededTimes(first, session.id, 2)
      const requests = yield* parentRequests(llm)
      expect(requests).toHaveLength(4)
      expect(requests[3]).toContain(quoted(DISMISSED))
      expect(yield* occurrences(first, session.id, DISMISSED)).toBe(1)
    }),
  )

  it.effect(
    "an open question that can't be shown again after a configuration reload is withdrawn, never told as dismissed",
    () =>
      Effect.gen(function* () {
        const db = (yield* Database.Service).db
        const { llm, first, session, id } = yield* openQuestion
        // Its stored question no longer reads as a form.
        yield* db
          .update(PendingRequestTable)
          .set({ request: { broken: true } })
          .where(eq(PendingRequestTable.id, id))
          .run()
          .pipe(Effect.orDie)
        yield* first.reload
        yield* succeededTimes(first, session.id, 2)
        const requests = yield* parentRequests(llm)
        expect(requests).toHaveLength(4)
        expect(requests[3]).toContain(quoted(RELOADED))
        expect(requests[3]).not.toContain(quoted(DISMISSED))
        // It left the screen, and nothing of it is kept.
        expect(first.events.of(Form.Event.Cancelled).map((event) => event.data.id)).toEqual([id])
        const form = yield* first.form(session.location)
        expect(yield* form.list({ sessionID: session.id })).toEqual([])
        expect(yield* first.continuity.requests.get(id)).toBeUndefined()
      }),
  )

  // Unchanged by questions that don't block: a question its call still waits on ends with the reload, as before.
  it.effect("a question still waiting inside its call during a configuration reload ends as before", () =>
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_question", "question", question), TestLLM.text("after", "t2")])
      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "ask me" })
      const asked = yield* first.events.waitFor(Form.Event.Created)
      yield* first.reload
      yield* succeededTimes(first, session.id, 1)
      // It leaves the screen; its call ends as cut off by the location's shutdown, and the chat goes on with fresh
      // services. Neither it nor the chat reads that the person dismissed it.
      expect(first.events.of(Form.Event.Cancelled).map((event) => event.data.id)).toEqual([asked.data.form.id])
      const requests = yield* parentRequests(llm)
      expect(requests).toHaveLength(2)
      expect(requests[1]).toContain("Interaction cancelled because the location shut down")
      expect(requests[1]).not.toContain("dismissed")
      expect(yield* transcript(first.sessions, session.id)).toContain("Step interrupted")
    }),
  )

  it.effect("an answer to an open question given while the next release starts paused reaches the chat", () =>
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test
      const release = yield* Deferred.make<void>()
      yield* script(
        llm,
        [
          TestLLM.toolCall("call_sub", "subagent", subagent),
          TestLLM.toolCall("call_question", "question", question),
          TestLLM.text("went on", "p3"),
          TestLLM.text("read the answer", "p4"),
        ],
        [held(release, TestLLM.text("[parent: done] child done", "c1"))],
      )

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "delegate, then ask" })
      const asked = yield* first.events.waitFor(Form.Event.Created)
      yield* Deferred.succeed(release, undefined)
      yield* succeededTimes(first, session.id, 1)
      expect((yield* first.continuity.pause()).paused).toBe(true)
      yield* first.stop

      // As an answer resent through the switch arrives: the new release runs paused and has not shown it again yet.
      const second = yield* start({ paused: true })
      const form = yield* second.form(session.location)
      yield* form.reply({ id: asked.data.form.id, answer: { q0: "Yes" }, sessionID: session.id })
      yield* second.continuity.resume
      yield* succeededTimes(second, session.id, 1)
      expect(second.events.of(Form.Event.Created)).toEqual([])
      const requests = yield* parentRequests(llm)
      expect(requests).toHaveLength(4)
      expect(requests[3]).toContain(quoted(ANSWERED))
    }),
  )
})

// The workspace's spec docs/specs/keep-going.md, section 2: while CLIProxyPacer says that chats keep going, a question
// never holds its chat.
describe("a question while chats keep going", () => {
  const ASKED =
    "Your question is on the person's screen, and the answer will reach you as a message. Go on now with everything that doesn't depend on it; what it asks about is theirs to decide, so act on that once the answer is here."

  it.effect("returns at once with nothing in the background; it stays shown, and the answer wakes the idle chat", () =>
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test
      yield* script(llm, [
        TestLLM.toolCall("call_question", "question", question),
        TestLLM.text("went on", "p2"),
        TestLLM.text("read the answer", "p3"),
      ])
      const first = yield* start({ keepGoing: true })
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "ask, and go on" })
      yield* succeededTimes(first, session.id, 1)
      const asked = first.events.of(Form.Event.Created)
      expect(asked).toHaveLength(1)
      const before = yield* parentRequests(llm)
      expect(before).toHaveLength(2)
      expect(before[1]).toContain(quoted(ASKED))
      const form = yield* first.form(session.location)
      expect((yield* form.list({ sessionID: session.id })).map((item) => item.id)).toEqual([asked[0]!.data.form.id])

      yield* form.reply({ id: asked[0]!.data.form.id, answer: { q0: "Yes" } })
      yield* succeededTimes(first, session.id, 2)
      const requests = yield* parentRequests(llm)
      expect(requests).toHaveLength(3)
      expect(requests[2]).toContain(quoted(ANSWERED))
      expect(yield* form.list({ sessionID: session.id })).toEqual([])
    }),
  )

  it.effect("a second question leaves the first on the screen, and each answer reaches the chat", () =>
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test
      yield* script(llm, [
        TestLLM.toolCall("call_question", "question", question),
        TestLLM.toolCall("call_question2", "question", other),
        TestLLM.text("went on", "p3"),
        TestLLM.text("read the second", "p4"),
        TestLLM.text("read the first", "p5"),
      ])
      const first = yield* start({ keepGoing: true })
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "ask both" })
      yield* succeededTimes(first, session.id, 1)
      const [one, two] = first.events.of(Form.Event.Created).map((event) => event.data.form.id)
      const form = yield* first.form(session.location)
      expect((yield* form.list({ sessionID: session.id })).map((item) => item.id).toSorted()).toEqual(
        [one!, two!].toSorted(),
      )
      expect(first.events.of(Form.Event.Cancelled)).toEqual([])
      yield* form.reply({ id: two!, answer: { q0: "main" } })
      yield* succeededTimes(first, session.id, 2)
      yield* form.reply({ id: one!, answer: { q0: "Yes" } })
      yield* succeededTimes(first, session.id, 3)
      const requests = yield* parentRequests(llm)
      expect(requests[3]).toContain(quoted('The person answered your question "Which branch?": main'))
      expect(requests[4]).toContain(quoted(ANSWERED))
      expect(requests[4]).not.toContain("withdrawn")
    }),
  )

  it.effect("with question.wait always, it holds the chat until it is answered", () =>
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_question", "question", question), TestLLM.text("thanks", "p2")])
      const first = yield* start({ keepGoing: true })
      const session = yield* createSession(first, { question: { wait: "always" } })
      yield* first.sessions.prompt({ sessionID: session.id, text: "ask me" })
      const asked = yield* first.events.waitFor(Form.Event.Created)
      yield* TestClock.adjust("1 hour")
      expect((yield* parentRequests(llm)).length).toBe(1)
      const form = yield* first.form(session.location)
      yield* form.reply({ id: asked.data.form.id, answer: { q0: "Yes" } })
      yield* succeededTimes(first, session.id, 1)
      expect((yield* parentRequests(llm))[1]).toContain(quoted('User has answered your questions: "Continue?"="Yes"'))
    }),
  )

  it.effect("a client with nobody to answer says so to the chat, not that the person dismissed it", () =>
    Effect.gen(function* () {
      const llm = yield* TestLLM.Test
      yield* script(llm, [
        TestLLM.toolCall("call_question", "question", question),
        TestLLM.text("went on", "p2"),
        TestLLM.text("assumed", "p3"),
      ])
      const first = yield* start({ keepGoing: true })
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "ask" })
      yield* succeededTimes(first, session.id, 1)
      const form = yield* first.form(session.location)
      yield* form.cancel(first.events.of(Form.Event.Created)[0]!.data.form.id, {
        sessionID: session.id,
        message: "Nobody can answer here. Make reasonable assumptions.",
      })
      yield* succeededTimes(first, session.id, 2)
      const requests = yield* parentRequests(llm)
      expect(requests[2]).toContain(
        quoted('Your question "Continue?" got no answer: Nobody can answer here. Make reasonable assumptions.'),
      )
      expect(requests[2]).not.toContain(quoted(DISMISSED))
    }),
  )
})
