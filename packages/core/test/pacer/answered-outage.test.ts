import fs from "fs"
import os from "os"
import path from "path"
import { afterAll, afterEach, describe, expect } from "bun:test"
import { AIError, ai, LLMClient, TransportError } from "@opencode/ai/effect"
import { OpenAICompatibleResponses } from "@opencode/ai/providers"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { SessionContinuity } from "@opencode/core/continuity"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { llmClient } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { Instructions } from "@opencode/core/instructions/index"
import { Location } from "@opencode/core/location"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerSummaries } from "@opencode/core/pacer/summaries"
import { PluginHooks } from "@opencode/core/plugin/hooks"
import { Project } from "@opencode/core/project"
import { ProjectTable } from "@opencode/core/project/sql"
import { AbsolutePath } from "@opencode/core/schema"
import { ServiceClient } from "@opencode/core/service-client"
import { Session } from "@opencode/core/session"
import { SessionCompaction } from "@opencode/core/session/compaction"
import { SessionMessage } from "@opencode/core/session/message"
import { SessionModelRequest } from "@opencode/core/session/model-request"
import { SessionProjector } from "@opencode/core/session/projector"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionRunnerRetry } from "@opencode/core/session/runner/retry"
import { SessionMessageTable, SessionTable } from "@opencode/core/session/sql"
import { SessionStore } from "@opencode/core/session/store"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { WellKnown } from "@opencode/core/wellknown"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { DateTime, Effect, Fiber, Layer, Logger, Option, Schema, Stream } from "effect"
import { TestClock } from "effect/testing"
import { emptyWellknownNode } from "../fixture/config-nodes"
import { testEffect } from "../lib/effect"

// The answers of 2026-11-23 on theorysnap: CPP's pair up, both instances' `/healthz` answering, and one model's
// requests refused with a 503 and `Retry-After: 30`. openforge read "CPP is down" as an outage, moved between the two
// addresses at every retry and retried at once: about 5 requests a second for 15 minutes, each move rebuilding CPP's
// provider. Synthetic: no real address, account or key.
const key = "k-answered-outage"
const modelID = "deepseek-e2e"
const summary = "## Objective\n- the summary"
const cppSummary = "The user planned a dark mode."

const retryAfter = 30_000

/** Bodies as CPP's OpenAI routes give them, each with `Retry-After: 30`. */
const refusal = (message: string, code: string) => () =>
  new Response(JSON.stringify({ error: { message, type: "server_error", code } }), {
    status: 503,
    headers: { "content-type": "application/json", "retry-after": String(retryAfter / 1_000) },
  })
// `pair_health.rs`'s `cpp_down` until CPP had a code for it: the model's accounts are blocked by the pair's network rule.
const blockedBefore = refusal(
  `CPP is down: no account for ${modelID} can be reached from here (this instance leaves from 2001:db8::1 and the other one from 192.0.2.7)`,
  "internal_server_error",
)
// The same answer since CPP has its code (`pair_health.rs`, `no_reachable`), in `auth_unavailable`'s shape.
const blocked = refusal(
  `no_reachable_account: No account for ${modelID} can be reached from here: its proxy home cannot be reached from here: refused`,
  "internal_server_error",
)
// `pair_forward.rs`'s `cpp_down`: the instance itself cannot serve, nor reach one that can.
const down = refusal("CPP is down: the active instance cannot be reached", "cpp_down")

/**
 * One instance of the pair: `/healthz` answers, `/v1/responses` streams a summary and `/v1/responses/compact` gives
 * CPP's, unless `answer` refuses the request's model.
 */
