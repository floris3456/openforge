import { afterAll, beforeEach, describe, expect } from "bun:test"
import { Deferred, Effect, Fiber, Layer, Logger, Schema, Stream } from "effect"
import { FetchHttpClient } from "effect/http"
import { Money } from "@opencode/schema/money"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { makeGlobalNode, makeLocationNode } from "@opencode/util/effect/app-node"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Config } from "@opencode/core/config"
import { SessionContinuity } from "@opencode/core/continuity"
import { Database } from "@opencode/core/database/database"
import { Job } from "@opencode/core/job"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-service-map"
import { MemoryClient } from "@opencode/core/memory/client"
import { MemoryHeld } from "@opencode/core/memory/held"
import { MemoryOrders } from "@opencode/core/memory/orders"
import { MemoryTask } from "@opencode/core/memory/task"
import { Model } from "@opencode/core/model"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerHttp } from "@opencode/core/pacer/http"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerProject } from "@opencode/core/pacer/project"
import { PacerSessionID } from "@opencode/core/pacer/session-id"
import { PacerTools } from "@opencode/core/pacer/tools"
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
import { SessionMessage } from "@opencode/core/session/message"
import { SessionStore } from "@opencode/core/session/store"
import { SubagentEnded } from "@opencode/core/session/subagent-ended"
import { SubagentCaps } from "@opencode/core/session/subagent-caps"
import { SubagentJob } from "@opencode/core/session/subagent-job"
import { SessionNamedModel } from "@opencode/core/session/runner/named-model"
import { Tool } from "@opencode/core/tool"
import { SubagentTool } from "@opencode/core/tool/plugin/subagent"
import { catalogOf, endpointAt } from "./memory/fixture"
import { tempGlobalLayer } from "./fixture/global"
import { offlineModels } from "./fixture/models"
import { tmpdirScoped } from "./fixture/tmpdir"
import { testEffect } from "./lib/effect"
import { executeTool, registerToolPlugin, toolIdentity } from "./lib/tool"

// Which of the owner's rulings an order touches (the workspace's task r5qjs6f9tz9d, `MemoryOrders`): asked beside the
// order, shown under the tool's own result. CLIProxyPacer is a stand-in that answers `POST …/orders` as the test sets it;
// the subagent tool, sessions, inbox, jobs and database are openforge's own. A child runs until the test lets it end.

const PROJECT = "orders-test"
const RULINGS = 'Rulings this order touches, in his words:\n`r1`: "never on a Friday"'
const SECRET = "Repaint the lighthouse"
const parentModel = Model.Ref.make({ id: Model.ID.make("parent"), providerID: Provider.ID.make("test") })
const childModel = Model.Ref.make({ id: Model.ID.make("child"), providerID: Provider.ID.make("test") })
const tokens = { input: 0, output: 0, reasoning: 0, cache: { read: 0, write: 0 } }
const outputSessionID = (value: unknown) =>
  Schema.decodeUnknownSync(Schema.Struct({ sessionID: Session.ID }))(value).sessionID

const cpp = {
  /** What `POST …/orders` answers; a promise that never settles is a server that hangs. */
  answer: (_body: any): Response | Promise<Response> => Response.json({ text: RULINGS, rulings: ["r1"] }),
  asked: [] as Array<{ readonly body: any; readonly pacer: Record<string, string> }>,
  /** Whether the server says `order_rulings`. */
  offers: true,
  /** What a lead owes its helper: with any, its message is held. */
  owed: [] as unknown[],
  /** Whether children end at once, else once the test lets them. */
  quick: true,
  /** Whether children fail instead. */
  fails: false,
  let: Deferred.makeUnsafe<void>(),
  /** What a call a restart continues finds. */
  resumed: undefined as unknown,
  /** What the calls stored while they waited. */
  stored: [] as unknown[],
  logged: [] as string[],
}
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  idleTimeout: 0,
  fetch: async (request) => {
    const path = new URL(request.url).pathname
    if (path.endsWith("/owed")) return Response.json({ owed: cpp.owed })
    if (path !== `/pacer/v1/memory/${PROJECT}/orders` || request.method !== "POST")
      return Response.json({ error: { type: "not_found", message: "no route" } }, { status: 404 })
    const body = await request.json()
    cpp.asked.push({
      body,
      pacer: Object.fromEntries([...request.headers].filter(([name]) => name.startsWith("x-pacer-"))),
    })
    return cpp.answer(body)
  },
})
afterAll(() => server.stop(true))
beforeEach(() => {
  cpp.answer = () => Response.json({ text: RULINGS, rulings: ["r1"] })
  cpp.asked.length = 0
  cpp.offers = true
  cpp.owed = []
  cpp.quick = true
  cpp.fails = false
  cpp.let = Deferred.makeUnsafe<void>()
  cpp.resumed = undefined
  cpp.stored.length = 0
  cpp.logged.length = 0
})

