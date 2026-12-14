import fs from "fs"
import os from "os"
import path from "path"
import { afterAll, afterEach, beforeEach, describe, expect } from "bun:test"
import { AIError, ai, LLMClient } from "@opencode/ai/effect"
import { OpenAICompatibleResponses } from "@opencode/ai/providers"
import { Agent } from "@opencode/core/agent"
import { Bus } from "@opencode/core/bus"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { llmClient } from "@opencode/core/effect/app-node-platform"
import { Watcher } from "@opencode/core/filesystem/watcher"
import { MemoryClient } from "@opencode/core/memory/client"
import { PacerAnswers } from "@opencode/core/pacer/answers"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerHttp } from "@opencode/core/pacer/http"
import { PacerRoute } from "@opencode/core/pacer/route"
import { ServiceClient } from "@opencode/core/service-client"
import { Session } from "@opencode/core/session"
import { SessionRunnerModel } from "@opencode/core/session/runner/model"
import { SessionRunnerRetry } from "@opencode/core/session/runner/retry"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { WellKnown } from "@opencode/core/wellknown"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Duration, Effect, Exit, Fiber, Option, Stream } from "effect"
import { TestClock } from "effect/testing"
import { emptyWellknownNode } from "../fixture/config-nodes"
import { testEffect } from "../lib/effect"

// One address of CPP's pair that takes a connection and answers nothing on it: a CPP before 2026-12-14 while its store
// upgrade ran (6 minutes on cpp-a), which held openforge's requests unanswered until it ended, since nothing refused
// them or said "CPP is down". A model request with no answer has its address's `/healthz` probed after
// `PacerRoute.PROBE_AFTER`, and moves when the probe goes unanswered; one CPP holds in its pacing queue stays, since
// that CPP answers the probe. Memory's reads move on a refused connection, "CPP is down", and a timeout whose probe goes
// unanswered. Synthetic: no real address, account or key.
const key = "k-unanswered"
const modelID = "gpt-unanswered"

type Mode = "up" | "silent" | "pacing" | "down"

/**
 * One instance of the pair. `silent` answers nothing, `/healthz` included; `pacing` holds model requests and memory
 * until `release`, while `/healthz` answers; `down` answers everything with CPP's "CPP is down".
 */
const instance = (name: string) => {
  const held: Array<() => void> = []
  const state = { mode: "up" as Mode, requests: 0, health: 0, memory: 0 }
  const hold = () => new Promise<void>((resolve) => held.push(resolve))
  const server = Bun.serve({
    port: 0,
    hostname: "127.0.0.1",
    idleTimeout: 0,
    fetch: async (request) => {
      const url = new URL(request.url)
      if (url.pathname === "/healthz") {
        state.health++
        if (state.mode === "silent") await hold()
        return new Response("ok")
      }
      if (url.pathname.startsWith("/pacer/v1/memory/")) state.memory++
      if (url.pathname === "/v1/responses") state.requests++
      if (state.mode === "silent") {
        await hold()
        return new Response("gone", { status: 500 })
      }
      if (state.mode === "down")
        return Response.json(
          {
            error: {
              message: "CPP is down: this server is starting (a restart or an upgrade); retry in a moment",
              type: "server_error",
              code: "cpp_down",
            },
          },
          { status: 503, headers: { "retry-after": "30" } },
        )
      if (state.mode === "pacing") await hold()
      if (url.pathname.startsWith("/pacer/v1/memory/")) return Response.json({ check: `answered by ${name}` })
      if (url.pathname !== "/v1/responses") return new Response("not found", { status: 404 })
      return new Response(
        [
          { type: "response.output_item.added", item: { type: "message", id: "msg_1" } },
          { type: "response.output_text.delta", item_id: "msg_1", delta: `answered by ${name}` },
          { type: "response.completed", response: { id: "resp_1", usage: { input_tokens: 4, output_tokens: 2 } } },
        ]
          .map((event) => `event: ${event.type}\ndata: ${JSON.stringify(event)}\n\n`)
          .join(""),
        { headers: { "content-type": "text/event-stream" } },
      )
    },
  })
  return {
    state,
    server,
    root: `http://127.0.0.1:${server.port}`,
    /** Ends what it holds. */
    release: () => held.splice(0).forEach((resolve) => resolve()),
  }
}
const a = instance("a")
const b = instance("b")
// An address nothing listens on any more: its connections are refused, as a stopped CPP's are.
const gone = Bun.serve({ port: 0, hostname: "127.0.0.1", fetch: () => new Response("ok") })
const goneRoot = `http://127.0.0.1:${gone.port}`
gone.stop(true)