const instance = () => {
  const state = {
    answer: undefined as ((model: string) => Response | undefined) | undefined,
    requests: 0,
    /** Whether `/healthz` answers that it isn't ready. */
    away: false,
    health: 0,
    /** Each model request's path and model, in order. */
    seen: [] as string[],
  }
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    fetch: async (request) => {
      const url = new URL(request.url)
      if (url.pathname === "/healthz") {
        state.health++
        return new Response("ok", { status: state.away ? 503 : 200 })
      }
      if (url.pathname !== "/v1/responses" && url.pathname !== "/v1/responses/compact")
        return new Response("not found", { status: 404 })
      state.requests++
      const model = String(((await request.json()) as { model?: unknown }).model)
      state.seen.push(`${url.pathname} ${model}`)
      const refused = state.answer?.(model)
      if (refused) return refused
      if (url.pathname === "/v1/responses/compact")
        return Response.json({
          object: "response.compaction",
          status: "completed",
          id: "resp_compact_1",
          output: [
            {
              type: "message",
              role: "user",
              id: "msg_compact_1",
              status: "completed",
              content: [{ type: "input_text", text: `${PacerSummaries.PREFIX}${cppSummary}` }],
            },
            { type: "compaction", id: "cmp_1", encrypted_content: "cpa-ag-compact-v1:stub" },
          ],
          usage: { input_tokens: 400, output_tokens: 20 },
        })
      return new Response(
        [
          { type: "response.output_item.added", item: { type: "message", id: "msg_1" } },
          { type: "response.output_text.delta", item_id: "msg_1", delta: summary },
          { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 400, output_tokens: 20 } } },
        ]
          .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  return { state, server, root: `http://127.0.0.1:${server.port}` }
}
const a = instance()
const b = instance()

// CPP set up at `a` in global config, as an install sets it.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "answered-outage-"))
fs.mkdirSync(path.join(root, "config"), { recursive: true })
fs.writeFileSync(
  path.join(root, "config", "opencode.json"),
  JSON.stringify({ providers: { cliproxypacer: { settings: { baseURL: `${a.root}/v1`, apiKey: key } } } }),
)
afterAll(() => {
  a.server.stop(true)
  b.server.stop(true)
  fs.rmSync(root, { recursive: true, force: true })
})
/** Who writes a summary of the chat: openforge, as the cold ask's `writer: client` had it, unless a test says. */
const writer: { current: PacerSummaries.Decision } = { current: { by: "openforge" } }
afterEach(() => {
  for (const item of [a, b])
    Object.assign(item.state, { answer: undefined, requests: 0, away: false, health: 0, seen: [] })
  writer.current = { by: "openforge" }
})

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([
      Database.node,
      Bus.node,
      SessionProjector.node,
      SessionStore.node,
      SessionCompaction.node,
      SessionModelRequest.node,
      PluginHooks.node,
      PacerEndpoint.node,
      llmClient,
    ]),
    [
      Bus.node.replace(Bus.configured({ persist: true })),
      // The model client as the service runs it, every CPP request sent to the endpoint's address now.
      llmClient.replace(ServiceClient.llm()),
      // The real endpoint, over config read from `root`.
      PacerEndpoint.node.replace(PacerEndpoint.configured({ system: false })),
      Global.node.replace(Global.layerWith({ config: path.join(root, "config"), home: path.join(root, "home") })),
      WellKnown.node.replace(emptyWellknownNode),
      Watcher.node.replace(Watcher.testLayer),
      // A server without CPP's tools: no list read waits before the request (PacerTools.list).
      PacerModels.node.replace(
        Layer.succeed(
          PacerModels.Service,
          PacerModels.Service.of({
            get: () => Effect.succeed({ at: 0, pacer: { compactTokens: [], webTools: false }, models: [] }),
            changes: () => Stream.never,
            refresh: () => Effect.void,
          }),
        ),
      ),
      PacerSummaries.node.replace(
        Layer.succeed(
          PacerSummaries.Service,
          PacerSummaries.Service.of({ plan: () => Effect.sync(() => writer.current) }),
        ),
      ),
      Location.node.replace(Location.boundNode({ directory: AbsolutePath.make("/project") })),
      SessionRunnerModel.node.replace(
        Layer.mock(SessionRunnerModel.Service)({
          select: (session) => Effect.fail(new SessionRunnerModel.ModelNotSelectedError({ sessionID: session.id })),
          // Only a compaction's picks are resolved.
          resolve: (session) => {
            const found = picks.find((pick) => pick.ref.id === session.model?.id)
            return found ? Effect.succeed(found) : Effect.die("unused")
          },
        }),
      ),
    ],
  ),
)