const executionNode = makeGlobalNode({
  service: SessionExecution.Service,
  layer: Layer.effect(
    SessionExecution.Service,
    Effect.gen(function* () {
      const bus = yield* Bus.Service
      const complete = Effect.fn("OrdersTest.complete")(function* (sessionID: Session.ID) {
        if (!cpp.quick) yield* Deferred.await(cpp.let)
        if (cpp.fails) return yield* Effect.die(new Error("no model answered"))
        const assistantMessageID = SessionMessage.ID.create()
        yield* bus.publish(SessionEvent.Step.Started, {
          sessionID,
          assistantMessageID,
          agent: Agent.ID.make("reviewer"),
          model: childModel,
          started: 0,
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
        active: Effect.succeed(new Set()),
        isActive: () => Effect.succeed(false),
        resume: complete,
        wake: () => Effect.void,
        poke: () => Effect.void,
        interrupt: () => Effect.succeed(false),
        awaitIdle: (sessionID) => complete(sessionID).pipe(Effect.exit, Effect.asVoid),
      })
    }),
  ),
  deps: [Bus.node],
})

const supervisor = makeLocationNode({
  name: "test/orders-plugins",
  layer: Layer.effectDiscard(
    Effect.gen(function* () {
      const hooks = yield* PluginHooks.Service
      yield* registerToolPlugin(
        SubagentTool.Plugin,
        { session: { hook: (name, callback) => hooks.register("session", name, callback) } },
        (name, callback) => hooks.register("tool", name, callback),
      )
    }),
  ),
  deps: [
    Agent.node,
    Config.node,
    Model.node,
    Permission.node,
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
  ],
})

const endpoint = Layer.succeed(
  PacerEndpoint.Service,
  PacerEndpoint.Service.of({ get: () => Effect.succeed(endpointAt(server.url.origin)), changes: () => Stream.empty }),
)
const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      Job.node,
      SessionArrivals.node,
      Session.node,
      SessionExecution.node,
      LocationServiceMap.node,
      SessionStore.node,
    ]),
    [
      SessionExecution.node.replace(executionNode),
      Global.node.replace(tempGlobalLayer),
      SessionContinuity.node.replace(
        Layer.effect(
          SessionContinuity.Service,
          Effect.map(SessionContinuity.Service, (service) =>
            SessionContinuity.Service.of({
              ...service,
              resumed: () => Effect.sync(() => cpp.resumed),
              wait: (_callID, effect, data) =>
                Effect.suspend(() => {
                  cpp.stored.push(data)
                  return effect
                }),
            }),
          ),
        ).pipe(Layer.provide(SessionContinuity.noopLayer)),
      ),
      offlineModels,
      PluginSupervisor.node.replace(supervisor),
      MemoryClient.node.replace(
        MemoryClient.layer.pipe(
          Layer.provide(PacerHttp.layer.pipe(Layer.provide(FetchHttpClient.layer), Layer.provide(endpoint))),
        ),
      ),
      PacerModels.node.replace(
        Layer.succeed(
          PacerModels.Service,
          PacerModels.Service.of({
            get: () => Effect.sync(() => catalogOf(true, { reviewOwed: true, orderRulings: cpp.offers })),
            changes: () => Stream.empty,
            refresh: () => Effect.void,
          }),
        ),
      ),
      PacerProject.node.replace(
        Layer.succeed(
          PacerProject.Service,
          PacerProject.Service.of({
            chat: () =>
              Effect.succeed({ project: PROJECT, headers: { "X-Pacer-Project": PROJECT }, repository: "/project" }),
            session: () =>
              Effect.succeed({ project: PROJECT, headers: { "X-Pacer-Project": PROJECT }, repository: "/project" }),
            headers: () => ({ "X-Pacer-Project": PROJECT }),
          }),
        ),
      ),
      PacerTools.node.replace(
        Layer.mock(PacerTools.Service, {
          holds: (_sessionID, name) => name === "task",
          seen: () => {},
          cold: () => {},
          held: () => undefined,
        }),
      ),
    ],
  ),
)

