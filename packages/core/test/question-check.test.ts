import { afterAll, beforeEach, describe, expect } from "bun:test"
import fs from "fs"
import path from "path"
import { SubagentEnded } from "@opencode/core/session/subagent-ended"
import { SubagentCaps } from "@opencode/core/session/subagent-caps"
import { Context, Deferred, Effect, Exit, Fiber, Layer, Logger, Scope, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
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
import { SessionOpenQuestions } from "@opencode/core/session/open-questions"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { MemoryHeld } from "@opencode/core/memory/held"
import { MemoryOrders } from "@opencode/core/memory/orders"
import { MemoryQuestionCheck } from "@opencode/core/memory/question-check"
import { MemoryTask } from "@opencode/core/memory/task"
import { MemoryClient } from "@opencode/core/memory/client"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerHttp } from "@opencode/core/pacer/http"
import { PacerModels } from "@opencode/core/pacer/models"
import { SessionNamedModel } from "@opencode/core/session/runner/named-model"
import { PacerProject } from "@opencode/core/pacer/project"
import { Tool } from "@opencode/core/tool"
import { QuestionTool } from "@opencode/core/tool/plugin/question"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { record } from "./fixture/continuity"
import { testEffect } from "./lib/effect"
import { eventually } from "./lib/eventually"
import { catalogOf, endpointAt } from "./memory/fixture"
import { registerToolPlugin } from "./lib/tool"
import { languageModel } from "../../ai/test/lib/model"

// A question that states something none of its options lets the person refuse goes back to its agent once, before the
// person sees it (the workspace's task jrgxfc1hcpgm, `MemoryQuestionCheck`). CLIProxyPacer is a stand-in that answers
// `POST …/questions/check` as the test sets it; the question tool, sessions, forms and database are openforge's own. One
// service generation after another over the same database, as in question-wait.test.ts.

const PROJECT = "question-check-test"
const BACK = "This states something he can't refuse: «Scenes that are done keep their car.» Make it an option."

const cpp = {
  /** What `POST …/questions/check` answers; a promise that never settles is a server that hangs. */
  answer: (_body: any): Response | Promise<Response> => Response.json({ text: BACK }),
  asked: [] as Array<{ readonly body: any; readonly pacer: Record<string, string>; readonly signal: AbortSignal }>,
  /** Whether the server says `question_check`. */
  offers: true,
  logged: [] as string[],
}
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  fetch: async (request) => {
    if (new URL(request.url).pathname !== `/pacer/v1/memory/${PROJECT}/questions/check` || request.method !== "POST")
      return Response.json({ error: { type: "not_found", message: "no route" } }, { status: 404 })
    const body = await request.json()
    cpp.asked.push({
      body,
      pacer: Object.fromEntries([...request.headers].filter(([name]) => name.startsWith("x-pacer-"))),
      signal: request.signal,
    })
    return cpp.answer(body)
  },
})
afterAll(() => server.stop(true))
beforeEach(() => {
  cpp.answer = () => Response.json({ text: BACK })
  cpp.asked.length = 0
  cpp.offers = true
  cpp.logged.length = 0
})
const logger = Logger.make(({ message }) => void cpp.logged.push(JSON.stringify(message)))
const unchecked = () => cpp.logged.filter((line) => line.includes("a question went out unchecked"))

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

const it = testEffect(
  Layer.mergeAll(AppNodeBuilder.build(Database.node), TestLLM.layer(), tempGlobalLayer, Logger.layer([logger])),
)

const endpoint = Layer.succeed(
  PacerEndpoint.Service,
  PacerEndpoint.Service.of({ get: () => Effect.succeed(endpointAt(server.url.origin)), changes: () => Stream.empty }),
)
const place = { project: PROJECT, headers: { "X-Pacer-Project": PROJECT }, repository: "/project" }
const pacer: LayerNode.Replacements = [
  MemoryClient.node.replace(
    MemoryClient.layer.pipe(
      Layer.provide(PacerHttp.layer.pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(endpoint))),
    ),
  ),
  PacerModels.node.replace(
    Layer.succeed(
      PacerModels.Service,
      PacerModels.Service.of({
        get: () => Effect.sync(() => catalogOf(true, { questionCheck: cpp.offers })),
        changes: () => Stream.empty,
        refresh: () => Effect.void,
      }),
    ),
  ),
  PacerProject.node.replace(
    Layer.succeed(
      PacerProject.Service,
      PacerProject.Service.of({
        chat: () => Effect.succeed(place),
        session: () => Effect.succeed(place),
        headers: () => place.headers,
      }),
    ),
  ),
]