/** The endpoint, with the pair's two addresses as `a`'s capabilities name them; and each change of it from now on. */
const paired = Effect.gen(function* () {
  const endpoints = yield* PacerEndpoint.Service
  const home = yield* endpoints.get()
  if (!home || !endpoints.learn) return yield* Effect.die(new Error("CPP is not set up"))
  yield* endpoints.learn(
    home,
    PacerEndpoint.addressesOf([
      { url: a.root, instance: "a", active: true },
      { url: b.root, instance: "b", active: false },
    ]) ?? [],
  )
  expect((yield* endpoints.addresses?.() ?? Effect.succeed([])).map((item) => item.root)).toEqual([a.root, b.root])
  const moves: Array<string | undefined> = []
  yield* endpoints.changes().pipe(
    Stream.drop(1),
    Stream.runForEach((endpoint) => Effect.sync(() => moves.push(endpoint?.root))),
    Effect.forkScoped({ startImmediately: true }),
  )
  return { endpoints, moves }
})

const at = (endpoints: PacerEndpoint.Interface) => endpoints.get().pipe(Effect.map((endpoint) => endpoint?.root))

/** A model of CPP's, as the provider builds it at `a`'s address. */
const resolved = (id: string) =>
  SessionRunnerModel.resolved(
    OpenAICompatibleResponses.configure({ apiKey: key, baseURL: `${a.root}/v1`, provider: "cliproxypacer" }).model(id),
    {
      capabilities: { tools: true, input: ["text"], output: ["text"] },
      cost: [],
      limit: { context: 200_000, output: 32_000 },
    },
  )
const model = resolved(modelID)
// A cold ask's or a move's picks, first first, as `routing.compaction_models` lists them.
const first = resolved("blocked-e2e-flash")
const second = resolved("claude-e2e-mini")
const picks = [first, second]

/** One step's request through the service's model client; its failure. */
const step = Effect.gen(function* () {
  const llm = yield* LLMClient.Service
  const failure = yield* llm
    .stream(ai.request({ model: model.model, prompt: "Hello" }))
    .pipe(Stream.runDrain, Effect.flip, Effect.option, Effect.map(Option.getOrUndefined))
  if (!(failure instanceof AIError)) return yield* Effect.die(new Error("the step did not fail"))
  return failure
})

const input = (failure: AIError) => ({
  cause: failure,
  error: toSessionError(failure),
  agent: Agent.defaultID,
  model: model.ref,
  hook: () => Effect.void,
  retry: SessionRunnerRetry.isRetryable(failure),
})