const logger = Logger.make(({ message }) => void cpp.logged.push(JSON.stringify(message)))

const prepare = Effect.fnUntraced(function* (dir: { readonly path: string }) {
  const sessions = yield* Session.Service
  const jobs = yield* Job.Service
  const lead = yield* sessions.create({
    location: Location.Ref.make({ directory: AbsolutePath.make(dir.path) }),
    model: parentModel,
  })
  const locations = yield* LocationServiceMap.Service
  const services = locations.get(lead.location)
  yield* Plugin.Service.use((plugins) => plugins.awaitActivation).pipe(Effect.provide(services))
  yield* Agent.Service.use((agents) =>
    agents.transform((editor) => {
      editor.update(toolIdentity.agent, (agent) => {
        agent.mode = "primary"
        agent.permissions.push({ action: "*", resource: "*", effect: "allow" })
      })
      for (const name of ["reviewer", "painter"])
        editor.update(Agent.ID.make(name), (agent) => {
          agent.mode = "subagent"
          agent.model = childModel
        })
    }),
  ).pipe(Effect.provide(services))
  const capped = (max: number) =>
    Agent.Service.use((agents) =>
      agents.transform((editor) => editor.update(toolIdentity.agent, (agent) => void (agent.subagents = { max }))),
    ).pipe(Effect.provide(services))
  const registry = yield* Tool.Service.pipe(Effect.provide(services))
  let calls = 0
  const order = (input: Record<string, unknown> = {}) =>
    executeTool(registry, {
      sessionID: lead.id,
      ...toolIdentity,
      call: {
        type: "tool-call",
        id: `call-orders-${++calls}`,
        name: SubagentTool.name,
        input: { agent: "reviewer", description: "paint", prompt: `${SECRET}.`, ...input },
      },
    })
  const received = (id: Session.ID) =>
    sessions
      .inbox(id)
      .pipe(Effect.map((items) => items.flatMap((item) => (item.type === "user" ? [item.payload.text] : []))))
  /** The notes that wait for the lead's next request. */
  const notes = sessions
    .inbox(lead.id)
    .pipe(Effect.map((items) => items.flatMap((item) => (item.type === "synthetic" ? [item.payload.text] : []))))
  const children = sessions.list({ parentID: lead.id }).pipe(Effect.map((page) => page.data))
  return { sessions, jobs, lead, capped, order, received, notes, children }
})
const withLead = <A, E, R>(body: (h: Effect.Success<ReturnType<typeof prepare>>) => Effect.Effect<A, E, R>) =>
  tmpdirScoped().pipe(Effect.flatMap(prepare), Effect.flatMap(body), Effect.provide(Logger.layer([logger])))

const until = Effect.fnUntraced(function* <E, R>(what: string, ok: Effect.Effect<boolean, E, R>) {
  for (let i = 0; i < 1000; i++) {
    if (yield* ok) return
    yield* Effect.sleep("5 millis")
  }
  return yield* Effect.die(new Error(`never happened: ${what}`))
})
const text = (result: { readonly content?: ReadonlyArray<Tool.Content> }) =>
  (result.content ?? []).map((item) => (item.type === "text" ? item.text : "")).join("")
const FIRST = `You are a subagent spawned by another session.\n${SECRET}.`

