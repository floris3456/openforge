import { describe, expect } from "bun:test"
import { SubagentEnded } from "@opencode/core/session/subagent-ended"
import { SubagentCaps } from "@opencode/core/session/subagent-caps"
import { Context, DateTime, Deferred, Effect, Exit, Fiber, Layer, Schema, Scope, Stream } from "effect"
import { TestClock } from "effect/testing"
import { eq } from "drizzle-orm"
import { AI, ai, AIError, StreamEvent, ToolFailure, type LLMRequest } from "@opencode/ai/effect"
import { ChatCompletions } from "@opencode/ai/apis"
import { TestAI, TestLLM } from "@opencode/ai/testing"
import { Continuity } from "@opencode/schema/continuity"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { SessionContinuity } from "@opencode/core/continuity"
import { ServiceClient } from "@opencode/core/service-client"
import { SessionRestTable } from "@opencode/core/continuity/sql"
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
import { SessionMessage } from "@opencode/core/session/message"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionRestart } from "@opencode/core/session/execution/restart"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { MemoryHeld } from "@opencode/core/memory/held"
import { MemoryOrders } from "@opencode/core/memory/orders"
import { MemoryQuestionCheck } from "@opencode/core/memory/question-check"
import { MemoryTask } from "@opencode/core/memory/task"
import { PacerModels } from "@opencode/core/pacer/models"
import { Snapshot } from "@opencode/core/snapshot"
import { Tool } from "@opencode/core/tool"
import { QuestionTool } from "@opencode/core/tool/plugin/question"
import { SessionOpenQuestions } from "@opencode/core/session/open-questions"
import { SessionNamedModel } from "@opencode/core/session/runner/named-model"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { Global } from "@opencode/util/global"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { record, succeeded, transcript } from "./fixture/continuity"
import { testEffect } from "./lib/effect"
import { waitUntil } from "./lib/eventually"
import { registerToolPlugin } from "./lib/tool"
import { languageModel } from "../../ai/test/lib/model"

// One process generation after another over the same database, with one fake model that counts every request.
// Stopping a generation closes its scope, which is what a SIGTERM does to the service.

const model = Model.Ref.make({ id: Model.ID.make("model"), providerID: Provider.ID.make("test") })
const RESTART_NOTICE = "The server restarted while you were working."

interface Held {
  readonly reached: Deferred.Deferred<void>
  readonly release: Deferred.Deferred<void>
}

/** What the test tools did, across generations. */
const world = {
  echoes: 0,
  deployTarget: "prod",
  deployStarts: 0,
  deploys: 0,
  phase1: 0,
  phase2: 0,
  /** The checkpoint tool has done its first phase. */
  checkpointed: Deferred.makeUnsafe<void>(),
  external: Deferred.makeUnsafe<string>(),
  /** The hold tool runs. */
  holding: Deferred.makeUnsafe<void>(),
  /** Holds the Sessions it names once their last answer is stored, before their turn is marked as ended. */
  beforeEnd: undefined as (Held & { readonly holds: (sessionID: Session.ID) => boolean }) | undefined,
}
const reset = () => {
  world.echoes = 0
  world.deployTarget = "prod"
  world.deployStarts = 0
  world.deploys = 0
  world.phase1 = 0
  world.phase2 = 0
  world.checkpointed = Deferred.makeUnsafe<void>()
  world.external = Deferred.makeUnsafe<string>()
  world.holding = Deferred.makeUnsafe<void>()
  world.beforeEnd = undefined
}

const Checkpoint = Schema.Struct({ token: Schema.String })

const plugins = makeLocationNode({
  name: "test/continuity-plugins",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      const tools = yield* Tool.Service
      const permission = yield* Permission.Service
      const continuity = yield* SessionContinuity.Service
      const agents = yield* Agent.Service
      yield* registerToolPlugin(SubagentTool.Plugin, {}, (name, callback) => hooks.register("tool", name, callback))
      yield* registerToolPlugin(QuestionTool.Plugin, {}, (name, callback) => hooks.register("tool", name, callback))
      yield* hooks.register("session", "experimental.idle", (event) =>
        Effect.suspend(() => {
          const held = world.beforeEnd
          if (!held?.holds(event.sessionID)) return Effect.void
          return Deferred.succeed(held.reached, undefined).pipe(Effect.andThen(Deferred.await(held.release)))
        }),
      )
      yield* agents.transform((editor) => {
        for (const id of ["build", "reviewer"]) {
          editor.update(Agent.ID.make(id), (agent) => {
            agent.mode = id === "build" ? "primary" : "subagent"
            agent.permissions.push(
              { action: "*", resource: "*", effect: "allow" },
              { action: "deploy", resource: "*", effect: "ask" },
            )
          })
        }
      })
      yield* tools
        .transform((editor) => {
          editor.add({
            name: "echo",
            description: "Echo",
            options: { codemode: false },
            input: Schema.Struct({}),
            output: Schema.Struct({}),
            execute: () =>
              Effect.sync(() => {
                world.echoes++
                return { output: {}, content: "echoed" }
              }),
          })
          editor.add({
            name: "deploy",
            description: "Deploy after approval",
            options: { codemode: false },
            input: Schema.Struct({}),
            output: Schema.Struct({}),
            execute: (_input, context) =>
              Effect.gen(function* () {
                world.deployStarts++
                yield* permission
                  .assert({
                    action: "deploy",
                    resources: [world.deployTarget],
                    sessionID: context.sessionID,
                    agent: context.agent,
                    source: { type: "tool", messageID: context.messageID, id: context.id },
                  })
                  .pipe(Effect.mapError((error) => new ToolFailure({ message: "Deploy denied", error })))
                world.deploys++
                return { output: {}, content: `deployed ${world.deployTarget}` }
              }),
          })
          // A tool that keeps its own progress: phase one runs once, a restart hands back its checkpoint.
          editor.add({
            name: "checkpoint",
            description: "Two phases around an external wait",
            options: { codemode: false },
            input: Schema.Struct({}),
            output: Schema.Struct({}),
            execute: (_input, context) =>
              Effect.gen(function* () {
                const resumed = yield* continuity.resumed(context.id)
                const token =
                  resumed === undefined
                    ? `token-${++world.phase1}`
                    : Schema.decodeUnknownSync(Checkpoint)(resumed).token
                yield* Deferred.succeed(world.checkpointed, undefined)
                const result = yield* continuity.wait(context.id, Deferred.await(world.external), { token })
                world.phase2++
                return { output: {}, content: `${token} ${result}` }
              }),
          })
          editor.add({
            name: "hold",
            description: "Busy until the test ends",
            options: { codemode: false },
            input: Schema.Struct({}),
            output: Schema.Struct({}),
            execute: () =>
              Deferred.succeed(world.holding, undefined).pipe(Effect.andThen(Effect.never), Effect.as({ output: {} })),
          })
        })
        .pipe(Effect.orDie)
    }),
  ),
  deps: [
    Agent.node,
    Config.node,
    Model.node,
    Permission.node,
    Form.node,
    Session.node,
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
    SessionOpenQuestions.node,
    MemoryQuestionCheck.node,
  ],
})