describe("an answered 503 of CPP's pair", () => {
  for (const [name, answer] of [
    ["CPP's no_reachable_account", blocked],
    ["the 'CPP is down: no account … can be reached from here' before it", blockedBefore],
  ] as const)
    it.live(`${name} is a wait for the model at its Retry-After, and moves nothing`, () =>
      Effect.gen(function* () {
        const pair = yield* paired
        a.state.answer = answer
        b.state.answer = answer
        const decide = yield* SessionRunnerRetry.policy(Session.ID.make("ses_blocked"), undefined, pair.endpoints)
        for (let i = 0; i < 5; i++) {
          const decision = yield* decide(input(yield* step))
          expect(decision).toMatchObject({ retry: true, delay: retryAfter, login: model.ref })
        }
        expect(yield* at(pair.endpoints)).toBe(a.root)
        expect(pair.moves).toEqual([])
        expect([a.state.requests, b.state.requests]).toEqual([5, 0])
        // Not even asked whether the other instance answers.
        expect(b.state.health).toBe(0)
      }),
    )

  it.effect("'CPP is down' from both instances moves once, then waits its Retry-After where it is", () =>
    Effect.gen(function* () {
      const pair = yield* paired
      a.state.answer = down
      b.state.answer = down
      const decide = yield* SessionRunnerRetry.policy(Session.ID.make("ses_down"), undefined, pair.endpoints)

      // The move, and the step at the other address at once.
      expect(yield* decide(input(yield* step))).toMatchObject({ retry: true, delay: 0 })
      expect(yield* at(pair.endpoints)).toBe(b.root)
      for (let i = 0; i < 4; i++) {
        const decision = yield* decide(input(yield* step))
        expect(decision.retry).toBe(true)
        expect(decision.retry && decision.delay).toBeGreaterThanOrEqual(retryAfter)
        if (decision.retry) yield* TestClock.adjust(i === 0 ? retryAfter - 1 : 0)
      }
      expect(pair.moves).toEqual([b.root])
      expect([a.state.requests, b.state.requests]).toEqual([1, 4])

      // A Retry-After later it may move again, once.
      yield* TestClock.adjust(1)
      expect(yield* decide(input(yield* step))).toMatchObject({ retry: true, delay: 0 })
      expect(yield* decide(input(yield* step))).toMatchObject({ retry: true })
      expect(pair.moves).toEqual([b.root, a.root])
    }),
  )
})

/** What `body` writes to the log at a warning or an info, each a message with its fields. */
const logged = <A, E, R>(body: (lines: Array<ReadonlyArray<unknown>>) => Effect.Effect<A, E, R>) => {
  const lines: Array<ReadonlyArray<unknown>> = []
  const logger = Logger.make(({ message }) => {
    if (Array.isArray(message)) lines.push(message)
  })
  return body(lines).pipe(Effect.provide(Logger.layer([logger])))
}
const fields = (lines: Array<ReadonlyArray<unknown>>, message: string) =>
  lines.filter((line) => line[0] === message).map((line) => line[1])

const settle = Effect.gen(function* () {
  for (let i = 0; i < 20; i++) yield* Effect.yieldNow
})