// CPP set up in global config at the address a test names first.
const root = fs.mkdtempSync(path.join(os.tmpdir(), "unanswered-"))
const setUp = (home: string) => {
  fs.mkdirSync(path.join(root, "config"), { recursive: true })
  fs.writeFileSync(
    path.join(root, "config", "opencode.json"),
    JSON.stringify({ providers: { cliproxypacer: { settings: { baseURL: `${home}/v1`, apiKey: key } } } }),
  )
}
beforeEach(() => setUp(a.root))
afterEach(() => {
  for (const item of [a, b]) {
    item.release()
    Object.assign(item.state, { mode: "up", requests: 0, health: 0, memory: 0 })
  }
})
afterAll(() => {
  a.server.stop(true)
  b.server.stop(true)
  fs.rmSync(root, { recursive: true, force: true })
})

const it = testEffect(
  AppNodeBuilder.build(
    LayerNode.group([Database.node, Bus.node, PacerEndpoint.node, PacerHttp.node, MemoryClient.node, llmClient]),
    [
      // The model client as the service runs it.
      llmClient.replace(ServiceClient.llm()),
      PacerEndpoint.node.replace(PacerEndpoint.configured({ system: false })),
      Global.node.replace(Global.layerWith({ config: path.join(root, "config"), home: path.join(root, "home") })),
      WellKnown.node.replace(emptyWellknownNode),
      Watcher.node.replace(Watcher.testLayer),
    ],
  ),
)

/** The endpoint at its set-up address, with the pair's addresses `roots` as capabilities name them; its moves. */
const paired = (...roots: string[]) =>
  Effect.gen(function* () {
    const endpoints = yield* PacerEndpoint.Service
    const home = yield* endpoints.get()
    if (!home || !endpoints.learn) return yield* Effect.die(new Error("CPP is not set up"))
    yield* endpoints.learn(
      home,
      PacerEndpoint.addressesOf(roots.map((url, index) => ({ url, instance: String(index), active: index === 0 }))) ??
        [],
    )
    const moves: Array<string | undefined> = []
    yield* endpoints.changes().pipe(
      Stream.drop(1),
      Stream.runForEach((endpoint) => Effect.sync(() => moves.push(endpoint?.root))),
      Effect.forkScoped({ startImmediately: true }),
    )
    return { endpoints, moves, at: () => endpoints.get().pipe(Effect.map((endpoint) => endpoint?.root)) }
  })

/** Real time passing, for the local servers, while the test clock stands. */
const real = (ms: number) => Effect.promise(() => Bun.sleep(ms))

const model = SessionRunnerModel.resolved(
  OpenAICompatibleResponses.configure({ apiKey: key, baseURL: `${a.root}/v1`, provider: "cliproxypacer" }).model(
    modelID,
  ),
  {
    capabilities: { tools: true, input: ["text"], output: ["text"] },
    cost: [],
    limit: { context: 200_000, output: 32_000 },
  },
)

/** One step's request through the service's model client: its exit. */
const step = Effect.gen(function* () {
  const llm = yield* LLMClient.Service
  return yield* llm.stream(ai.request({ model: model.model, prompt: "Hello" })).pipe(Stream.runDrain, Effect.exit)
})

const input = (failure: AIError) => ({
  cause: failure,
  error: toSessionError(failure),
  agent: Agent.defaultID,
  model: model.ref,
  hook: () => Effect.void,
  retry: SessionRunnerRetry.isRetryable(failure),
})