/** The one model every step calls, of `provider`. */
const fixedModel = (provider = "test") =>
  SessionRunnerModel.node.replace(
    Layer.succeed(SessionRunnerModel.Service, {
      select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
      resolve: () =>
        Effect.succeed(
          SessionRunnerModel.resolved(
            languageModel({
              id: "model",
              provider,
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

/** A step takes one snapshot as it starts and one between its calls' results and its end: that one waits. */
const heldAtStepEnd = (held: Held) =>
  Snapshot.node.replace(
    Layer.effect(
      Snapshot.Service,
      Effect.map(Snapshot.Service, (none) => {
        const taken = { count: 0 }
        return Snapshot.Service.of({
          ...none,
          capture: () =>
            Effect.suspend(() =>
              ++taken.count === 2
                ? Deferred.succeed(held.reached, undefined).pipe(
                    Effect.andThen(Deferred.await(held.release)),
                    Effect.andThen(none.capture()),
                  )
                : none.capture(),
            ),
        })
      }),
    ).pipe(Layer.provide(Snapshot.noopLayer)),
  )

/**
 * Starts a service generation over the shared database; `stop` is the SIGTERM. `wrap` stands between the services and
 * continuity, to hold one of its steps; `provider` is the provider of the model the steps call; `atStepEnd` holds its
 * first step once every call has its result, before the step's end is stored.
 */
const start = (
  options: {
    readonly paused?: boolean
    readonly wrap?: (continuity: SessionContinuity.Interface) => SessionContinuity.Interface
    readonly provider?: string
    readonly atStepEnd?: Held
  } = {},
) =>
  Effect.gen(function* () {
    const database = yield* Database.Service
    const llm = yield* TestLLM.Test
    const global = yield* Global.Service
    const scope = yield* Scope.make()
    yield* Effect.addFinalizer(() => Scope.close(scope, Exit.void))
    const wrap = options.wrap
    const continuityNode = SessionContinuity.configured({ paused: options.paused })
    const context = yield* Layer.buildWithScope(
      AppNodeBuilder.build(nodes, [
        Database.node.replace(Layer.succeed(Database.Service, database)),
        Global.node.replace(Layer.succeed(Global.Service, global)),
        LayerNodePlatform.aiClient.replace(ServiceClient.llm(Layer.succeed(AI.Service, TestAI.make(llm)))),
        SessionContinuity.node.replace(
          wrap
            ? continuityNode.mapLayer((layer) =>
                Layer.effect(SessionContinuity.Service, Effect.map(SessionContinuity.Service, wrap)).pipe(
                  Layer.provide(layer),
                ),
              )
            : continuityNode,
        ),
        PluginSupervisor.node.replace(plugins),
        offlineModels,
        fixedModel(options.provider),
        ...(options.atStepEnd ? [heldAtStepEnd(options.atStepEnd)] : []),
      ]),
      scope,
    )
    const bus = Context.get(context, Bus.Service)
    const events = yield* record(bus).pipe(Scope.provide(scope))
    const continuity = Context.get(context, SessionContinuity.Service)
    const restart = Context.get(context, SessionRestart.Service)
    // As the server does: the restart sweep runs once the gate is open.
    yield* continuity.awaitOpen.pipe(Effect.andThen(restart.resumeSuspendedSessions), Effect.forkIn(scope))
    const locations = Context.get(context, LocationServiceMap.Service)
    const inLocation = <A, E, R>(location: Location.Ref, effect: Effect.Effect<A, E, R>) =>
      effect.pipe(Effect.provide(locations.get(location)))
    return {
      context,
      events,
      continuity,
      sessions: Context.get(context, Session.Service),
      inLocation,
      permission: (location: Location.Ref) => inLocation(location, Permission.Service.use(Effect.succeed)),
      form: (location: Location.Ref) => inLocation(location, Form.Service.use(Effect.succeed)),
      // The server marks the stop before anything closes.
      stop: continuity.stop.pipe(Effect.andThen(Scope.close(scope, Exit.void))),
    }
  })

type Generation = Effect.Success<ReturnType<typeof start>>

const createSession = (generation: Generation) =>
  Effect.gen(function* () {
    const dir = yield* tmpdirScoped()
    return yield* generation.sessions.create({
      location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
      model,
      title: "continuity",
    })
  })

/** A reply that streams its first events, then waits for `release` before the rest. */
const held = (release: Deferred.Deferred<void>, events: ReadonlyArray<StreamEvent>) =>
  Stream.concat(
    Stream.fromIterable(events.slice(0, 1)),
    Stream.fromEffect(Deferred.await(release)).pipe(Stream.flatMap(() => Stream.fromIterable(events.slice(1)))),
  )

const isChild = (request: LLMRequest) => request.http?.headers?.["x-opencode-parent-session-id"] !== undefined

/** Answers the parent Session's requests and its subagent's from separate scripts; gives when each came, in clock time. */
const script = (llm: TestLLM.TestInterface, parent: TestLLM.Response[], child: TestLLM.Response[] = []) =>
  TestClock.testClockWith((clock) => {
    const times: number[] = []
    return llm
      .serve((request) => {
        times.push(clock.currentTimeMillisUnsafe())
        const next = (isChild(request) ? child : parent).shift()
        if (next === undefined) throw new Error(`unexpected ${isChild(request) ? "child" : "parent"} model request`)
        return next
      })
      .pipe(Effect.as(times))
  })

const counts = (llm: TestLLM.TestInterface) =>
  llm.requests().pipe(
    Effect.map((requests) => ({
      parent: requests.filter((request) => !isChild(request)).length,
      child: requests.filter(isChild).length,
    })),
  )

const asked = (generation: Generation, sessionID: Session.ID) =>
  generation.events.waitFor(Permission.Event.Asked, (event) => event.data.sessionID === sessionID)

const transportError = () =>
  new AIError({
    reason: new AIError.Network({ message: "Provider unavailable", transport: "http", operation: "request" }),
  })

const pausedAndStopped = (generation: Generation) =>
  Effect.gen(function* () {
    const result = yield* generation.continuity.pause()
    expect(result.paused).toBe(true)
    yield* generation.stop
    return result
  })

/** Holds a generation's first lookup of a stored request until `release`, once it has signalled `lookup`. */
const holdLookup =
  (lookup: Deferred.Deferred<void>, release: Deferred.Deferred<void>) =>
  (continuity: SessionContinuity.Interface): SessionContinuity.Interface => ({
    ...continuity,
    requests: {
      ...continuity.requests,
      find: (kind, source) =>
        Deferred.succeed(lookup, undefined).pipe(
          Effect.andThen(Deferred.await(release)),
          Effect.andThen(continuity.requests.find(kind, source)),
        ),
    },
  })

const question = {
  questions: [{ question: "Continue?", header: "Continue", options: [{ label: "Yes", description: "Go on" }] }],
}

/** A service that dies between the results of a step's calls and the step's end: it is never stopped, only left. */
const diesAtStepEnd = Effect.gen(function* () {
  const held = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>() }
  const generation = yield* start({ atStepEnd: held })
  // Let go once the test is over, before its scope closes.
  yield* Effect.addFinalizer(() => Deferred.succeed(held.release, undefined))
  return { ...generation, atStepEnd: Deferred.await(held.reached) }
})

/** Holds the turns of the Sessions `holds` names between their last answer and their end; gives when one is there. */
const holdBeforeEnd = (holds: (sessionID: Session.ID) => boolean) =>
  Effect.gen(function* () {
    const held = { reached: yield* Deferred.make<void>(), release: yield* Deferred.make<void>(), holds }
    world.beforeEnd = held
    yield* Effect.addFinalizer(() => Deferred.succeed(held.release, undefined))
    // The next generation's turns end freely.
    return Deferred.await(held.reached).pipe(Effect.andThen(Effect.sync(() => (world.beforeEnd = undefined))))
  })

const time = { created: DateTime.makeUnsafe(0), completed: DateTime.makeUnsafe(1) }
const answer = (finish: SessionMessage.Assistant["finish"], ...content: SessionMessage.AssistantContent[]) =>
  SessionMessage.Assistant.make({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.ID.make("build"),
    model,
    content,
    finish,
    time,
  })
const asks = (text: string) =>
  SessionMessage.User.make({ id: SessionMessage.ID.create(), type: "user", text, time: { created: time.created } })
const said = (text: string) => SessionMessage.AssistantText.make({ type: "text", text })

/** Leaves a Session as a service that died in its turn does: these messages stored, the turn begun and not ended. */
const leaveInTurn = (sessionID: Session.ID, messages: ReadonlyArray<SessionMessage.Info> = []) =>
  Effect.gen(function* () {
    const { db } = yield* Database.Service
    for (const message of messages) {
      const seq = (yield* Bus.latestSequence(db, sessionID)) + 1
      yield* Bus.reserveSequence(db, sessionID, seq)
      const { id, type, ...data } = Schema.encodeSync(SessionMessage.Info)(message)
      yield* db
        .insert(SessionMessageTable)
        .values({ id: message.id, session_id: sessionID, type, seq, time_created: 0, data })
        .run()
    }
    yield* db.update(SessionTable).set({ time_suspended: 1 }).where(eq(SessionTable.id, sessionID)).run()
  }).pipe(Effect.orDie)

/** Has the restart sweep run once more, to the end: whatever a start wakes is awake by then. */
const swept = (generation: Generation) =>
  Context.get(generation.context, SessionRestart.Service).resumeSuspendedSessions

const lastRequest = (llm: TestLLM.TestInterface) =>
  llm.requests().pipe(Effect.map((requests) => JSON.stringify(requests.at(-1)?.messages)))

describe("SessionContinuity", () => {
  it.effect("a reply mid-stream finishes before the pause, and the stop then cuts nothing off", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      const release = yield* Deferred.make<void>()
      yield* script(llm, [held(release, TestLLM.toolCall("call_echo", "echo", {})), TestLLM.text("all done", "t1")])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "work" })
      yield* llm.wait(1)

      const pause = yield* first.continuity.pause().pipe(Effect.forkChild({ startImmediately: true }))
      const pausing = yield* first.continuity.status
      expect(pausing.state).toBe("pausing")
      expect(pausing.waiting.map((work) => work.sessionID)).toContain(session.id)

      yield* Deferred.succeed(release, undefined)
      const result = yield* Fiber.join(pause)
      // The reply finished; its tool call did not start and waits for the next process.
      expect(result).toEqual({ paused: true, rested: [session.id] })
      expect(world.echoes).toBe(0)
      yield* first.stop

      const second = yield* start({ paused: true })
      expect(second.continuity.refusesWrites()).toBe(true)
      expect((yield* second.continuity.status).startedPaused).toBe(true)
      yield* second.continuity.resume
      expect(second.continuity.refusesWrites()).toBe(false)
      yield* succeeded(second.events, session.id)

      expect(world.echoes).toBe(1)
      // The same requests as without the stop.
      expect(yield* counts(llm)).toEqual({ parent: 2, child: 0 })
      const text = yield* transcript(second.sessions, session.id)
      expect(text).not.toContain(RESTART_NOTICE)
      expect(text).toContain("all done")
    }),
  )

  for (const moment of ["rested", "settleRested"] as const)
    it.effect(
      `two stops in quick succession cut nothing off: the second pause ends while the sweep is at ${moment}`,
      () =>
        Effect.gen(function* () {
          reset()
          const llm = yield* TestLLM.Test
          yield* script(llm, [TestLLM.toolCall("call_deploy", "deploy", {}), TestLLM.text("deployed", "t1")])

          const first = yield* start()
          const session = yield* createSession(first)
          yield* first.sessions.prompt({ sessionID: session.id, text: "deploy" })
          const before = yield* asked(first, session.id)
          yield* pausedAndStopped(first)

          const reached = yield* Deferred.make<void>()
          const release = yield* Deferred.make<void>()
          const settled = yield* Deferred.make<void>()
          const hold = Deferred.succeed(reached, undefined).pipe(Effect.andThen(Deferred.await(release)))
          const second = yield* start({
            paused: true,
            wrap: (continuity) => ({
              ...continuity,
              rested: moment === "rested" ? Effect.andThen(hold, continuity.rested) : continuity.rested,
              settleRested: (moment === "settleRested" ? hold : Effect.void).pipe(
                Effect.andThen(continuity.settleRested),
                Effect.ensuring(Deferred.succeed(settled, undefined)),
              ),
            }),
          })
          yield* second.continuity.resume
          yield* Deferred.await(reached)
          expect((yield* second.continuity.pause()).paused).toBe(true)
          yield* Deferred.succeed(release, undefined)
          yield* Deferred.await(settled)
          yield* second.stop

          const third = yield* start({ paused: true })
          yield* third.continuity.resume
          const again = yield* asked(third, session.id)
          expect(again.data.id).toBe(before.data.id)
          const permission = yield* third.permission(session.location)
          yield* permission.reply({ requestID: before.data.id, reply: "once" })
          yield* succeeded(third.events, session.id)
          expect(world.deploys).toBe(1)
          expect(yield* transcript(third.sessions, session.id)).not.toContain(RESTART_NOTICE)

          // A stop without a pause after it is told: the mark of the pauses before is gone.
          yield* swept(third)
          expect(yield* third.continuity.rested).toBe(false)
        }),
    )

  it.effect("a retry wait keeps its remaining time and attempt count across a stop", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      const requested = yield* script(llm, [
        TestLLM.failAfter(transportError()),
        TestLLM.failAfter(transportError()),
        TestLLM.text("recovered", "t1"),
      ])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "work" })
      const scheduled = yield* first.events.waitFor(SessionEvent.RetryScheduled)
      expect(scheduled.data.attempt).toBe(2)
      // A retry wait rests: the pause completes without waiting for it.
      yield* pausedAndStopped(first)

      // Down for a while: the next process waits only what is left of the deadline.
      yield* TestClock.adjust("500 millis")
      const second = yield* start()
      const shown = yield* second.events.waitFor(SessionEvent.RetryScheduled)
      expect(shown.data).toMatchObject({ attempt: 2, at: scheduled.data.at })
      yield* TestClock.setTime(scheduled.data.at)
      yield* llm.wait(2)
      // At the stored deadline, not a whole delay after the restart.
      expect(requested[1]).toBe(scheduled.data.at)

      // The count goes on from the stored attempt.
      const next = yield* second.events.waitFor(SessionEvent.RetryScheduled, (event) => event.data.attempt !== 2)
      expect(next.data.attempt).toBe(3)
      yield* TestClock.setTime(next.data.at)
      yield* succeeded(second.events, session.id)
      expect(yield* counts(llm)).toEqual({ parent: 3, child: 0 })
      expect(yield* transcript(second.sessions, session.id)).not.toContain(RESTART_NOTICE)
    }),
  )

  it.effect("a retry rest an earlier release stored, without an outage's start, decodes; one with it keeps it", () =>
    Effect.gen(function* () {
      reset()
      const db = (yield* Database.Service).db
      const generation = yield* start()
      const session = yield* createSession(generation)
      const rest = {
        kind: "retry",
        step: 1,
        assistantMessageID: SessionMessage.ID.create(),
        mode: "retry",
        attempt: 3,
        timeouts: 0,
        at: 5_000,
        error: { type: "provider.transport", message: "Provider unavailable" },
      } as const
      yield* db
        .insert(SessionRestTable)
        .values({ session_id: session.id, call_id: "", data: rest })
        .run()
        .pipe(Effect.orDie)
      expect((yield* generation.continuity.restored(session.id)).rest).toEqual(rest)
      yield* generation.continuity.save(session.id, { ...rest, outageSince: 1_000 })
      expect((yield* generation.continuity.restored(session.id)).rest).toEqual({ ...rest, outageSince: 1_000 })
    }),
  )

  it.effect("a step in a CPP outage keeps its 30 minutes across a stop, counted from its first failure", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      const requested = yield* TestClock.testClockWith((clock) => {
        const times: number[] = []
        return llm
          .serve(() => {
            times.push(clock.currentTimeMillisUnsafe())
            return TestLLM.failAfter(transportError())
          })
          .pipe(Effect.as(times))
      })

      const first = yield* start({ provider: "cliproxypacer" })
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "work" })
      yield* first.events.waitFor(SessionEvent.RetryScheduled)
      // The step's rest says when the run of outages began: at its first failure.
      expect((yield* first.continuity.restored(session.id)).rest).toMatchObject({
        kind: "retry",
        attempt: 2,
        outageSince: requested[0],
      })
      yield* pausedAndStopped(first)

      // Down for 20 minutes; the next process tries again at each deadline until the step stops retrying.
      yield* TestClock.adjust("20 minutes")
      const second = yield* start({ provider: "cliproxypacer" })
      for (let attempt = 2; ; ) {
        const next = yield* Effect.raceFirst(
          second.events.waitFor(SessionEvent.RetryScheduled, (event) => event.data.attempt > attempt),
          second.events.waitFor(SessionEvent.Execution.Failed, (event) => event.data.sessionID === session.id),
        )
        if (next.type === SessionEvent.Execution.Failed.type) break
        attempt = next.data.attempt
        yield* TestClock.setTime(next.data.at)
      }
      // The last try came at 30 minutes from the first failure or within a gap after; the one before, before them.
      const since = (index: number) => (requested.at(index) ?? Number.NaN) - requested[0]
      expect(since(-2)).toBeLessThan(30 * 60_000)
      expect(since(-1)).toBeGreaterThanOrEqual(30 * 60_000)
      expect(since(-1) - since(-2)).toBeLessThanOrEqual(12_000)
    }),
  )

  it.effect("a permission request is shown again with the same id and the tool runs again", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_deploy", "deploy", {}), TestLLM.text("deployed", "t1")])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "deploy" })
      const before = yield* asked(first, session.id)
      yield* pausedAndStopped(first)
      // It hasn't ended: the next process asks it again.
      expect(first.events.of(Permission.Event.Cancelled)).toEqual([])

      const second = yield* start({ paused: true })
      yield* second.continuity.resume
      const again = yield* asked(second, session.id)
      expect(again.data.id).toBe(before.data.id)
      expect(world.deployStarts).toBe(2)
      const permission = yield* second.permission(session.location)
      expect((yield* permission.list()).map((request) => request.id)).toEqual([before.data.id])
      yield* permission.reply({ requestID: before.data.id, reply: "once" })
      // A client resending its answer gets the same success.
      yield* permission.reply({ requestID: before.data.id, reply: "once" })
      yield* succeeded(second.events, session.id)

      expect(world.deploys).toBe(1)
      expect(yield* counts(llm)).toEqual({ parent: 2, child: 0 })
      expect(yield* transcript(second.sessions, session.id)).not.toContain(RESTART_NOTICE)
    }),
  )

  // The turns that go on ask again what still waits; what no call asks again would stay on the phone.
  it.effect("the phone's requests of the last service go once its chats go on, not while a start is paused", () =>
    Effect.gen(function* () {
      reset()
      const first = yield* start()
      yield* first.stop
      yield* Context.get(first.context, KV.Service).set("push:sent:per_left", { sessionID: "ses_1", devices: [] })

      const second = yield* start({ paused: true })
      const sent = Context.get(second.context, KV.Service).get("push:sent:per_left")
      expect((yield* second.continuity.status).startedPaused).toBe(true)
      expect(yield* sent).toBeDefined()
      yield* second.continuity.resume
      yield* waitUntil(sent.pipe(Effect.map((value) => value === undefined)))
    }),
  )

  it.effect("an answer given while paused reaches the rerun of the tool after the stop", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_deploy", "deploy", {}), TestLLM.text("deployed", "t1")])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "deploy" })
      const before = yield* asked(first, session.id)
      expect((yield* first.continuity.pause()).paused).toBe(true)
      const permission = yield* first.permission(session.location)
      yield* permission.reply({ requestID: before.data.id, reply: "once" })
      // The tool holds the answer until the gate opens.
      expect(world.deploys).toBe(0)
      yield* first.stop

      const second = yield* start()
      yield* succeeded(second.events, session.id)
      expect(second.events.of(Permission.Event.Asked)).toEqual([])
      expect(world.deploys).toBe(1)
      expect(yield* counts(llm)).toEqual({ parent: 2, child: 0 })
    }),
  )

  // As an answer resent through a release switch can arrive: just as the rerun takes the stored request.
  it.effect("an answer that arrives while the rerun takes its stored request reaches the tool", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_deploy", "deploy", {}), TestLLM.text("deployed", "t1")])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "deploy" })
      const before = yield* asked(first, session.id)
      yield* pausedAndStopped(first)

      const lookup = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      const second = yield* start({ wrap: holdLookup(lookup, release) })
      const permission = yield* second.permission(session.location)
      yield* Deferred.await(lookup)
      const reply = yield* permission
        .reply({ requestID: before.data.id, reply: "once" })
        .pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(reply)
      // The answer went to the request the rerun asked again, not only to the stored one.
      expect(yield* permission.list()).toEqual([])
      yield* succeeded(second.events, session.id)
      expect(world.deploys).toBe(1)
      expect(yield* counts(llm)).toEqual({ parent: 2, child: 0 })
    }),
  )

  it.effect("a rerun that asks something else gets a new request", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_deploy", "deploy", {}), TestLLM.text("deployed", "t1")])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "deploy" })
      const before = yield* asked(first, session.id)
      yield* pausedAndStopped(first)

      world.deployTarget = "staging"
      const second = yield* start()
      const again = yield* asked(second, session.id)
      expect(again.data.id).not.toBe(before.data.id)
      expect(again.data.resources).toEqual(["staging"])
      const permission = yield* second.permission(session.location)
      const stale = yield* permission.reply({ requestID: before.data.id, reply: "once" }).pipe(Effect.flip)
      expect(stale._tag).toBe("Permission.NotFoundError")
      yield* permission.reply({ requestID: again.data.id, reply: "once" })
      yield* succeeded(second.events, session.id)
      expect(world.deploys).toBe(1)
      expect(yield* counts(llm)).toEqual({ parent: 2, child: 0 })
    }),
  )

  it.effect("a question is shown again with the same id and its answer reaches the tool", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_question", "question", question), TestLLM.text("thanks", "t1")])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "ask me" })
      const before = yield* first.events.waitFor(Form.Event.Created)
      yield* pausedAndStopped(first)

      const second = yield* start({ paused: true })
      yield* second.continuity.resume
      const again = yield* second.events.waitFor(Form.Event.Created)
      expect(again.data.form.id).toBe(before.data.form.id)
      const form = yield* second.form(session.location)
      yield* form.reply({ id: before.data.form.id, answer: { q0: "Yes" } })
      yield* form.reply({ id: before.data.form.id, answer: { q0: "Yes" } })
      yield* succeeded(second.events, session.id)

      expect(yield* counts(llm)).toEqual({ parent: 2, child: 0 })
      const text = yield* transcript(second.sessions, session.id)
      expect(text).toContain(`\\"Continue?\\"=\\"Yes\\"`)
      expect(text).not.toContain(RESTART_NOTICE)
    }),
  )

  it.effect("a question dismissed while paused stays dismissed for the rerun after the stop", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_question", "question", question)])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "ask me" })
      const before = yield* first.events.waitFor(Form.Event.Created)
      expect((yield* first.continuity.pause()).paused).toBe(true)
      const form = yield* first.form(session.location)
      yield* form.cancel(before.data.form.id)
      yield* first.stop

      const second = yield* start()
      yield* Effect.raceFirst(
        second.events.waitFor(Form.Event.Created),
        second.events.waitFor(SessionEvent.Execution.Interrupted, (event) => event.data.sessionID === session.id),
      )
      // The rerun found it dismissed: nothing was asked, and the turn ends as a dismissal does.
      expect(second.events.of(Form.Event.Created)).toEqual([])
      expect(yield* transcript(second.sessions, session.id)).toContain("The user dismissed this question")
      expect(yield* counts(llm)).toEqual({ parent: 1, child: 0 })
    }),
  )

  // As an answer resent through a release switch arrives: the new release runs, its tool has not asked again yet.
  it.effect("an answer to a question that arrives before its tool asks again reaches the rerun", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_question", "question", question), TestLLM.text("thanks", "t1")])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "ask me" })
      const before = yield* first.events.waitFor(Form.Event.Created)
      yield* pausedAndStopped(first)

      const second = yield* start({ paused: true })
      const form = yield* second.form(session.location)
      expect(yield* form.list()).toEqual([])
      const elsewhere = yield* form
        .reply({ id: before.data.form.id, answer: { q0: "Yes" }, sessionID: "ses_someone_else" })
        .pipe(Effect.flip)
      expect(elsewhere._tag).toBe("Form.NotFoundError")
      yield* form.reply({ id: before.data.form.id, answer: { q0: "Yes" }, sessionID: session.id })
      // The same answer again, as a client resends it, gets the same success.
      yield* form.reply({ id: before.data.form.id, answer: { q0: "Yes" }, sessionID: session.id })
      yield* second.continuity.resume
      yield* succeeded(second.events, session.id)

      // The rerun found its answer and asked nothing.
      expect(second.events.of(Form.Event.Created)).toEqual([])
      expect(yield* counts(llm)).toEqual({ parent: 2, child: 0 })
      expect(yield* transcript(second.sessions, session.id)).toContain(`\\"Continue?\\"=\\"Yes\\"`)
    }),
  )

  // As a dismissal resent through a release switch arrives: the new release runs, its tool has not asked again yet.
  it.effect("a question dismissed before its tool asks again is not asked again", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_question", "question", question)])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "ask me" })
      const before = yield* first.events.waitFor(Form.Event.Created)
      yield* pausedAndStopped(first)

      const second = yield* start({ paused: true })
      const form = yield* second.form(session.location)
      const id = before.data.form.id
      expect((yield* form.cancel(id, { sessionID: "ses_someone_else" }).pipe(Effect.flip))._tag).toBe(
        "Form.NotFoundError",
      )
      yield* form.cancel(id, { sessionID: session.id })
      // The same dismissal again, as a client resends it, gets the same success; an answer after it is too late.
      yield* form.cancel(id, { sessionID: session.id })
      expect((yield* form.reply({ id, answer: { q0: "Yes" }, sessionID: session.id }).pipe(Effect.flip))._tag).toBe(
        "Form.AlreadySettledError",
      )
      expect(second.events.of(Form.Event.Cancelled).map((event) => event.data)).toEqual([{ id, sessionID: session.id }])
      yield* second.continuity.resume
      yield* second.events.waitFor(SessionEvent.Execution.Interrupted, (event) => event.data.sessionID === session.id)

      // The rerun found it dismissed: nothing was asked, and the turn ends as a dismissal does.
      expect(second.events.of(Form.Event.Created)).toEqual([])
      expect(yield* form.list()).toEqual([])
      expect(yield* counts(llm)).toEqual({ parent: 1, child: 0 })
      expect(yield* transcript(second.sessions, session.id)).toContain("The user dismissed this question")
      // Cancelled once the rerun took it: the same dismissal still succeeds.
      yield* form.cancel(id, { sessionID: session.id })
    }),
  )

  it.effect("a question dismissed after its tool asked again is dismissed once", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_question", "question", question)])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "ask me" })
      const before = yield* first.events.waitFor(Form.Event.Created)
      yield* pausedAndStopped(first)

      const second = yield* start({ paused: true })
      yield* second.continuity.resume
      yield* second.events.waitFor(Form.Event.Created)
      const form = yield* second.form(session.location)
      yield* form.cancel(before.data.form.id, { sessionID: session.id })
      yield* form.cancel(before.data.form.id, { sessionID: session.id })
      yield* second.events.waitFor(SessionEvent.Execution.Interrupted, (event) => event.data.sessionID === session.id)
      expect(second.events.of(Form.Event.Cancelled)).toHaveLength(1)
      expect(yield* counts(llm)).toEqual({ parent: 1, child: 0 })
    }),
  )

  it.effect("a foreground subagent call waits for the same child again after the stop", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      const db = (yield* Database.Service).db
      yield* script(
        llm,
        [
          TestLLM.toolCall("call_sub", "subagent", { agent: "reviewer", description: "review", prompt: "check it" }),
          TestLLM.text("parent done", "p2"),
        ],
        [TestLLM.toolCall("call_child_deploy", "deploy", {}), TestLLM.text("[parent: done] child done", "c2")],
      )

      const first = yield* start()
      const parent = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: parent.id, text: "delegate" })
      const before = yield* first.events.waitFor(Permission.Event.Asked)
      const child = before.data.sessionID
      const result = yield* pausedAndStopped(first)
      expect(new Set(result.paused ? result.rested : [])).toEqual(new Set([parent.id, child]))

      const second = yield* start({ paused: true })
      yield* second.continuity.resume
      const again = yield* asked(second, child)
      expect(again.data.id).toBe(before.data.id)
      const permission = yield* second.permission(parent.location)
      yield* permission.reply({ requestID: before.data.id, reply: "once" })
      yield* succeeded(second.events, parent.id)

      const children = yield* db.select().from(SessionTable).where(eq(SessionTable.parent_id, parent.id)).all()
      expect(children.map((row) => row.id)).toEqual([child])
      expect(yield* counts(llm)).toEqual({ parent: 2, child: 2 })
      const text = yield* transcript(second.sessions, parent.id)
      expect(text).toContain("child done")
      expect(text).toContain("parent done")
      expect(text).not.toContain(RESTART_NOTICE)
      expect(yield* transcript(second.sessions, child)).not.toContain(RESTART_NOTICE)
    }),
  )

  it.effect("a foreground child that answered during the pause is not asked again after the stop", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      const release = yield* Deferred.make<void>()
      yield* script(
        llm,
        [
          TestLLM.toolCall("call_sub", "subagent", { agent: "reviewer", description: "review", prompt: "check it" }),
          TestLLM.text("parent done", "p2"),
        ],
        [held(release, TestLLM.text("child done", "c1"))],
      )

      const first = yield* start()
      const parent = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: parent.id, text: "delegate" })
      yield* llm.wait(2)
      // The pause waits for the child's reply, which the parent's call has not taken yet when the service stops.
      const pause = yield* first.continuity.pause().pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.succeed(release, undefined)
      expect((yield* Fiber.join(pause)).paused).toBe(true)
      yield* first.stop

      const second = yield* start({ paused: true })
      yield* second.continuity.resume
      yield* succeeded(second.events, parent.id)
      expect(yield* counts(llm)).toEqual({ parent: 2, child: 1 })
      expect(yield* transcript(second.sessions, parent.id)).toContain("parent done")
    }),
  )

  it.effect("a background subagent continues after the stop and is never reported cancelled", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(
        llm,
        [
          TestLLM.toolCall("call_sub", "subagent", {
            agent: "reviewer",
            description: "review",
            prompt: "check it",
            background: true,
          }),
          TestLLM.text("started it", "p2"),
          TestLLM.text("noted", "p3"),
        ],
        [TestLLM.toolCall("call_child_deploy", "deploy", {}), TestLLM.text("[parent: done] child done", "c2")],
      )

      const first = yield* start()
      const parent = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: parent.id, text: "delegate" })
      const before = yield* first.events.waitFor(Permission.Event.Asked)
      const child = before.data.sessionID
      yield* succeeded(first.events, parent.id)
      yield* pausedAndStopped(first)
      expect(yield* transcript(first.sessions, parent.id)).not.toContain("cancelled")

      const second = yield* start({ paused: true })
      yield* second.continuity.resume
      const again = yield* asked(second, child)
      expect(again.data.id).toBe(before.data.id)
      const permission = yield* second.permission(parent.location)
      yield* permission.reply({ requestID: before.data.id, reply: "once" })
      yield* second.events.waitFor(SessionEvent.Execution.Succeeded, (event) => event.data.sessionID === child)
      yield* succeeded(second.events, parent.id)

      expect(yield* counts(llm)).toEqual({ parent: 3, child: 2 })
      const text = yield* transcript(second.sessions, parent.id)
      expect(text).toContain(`state=\\"completed\\"`)
      expect(text).toContain("child done")
      expect(text).not.toContain("cancelled")
    }),
  )

  it.effect("prompts queued during the pause run in order after the stop", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      const release = yield* Deferred.make<void>()
      yield* script(llm, [
        held(release, TestLLM.text("answer A", "a")),
        TestLLM.text("answer B", "b"),
        TestLLM.text("answer C", "c"),
      ])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "prompt A" })
      yield* llm.wait(1)
      const pause = yield* first.continuity.pause().pipe(Effect.forkChild({ startImmediately: true }))
      yield* first.sessions.prompt({ sessionID: session.id, text: "prompt B", delivery: "queue" })
      yield* first.sessions.prompt({ sessionID: session.id, text: "prompt C", delivery: "queue" })
      yield* Deferred.succeed(release, undefined)
      expect((yield* Fiber.join(pause)).paused).toBe(true)
      expect((yield* counts(llm)).parent).toBe(1)
      yield* first.stop

      const second = yield* start()
      yield* succeeded(second.events, session.id)
      const requests = (yield* llm.requests()).map((request) => JSON.stringify(request.messages))
      expect(requests).toHaveLength(3)
      expect(requests[1]).toContain("prompt B")
      expect(requests[1]).not.toContain("prompt C")
      expect(requests[2]).toContain("prompt C")
      expect(yield* transcript(second.sessions, session.id)).not.toContain(RESTART_NOTICE)
    }),
  )

  it.effect("a prompt resent with the same id after the stop is ignored", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.text("hello back", "t1")])
      const id = SessionMessage.ID.create()

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, id, text: "hello" })
      yield* succeeded(first.events, session.id)
      yield* pausedAndStopped(first)

      const second = yield* start()
      yield* second.sessions.prompt({ sessionID: session.id, id, text: "hello" })
      yield* second.sessions.wait(session.id)
      expect(yield* counts(llm)).toEqual({ parent: 1, child: 0 })
      const users = (yield* second.sessions.messages({ sessionID: session.id })).filter(
        (message) => message.type === "user",
      )
      expect(users).toHaveLength(1)
    }),
  )

  it.effect("a tool keeps its own checkpoint across the stop", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_checkpoint", "checkpoint", {}), TestLLM.text("done", "t1")])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "work" })
      yield* Deferred.await(world.checkpointed)
      yield* pausedAndStopped(first)

      const second = yield* start()
      yield* Deferred.succeed(world.external, "resumed")
      yield* succeeded(second.events, session.id)
      // Phase one ran once; the rerun took its token from the checkpoint.
      expect(world.phase1).toBe(1)
      expect(world.phase2).toBe(1)
      expect(yield* transcript(second.sessions, session.id)).toContain("token-1 resumed")
      expect(yield* counts(llm)).toEqual({ parent: 2, child: 0 })
    }),
  )

  it.effect("a pause gives up after its limit and reopens the gate", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_hold", "hold", {})])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "work" })
      yield* Deferred.await(world.holding)

      const pause = yield* first.continuity.pause({ timeout: 1_000 }).pipe(Effect.forkChild({ startImmediately: true }))
      expect((yield* first.continuity.status).waiting).toEqual([{ sessionID: session.id, kind: "tool", name: "hold" }])
      yield* TestClock.adjust("1 second")
      expect(yield* Fiber.join(pause)).toEqual({
        paused: false,
        waiting: [{ sessionID: session.id, kind: "tool", name: "hold" }],
      })
      expect((yield* first.continuity.status).state).toBe("running")
      expect(first.events.of(Continuity.Event.Expired)).toHaveLength(1)
      // Open again: work that waits for the gate passes.
      yield* first.continuity.awaitOpen
    }),
  )

  // A release switch asks again when the answer to its pause stays out.
  it.effect("asked to pause twice, it pauses once and gives both the same answer", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const services = yield* Layer.build(
        LayerNode.compile(LayerNode.group([Bus.node, KV.node]), {
          replacements: [Database.node.replace(Layer.succeed(Database.Service, database))],
        }),
      )
      const bus = Context.get(services, Bus.Service)
      const published: string[] = []
      const recording: Bus.Interface = {
        ...bus,
        publish: (definition, data, options) =>
          Effect.sync(() => published.push(definition.type)).pipe(
            Effect.andThen(bus.publish(definition, data, options)),
          ),
      }
      const continuity = Context.get(
        yield* Layer.build(
          SessionContinuity.layer().pipe(
            Layer.provide(Layer.succeed(Bus.Service, recording)),
            Layer.provide(Layer.succeedContext(services)),
          ),
        ),
        SessionContinuity.Service,
      )
      const sessionID = Session.ID.create()
      const activity = continuity.activity(sessionID)
      activity.attempt()
      activity.register({ id: "call_hold", name: "hold", messageID: SessionMessage.ID.create(), survives: true })

      const earlier = yield* continuity.pause({ timeout: 5_000 }).pipe(Effect.forkChild({ startImmediately: true }))
      const later = yield* continuity.pause({ timeout: 1_000 }).pipe(Effect.forkChild({ startImmediately: true }))
      // The later one waits for the pause there is, whose limit counts.
      yield* TestClock.adjust("2 seconds")
      expect((yield* continuity.status).state).toBe("pausing")
      yield* continuity.end(sessionID)
      const answer = { paused: true as const, rested: [] }
      expect(yield* Fiber.join(earlier)).toEqual(answer)
      expect(yield* Fiber.join(later)).toEqual(answer)
      expect(yield* continuity.pause({ timeout: 1_000 })).toEqual(answer)
      expect(published.filter((type) => type === Continuity.Event.Paused.type)).toHaveLength(1)
    }),
  )

  // When a resume and a new pause both land before the earlier pause's loop runs again.
  it.effect("a pause asked again right after a resume keeps its own limit", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const services = yield* Layer.build(
        LayerNode.compile(LayerNode.group([Bus.node, KV.node]), {
          replacements: [Database.node.replace(Layer.succeed(Database.Service, database))],
        }),
      )
      const bus = Context.get(services, Bus.Service)
      const publishing = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      let held = false
      // The earlier pause's loop stays in its first notice until the resume and the later pause are in.
      const holding: Bus.Interface = {
        ...bus,
        publish: (definition, data, options) =>
          (definition.type !== Continuity.Event.Pausing.type || held
            ? Effect.void
            : Effect.sync(() => {
                held = true
              }).pipe(Effect.andThen(Deferred.succeed(publishing, undefined)), Effect.andThen(Deferred.await(release)))
          ).pipe(Effect.andThen(bus.publish(definition, data, options))),
      }
      const continuity = Context.get(
        yield* Layer.build(
          SessionContinuity.layer().pipe(
            Layer.provide(Layer.succeed(Bus.Service, holding)),
            Layer.provide(Layer.succeedContext(services)),
          ),
        ),
        SessionContinuity.Service,
      )
      const sessionID = Session.ID.create()
      const activity = continuity.activity(sessionID)
      activity.attempt()
      activity.register({ id: "call_hold", name: "hold", messageID: SessionMessage.ID.create(), survives: true })

      const earlier = yield* continuity.pause({ timeout: 1_000 }).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.await(publishing)
      yield* continuity.resume
      const later = yield* continuity.pause({ timeout: 5_000 }).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.succeed(release, undefined)
      // The earlier pause ended with the resume; its limit does not end the later one.
      yield* TestClock.adjust("1 second")
      expect((yield* continuity.status).state).toBe("pausing")
      expect(yield* Fiber.join(earlier)).toMatchObject({ paused: false })
      yield* TestClock.adjust("4 seconds")
      expect(yield* Fiber.join(later)).toEqual({ paused: false, waiting: [{ sessionID, kind: "tool", name: "hold" }] })
    }),
  )

  // openforge: an open screen says which release it will reconnect to once the switch has stopped the service.
  it.effect("a pause names the release it is for until the service runs again", () =>
    Effect.gen(function* () {
      const database = yield* Database.Service
      const services = yield* Layer.build(
        LayerNode.compile(LayerNode.group([Bus.node, KV.node]), {
          replacements: [Database.node.replace(Layer.succeed(Database.Service, database))],
        }),
      )
      const bus = Context.get(services, Bus.Service)
      const published: Array<{ readonly type: string; readonly data: unknown }> = []
      const recording: Bus.Interface = {
        ...bus,
        publish: (definition, data, options) =>
          Effect.sync(() => published.push({ type: definition.type, data })).pipe(
            Effect.andThen(bus.publish(definition, data, options)),
          ),
      }
      const continuity = Context.get(
        yield* Layer.build(
          SessionContinuity.layer().pipe(
            Layer.provide(Layer.succeed(Bus.Service, recording)),
            Layer.provide(Layer.succeedContext(services)),
          ),
        ),
        SessionContinuity.Service,
      )
      const data = (type: string) => published.filter((event) => event.type === type).map((event) => event.data)
      const sessionID = Session.ID.create()
      const activity = continuity.activity(sessionID)
      activity.attempt()
      activity.register({ id: "call_hold", name: "hold", messageID: SessionMessage.ID.create(), survives: true })

      const expiring = yield* continuity
        .pause({ timeout: 1_000, version: "0.1.1" })
        .pipe(Effect.forkChild({ startImmediately: true }))
      expect(yield* continuity.status).toMatchObject({ state: "pausing", version: "0.1.1" })
      expect(data(Continuity.Event.Pausing.type)).toEqual([
        expect.objectContaining({ waiting: [{ sessionID, kind: "tool", name: "hold" }], version: "0.1.1" }),
      ])
      yield* TestClock.adjust("1 second")
      expect(yield* Fiber.join(expiring)).toMatchObject({ paused: false })
      expect(yield* continuity.status).not.toHaveProperty("version")

      // Nothing runs now: the next pause rests at once, and names its release until the resume.
      yield* continuity.end(sessionID)
      expect(yield* continuity.pause({ version: "0.1.2" })).toMatchObject({ paused: true })
      expect(yield* continuity.status).toMatchObject({ state: "paused", version: "0.1.2" })
      expect(data(Continuity.Event.Paused.type)).toEqual([expect.objectContaining({ version: "0.1.2" })])
      yield* continuity.resume
      expect(yield* continuity.status).not.toHaveProperty("version")
      // A switch from a release that does not name its target: the status names none.
      expect(yield* continuity.pause()).toMatchObject({ paused: true })
      expect(yield* continuity.status).not.toHaveProperty("version")
    }),
  )

  // Such as a title, a plugin's own call, or a compaction that runs on its own.
  it.effect("a model call outside a turn holds a pause until it ends, and waits while paused", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      const release = yield* Deferred.make<void>()
      yield* script(llm, [held(release, TestLLM.text("first", "t1")), TestLLM.text("second", "t2")])
      const request = ai.request({
        model: languageModel({
          id: "model",
          provider: "test",
          api: ChatCompletions.with({ baseURL: "https://api.openai.com/v1", metadataKey: "openai" }),
        }),
        prompt: "name this chat",
      })

      const first = yield* start()
      const client = Context.get(first.context, AI.Service)
      const running = yield* client.generate(request).pipe(Effect.forkChild({ startImmediately: true }))
      yield* llm.wait(1)
      const pause = yield* first.continuity.pause().pipe(Effect.forkChild({ startImmediately: true }))
      expect((yield* first.continuity.status).waiting).toEqual([{ kind: "model", name: "model" }])
      yield* Deferred.succeed(release, undefined)
      yield* Fiber.join(running)
      expect(yield* Fiber.join(pause)).toEqual({ paused: true, rested: [] })

      const waiting = yield* client.generate(request).pipe(Effect.forkChild({ startImmediately: true }))
      expect(yield* counts(llm)).toEqual({ parent: 1, child: 0 })
      yield* first.continuity.resume
      yield* Fiber.join(waiting)
      expect(yield* counts(llm)).toEqual({ parent: 2, child: 0 })
    }),
  )

  it.effect("a stop without a pause still resumes the turn, with the restart notice", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_deploy", "deploy", {}), TestLLM.text("deployed", "t1")])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "deploy" })
      const before = yield* asked(first, session.id)
      yield* first.stop

      const second = yield* start()
      const again = yield* asked(second, session.id)
      expect(again.data.id).toBe(before.data.id)
      const permission = yield* second.permission(session.location)
      yield* permission.reply({ requestID: before.data.id, reply: "once" })
      yield* succeeded(second.events, session.id)
      expect(world.deploys).toBe(1)
      expect(yield* counts(llm)).toEqual({ parent: 2, child: 0 })
      expect(yield* transcript(second.sessions, session.id)).toContain(RESTART_NOTICE)
    }),
  )

  for (const calls of [1, 2])
    it.effect(`a step whose ${calls} result(s) are stored but not its end has the model read them`, () =>
      Effect.gen(function* () {
        reset()
        const llm = yield* TestLLM.Test
        yield* script(llm, [
          TestLLM.toolCalls(
            ...Array.from({ length: calls }, (_, index) =>
              StreamEvent.toolCall({ id: `call_echo_${index}`, name: "echo", input: {} }),
            ),
          ),
          TestLLM.text("read", "t1"),
        ])

        const first = yield* diesAtStepEnd
        const session = yield* createSession(first)
        yield* first.sessions.prompt({ sessionID: session.id, text: "echo" })
        yield* first.atStepEnd

        const second = yield* start()
        yield* succeeded(second.events, session.id)
        expect(world.echoes).toBe(calls)
        expect(yield* counts(llm)).toEqual({ parent: 2, child: 0 })
        expect((yield* lastRequest(llm)).split("echoed")).toHaveLength(calls + 1)
      }),
    )

  it.effect("a call that failed after the pause, its step not ended, has the model read why", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_deploy", "deploy", {}), TestLLM.text("read", "t1")])

      const first = yield* diesAtStepEnd
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "deploy" })
      const before = yield* asked(first, session.id)
      expect((yield* first.continuity.pause()).paused).toBe(true)
      const permission = yield* first.permission(session.location)
      yield* permission.reply({ requestID: before.data.id, reply: "reject", message: "Not today" })
      yield* first.atStepEnd

      const second = yield* start({ paused: true })
      yield* second.continuity.resume
      yield* succeeded(second.events, session.id)
      expect(world.deploys).toBe(0)
      expect(yield* counts(llm)).toEqual({ parent: 2, child: 0 })
      expect(yield* lastRequest(llm)).toContain("Not today")
    }),
  )

  it.effect("a turn that ended stays ended after a restart", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_echo", "echo", {}), TestLLM.text("done", "t1")])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "echo" })
      yield* succeeded(first.events, session.id)
      yield* first.stop

      const second = yield* start()
      yield* swept(second)
      expect(yield* second.sessions.active).toEqual(new Set())
      expect(yield* counts(llm)).toEqual({ parent: 2, child: 0 })
    }),
  )

  it.effect("a turn the person stopped stays stopped after a restart", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_hold", "hold", {})])

      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "work" })
      yield* Deferred.await(world.holding)
      expect(yield* first.sessions.interrupt(session.id)).toBe(true)
      yield* first.sessions.wait(session.id)
      yield* first.stop

      const second = yield* start()
      yield* swept(second)
      expect(yield* second.sessions.active).toEqual(new Set())
      expect(yield* counts(llm)).toEqual({ parent: 1, child: 0 })
    }),
  )

  it.effect("a turn the person ended by a no stays ended, though its step's end was not stored", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_deploy", "deploy", {}), TestLLM.text("went on", "t1")])

      const first = yield* diesAtStepEnd
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "deploy" })
      const before = yield* asked(first, session.id)
      const permission = yield* first.permission(session.location)
      yield* permission.reply({ requestID: before.data.id, reply: "reject" })
      yield* first.atStepEnd

      const second = yield* start()
      yield* succeeded(second.events, session.id)
      expect(world.deploys).toBe(0)
      expect(yield* counts(llm)).toEqual({ parent: 1, child: 0 })
    }),
  )

  it.effect("a turn the person stopped stays stopped, though its step's end was not stored", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.toolCall("call_hold", "hold", {}), TestLLM.text("went on", "t1")])

      const first = yield* diesAtStepEnd
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "work" })
      yield* Deferred.await(world.holding)
      yield* first.sessions.interrupt(session.id).pipe(Effect.forkScoped)
      yield* first.atStepEnd

      const second = yield* start()
      yield* succeeded(second.events, session.id)
      expect(yield* counts(llm)).toEqual({ parent: 1, child: 0 })
    }),
  )

  // The last answer is stored whole, its turn not marked as ended (task wxwqxz7xy7k9): nothing is left to ask.
  for (const how of ["dies", "is stopped without a pause"] as const) {
    it.effect(`a service that ${how} after a chat's last answer ends the turn at its next start`, () =>
      Effect.gen(function* () {
        reset()
        const llm = yield* TestLLM.Test
        yield* script(llm, [TestLLM.text("all done", "t1"), TestLLM.text("asked for nothing", "t2")])

        const first = yield* start()
        const session = yield* createSession(first)
        const answered = yield* holdBeforeEnd((id) => id === session.id)
        yield* first.sessions.prompt({ sessionID: session.id, text: "work" })
        yield* answered
        if (how !== "dies") yield* first.stop

        const second = yield* start()
        yield* succeeded(second.events, session.id)
        // The event comes just before the turn is over.
        yield* second.sessions.wait(session.id)
        yield* swept(second)
        expect(yield* second.sessions.active).toEqual(new Set())
        expect(yield* counts(llm)).toEqual({ parent: 1, child: 0 })
        const text = yield* transcript(second.sessions, session.id)
        expect(text).toContain("all done")
        expect(text).not.toContain(RESTART_NOTICE)
      }),
    )

    it.effect(`a service that ${how} after a subagent's last answer gives it to its parent once`, () =>
      Effect.gen(function* () {
        reset()
        const llm = yield* TestLLM.Test
        yield* script(
          llm,
          [
            TestLLM.toolCall("call_sub", "subagent", {
              agent: "reviewer",
              description: "review",
              prompt: "check it",
              background: true,
            }),
            TestLLM.text("started it", "p2"),
            TestLLM.text("noted", "p3"),
            TestLLM.text("told twice", "p4"),
          ],
          [TestLLM.text("[parent: done] child done", "c1"), TestLLM.text("[parent: done] asked for nothing", "c2")],
        )

        const first = yield* start()
        const parent = yield* createSession(first)
        const answered = yield* holdBeforeEnd((id) => id !== parent.id)
        yield* first.sessions.prompt({ sessionID: parent.id, text: "delegate" })
        yield* succeeded(first.events, parent.id)
        yield* answered
        if (how !== "dies") yield* first.stop

        const second = yield* start()
        yield* succeeded(second.events, parent.id)
        yield* swept(second)
        yield* second.sessions.wait(parent.id)
        expect(yield* counts(llm)).toEqual({ parent: 3, child: 1 })
        expect((yield* transcript(second.sessions, parent.id)).split("child done")).toHaveLength(2)
      }),
    )
  }

  // The openforge lead's own chat, 24 Dec 2026: its last answer whole at 14:44:31, its helpers at work, the service
  // stopped by SIGTERM without a pause and started anew at 14:44:48. At 14:46:36 it was asked again, and Claude refused.
  it.effect("a lead that had answered is asked nothing after a stop until its subagent, cut off by it, reports", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      const never = yield* Deferred.make<void>()
      const release = yield* Deferred.make<void>()
      yield* script(
        llm,
        [
          TestLLM.toolCall("call_sub", "subagent", {
            agent: "reviewer",
            description: "review",
            prompt: "check it",
            background: true,
          }),
          TestLLM.text("They are at it.", "p2"),
          TestLLM.text("noted", "p3"),
        ],
        [held(never, TestLLM.text("cut off", "c1")), held(release, TestLLM.text("[parent: done] child done", "c2"))],
      )

      const first = yield* start()
      const parent = yield* createSession(first)
      const answered = yield* holdBeforeEnd((id) => id === parent.id)
      yield* first.sessions.prompt({ sessionID: parent.id, text: "delegate" })
      yield* answered
      yield* llm.wait(3)
      yield* first.stop

      const second = yield* start()
      yield* succeeded(second.events, parent.id)
      yield* llm.wait(4)
      expect(yield* counts(llm)).toEqual({ parent: 2, child: 2 })
      const begun = second.events.of(SessionEvent.Execution.Started)
      yield* Deferred.succeed(release, undefined)
      // The report's turn.
      yield* second.events.waitFor(
        SessionEvent.Execution.Started,
        (event) => event.data.sessionID === parent.id && !begun.includes(event),
      )
      yield* second.sessions.wait(parent.id)
      expect(yield* counts(llm)).toEqual({ parent: 3, child: 2 })
      expect((yield* transcript(second.sessions, parent.id)).split("child done")).toHaveLength(2)
      expect((yield* llm.requests()).map((request) => request.messages.at(-1)?.role)).not.toContain("assistant")
    }),
  )

  it.effect("a background subagent that answered during the pause gives its parent the answer after the stop", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      const release = yield* Deferred.make<void>()
      yield* script(
        llm,
        [
          TestLLM.toolCall("call_sub", "subagent", {
            agent: "reviewer",
            description: "review",
            prompt: "check it",
            background: true,
          }),
          TestLLM.text("started it", "p2"),
          TestLLM.text("noted", "p3"),
        ],
        [held(release, TestLLM.text("[parent: done] child done", "c1"))],
      )

      const first = yield* start()
      const parent = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: parent.id, text: "delegate" })
      yield* succeeded(first.events, parent.id)
      yield* llm.wait(3)
      const pause = yield* first.continuity.pause().pipe(Effect.forkChild({ startImmediately: true }))
      yield* Deferred.succeed(release, undefined)
      expect((yield* Fiber.join(pause)).paused).toBe(true)
      yield* first.stop

      const second = yield* start({ paused: true })
      yield* second.continuity.resume
      yield* second.events.waitFor(SessionEvent.Execution.Succeeded, (event) => event.data.sessionID !== parent.id)
      yield* swept(second)
      yield* second.sessions.wait(parent.id)
      expect(yield* transcript(second.sessions, parent.id)).toContain("child done")
      expect(yield* counts(llm)).toEqual({ parent: 3, child: 1 })
    }),
  )

  for (const [name, last, nudge] of [
    ["stopped at the length limit", answer("length", said("Half of it")), "hit the output token limit"],
    [
      "that is thinking alone",
      answer("stop", SessionMessage.AssistantReasoning.make({ type: "reasoning", text: "The log comes first." })),
      "had no visible output",
    ],
  ] as const)
    it.effect(`an answer ${name} goes on after a restart as it would have without one`, () =>
      Effect.gen(function* () {
        reset()
        const llm = yield* TestLLM.Test
        yield* script(llm, [TestLLM.text("all done", "t1")])
        const first = yield* start()
        const session = yield* createSession(first)
        yield* first.stop
        yield* leaveInTurn(session.id, [asks("work"), last])

        const second = yield* start()
        yield* succeeded(second.events, session.id)
        const [request, ...more] = yield* llm.requests()
        expect(more).toEqual([])
        expect(request?.messages.at(-1)).toMatchObject({ role: "user" })
        expect(JSON.stringify(request?.messages.at(-1))).toContain(nudge)
      }),
    )

  it.effect("the third answer in a row at the length limit fails its turn after a restart too", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.text("asked for nothing", "t1")])
      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.stop
      const cut = () => answer("length", said("Half of it"))
      yield* leaveInTurn(session.id, [asks("work"), cut(), cut(), cut()])

      const second = yield* start()
      const failed = yield* second.events.waitFor(SessionEvent.Execution.Failed)
      expect(failed.data).toMatchObject({ sessionID: session.id, error: { type: "output-limit" } })
      expect(yield* counts(llm)).toEqual({ parent: 0, child: 0 })
    }),
  )

  it.effect("an answer whose call has its result goes on with a step that reads it after a restart", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.text("read", "t1")])
      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.stop
      const call = SessionMessage.AssistantTool.make({
        type: "tool",
        id: "call_echo",
        name: "echo",
        state: { status: "completed", input: {}, content: [{ type: "text", text: "echoed" }] },
        time: { created: time.created, ran: time.created, completed: time.completed },
      })
      yield* leaveInTurn(session.id, [asks("work"), answer("tool-calls", said("I look."), call)])

      const second = yield* start()
      yield* succeeded(second.events, session.id)
      expect(yield* counts(llm)).toEqual({ parent: 1, child: 0 })
      expect(yield* lastRequest(llm)).toContain("echoed")
    }),
  )

  it.effect("a queued prompt whose turn had only begun runs after a restart, and nothing is asked before it", () =>
    Effect.gen(function* () {
      reset()
      const llm = yield* TestLLM.Test
      yield* script(llm, [TestLLM.text("all done", "t1"), TestLLM.text("that too", "t2"), TestLLM.text("more", "t3")])
      const first = yield* start()
      const session = yield* createSession(first)
      yield* first.sessions.prompt({ sessionID: session.id, text: "work" })
      yield* succeeded(first.events, session.id)
      yield* first.stop
      const { db } = yield* Database.Service
      yield* db
        .insert(SessionInboxTable)
        .values({
          id: SessionMessage.ID.create(),
          session_id: session.id,
          type: "user",
          payload: { text: "and that" },
          delivery: "queue",
          enqueued_seq: 1000,
        })
        .run()
        .pipe(Effect.orDie)
      yield* leaveInTurn(session.id)

      const second = yield* start()
      yield* succeeded(second.events, session.id)
      yield* swept(second)
      yield* second.sessions.wait(session.id)
      expect(yield* counts(llm)).toEqual({ parent: 2, child: 0 })
      expect(yield* lastRequest(llm)).toContain("and that")
    }),
  )
})