// The deploy of 23 Dec 2026: one side stopped while a step began, another call moved the endpoint, and the step waited
// out the stopped side's `Retry-After` of 30 s, though the side it would have gone to was answering (task fhkbdsx0jmhd).
describe("a step whose side of the pair stops as it begins", () => {
  it.effect("goes to the other side at once when another call moved the endpoint before its failure was read", () =>
    logged((lines) =>
      Effect.gen(function* () {
        const pair = yield* paired
        a.state.answer = down
        const failure = yield* step
        // Another chat's call, a read or a step, met the stopped side first.
        const home = yield* pair.endpoints.get()
        expect(yield* pair.endpoints.failover?.(home) ?? Effect.succeed(false)).toBe(true)
        const decide = yield* SessionRunnerRetry.policy(Session.ID.make("ses_moved"), undefined, pair.endpoints)
        expect(yield* decide(input(failure))).toMatchObject({ retry: true, delay: 0 })
        expect(yield* at(pair.endpoints)).toBe(b.root)
        expect(pair.moves).toEqual([b.root])
        expect(fields(lines, "CLIProxyPacer is called at another address")).toMatchObject([
          { from: a.root, to: b.root },
        ])
        expect(fields(lines, "a model request failed and is sent again")).toMatchObject([
          { sessionID: "ses_moved", sent: a.root, now: b.root, waitMs: 0 },
        ])
      }),
    ),
  )

  for (const [name, transport, scheme] of [
    ["refuses its connection", "http", "http"],
    ["closes its WebSocket", "websocket", "ws"],
  ] as const)
    it.effect(`and when the stopped side ${name}`, () =>
      Effect.gen(function* () {
        const pair = yield* paired
        const failure = new AIError({
          reason: new TransportError({
            message: "Unable to connect",
            transport,
            operation: "request",
            code: "ECONNREFUSED",
            url: `${a.root.replace("http", scheme)}/v1/responses`,
          }),
        })
        expect(yield* pair.endpoints.failover?.() ?? Effect.succeed(false)).toBe(true)
        const decide = yield* SessionRunnerRetry.policy(Session.ID.make("ses_refused"), undefined, pair.endpoints)
        expect(yield* decide(input(failure))).toMatchObject({ retry: true, delay: 0 })
        expect(pair.moves).toEqual([b.root])
      }),
    )

  it.effect("and so do all that fail together", () =>
    Effect.gen(function* () {
      const pair = yield* paired
      a.state.answer = down
      const failures = [yield* step, yield* step, yield* step]
      const decisions = yield* Effect.forEach(
        failures,
        (failure, index) =>
          Effect.gen(function* () {
            const id = Session.ID.make(`ses_together_${index}`)
            return yield* (yield* SessionRunnerRetry.policy(id, undefined, pair.endpoints))(input(failure))
          }),
        { concurrency: "unbounded" },
      )
      expect(decisions.map((decision) => decision.retry && decision.delay)).toEqual([0, 0, 0])
      expect(pair.moves).toEqual([b.root])
    }),
  )

  it.effect("says in the log why it waits, when the side it moved to is down too", () =>
    logged((lines) =>
      Effect.gen(function* () {
        const pair = yield* paired
        a.state.answer = down
        b.state.answer = down
        const decide = yield* SessionRunnerRetry.policy(Session.ID.make("ses_stays"), undefined, pair.endpoints)
        expect(yield* decide(input(yield* step))).toMatchObject({ retry: true, delay: 0 })
        const decision = yield* decide(input(yield* step))
        expect(decision).toMatchObject({ retry: true, outageAt: b.root })
        expect(decision.retry && decision.delay).toBeGreaterThanOrEqual(retryAfter)
        expect(fields(lines, "a model request failed and is sent again").at(-1)).toMatchObject({
          sent: b.root,
          now: b.root,
          waitMs: retryAfter,
          reason: "Retry-After",
          status: 503,
          error: "CPP is down: the active instance cannot be reached",
        })
        expect(fields(lines, "CLIProxyPacer stays at its address after an outage")).toEqual([
          { address: b.root, reason: "moved less than 30 s ago" },
        ])
      }),
    ),
  )

  it.effect("ends its wait once another call finds the other side answering", () =>
    logged((lines) =>
      Effect.gen(function* () {
        const pair = yield* paired
        a.state.answer = down
        b.state.away = true
        const continuity = yield* SessionContinuity.Service.pipe(Effect.provide(SessionContinuity.noopLayer))
        const id = Session.ID.make("ses_waits")
        const retry = yield* SessionRunnerRetry.make(yield* Bus.Service, continuity, id, 1, undefined, pair.endpoints)
        const failure = yield* step
        const decision = yield* retry.decide(input(failure))
        if (!decision.retry) return yield* Effect.die(new Error("no retry"))
        expect(decision).toMatchObject({ delay: retryAfter, outageAt: a.root })
        expect(fields(lines, "CLIProxyPacer stays at its address after an outage")).toEqual([
          { address: a.root, reason: "no other address answers" },
        ])
        const fiber = yield* retry
          .wait({ decision, assistantMessageID: SessionMessage.ID.create(), error: toSessionError(failure) })
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* settle
        yield* TestClock.adjust(5_000)
        expect(fiber.pollUnsafe()).toBeUndefined()
        b.state.away = false
        expect(yield* pair.endpoints.failover?.() ?? Effect.succeed(false)).toBe(true)
        yield* Effect.promise(() => Bun.sleep(20))
        expect(fiber.pollUnsafe()).toBeDefined()
      }),
    ),
  )

  it.effect("ends the wait a restart took up, too", () =>
    Effect.gen(function* () {
      const pair = yield* paired
      const continuity = yield* SessionContinuity.Service.pipe(Effect.provide(SessionContinuity.noopLayer))
      const id = Session.ID.make("ses_resumes")
      const rest = {
        kind: "retry" as const,
        step: 1,
        assistantMessageID: SessionMessage.ID.create(),
        mode: "retry" as const,
        attempt: 2,
        timeouts: 0,
        outageSince: 0,
        at: retryAfter,
        error: { type: "provider.internal" as const, message: "CPP is down" },
      }
      const retry = yield* SessionRunnerRetry.make(yield* Bus.Service, continuity, id, 1, rest, pair.endpoints)
      const fiber = yield* retry.resume(rest).pipe(Effect.forkChild({ startImmediately: true }))
      yield* Effect.promise(() => Bun.sleep(20))
      expect(fiber.pollUnsafe()).toBeUndefined()
      expect(yield* pair.endpoints.failover?.() ?? Effect.succeed(false)).toBe(true)
      yield* Effect.promise(() => Bun.sleep(20))
      expect(fiber.pollUnsafe()).toBeDefined()
    }),
  )
})