describe("the rulings an order touches", () => {
  it.live("stand under the result of a new background order, which is otherwise the same", () =>
    withLead((h) =>
      Effect.gen(function* () {
        const result = yield* h.order({ background: true })
        const child = outputSessionID(result.metadata)
        cpp.offers = false
        const plain = yield* h.order({ background: true })
        const other = outputSessionID(plain.metadata)
        expect(text(result)).toBe(`${text(plain).replaceAll(other, child)}\n\n${RULINGS}`)
        expect(text(plain)).not.toContain("Rulings")
        // What a script or a screen reads besides the text.
        expect(result.metadata).toEqual({ sessionID: child, status: "running" })
        expect(result.output).toEqual(JSON.parse(JSON.stringify(plain.output).replaceAll(other, child)))
        // The order as it was written, asked in the sender's name; nothing is asked of a server that has no rulings.
        expect(cpp.asked.map((item) => item.body)).toEqual([{ text: `${SECRET}.`, to: child }])
        expect(cpp.asked[0]!.pacer["x-pacer-chat"]).toBe(h.lead.id)
        expect(cpp.asked[0]!.pacer["x-pacer-session"]).toBe(PacerSessionID.make(h.lead.id))
        expect(yield* h.received(child)).toEqual([FIRST])
        expect(yield* h.notes).toEqual([])
      }),
    ),
  )

  it.live("come with the answer of a child the call waits for, and with a follow-up", () =>
    withLead((h) =>
      Effect.gen(function* () {
        const result = yield* h.order()
        const child = outputSessionID(result.metadata)
        expect(text(result)).toBe(
          `<subagent sessionID="${child}" state="completed">\nSubagent completed without a text response.\n</subagent>\n\n${RULINGS}`,
        )
        expect(result.output).toMatchObject({ output: "Subagent completed without a text response." })
        const again = yield* h.order({ sessionID: child, prompt: "In red." })
        expect(text(again)).toEndWith(`</subagent>\n\n${RULINGS}`)
        expect(cpp.asked.map((item) => item.body.text)).toEqual([`${SECRET}.`, "In red."])
      }),
    ),
  )

  it.live(
    "never hold the order: with a server that hangs it is out at once, and the result comes without them after the wait",
    () =>
      withLead((h) =>
        Effect.gen(function* () {
          cpp.answer = () => new Promise<Response>(() => {})
          const began = performance.now()
          const call = yield* h.order({ background: true }).pipe(Effect.forkChild({ startImmediately: true }))
          yield* until(
            "the question",
            Effect.sync(() => cpp.asked.length === 1),
          )
          const child = (yield* h.children)[0]!.id
          expect(yield* h.received(child)).toEqual([FIRST])
          yield* until(
            "the child runs",
            Effect.map(h.jobs.get(child), (job) => job !== undefined),
          )
          expect(performance.now() - began).toBeLessThan(5_000)
          const result = yield* Fiber.join(call)
          expect(result.status).toBe("completed")
          expect(text(result)).toEndWith("call subagent again with this sessionID.")
          expect(performance.now() - began).toBeLessThan(15_000)
          expect(cpp.logged.filter((line) => line.includes("without the rulings"))).toHaveLength(1)
          expect(cpp.logged.join("\n")).not.toContain("lighthouse")
          yield* Effect.sleep("100 millis")
          expect(cpp.asked).toHaveLength(1)
          expect(yield* h.notes).toEqual([])
        }),
      ),
    30_000,
  )

  for (const [what, answer] of [
    ["an older server, which has no such call", () => new Response("404 page not found", { status: 404 })],
    [
      "a server that knows no such project",
      () => Response.json({ error: { type: "not_found", message: "no project" } }, { status: 404 }),
    ],
    ["a server that fails", () => new Response("oops", { status: 500 })],
    [
      "a refusal that quotes the order",
      (body: any) => Response.json({ error: { type: "invalid", message: `bad text: ${body.text}` } }, { status: 400 }),
    ],
    ["an answer that is no JSON", (body: any) => new Response(`<html>${body.text}`)],
    ["an answer of another shape", (body: any) => Response.json({ text: { of: body.text } })],
  ] as const)
    it.live(`show nothing and ask once for ${what}; the log names no word of the order`, () =>
      withLead((h) =>
        Effect.gen(function* () {
          cpp.answer = answer
          const result = yield* h.order({ background: true })
          expect(result.status).toBe("completed")
          expect(text(result)).toEndWith("call subagent again with this sessionID.")
          expect(cpp.asked).toHaveLength(1)
          expect(cpp.logged.filter((line) => line.includes("without the rulings"))).toHaveLength(1)
          expect(cpp.logged.join("\n")).not.toContain("lighthouse")
          expect(yield* h.received(outputSessionID(result.metadata))).toEqual([FIRST])
        }),
      ),
    )

  it.live("show and log nothing when none fits", () =>
    withLead((h) =>
      Effect.gen(function* () {
        cpp.answer = () => Response.json({ text: null, rulings: [], why: "none" })
        expect(text(yield* h.order({ background: true }))).toEndWith("call subagent again with this sessionID.")
        cpp.answer = () => Response.json({ text: "  \n", rulings: [] })
        expect(text(yield* h.order({ background: true }))).toEndWith("call subagent again with this sessionID.")
        expect(cpp.logged.filter((line) => line.includes("rulings"))).toEqual([])
      }),
    ),
  )

  it.live("are cut at 800 characters, and a very long order at what the server takes", () =>
    withLead((h) =>
      Effect.gen(function* () {
        cpp.answer = () => Response.json({ text: "🎄".repeat(2_000) })
        const result = yield* h.order({ background: true, prompt: "x".repeat(40_000) })
        expect(text(result).endsWith(`\n\n${"🎄".repeat(800)}`)).toBe(true)
        expect(cpp.asked[0]!.body.text).toBe("x".repeat(32_000))
        expect((yield* h.received(outputSessionID(result.metadata)))[0]).toContain("x".repeat(40_000))
      }),
    ),
  )

  it.live("are asked for no order that didn't go out: unknown agent, another agent than the chat's, held", () =>
    withLead((h) =>
      Effect.gen(function* () {
        const child = outputSessionID((yield* h.order({ background: true })).metadata)
        cpp.asked.length = 0
        expect((yield* h.order({ agent: "nobody" })).status).toBe("error")
        expect((yield* h.order({ agent: "painter", sessionID: child })).status).toBe("error")
        cpp.owed = [{ task: "t1", title: "Draw", round: 1, items: [{ n: 1, kind: "picture", name: "a.png" }] }]
        const held = yield* h.order({ sessionID: child })
        expect(held.error?.message).toStartWith("Held, not sent")
        yield* Effect.sleep("100 millis")
        expect(cpp.asked).toEqual([])
      }),
    ),
  )

  it.live("come once as a note for the chat's next request when a message moved the call before they were there", () =>
    withLead((h) =>
      Effect.gen(function* () {
        cpp.quick = false
        const answered = Promise.withResolvers<Response>()
        cpp.answer = () => answered.promise
        const call = yield* h.order().pipe(Effect.forkChild({ startImmediately: true }))
        yield* until(
          "the question",
          Effect.sync(() => cpp.asked.length === 1),
        )
        yield* until(
          "the call moves",
          Effect.map(h.jobs.backgroundAll({ sessionID: h.lead.id, reason: "message" }), (moved) => moved.length > 0),
        )
        // The moved call answers at once.
        const result = yield* Fiber.join(call).pipe(Effect.timeout("3 seconds"))
        expect(text(result)).toStartWith("This call moved to the background.")
        expect(text(result)).not.toContain("Rulings")
        expect(yield* h.notes).toEqual([])
        answered.resolve(Response.json({ text: RULINGS }))
        yield* until(
          "the note",
          Effect.map(h.notes, (notes) => notes.length > 0),
        )
        yield* Effect.sleep("100 millis")
        const child = outputSessionID(result.metadata)
        expect(yield* h.notes).toEqual([`For the order you sent to subagent ${child} ("paint"):\n\n${RULINGS}`])
        yield* Deferred.succeed(cpp.let, undefined)
      }),
    ),
  )

  it.live("stand in the moved call's own answer when they were there already, and nowhere else", () =>
    withLead((h) =>
      Effect.gen(function* () {
        cpp.quick = false
        const call = yield* h.order().pipe(Effect.forkChild({ startImmediately: true }))
        yield* until(
          "the question",
          Effect.sync(() => cpp.asked.length === 1),
        )
        yield* Effect.sleep("300 millis")
        yield* h.jobs.backgroundAll({ sessionID: h.lead.id, reason: "message" })
        const result = yield* Fiber.join(call).pipe(Effect.timeout("3 seconds"))
        expect(text(result)).toStartWith("This call moved to the background.")
        expect(text(result)).toEndWith(`\n\n${RULINGS}`)
        yield* Effect.sleep("100 millis")
        expect(yield* h.notes).toEqual([])
        yield* Deferred.succeed(cpp.let, undefined)
      }),
    ),
  )

  it.live("come as a note beside the error of a subagent that failed", () =>
    withLead((h) =>
      Effect.gen(function* () {
        cpp.fails = true
        const result = yield* h.order()
        expect(result.status).toBe("error")
        expect(result.error?.message).toStartWith("Subagent failed")
        yield* until(
          "the note",
          Effect.map(h.notes, (notes) => notes.length > 0),
        )
        const child = (yield* h.children)[0]!.id
        expect(yield* h.notes).toEqual([`For the order you sent to subagent ${child} ("paint"):\n\n${RULINGS}`])
      }),
    ),
  )

  it.live("leave the order out and the child at work when the call is cancelled while it waits for them", () =>
    withLead((h) =>
      Effect.gen(function* () {
        cpp.quick = false
        cpp.answer = () => new Promise<Response>(() => {})
        const call = yield* h.order({ background: true }).pipe(Effect.forkChild({ startImmediately: true }))
        yield* until(
          "the question",
          Effect.sync(() => cpp.asked.length === 1),
        )
        const child = (yield* h.children)[0]!.id
        yield* until(
          "the child runs",
          Effect.map(h.jobs.get(child), (job) => job?.status === "running"),
        )
        yield* Fiber.interrupt(call)
        expect((yield* h.jobs.get(child))?.status).toBe("running")
        expect(yield* h.received(child)).toEqual([FIRST])
        // What a restart finds of it: the child was not waited for.
        expect(cpp.stored).toEqual([{ childSessionID: child, agent: "reviewer", background: true }])
        yield* Deferred.succeed(cpp.let, undefined)
      }),
    ),
  )

  it.live("keep no place from another order while the call waits for them after its child ended", () =>
    withLead((h) =>
      Effect.gen(function* () {
        yield* h.capped(1)
        cpp.answer = () => new Promise<Response>(() => {})
        const call = yield* h.order().pipe(Effect.forkChild({ startImmediately: true }))
        yield* until(
          "the child ends and the call waits for the rulings",
          Effect.sync(() => cpp.stored.length === 2),
        )
        cpp.answer = () => Response.json({ text: null })
        const other = yield* h.order()
        expect(other.error?.message).toBeUndefined()
        expect(other.status).toBe("completed")
        yield* Fiber.interrupt(call)
      }),
    ),
  )

  it.live("are not asked again after a restart, and nothing is sent again", () =>
    withLead((h) =>
      Effect.gen(function* () {
        const child = outputSessionID((yield* h.order({ background: true })).metadata)
        cpp.asked.length = 0
        const before = yield* h.received(child)
        for (const background of [true, undefined]) {
          cpp.resumed = { childSessionID: child, agent: "reviewer", ...(background ? { background } : {}) }
          const result = yield* h.order(background ? { background } : {})
          expect(result.error?.message).toBeUndefined()
          expect(outputSessionID(result.metadata)).toBe(child)
          expect(text(result)).not.toContain("Rulings")
        }
        expect(cpp.asked).toEqual([])
        expect(yield* h.received(child)).toEqual(before)
        expect(yield* h.children).toHaveLength(1)
      }),
    ),
  )
})