/** Starts a service generation over the shared database; `stop` is the SIGTERM. */
const start = () =>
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
        PluginSupervisor.node.replace(plugins),
        offlineModels,
        fixedModel,
        ...pacer,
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
  questions: [
    {
      question: "May I land it? Scenes that are done keep their car.",
      header: "Land",
      multiple: false,
      options: [
        { label: "Land", description: "Land it" },
        { label: "Keep", description: "Leave it on its branch" },
      ],
    },
  ],
}
const other = {
  questions: [{ question: "Which branch?", header: "Branch", options: [{ label: "main", description: "main" }] }],
}
const subagent = { agent: "reviewer", description: "review", prompt: "check it", background: true }
const ANSWERED = `"${question.questions[0]!.question}"="Land"`

/** The question's calls in the chat's messages, oldest first. */
const calls = (generation: Generation, sessionID: Session.ID) =>
  generation.sessions.messages({ sessionID }).pipe(
    Effect.map((messages) =>
      messages
        .toReversed()
        .flatMap((message) => (message.type === "assistant" ? message.content : []))
        .flatMap((part) => (part.type === "tool" && part.name === "question" ? [part.state] : [])),
    ),
  )
const asked = (count: number) =>
  eventually(
    Effect.sync(() => cpp.asked.length),
    (length) => length === count,
  )

/** A chat in a first generation whose agent asks as `parent` says. */
const asking = (parent: TestLLM.Response[], child: TestLLM.Response[] = []) =>
  Effect.gen(function* () {
    const llm = yield* TestLLM.Test
    yield* script(llm, parent, child)
    const first = yield* start()
    const session = yield* createSession(first)
    yield* first.sessions.prompt({ sessionID: session.id, text: "land it" })
    return { llm, first, session }
  })