const user = (text: string) =>
  SessionMessage.User.make({
    id: SessionMessage.ID.create(),
    type: "user",
    text,
    time: { created: DateTime.makeUnsafe(0) },
  })
const assistant = (text: string) =>
  Schema.decodeUnknownSync(SessionMessage.Assistant)({
    id: SessionMessage.ID.create(),
    type: "assistant",
    agent: Agent.defaultID,
    model: model.ref,
    content: [{ type: "text", text }],
    tokens: { input: 2_000, output: 100, reasoning: 0, cache: { read: 0, write: 0 } },
    time: { created: 0, completed: 1 },
  })

/** A stored chat of two exchanges on the model, and the context a compaction of it gets. */
const chat = Effect.fnUntraced(function* (name: string) {
  const id = Session.ID.make(`ses_answered_${name}`)
  const db = (yield* Database.Service).db
  yield* db
    .insert(ProjectTable)
    .values({ id: Project.ID.global, worktree: AbsolutePath.make("/project"), sandboxes: [] })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* db
    .insert(SessionTable)
    .values({ id, project_id: Project.ID.global, slug: id, directory: "/project", title: id, version: "test" })
    .run()
    .pipe(Effect.orDie)
  const messages = [
    user("Plan a dark mode."),
    assistant("Here is a five-step plan."),
    user("Now list three risks."),
    assistant("Missed styles, contrast, preference behaviour."),
  ]
  yield* db
    .insert(SessionMessageTable)
    .values(
      messages.map((message, index) => {
        const { id: messageID, type, ...data } = Schema.encodeSync(SessionMessage.Info)(message)
        return { id: SessionMessage.ID.make(messageID), session_id: id, type, seq: index + 1, time_created: 0, data }
      }),
    )
    .run()
    .pipe(Effect.orDie)
  yield* Bus.reserveSequence(db, id, messages.length)
  const session = yield* (yield* SessionStore.Service).get(id)
  if (!session) return yield* Effect.die(`session missing: ${id}`)
  return {
    session,
    messages,
    model,
    agent: { id: Agent.defaultID, info: Agent.Info.default(Agent.defaultID) },
    initial: [{ key: Instructions.Key.make("test/session"), text: "Session instructions" }],
    tools: { definitions: [], execute: () => Effect.die("Compaction must not execute tools") },
  }
})