describe("a model request CPP does not answer", () => {
  it.effect("on an address that answers nothing, is probed after 15 s, fails as an outage, and moves", () =>
    Effect.gen(function* () {
      const pair = yield* paired(a.root, b.root)
      a.state.mode = "silent"
      const decide = yield* SessionRunnerRetry.policy(Session.ID.make("ses_silent"), undefined, pair.endpoints)
      const sent = yield* step.pipe(Effect.forkChild({ startImmediately: true }))
      yield* real(300)
      expect([a.state.requests, a.state.health]).toEqual([1, 0])
      // Just short of the probe: nothing asked yet.
      yield* TestClock.adjust(Duration.toMillis(PacerRoute.PROBE_AFTER) - 1)
      yield* real(100)
      expect(a.state.health).toBe(0)
      yield* TestClock.adjust(1)
      yield* real(300)
      expect(a.state.health).toBe(1)
      // The probe goes unanswered for its 2 s: the request fails as an outage, and its retry moves to `b` at once.
      yield* TestClock.adjust(PacerEndpoint.PROBE_TIMEOUT)
      const exit = yield* Fiber.join(sent)
      const failure = Exit.isFailure(exit) ? Option.getOrUndefined(Exit.findErrorOption(exit)) : undefined
      if (!(failure instanceof AIError)) return yield* Effect.die(new Error(`the request did not fail: ${exit}`))
      expect(PacerAnswers.outage(model.ref, failure)).toBe(true)
      expect(yield* decide(input(failure))).toMatchObject({ retry: true, delay: 0 })
      expect(yield* pair.at()).toBe(b.root)
      expect(Exit.isSuccess(yield* step)).toBe(true)
      expect([a.state.requests, b.state.requests]).toEqual([1, 1])
      expect(pair.moves).toEqual([b.root])
    }),
  )

  it.effect("held in CPP's pacing queue, is probed every 15 s and waits on where it is, never moving", () =>
    Effect.gen(function* () {
      const pair = yield* paired(a.root, b.root)
      a.state.mode = "pacing"
      const sent = yield* step.pipe(Effect.forkChild({ startImmediately: true }))
      yield* real(300)
      for (const probes of [1, 2, 3]) {
        yield* TestClock.adjust(PacerRoute.PROBE_AFTER)
        yield* real(300)
        expect(a.state.health).toBe(probes)
        expect(sent.pollUnsafe()).toBeUndefined()
      }
      a.release()
      expect(Exit.isSuccess(yield* Fiber.join(sent))).toBe(true)
      expect([a.state.requests, b.state.requests, b.state.health]).toEqual([1, 0, 0])
      expect(pair.moves).toEqual([])
    }),
  )

  it.effect("on CPP alone, with no other address to move to, is not probed", () =>
    Effect.gen(function* () {
      yield* paired(a.root)
      a.state.mode = "pacing"
      const sent = yield* step.pipe(Effect.forkChild({ startImmediately: true }))
      yield* real(300)
      yield* TestClock.adjust(PacerRoute.PROBE_AFTER)
      yield* real(300)
      expect(a.state.health).toBe(0)
      a.release()
      expect(Exit.isSuccess(yield* Fiber.join(sent))).toBe(true)
    }),
  )
})

/** Memory's read of a chat's place, as a chat's start asks it: its answer, or its failure's tag. */
const memoryRead = (timeout: Duration.Input = "500 millis") =>
  Effect.gen(function* () {
    const memory = yield* MemoryClient.Service
    return yield* memory.chat("project", { timeout }).pipe(
      Effect.map((answer) => answer.check),
      Effect.catch((error) => Effect.succeed(error._tag)),
    )
  })

describe("memory's read on an address that is away", () => {
  for (const [name, mode] of [
    ["answers 'CPP is down'", "down"],
    ["answers nothing, its /healthz neither", "silent"],
  ] as const)
    it.live(`moves to the other address when it ${name}`, () =>
      Effect.gen(function* () {
        const pair = yield* paired(a.root, b.root)
        a.state.mode = mode
        expect(yield* memoryRead()).toBe("answered by b")
        expect(yield* pair.at()).toBe(b.root)
        expect([a.state.memory, b.state.memory]).toEqual([1, 1])
      }),
    )

  describe("set up at an address that refuses connections", () => {
    beforeEach(() => setUp(goneRoot))
    it.live("moves to the other address", () =>
      Effect.gen(function* () {
        const pair = yield* paired(goneRoot, b.root)
        expect(yield* memoryRead()).toBe("answered by b")
        expect(yield* pair.at()).toBe(b.root)
      }),
    )
  })

  it.live("stays where it is when only the read is slow and the address answers its /healthz", () =>
    Effect.gen(function* () {
      const pair = yield* paired(a.root, b.root)
      a.state.mode = "pacing"
      expect(yield* memoryRead()).toBe("MemoryClient.Unavailable")
      expect(yield* pair.at()).toBe(a.root)
      expect([a.state.health, b.state.memory]).toEqual([1, 0])
      expect(pair.moves).toEqual([])
    }),
  )
})