describe("a question that states what the person can't refuse", () => {
  it.effect("goes back to its agent once, before it is on the screen; sent again unchanged it goes out", () =>
    Effect.gen(function* () {
      const { llm, first, session } = yield* asking([
        TestLLM.toolCall("call_1", "question", question),
        TestLLM.toolCall("call_2", "question", question),
        TestLLM.toolCall("call_3", "question", question),
        TestLLM.toolCall("call_4", "question", question),
        TestLLM.text("thanks", "p5"),
      ])
      const shown = yield* first.events.waitFor(Form.Event.Created)
      const back = yield* parentRequests(llm)
      expect(back).toHaveLength(2)
      expect(back[1]).toContain(quoted(BACK))
      // As the agent wrote it, in the chat's name.
      expect(cpp.asked.map((item) => item.body)).toEqual([question])
      expect(cpp.asked[0]!.pacer["x-pacer-chat"]).toBe(session.id)

      const form = yield* first.form(session.location)
      expect((yield* form.list({ sessionID: session.id })).map((item) => item.id)).toEqual([shown.data.form.id])
      yield* form.reply({ id: shown.data.form.id, answer: { q0: "Land" } })
      // Answered: the chat's next question is checked as the first was, and comes back once too.
      const later = yield* first.events.waitFor(
        Form.Event.Created,
        (event) => event.data.form.id !== shown.data.form.id,
      )
      yield* form.reply({ id: later.data.form.id, answer: { q0: "Land" } })
      yield* succeededTimes(first, session.id, 1)
      expect(cpp.asked).toHaveLength(2)
      expect(first.events.of(Form.Event.Created)).toHaveLength(2)
      expect((yield* parentRequests(llm))[2]).toContain(quoted(ANSWERED))

      const [given, sent] = yield* calls(first, session.id)
      expect(given).toMatchObject({ status: "completed", metadata: { returned: true } })
      expect(given).not.toHaveProperty("metadata.answers")
      expect(sent).toMatchObject({ status: "completed", metadata: { answers: [["Land"]] } })
      expect(sent).not.toHaveProperty("metadata.returned")
      expect(unchecked()).toEqual([])
    }),
  )

  it.effect("an ordinary question goes straight out, and nothing is asked of a server without the check", () =>
    Effect.gen(function* () {
      cpp.answer = () => Response.json({ text: null, why: "none" })
      const { first, session } = yield* asking([
        TestLLM.toolCall("call_1", "question", question),
        TestLLM.toolCall("call_2", "question", other),
        TestLLM.text("thanks", "p3"),
      ])
      const one = yield* first.events.waitFor(Form.Event.Created)
      expect(cpp.asked).toHaveLength(1)
      cpp.offers = false
      const form = yield* first.form(session.location)
      yield* form.reply({ id: one.data.form.id, answer: { q0: "Land" } })
      const two = yield* first.events.waitFor(Form.Event.Created, (event) => event.data.form.id !== one.data.form.id)
      yield* form.reply({ id: two.data.form.id, answer: { q0: "main" } })
      yield* succeededTimes(first, session.id, 1)
      expect(cpp.asked).toHaveLength(1)
      expect(unchecked()).toEqual([])
    }),
  )

  for (const [what, answer] of [
    ["an older server, which has no such call", () => new Response("404 page not found", { status: 404 })],
    ["a server that fails", () => new Response("oops", { status: 500 })],
    [
      "a refusal that quotes the question",
      (body: any) =>
        Response.json({ error: { type: "invalid", message: body.questions[0].question } }, { status: 400 }),
    ],
    ["an answer that is no JSON", (body: any) => new Response(`<html>${body.questions[0].question}`)],
    ["an answer of another shape", (body: any) => Response.json({ text: { of: body.questions[0].question } })],
    ["a server that is busy", () => Response.json({ text: null, why: "busy" })],
  ] as const)
    it.effect(`goes out with ${what}; one line in the log says so without a word of it`, () =>
      Effect.gen(function* () {
        cpp.answer = answer
        const { first, session } = yield* asking([
          TestLLM.toolCall("call_1", "question", question),
          TestLLM.text("thanks", "p2"),
        ])
        const shown = yield* first.events.waitFor(Form.Event.Created)
        const form = yield* first.form(session.location)
        yield* form.reply({ id: shown.data.form.id, answer: { q0: "Land" } })
        yield* succeededTimes(first, session.id, 1)
        expect(cpp.asked).toHaveLength(1)
        expect(unchecked()).toHaveLength(1)
        expect(cpp.logged.join("\n")).not.toContain("keep their car")
      }),
    )

  it.effect("goes out after 10 s with a server that hangs", () =>
    Effect.gen(function* () {
      cpp.answer = () => new Promise<Response>(() => {})
      const { first } = yield* asking([TestLLM.toolCall("call_1", "question", question)])
      yield* asked(1)
      yield* TestClock.adjust("9 seconds")
      expect(first.events.of(Form.Event.Created)).toEqual([])
      yield* TestClock.adjust("1 second")
      yield* first.events.waitFor(Form.Event.Created)
      expect(unchecked()).toHaveLength(1)
    }),
  )

  it.effect(
    "leaves an open question on the screen while it is checked and given back, and withdraws it going out",
    () =>
      Effect.gen(function* () {
        const release = yield* Deferred.make<void>()
        const answers = [Response.json({ text: null, why: "none" })]
        const checked = Promise.withResolvers<Response>()
        cpp.answer = () => answers.shift() ?? checked.promise
        const { llm, first, session } = yield* asking(
          [
            TestLLM.toolCall("call_sub", "subagent", subagent),
            TestLLM.toolCall("call_1", "question", other),
            TestLLM.toolCall("call_2", "question", question),
            TestLLM.toolCall("call_3", "question", question),
          ],
          [held(release, TestLLM.text("[parent: done] child done", "c1"))],
        )
        const open = yield* first.events.waitFor(Form.Event.Created)
        yield* Deferred.succeed(release, undefined)
        yield* asked(2)
        const form = yield* first.form(session.location)
        const shown = Effect.map(form.list({ sessionID: session.id }), (items) => items.map((item) => item.id))
        expect(yield* shown).toEqual([open.data.form.id])
        const going = yield* first.events
          .waitFor(Form.Event.Cancelled)
          .pipe(Effect.forkChild({ startImmediately: true }))
        checked.resolve(Response.json({ text: BACK }))
        yield* Fiber.join(going)
        // It went only as the next one came: by then the agent had read that the second was given back.
        expect((yield* parentRequests(llm)).at(-1)).toContain(quoted(BACK))
        const next = yield* first.events.waitFor(
          Form.Event.Created,
          (event) => event.data.form.id !== open.data.form.id,
        )
        expect(yield* shown).toEqual([next.data.form.id])
        expect(cpp.asked).toHaveLength(2)
      }),
  )

  it.effect("comes back once also when the service restarts in between", () =>
    Effect.gen(function* () {
      const never = yield* Deferred.make<void>()
      const { llm, first } = yield* asking([
        TestLLM.toolCall("call_1", "question", question),
        held(never, TestLLM.text("cut off", "p2")),
        TestLLM.toolCall("call_2", "question", question),
      ])
      yield* llm.wait(2)
      expect((yield* parentRequests(llm))[1]).toContain(quoted(BACK))
      yield* first.stop
      const second = yield* start()
      yield* second.events.waitFor(Form.Event.Created)
      expect(cpp.asked).toHaveLength(1)
    }),
  )

  it.effect("the person's stop ends the wait at once, and nothing is asked", () =>
    Effect.gen(function* () {
      cpp.answer = () => new Promise<Response>(() => {})
      const { first, session } = yield* asking([TestLLM.toolCall("call_1", "question", question)])
      yield* asked(1)
      // No clock time passes: only the stop ends it.
      expect(yield* first.sessions.interrupt(session.id)).toBe(true)
      yield* first.events.waitFor(
        SessionEvent.Execution.Interrupted,
        (event) => event.data.sessionID === session.id && event.data.reason === "user",
      )
      yield* eventually(
        Effect.sync(() => cpp.asked[0]!.signal.aborted),
        (aborted) => aborted,
      )
      expect(first.events.of(Form.Event.Created)).toEqual([])
    }),
  )
})