describe("a compaction openforge writes on a model CPP refuses", () => {
  it.live("the cold ask's, on its pick, fails after one request, so the step goes on without it", () =>
    Effect.gen(function* () {
      const pair = yield* paired
      a.state.answer = blockedBefore
      b.state.answer = blockedBefore
      const compaction = yield* SessionCompaction.Service
      const context = yield* chat("cold")
      const result = yield* compaction
        .compact({ reason: "cold", context, models: [model.ref] })
        .pipe(Effect.timeout("5 seconds"), Effect.exit)
      expect(result._tag).toBe("Success")
      expect(result._tag === "Success" && result.value.status).toBe("failed")
      expect([a.state.requests, b.state.requests]).toEqual([1, 0])
      expect(pair.moves).toEqual([])
    }),
  )

  for (const [name, answer] of [
    ["no account reachable", blockedBefore],
    ["CPP down", down],
  ] as const)
    it.live(`an automatic one waits out '${name}' at its Retry-After, without trading addresses`, () =>
      Effect.gen(function* () {
        const pair = yield* paired
        a.state.answer = answer
        b.state.answer = answer
        const compaction = yield* SessionCompaction.Service
        const context = yield* chat(`auto_${name.replaceAll(" ", "_")}`)
        const fiber = yield* compaction
          .compact({ reason: "auto", context, estimate: { measured: 190_000, estimated: 0 } })
          .pipe(Effect.forkChild({ startImmediately: true }))
        yield* Effect.promise(() => Bun.sleep(1_000))
        // One request, or one at each address for CPP down's single move; then the wait of 30 s.
        expect(a.state.requests + b.state.requests).toBe(answer === down ? 2 : 1)
        expect(pair.moves).toEqual(answer === down ? [b.root] : [])
        yield* Fiber.interrupt(fiber)
      }),
    )
})

describe("a compaction openforge writes while no address answers", () => {
  it.live("goes on as soon as another call finds the other side answering", () =>
    Effect.gen(function* () {
      const pair = yield* paired
      a.state.answer = down
      b.state.away = true
      const compaction = yield* SessionCompaction.Service
      const context = yield* chat("other_side")
      const fiber = yield* compaction
        .compact({ reason: "auto", context, estimate: { measured: 190_000, estimated: 0 } })
        .pipe(Effect.forkChild({ startImmediately: true }))
      while (b.state.health === 0) yield* Effect.promise(() => Bun.sleep(10))
      yield* Effect.promise(() => Bun.sleep(100))
      expect([a.state.requests, b.state.requests]).toEqual([1, 0])
      b.state.away = false
      expect(yield* pair.endpoints.failover?.() ?? Effect.succeed(false)).toBe(true)
      expect((yield* Fiber.join(fiber).pipe(Effect.timeout("4 seconds"))).status).toBe("completed")
      expect([a.state.requests, b.state.requests]).toEqual([1, 1])
    }),
  )
})

// CPP's answers when the first pick's last login went busy between its ask and the summary (task r81s5r56h94w; run
// "mixed" of run/evidence/no-reachable/live, where 0.0.77 skipped the summary instead of trying the ask's second model).
const noLogin = refusal(
  `auth_unavailable: no auth available (providers=deepseek, model=${first.ref.id})`,
  "internal_server_error",
)
const noReachable = refusal(
  `no_reachable_account: No account for ${first.ref.id} can be reached from here: its proxy home cannot be reached from here: refused`,
  "internal_server_error",
)
// Every login of the first pick at its quota: CPP's 429 `model_cooldown` as its Messages route gives it, the message
// alone (`errors.rs`); live in run/evidence/r81s5r56h94w/live/before, where 0.0.110 waited out its Retry-After.
const quota = () =>
  new Response(
    JSON.stringify({
      type: "error",
      error: {
        type: "rate_limit_error",
        message: `All credentials for model ${first.ref.id} are cooling down via provider claude (last error: rate_limit_error: This request would exceed your account's rate limit.)`,
      },
    }),
    { status: 429, headers: { "content-type": "application/json", "retry-after": "619" } },
  )

/** The chat's latest compaction, as stored. */
const stored = Effect.fnUntraced(function* (sessionID: Session.ID) {
  const compaction = (yield* (yield* SessionStore.Service).context(sessionID)).findLast(
    (message) => message.type === "compaction",
  )
  if (compaction === undefined) return yield* Effect.die("no compaction")
  return compaction
})

describe("a move or cold ask whose first pick CPP refuses for want of a login", () => {
  for (const [why, answer] of [
    ["no free login", noLogin],
    ["no login it can reach", noReachable],
    ["every login at its quota", quota],
  ] as const)
    for (const reason of ["cold", "move"] as const)
      it.live(`a ${reason} ask's summary goes to its next pick on '${why}', at once`, () =>
        Effect.gen(function* () {
          const pair = yield* paired
          a.state.answer = (id) => (id === first.ref.id ? answer() : undefined)
          const compaction = yield* SessionCompaction.Service
          const context = yield* chat(`next_${reason}_${why.replaceAll(" ", "_")}`)
          const result = yield* compaction
            .compact({ reason, context, models: picks.map((pick) => pick.ref) })
            .pipe(Effect.timeout("5 seconds"))
          expect(result.status).toBe("completed")
          // Each pick once, the first refused, then the second writes it.
          expect(a.state.seen).toEqual([`/v1/responses ${first.ref.id}`, `/v1/responses ${second.ref.id}`])
          expect(yield* stored(context.session.id)).toMatchObject({
            status: "completed",
            summary,
            model: { id: second.ref.id },
          })
          expect(b.state.requests).toBe(0)
          expect(pair.moves).toEqual([])
        }),
      )

  it.live("where CPP writes it, its refusal of the first pick hands the summary to CPP on the next", () =>
    Effect.gen(function* () {
      const pair = yield* paired
      writer.current = { by: "cliproxypacer" }
      a.state.answer = (id) => (id === first.ref.id ? noLogin() : undefined)
      const compaction = yield* SessionCompaction.Service
      const context = yield* chat("next_cpp_writer")
      const result = yield* compaction
        .compact({ reason: "cold", context, models: picks.map((pick) => pick.ref) })
        .pipe(Effect.timeout("5 seconds"))
      expect(result.status).toBe("completed")
      // CPP refuses the first pick, and so does openforge's own request for it, its fallback; CPP writes on the second.
      expect(a.state.seen).toEqual([
        `/v1/responses/compact ${first.ref.id}`,
        `/v1/responses ${first.ref.id}`,
        `/v1/responses/compact ${second.ref.id}`,
      ])
      expect(yield* stored(context.session.id)).toMatchObject({
        status: "completed",
        summary: cppSummary,
        model: { id: second.ref.id },
        writer: { by: "cliproxypacer", cold: true },
      })
      expect(pair.moves).toEqual([])
    }),
  )

  for (const by of ["openforge", "cliproxypacer"] as const)
    it.live(`every pick refused (${by} writing): each is tried once, then it fails at once, as before`, () =>
      Effect.gen(function* () {
        const pair = yield* paired
        writer.current = { by }
        a.state.answer = () => noLogin()
        const compaction = yield* SessionCompaction.Service
        const context = yield* chat(`every_pick_${by}`)
        const result = yield* compaction
          .compact({ reason: "cold", context, models: picks.map((pick) => pick.ref) })
          .pipe(Effect.timeout("5 seconds"))
        // Failed, not waited out: the runner sends the step again without the summary (`recoverAsk`).
        expect(result.status).toBe("failed")
        expect(a.state.seen).toEqual(
          picks.flatMap((pick) =>
            by === "cliproxypacer"
              ? [`/v1/responses/compact ${pick.ref.id}`, `/v1/responses ${pick.ref.id}`]
              : [`/v1/responses ${pick.ref.id}`],
          ),
        )
        expect(yield* stored(context.session.id)).toMatchObject({ status: "failed" })
        expect(b.state.requests).toBe(0)
        expect(pair.moves).toEqual([])
      }),
    )
})
