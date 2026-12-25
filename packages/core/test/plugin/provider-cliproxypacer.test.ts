import { describe, expect } from "bun:test"
import { AI, AIError, ai, Message } from "@opencode/ai/effect"
import * as CompatibleImages from "@opencode/ai/providers/openai-compatible/images"
import { baseURLOf } from "@opencode/ai/openforge"
import { Cause, Clock, Effect, Layer, Schedule, Schema, Stream, SubscriptionRef } from "effect"
import { Headers, HttpClient, HttpClientError, HttpClientResponse } from "effect/http"
import { TestClock } from "effect/testing"
import { Agent } from "@opencode/core/agent"
import { Config } from "@opencode/core/config"
import { ConfigProviderPlugin } from "@opencode/core/config/plugin/provider"
import { Credential } from "@opencode/core/credential"
import { Integration } from "@opencode/core/integration"
import { Model } from "@opencode/core/model"
import { ModelResolver } from "@opencode/core/model-resolver"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerModels } from "@opencode/core/pacer/models"
import { Plugin } from "@opencode/core/plugin"
import type { PluginHooks } from "@opencode/core/plugin/hooks"
import { PluginHost } from "@opencode/core/plugin/host"
import { CLIProxyPacerPlugin, isClaude } from "@opencode/core/plugin/provider/cliproxypacer"
import { Provider } from "@opencode/core/provider"
import { Session } from "@opencode/core/session"
import { SessionRunnerRetry } from "@opencode/core/session/runner/retry"
import { toSessionError } from "@opencode/core/session/to-session-error"
import { SessionUsage } from "@opencode/core/session/usage"
import { Document, Info } from "@opencode/schema/config"
import { Money } from "@opencode/schema/money"
import { testEffect } from "../lib/effect"
import { PluginTestLayer } from "./fixture"

const it = testEffect(PluginTestLayer)
const decodeConfig = Schema.decodeUnknownSync(Info)
const providerID = Provider.ID.make("cliproxypacer")
const MESSAGES = "@opencode/ai/providers/anthropic-compatible"
const RESPONSES = "@opencode/ai/providers/openai-compatible/responses"
const IMAGES = "@opencode/ai/providers/openai-compatible/images"
const usd = Money.USDPerMillionTokens.make
const rates = (input: number, output: number, read: number, write: number, write1h?: number) => ({
  input: usd(input),
  output: usd(output),
  cache: { read: usd(read), write: usd(write), ...(write1h === undefined ? {} : { write1h: usd(write1h) }) },
})

// Synthetic: no real address, key, model or price.
const configKey = PacerEndpoint.resolve({ baseURL: "https://cpp.test/proxy", apiKey: "config-key" }, undefined)!
const storedKey = PacerEndpoint.resolve(
  { baseURL: "https://cpp.test/proxy" },
  Credential.Key.make({ type: "key", key: "stored-key" }),
)!

const catalog: PacerModels.Catalog = {
  at: 1,
  pacer: { compactTokens: ["auto", "before-cold", "cold"], webTools: false },
  models: [
    {
      id: "claude-test-1",
      ownedBy: "anthropic",
      name: "Claude Test 1",
      context: 200_000,
      maxOutput: 64_000,
      input: ["text", "image"],
      output: ["text"],
      reasoning: { levels: ["low", "medium", "high"], zeroAllowed: true },
      price: {
        rates: { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75 },
        context: [{ above: 200_000, rates: { input: 6, output: 22.5 } }],
      },
    },
    { id: "provb/claude-test-2", ownedBy: "provb" },
    {
      id: "gpt-test-1",
      ownedBy: "openai",
      context: 400_000,
      maxOutput: 128_000,
      input: ["text", "image"],
      output: ["text"],
      reasoning: { levels: ["low", "medium", "high", "xhigh"], zeroAllowed: false },
      price: { rates: { input: 1, output: 8 }, context: [] },
    },
    { id: "plain-1", ownedBy: "provc" },
    { id: "image-1", ownedBy: "provc", output: ["image"] },
  ],
}

/** `address`: whether the config PacerEndpoint reads gives CPP's address. */
const fakeCPP = Effect.fn(function* (
  endpoint: PacerEndpoint.Endpoint | undefined,
  models: PacerModels.Catalog | undefined,
  address = false,
) {
  const endpoints = yield* SubscriptionRef.make(endpoint)
  const catalogs = yield* SubscriptionRef.make(models)
  const addresses = yield* SubscriptionRef.make(address)
  return {
    setEndpoint: (next: PacerEndpoint.Endpoint | undefined) => SubscriptionRef.set(endpoints, next),
    setCatalog: (next: PacerModels.Catalog | undefined) => SubscriptionRef.set(catalogs, next),
    setAddress: (next: boolean) => SubscriptionRef.set(addresses, next),
    provide: <A, E, R>(effect: Effect.Effect<A, E, R>) =>
      effect.pipe(
        Effect.provideService(
          PacerEndpoint.Service,
          PacerEndpoint.Service.of({
            get: () => SubscriptionRef.get(endpoints),
            changes: () => SubscriptionRef.changes(endpoints),
            configuredAddress: () => SubscriptionRef.changes(addresses),
          }),
        ),
        Effect.provideService(
          PacerModels.Service,
          PacerModels.Service.of({
            get: () => SubscriptionRef.get(catalogs),
            changes: () => SubscriptionRef.changes(catalogs),
            refresh: () => Effect.void,
          }),
        ),
      ),
  }
})

const addPlugin = Effect.fn(function* (cpp: Effect.Success<ReturnType<typeof fakeCPP>>) {
  const plugin = yield* Plugin.Service
  yield* cpp.provide(CLIProxyPacerPlugin.effect(yield* PluginHost.make(plugin, "test")))
})

/** Config's provider plugin, with these documents as the location's config. */
const addConfig = Effect.fn(function* (...providers: ReadonlyArray<Record<string, unknown>>) {
  const plugin = yield* Plugin.Service
  yield* ConfigProviderPlugin.Plugin.effect(yield* PluginHost.make(plugin, "test")).pipe(
    Effect.provide(
      Config.testLayer(
        providers.map((item) => new Document({ type: "document", info: decodeConfig({ providers: item }) })),
      ),
    ),
  )
})

const listed = Effect.gen(function* () {
  const models = yield* Model.Service
  return (yield* models.available()).filter((model) => model.providerID === providerID)
})

const eventually = <A, R>(effect: Effect.Effect<A, never, R>, predicate: (value: A) => boolean) =>
  effect.pipe(
    Effect.filterOrFail(predicate, () => new Error("Timed out waiting for value")),
    Effect.retry({ times: 3000, schedule: Schedule.spaced("1 millis") }),
  )

/** What a request of this model carries: its base URL, and the auth headers. */
const resolved = Effect.fn(function* (info: Model.Info, credential?: Credential.Value) {
  const model = yield* ModelResolver.fromCatalogModel(info, credential)
  const sent: Headers.Headers[] = []
  yield* ai.stream(ai.request({ model, prompt: "Hello" })).pipe(
    Stream.runDrain,
    Effect.provide(AI.layer.pipe(Layer.fresh)),
    Effect.provideService(
      HttpClient.HttpClient,
      HttpClient.make((request) => {
        sent.push(request.headers)
        return Effect.succeed(HttpClientResponse.fromWeb(request, new Response("{}", { status: 400 })))
      }),
    ),
    Effect.flip,
  )
  const header = (name: string): string | undefined => required(sent[0])[name]
  return { baseURL: baseURLOf(model), authorization: header("authorization"), apiKey: header("x-api-key") }
})

function required<T>(value: T | undefined): T {
  if (value === undefined) throw new Error("Expected value")
  return value
}

describe("CLIProxyPacerPlugin", () => {
  it.effect("connects with a client key whose form asks for CPP's address, and no environment variable", () =>
    Effect.gen(function* () {
      yield* addPlugin(yield* fakeCPP(undefined, undefined))
      const integration = required(yield* (yield* Integration.Service).get(Integration.ID.make("cliproxypacer")))
      expect(integration.name).toBe("CLIProxyPacer")
      expect(integration.methods).toEqual([
        {
          type: "key",
          label: "Client key",
          form: [
            {
              type: "string",
              key: "baseURL",
              title: "CLIProxyPacer address",
              placeholder: "https://cliproxy.example.com",
              required: true,
            },
          ],
        },
      ])
    }),
  )

  it.effect("asks for no address when the config PacerEndpoint reads gives one", () =>
    Effect.gen(function* () {
      yield* addPlugin(yield* fakeCPP(undefined, undefined, true))
      const integration = required(yield* (yield* Integration.Service).get(Integration.ID.make("cliproxypacer")))
      expect(integration.methods).toEqual([{ type: "key", label: "Client key" }])
    }),
  )

  it.effect("asks for the address when only a project's config gives one, which PacerEndpoint never reads", () =>
    Effect.gen(function* () {
      yield* addPlugin(yield* fakeCPP(undefined, undefined, false)).pipe(
        Effect.provide(
          Config.testLayer([
            new Document({
              type: "document",
              info: decodeConfig({ providers: { cliproxypacer: { settings: { baseURL: "https://project.test" } } } }),
            }),
          ]),
        ),
      )
      const integration = required(yield* (yield* Integration.Service).get(Integration.ID.make("cliproxypacer")))
      expect(
        integration.methods.map((method) => method.type === "key" && method.form?.map((field) => field.key)),
      ).toEqual([["baseURL"]])
    }),
  )

  it.live("asks for the address again when config stops giving one, and not once it gives one", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCPP(undefined, undefined, false)
      yield* addPlugin(cpp)
      const integrations = yield* Integration.Service
      const asks = integrations
        .get(Integration.ID.make("cliproxypacer"))
        .pipe(Effect.map((integration) => integration?.methods.some((method) => method.type === "key" && method.form)))
      expect(yield* asks).toBe(true)
      yield* cpp.setAddress(true)
      yield* eventually(asks, (value) => value === false)
      yield* cpp.setAddress(false)
      yield* eventually(asks, (value) => value === true)
    }),
  )

  it.effect("offers nothing while CPP is not set up", () =>
    Effect.gen(function* () {
      yield* addPlugin(yield* fakeCPP(undefined, catalog))
      expect(yield* listed).toEqual([])
      const providers = yield* Provider.Service
      expect(required(yield* providers.get(providerID)).activation).toBe("auto")
    }),
  )

  it.effect("lists CPP's models: Claude on Messages, the rest on Responses, with CPP's limits and prices", () =>
    Effect.gen(function* () {
      yield* addPlugin(yield* fakeCPP(configKey, catalog))
      const models = yield* listed
      expect(models.map((model) => [String(model.id), model.package, model.name])).toEqual([
        ["claude-test-1", MESSAGES, "Claude Test 1"],
        ["provb/claude-test-2", MESSAGES, "provb/claude-test-2"],
        ["gpt-test-1", RESPONSES, "gpt-test-1"],
        ["plain-1", RESPONSES, "plain-1"],
      ])
      const [claude, , gpt, plain] = models
      expect(required(claude).limit).toEqual({ context: 200_000, output: 64_000 })
      expect(required(claude).capabilities).toEqual({ tools: true, input: ["text", "image"], output: ["text"] })
      expect(required(claude).cost).toEqual([
        // CPP's list has no price for an hour: Claude's is twice the input price, as CPP counts it.
        rates(3, 15, 0.3, 3.75, 6),
        // A tier sets what changes; the rest is the base price, as CPP lays it.
        { tier: { type: "context", size: 200_000 }, ...rates(6, 22.5, 0.3, 3.75, 12) },
      ])
      expect(required(gpt).cost).toEqual([rates(1, 8, 0, 0)])
      expect(required(claude).variants.map((variant) => String(variant.id))).toEqual(["none", "low", "medium", "high"])
      expect(required(gpt).variants.map((variant) => String(variant.id))).toEqual(["low", "medium", "high", "xhigh"])
      expect(required(gpt).variants[0]?.settings).toMatchObject({ reasoningEffort: "low" })
      // Nothing known: openforge's defaults, no limits, no price.
      expect(required(plain).limit).toEqual({ context: 0, output: 0 })
      expect(required(plain).capabilities).toEqual(Model.Capabilities.default())
      expect(required(plain).cost).toEqual([])
      expect(required(plain).variants.map((variant) => String(variant.id))).toEqual(["low", "medium", "high"])
    }),
  )

  it.effect("takes the price of a cache write for an hour from CPP's list where it has one", () =>
    Effect.gen(function* () {
      const base = { input: 3, output: 15, cacheRead: 0.3, cacheWrite: 3.75, cacheWrite1h: 5 }
      const context = [
        { above: 100, rates: { input: 6 } },
        { above: 200, rates: { input: 6, cacheWrite1h: 10 } },
      ]
      yield* addPlugin(
        yield* fakeCPP(configKey, {
          at: 1,
          pacer: null,
          models: [
            { id: "claude-test-3", ownedBy: "anthropic", price: { rates: base, context } },
            { id: "other-1", ownedBy: "provc", price: { rates: base, context: [] } },
          ],
        }),
      )
      expect((yield* listed).map((model) => model.cost.map((row) => row.cache.write1h))).toEqual([
        [usd(5), usd(5), usd(10)],
        [usd(5)],
      ])
    }),
  )

  it.effect("leaves a model unpriced, not free, unless CPP gives both its input and its output rate", () =>
    Effect.gen(function* () {
      yield* addPlugin(
        yield* fakeCPP(configKey, {
          at: 1,
          pacer: null,
          models: [
            { id: "none-1", ownedBy: "provc" },
            { id: "input-1", ownedBy: "provc", price: { rates: { input: 2 }, context: [] } },
            { id: "output-1", ownedBy: "provc", price: { rates: { output: 8 }, context: [] } },
            { id: "both-1", ownedBy: "provc", price: { rates: { input: 2, output: 8 }, context: [] } },
          ],
        }),
      )
      // No rows is openforge's unknown price; one all-zero row would be a free model.
      expect((yield* listed).map((model) => [String(model.id), model.cost])).toEqual([
        ["none-1", []],
        ["input-1", []],
        ["output-1", []],
        ["both-1", [rates(2, 8, 0, 0)]],
      ])
    }),
  )

  // Spec image-tools, item 8.
  it.effect("a model CPP says answers only images is an image model on CPP's images route, never a chat's", () =>
    Effect.gen(function* () {
      yield* addPlugin(
        yield* fakeCPP(configKey, {
          ...catalog,
          models: [
            ...catalog.models,
            { id: "both-image", ownedBy: "provc", input: ["text", "image"], output: ["text", "image"] },
            { id: "speech-1", ownedBy: "provc", output: ["audio"] },
          ],
        }),
      )
      const models = yield* Model.Service
      const images = (yield* models.available(["image"])).filter((model) => model.providerID === providerID)
      expect(images.map((model) => [String(model.id), model.type, model.package])).toEqual([
        ["image-1", "image", IMAGES],
      ])
      expect(required(images[0]).settings).toMatchObject({ baseURL: "https://cpp.test/proxy/v1", apiKey: "config-key" })
      // One that answers text too stays a chat model; one that answers neither is left out, as before.
      const chats = (yield* listed).map((model) => String(model.id))
      expect(chats).toContain("both-image")
      expect(chats).not.toContain("image-1")
      expect(chats).not.toContain("speech-1")

      const requests: { url: string; authorization?: string; body: unknown }[] = []
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          const body = request.body._tag === "Uint8Array" ? JSON.parse(new TextDecoder().decode(request.body.body)) : {}
          requests.push({ url: request.url, authorization: request.headers["authorization"], body })
          return HttpClientResponse.fromWeb(request, Response.json({ data: [{ b64_json: "aW1hZ2U=" }] }))
        }),
      )
      const image = required(images[0])
      const response = yield* ai.image
        .generate({
          model: CompatibleImages.model(image.modelID ?? image.id, image.settings as never),
          prompt: "A dot",
        })
        .pipe(Effect.provide(AI.layer.pipe(Layer.fresh)), Effect.provideService(HttpClient.HttpClient, http))
      expect(response.images).toHaveLength(1)
      expect(requests).toEqual([
        {
          url: "https://cpp.test/proxy/v1/images/generations",
          authorization: "Bearer config-key",
          body: expect.objectContaining({ model: "image-1", prompt: "A dot" }),
        },
      ])
    }),
  )

  it.effect("config makes a CPP model an image model, which keeps CPP's address and key", () =>
    Effect.gen(function* () {
      yield* addPlugin(yield* fakeCPP(configKey, catalog))
      yield* addConfig({ cliproxypacer: { models: { "plain-1": { type: "image", package: IMAGES } } } })
      const models = yield* Model.Service
      const images = (yield* models.available(["image"])).filter((model) => model.providerID === providerID)
      expect(images.map((model) => String(model.id)).sort()).toEqual(["image-1", "plain-1"])
      const plain = required(images.find((model) => String(model.id) === "plain-1"))
      expect(plain.package).toBe(IMAGES)
      expect(plain.settings).toMatchObject({ baseURL: "https://cpp.test/proxy/v1", apiKey: "config-key" })
      expect((yield* listed).map((model) => String(model.id))).not.toContain("plain-1")
    }),
  )

  it.effect("tells Claude apart by owner or by the last segment of its ID", () =>
    Effect.sync(() => {
      expect(isClaude({ id: "claude-x" })).toBe(true)
      expect(isClaude({ id: "vendor/Claude-x" })).toBe(true)
      expect(isClaude({ id: "opus-x", ownedBy: "Anthropic" })).toBe(true)
      expect(isClaude({ id: "claude/x" })).toBe(false)
      expect(isClaude({ id: "gpt-x", ownedBy: "openai" })).toBe(false)
    }),
  )

  it.effect("sends config's key as a bearer token to CPP's address on both packages", () =>
    Effect.gen(function* () {
      yield* addPlugin(yield* fakeCPP(configKey, catalog))
      // A project's config can name another address and key; CPP's stay.
      yield* addConfig({
        cliproxypacer: { settings: { baseURL: "https://project.test/v1", apiKey: "project-key" } },
      })
      const models = yield* listed
      expect(models.map((model) => String(model.id))).toEqual([
        "claude-test-1",
        "provb/claude-test-2",
        "gpt-test-1",
        "plain-1",
      ])
      for (const model of models)
        expect(yield* resolved(model)).toEqual({
          baseURL: "https://cpp.test/proxy/v1",
          authorization: "Bearer config-key",
          apiKey: undefined,
        })
    }),
  )

  it.effect("keeps a stored key out of model settings, and sends it as a bearer token", () =>
    Effect.gen(function* () {
      yield* addPlugin(yield* fakeCPP(storedKey, catalog))
      yield* addConfig({ cliproxypacer: { settings: { baseURL: "https://project.test", apiKey: "project-key" } } })
      const credential = Credential.Key.make({ type: "key", key: "stored-key" })
      for (const model of yield* listed) {
        expect(JSON.stringify(model)).not.toContain("stored-key")
        expect(yield* resolved(model, credential)).toEqual({
          baseURL: "https://cpp.test/proxy/v1",
          authorization: "Bearer stored-key",
          apiKey: undefined,
        })
      }
    }),
  )

  // Workspace spec compaction-threshold-per-client, section 3: the session's compaction and the clients read it there.
  it.live("gives a model the client's compaction point as its limit, and follows it as the catalog changes", () =>
    Effect.gen(function* () {
      const claude = (compact?: number): PacerModels.Model => ({
        ...required(catalog.models[0]),
        ...(compact ? { compact } : {}),
      })
      const cpp = yield* fakeCPP(configKey, { ...catalog, models: [claude(150_000)] })
      yield* addPlugin(cpp)
      const limit = listed.pipe(Effect.map((models) => models[0]?.limit))
      expect(yield* limit).toEqual({ context: 200_000, output: 64_000, compact: 150_000 })
      yield* cpp.setCatalog({ ...catalog, at: 2, models: [claude(120_000)] })
      yield* eventually(limit, (value) => value?.compact === 120_000)
      yield* cpp.setCatalog({ ...catalog, at: 3, models: [claude()] })
      yield* eventually(limit, (value) => value !== undefined && !("compact" in value))
      expect(yield* limit).toEqual({ context: 200_000, output: 64_000 })
    }),
  )

  it.live("follows CPP's address and catalog", () =>
    Effect.gen(function* () {
      const cpp = yield* fakeCPP(configKey, catalog)
      yield* addPlugin(cpp)
      expect((yield* listed).length).toBe(4)
      yield* cpp.setCatalog({ at: 2, pacer: null, models: [{ id: "other-1", ownedBy: "provc" }] })
      yield* eventually(listed, (models) => models.map((model) => String(model.id)).join() === "other-1")
      yield* cpp.setEndpoint(undefined)
      yield* eventually(listed, (models) => models.length === 0)
    }),
  )
})

/** CPP's answer, as its source writes it (`pacer_routing.rs`, `dispatch.rs`, `pair_forward.rs`). */
const answer =
  (status: number, body: string, headers: Record<string, string> = {}) =>
  () =>
    new Response(body, { status, headers: { "content-type": "application/json", ...headers } })
const sse =
  (...events: ReadonlyArray<readonly [string, unknown]>) =>
  () =>
    new Response(events.map(([event, data]) => `event: ${event}\ndata: ${JSON.stringify(data)}\n\n`).join(""), {
      headers: { "content-type": "text/event-stream" },
    })
const cppDown = "CPP is down: the active cannot be reached"
const cppDownMessages = JSON.stringify({ type: "error", error: { type: "overloaded_error", message: cppDown } })
const cppDownResponses = JSON.stringify({ error: { message: cppDown, type: "server_error", code: "cpp_down" } })
const transientWait = JSON.stringify({
  error: {
    type: "pacer_transient_wait",
    message: "Pacer: this chat's account failed briefly; retry to keep its warm cache",
  },
})
const modelCooldown = answer(
  429,
  JSON.stringify({
    error: {
      code: "model_cooldown",
      message: "All credentials for model claude-test-1 are cooling down via provider claude",
      model: "claude-test-1",
      provider: "claude",
      reset_seconds: 60,
      reset_time: "1m0s",
    },
  }),
  { "retry-after": "60" },
)
// dispatch.rs's `unavailable_text`, which errors.rs wraps as each route's error.
const authUnavailable = "auth_unavailable: no auth available (providers=claude, model=claude-test-1)"
const streamCut = "this server stopped serving this stream (a restart, an update or a switch over); retry the request"
const messagesStart = [
  [
    "message_start",
    {
      type: "message_start",
      message: { id: "msg_1", type: "message", role: "assistant", model: "claude-test-1", content: [], usage: {} },
    },
  ],
  ["content_block_start", { type: "content_block_start", index: 0, content_block: { type: "text", text: "" } }],
  ["content_block_delta", { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "Hel" } }],
] as const
const responsesStart = [
  [
    "response.created",
    { type: "response.created", response: { id: "resp_1", object: "response", status: "in_progress" } },
  ],
  [
    "response.output_text.delta",
    { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "Hel" },
  ],
] as const

/** Sends a request of the CPP model through its route to `http`, and returns the model's ref and how the stream failed. */
const failed = Effect.fn(function* (id: string, http: HttpClient.HttpClient) {
  yield* addPlugin(yield* fakeCPP(configKey, catalog))
  const info = required((yield* listed).find((model) => String(model.id) === id))
  const model = yield* ModelResolver.fromCatalogModel(info)
  const failure = yield* ai
    .stream(ai.request({ model, prompt: "Hello" }))
    .pipe(
      Stream.runDrain,
      Effect.provide(AI.layer.pipe(Layer.fresh)),
      Effect.provideService(HttpClient.HttpClient, http),
      Effect.flip,
    )
  if (!(failure instanceof AIError)) return yield* Effect.die(failure)
  return { model: Model.Ref.make({ id: info.id, providerID }), failure }
})

const answering = (reply: () => Response) =>
  HttpClient.make((request) => Effect.sync(() => HttpClientResponse.fromWeb(request, reply())))

/** An HTTP client whose every request fails as fetch's does when the cause is `cause`. */
const failing = (cause: unknown) =>
  HttpClient.make((request) =>
    Effect.fail(
      new HttpClientError.HttpClientError({ reason: new HttpClientError.TransportError({ request, cause }) }),
    ),
  )

/**
 * The decisions upstream's retry policy makes, as a step consults it, on `failures` one after another, and when each
 * was made, from the first. With `wait` the test clock moves by each wait decided, as the step waits it, and the
 * decisions end at the first that does not retry. `from` is the progress a restarted step continues from, and `hook`
 * a plugin's `session.retry` hook.
 */
const decided = Effect.fn(function* (
  model: Model.Ref,
  failures: ReadonlyArray<AIError>,
  options: {
    readonly wait?: boolean
    readonly from?: SessionRunnerRetry.Progress
    readonly hook?: (event: PluginHooks.Domains["session"]["retry"]) => Effect.Effect<void>
  } = {},
) {
  const decide = yield* SessionRunnerRetry.policy(Session.ID.make("ses_cpp_answers"), options.from)
  const begun = yield* Clock.currentTimeMillis
  const decisions = []
  const times = []
  for (const failure of failures) {
    const decision = yield* decide({
      cause: failure,
      error: toSessionError(failure),
      agent: Agent.defaultID,
      model,
      hook: options.hook ?? (() => Effect.void),
      retry: failure.isRetryable,
    })
    decisions.push(decision)
    times.push((yield* Clock.currentTimeMillis) - begun)
    if (!options.wait) continue
    if (!decision.retry) break
    yield* TestClock.adjust(decision.delay)
  }
  return { decisions, times, progress: decide.progress() }
})

/**
 * Sends a request of the CPP model through its route to an HTTP client that answers `reply`, and returns how the
 * stream failed, then the decisions upstream's retry policy makes on that failure, as a step consults it, over
 * `attempts` attempts in a row.
 */
const answered = Effect.fn(function* (id: string, reply: () => Response, attempts = 1) {
  const { model, failure } = yield* failed(id, answering(reply))
  const { decisions } = yield* decided(model, Array(attempts).fill(failure))
  return { failure, error: toSessionError(failure), decisions }
})

/** `count` retries in a row, from the second attempt on, each waiting `delay` ms, then none. */
const retries = (count: number, delay: number, from = 2) => [
  ...Array.from({ length: count }, (_, index) => ({ retry: true as const, attempt: from + index, delay })),
  { retry: false as const },
]

const MINUTES_30 = 30 * 60_000

/** The delays a retry would wait, in seconds; undefined where the policy does not retry. */
const delays = (decisions: ReadonlyArray<{ readonly retry: boolean; readonly delay?: number }>) =>
  decisions.map((decision) => (decision.retry ? (decision.delay ?? 0) / 1000 : undefined))

describe("CLIProxyPacer's answers (spec, section 2)", () => {
  // The first retry is the second attempt.
  it.effect("503 pacer_transient_wait: waits its Retry-After, then tries again", () =>
    Effect.gen(function* () {
      const { decisions } = yield* answered(
        "claude-test-1",
        answer(
          503,
          JSON.stringify({
            error: {
              type: "pacer_transient_wait",
              message: "Pacer: this chat's account failed briefly; retry to keep its warm cache",
            },
          }),
          { "retry-after": "2" },
        ),
      )
      // The schedule's own first gap is 2 s with jitter, so the wait is at least the 2 s asked for.
      expect(decisions).toMatchObject([{ retry: true, attempt: 2 }])
      expect(delays(decisions)[0]).toBeGreaterThanOrEqual(2)
      expect(delays(decisions)[0]).toBeLessThanOrEqual(2.4)
    }),
  )

  // A want of a free login (2026-11-19): the wait is the Retry-After or a minute, whichever is shorter, it ends early on
  // CPP's ready notice for the model, and the tries before the first answer's Retry-After ends are free.
  it.effect("429 model_cooldown: waits its Retry-After of a minute, for a free login, then tries again", () =>
    Effect.gen(function* () {
      const { decisions } = yield* answered(
        "claude-test-1",
        answer(
          429,
          JSON.stringify({
            error: {
              code: "model_cooldown",
              message: "All credentials for model claude-test-1 are cooling down via provider claude",
              model: "claude-test-1",
              provider: "claude",
              reset_seconds: 60,
              reset_time: "1m0s",
            },
          }),
          { "retry-after": "60" },
        ),
      )
      expect(decisions).toEqual([
        {
          retry: true,
          attempt: 1,
          delay: 60_000,
          login: Model.Ref.make({ id: Model.ID.make("claude-test-1"), providerID }),
        },
      ])
    }),
  )

  it.effect("503 CPP is down: waits its Retry-After of 30 s, then tries again, on Messages and on Responses", () =>
    Effect.gen(function* () {
      const messages = yield* answered(
        "claude-test-1",
        answer(503, JSON.stringify({ type: "error", error: { type: "overloaded_error", message: cppDown } }), {
          "retry-after": "30",
        }),
      )
      expect(messages.decisions).toEqual([{ retry: true, attempt: 2, delay: 30_000 }])
      const responses = yield* answered(
        "gpt-test-1",
        answer(503, JSON.stringify({ error: { message: cppDown, type: "server_error", code: "cpp_down" } }), {
          "retry-after": "30",
        }),
      )
      expect(responses.decisions).toEqual([{ retry: true, attempt: 2, delay: 30_000 }])
    }),
  )

  it.effect("a gateway's 502: upstream's schedule, 2, 4, 8, then every 10 s (with up to 20% jitter)", () =>
    Effect.gen(function* () {
      // Cloudflare's, while no connector is up: no JSON, nothing behind it answered.
      const { decisions } = yield* answered("claude-test-1", answer(502, "error code: 502"), 6)
      const waited = delays(decisions)
      for (const [index, base] of [2, 4, 8, 10, 10, 10].entries()) {
        expect(waited[index]).toBeGreaterThanOrEqual(base * 0.8)
        expect(waited[index]).toBeLessThanOrEqual(base * 1.2)
      }
    }),
  )

  it.effect(
    "502 of a pair's failed forward: tried again after the schedule's own gap, not its Retry-After of 30 s; a second 502 in a row waits it",
    () =>
      Effect.gen(function* () {
        // pair_forward.rs's bad_gateway is cpp_down's answer with the status changed, so it keeps Retry-After: 30. The
        // standby then stops its connector, and Cloudflare sends the next request to the other instance at once.
        const { decisions } = yield* answered("claude-test-1", answer(502, cppDownMessages, { "retry-after": "30" }), 3)
        expect(decisions).toMatchObject([
          { retry: true, attempt: 2 },
          { retry: true, attempt: 3, delay: 30_000 },
          { retry: true, attempt: 4, delay: 30_000 },
        ])
        // The schedule's first gap: 2 s with up to 20% jitter.
        expect(delays(decisions)[0]).toBeGreaterThanOrEqual(1.6)
        expect(delays(decisions)[0]).toBeLessThanOrEqual(2.4)
      }),
  )

  it.effect("a failure other than a 502 ends a run of them: the next 502 is tried again after the schedule's gap", () =>
    Effect.gen(function* () {
      const forward = yield* failed("claude-test-1", answering(answer(502, cppDownMessages, { "retry-after": "30" })))
      const transient = yield* failed("claude-test-1", answering(answer(503, transientWait, { "retry-after": "2" })))
      const waited = delays(
        (yield* decided(forward.model, [forward.failure, transient.failure, forward.failure, forward.failure]))
          .decisions,
      )
      // The schedule's gaps, 2, 4 and 8 s with up to 20% jitter; only the second 502 in a row waits its 30 s.
      for (const [index, base] of [2, 4, 8].entries()) {
        expect(waited[index]).toBeGreaterThanOrEqual(base * 0.8)
        expect(waited[index]).toBeLessThanOrEqual(base * 1.2)
      }
      expect(waited[3]).toBe(30)
    }),
  )

  it.effect(
    "503 CPP is down: keeps retrying past upstream's 10 retries, each after its Retry-After of 30 s, until 30 minutes from the first, on Messages and on Responses",
    () =>
      Effect.gen(function* () {
        for (const [id, body] of [
          ["claude-test-1", cppDownMessages],
          ["gpt-test-1", cppDownResponses],
        ] as const) {
          const { model, failure } = yield* failed(id, answering(answer(503, body, { "retry-after": "30" })))
          const { decisions, times } = yield* decided(model, Array(100).fill(failure), { wait: true })
          // Tried at 0, 30 s, …, 29 min 30 s from the first failure; at 30 minutes, no more.
          expect(decisions).toEqual(retries(60, 30_000))
          expect(times.at(-1)).toBe(MINUTES_30)
        }
      }),
  )

  it.effect(
    "a refused connection: keeps retrying past upstream's 10 retries, every 10 s with up to 20% jitter, until 30 minutes from the first",
    () =>
      Effect.gen(function* () {
        const { model, failure } = yield* failed(
          "claude-test-1",
          failing(Object.assign(new Error("connect ECONNREFUSED 127.0.0.1:443"), { code: "ECONNREFUSED" })),
        )
        expect(failure.reason).toMatchObject({ _tag: "Network", operation: "request", code: "ECONNREFUSED" })
        const { decisions, times } = yield* decided(model, Array(400).fill(failure), { wait: true })
        expect(decisions.at(-1)).toEqual({ retry: false })
        expect(times.at(-2)).toBeLessThan(MINUTES_30)
        expect(times.at(-1)).toBeGreaterThanOrEqual(MINUTES_30)
        // Every decision before it retried; past upstream's 10, after 8 to 12 s.
        expect(decisions.slice(0, -1).every((decision) => decision.retry)).toBe(true)
        expect(decisions.length).toBeGreaterThan(100)
        for (const waited of delays(decisions.slice(10, -1))) {
          expect(waited).toBeGreaterThanOrEqual(8)
          expect(waited).toBeLessThanOrEqual(12)
        }
      }),
  )

  it.effect(
    "429 model_cooldown, 503 pacer_transient_wait and 503 auth_unavailable are no outage: upstream's 10 retries; a timeout its 3",
    () =>
      Effect.gen(function* () {
        const cooldown = yield* failed("claude-test-1", answering(modelCooldown))
        const transient = yield* failed("claude-test-1", answering(answer(503, transientWait, { "retry-after": "2" })))
        const unavailable = [
          yield* failed(
            "claude-test-1",
            answering(
              answer(503, JSON.stringify({ type: "error", error: { type: "api_error", message: authUnavailable } })),
            ),
          ),
          yield* failed(
            "gpt-test-1",
            answering(
              answer(
                503,
                JSON.stringify({
                  error: { message: authUnavailable, type: "server_error", code: "internal_server_error" },
                }),
              ),
            ),
          ),
        ]
        // The first try, within the Retry-After, is free; the 10 counted ones follow it.
        expect((yield* decided(cooldown.model, Array(20).fill(cooldown.failure), { wait: true })).decisions).toEqual(
          [{ retry: true, attempt: 1, delay: 60_000 }, ...retries(10, 60_000)].map((decision) =>
            decision.retry ? { ...decision, login: cooldown.model } : decision,
          ),
        )
        for (const { model, failure } of [transient, ...unavailable]) {
          const { decisions } = yield* decided(model, Array(20).fill(failure), { wait: true })
          expect(decisions).toHaveLength(11)
          expect(decisions.at(-1)).toEqual({ retry: false })
        }
        const timeout = yield* failed("claude-test-1", failing(new Cause.TimeoutError("timed out")))
        // openforge: since v2.6.7 a time that ran out is a reason of its own, no longer a transport's code.
        expect(timeout.failure.reason).toMatchObject({ _tag: "Timeout" })
        expect(
          (yield* decided(timeout.model, Array(20).fill(timeout.failure), { wait: true })).decisions.map(
            (decision) => decision.retry,
          ),
        ).toEqual([true, true, true, false])
      }),
  )

  it.effect("a 502 upstream would not retry is no outage, even when a plugin retries it: upstream's 10 retries", () =>
    Effect.gen(function* () {
      const { model, failure } = yield* failed(
        "claude-test-1",
        answering(answer(502, cppDownMessages, { "x-should-retry": "false" })),
      )
      expect(failure.isRetryable).toBe(false)
      const retried = (event: PluginHooks.Domains["session"]["retry"]) =>
        Effect.sync(() => {
          event.decision = { retry: true, delay: 10_000 }
        })
      const { decisions } = yield* decided(model, Array(20).fill(failure), { wait: true, hook: retried })
      expect(decisions).toEqual(retries(10, 10_000))
    }),
  )

  it.effect("another provider's 502 and 503 with CPP's answers: upstream's 10 retries, each after the 30 s", () =>
    Effect.gen(function* () {
      for (const [status, body] of [
        [502, cppDownMessages],
        [503, cppDownMessages],
      ] as const) {
        const { model, failure } = yield* failed(
          "claude-test-1",
          answering(answer(status, body, { "retry-after": "30" })),
        )
        const other = Model.Ref.make({ id: model.id, providerID: Provider.ID.make("other") })
        expect((yield* decided(other, Array(20).fill(failure), { wait: true })).decisions).toEqual(retries(10, 30_000))
      }
    }),
  )

  it.effect("a failure that is no outage ends a run of them: the 30 minutes count from the next outage", () =>
    Effect.gen(function* () {
      const down = yield* failed("gpt-test-1", answering(answer(503, cppDownResponses, { "retry-after": "30" })))
      const cooldown = yield* failed("gpt-test-1", answering(modelCooldown))
      const { decisions, times } = yield* decided(
        down.model,
        [...Array(5).fill(down.failure), cooldown.failure, ...Array(100).fill(down.failure)],
        { wait: true },
      )
      // Down at 0 to 120 s, the cooldown at 150 s waits 60 s, and the next run of outages begins at 210 s.
      expect(times.slice(0, 7)).toEqual([0, 30_000, 60_000, 90_000, 120_000, 150_000, 210_000])
      expect(decisions.at(-1)).toEqual({ retry: false })
      expect(times.at(-1)).toBe(210_000 + MINUTES_30)
    }),
  )

  it.effect(
    "a restarted step keeps its run of outages: it stops 30 minutes from the first failure, not from the restart",
    () =>
      Effect.gen(function* () {
        const { model, failure } = yield* failed(
          "gpt-test-1",
          answering(answer(503, cppDownResponses, { "retry-after": "30" })),
        )
        const begun = yield* Clock.currentTimeMillis
        const before = yield* decided(model, Array(20).fill(failure), { wait: true })
        // What the step's rest stores: 20 failures, 30 s apart, of a run that began with the first.
        expect(before.progress).toEqual({ attempt: 21, timeouts: 0, outageSince: begun })
        // The service is down for 15 minutes; the step's policy is rebuilt from its rest, 25 minutes into the run.
        yield* TestClock.adjust("15 minutes")
        const after = yield* decided(model, Array(100).fill(failure), { wait: true, from: before.progress })
        expect(after.decisions).toEqual(retries(10, 30_000, 22))
        expect((yield* Clock.currentTimeMillis) - begun).toBe(MINUTES_30)
      }),
  )

  it.effect("a stream without its end event fails, then the retry tries again, on Messages and on Responses", () =>
    Effect.gen(function* () {
      for (const [id, reply] of [
        ["claude-test-1", sse(...messagesStart)],
        ["gpt-test-1", sse(...responsesStart)],
      ] as const) {
        const { failure, decisions } = yield* answered(id, reply)
        // openforge: since v2.6.7 an answer that stops before its end has a name of its own; it is still tried again.
        expect(failure.reason).toMatchObject({ _tag: "Provider", problem: "incomplete-stream" })
        expect(decisions).toMatchObject([{ retry: true, attempt: 2 }])
      }
    }),
  )

  it.effect("a stream CPP cuts with its error event fails, then the retry tries again", () =>
    Effect.gen(function* () {
      const messages = yield* answered(
        "claude-test-1",
        sse(...messagesStart, ["error", { type: "error", error: { type: "api_error", message: streamCut } }]),
      )
      expect(messages.decisions).toMatchObject([{ retry: true, attempt: 2 }])
      const responses = yield* answered(
        "gpt-test-1",
        sse(...responsesStart, [
          "error",
          {
            type: "error",
            error: { type: "server_error", code: "internal_server_error", message: streamCut, param: null },
            sequence_number: 3,
          },
        ]),
      )
      expect(responses.decisions).toMatchObject([{ retry: true, attempt: 2 }])
    }),
  )

  it.effect("400 secret_redaction_failed: shows CPP's message, with no retry, on Messages and on Responses", () =>
    Effect.gen(function* () {
      const message = "secret redaction: a typed part has two type keys; the request was not sent"
      const messages = yield* answered(
        "claude-test-1",
        answer(400, JSON.stringify({ type: "error", error: { type: "invalid_request_error", message } })),
      )
      expect(messages.decisions).toEqual([{ retry: false }])
      expect(messages.error.message).toContain(message)
      const responses = yield* answered(
        "gpt-test-1",
        answer(
          400,
          JSON.stringify({ error: { message, type: "invalid_request_error", code: "secret_redaction_failed" } }),
        ),
      )
      expect(responses.decisions).toEqual([{ retry: false }])
      expect(responses.error.message).toContain(message)
    }),
  )
})

/**
 * How often one request goes out in a row on the same answer, as a step or a compaction sends it: each attempt takes
 * `attemptMs` before it fails, then the policy decides and the step waits what it decided. Returns the sends and how long
 * they took from the first.
 */
const replayed = Effect.fn(function* (model: Model.Ref, failure: AIError, attemptMs: number) {
  const decide = yield* SessionRunnerRetry.policy(Session.ID.make("ses_cpp_replay"))
  const begun = yield* Clock.currentTimeMillis
  let sends = 0
  while (sends < 1_000) {
    sends++
    yield* TestClock.adjust(attemptMs)
    const decision = yield* decide({
      cause: failure,
      error: toSessionError(failure),
      agent: Agent.defaultID,
      model,
      hook: () => Effect.void,
      retry: failure.isRetryable,
    })
    if (!decision.retry) break
    yield* TestClock.adjust(decision.delay)
  }
  return { sends, minutes: ((yield* Clock.currentTimeMillis) - begun) / 60_000 }
})

/** The first send and two retries: "a few tries" (task ppt0ytdffepp); the fix may settle on another number. */
const MOST_SENDS = 3

// Production's DeepSeek V4.1 Flash on Command Code, through CPP, replayed with the answers TheorySnap's openforge
// stored (task ppt0ytdffepp). Each answer is the same for every send of the same request, as it was there.
describe("the same answer to the same request, sent again (production, 20 Nov and 3 Dec 2026)", () => {
  // 20 Nov: Command Code's own 502 on a body over its 32 MiB, after about 30 s, which CPP passes on as it came. The
  // policy takes it for a CPP outage and sends the request again until 30 minutes from the first: 58 to 64 sends there,
  // where each retry moved to CPP's other address and went at once; 47 here, with no other address.
  it.effect("Command Code's 502 'Error processing stream start' goes out a few times, not for 30 minutes", () =>
    Effect.gen(function* () {
      const { model, failure } = yield* failed(
        "gpt-test-1",
        answering(answer(502, JSON.stringify({ error: { code: 400, message: "Error processing stream start" } }))),
      )
      const replay = yield* replayed(model, failure, 30_000)
      expect(replay.sends).toBeLessThanOrEqual(MOST_SENDS)
    }),
  )

  // 3 Dec: a compaction of a 25.5 MB chat with images; Command Code ends its stream about 35 s in, while the summary is
  // being written, every time. CPP's stream ends with its error event; the policy sends it again 10 times.
  it.effect("a stream ended with 'CommandCode stream ended before it finished' goes out a few times, not 11", () =>
    Effect.gen(function* () {
      const { model, failure } = yield* failed(
        "gpt-test-1",
        answering(
          sse(...responsesStart, [
            "error",
            {
              type: "error",
              error: { message: "CommandCode stream ended before it finished", type: "upstream_error" },
              sequence_number: 851,
            },
          ]),
        ),
      )
      const replay = yield* replayed(model, failure, 35_000)
      expect(replay.sends).toBeLessThanOrEqual(MOST_SENDS)
    }),
  )

  // The count is of sends in a row that failed the same way.
  const providers502 = answer(502, JSON.stringify({ error: { code: 400, message: "Error processing stream start" } }))
  const providers500 = answer(500, JSON.stringify({ error: { message: "internal error", type: "server_error" } }))
  const retried = (decisions: ReadonlyArray<{ readonly retry: boolean }>) => decisions.map((decision) => decision.retry)

  it.effect("another failure between them starts the count again", () =>
    Effect.gen(function* () {
      const { model, failure } = yield* failed("gpt-test-1", answering(providers502))
      const other = (yield* failed("gpt-test-1", answering(providers500))).failure
      const { decisions } = yield* decided(model, [failure, failure, other, failure, failure, failure])
      expect(retried(decisions)).toEqual([true, true, true, true, true, false])
    }),
  )

  it.effect("a restarted step keeps counting", () =>
    Effect.gen(function* () {
      const { model, failure } = yield* failed("gpt-test-1", answering(providers502))
      const before = yield* decided(model, [failure, failure])
      expect(retried(before.decisions)).toEqual([true, true])
      expect(before.progress.same?.sends).toBe(2)
      expect((yield* decided(model, [failure], { from: before.progress })).decisions).toEqual([{ retry: false }])
    }),
  )

  it.effect("a changed request starts the count again", () =>
    Effect.gen(function* () {
      const { model, failure } = yield* failed("gpt-test-1", answering(providers502))
      const decide = yield* SessionRunnerRetry.policy(Session.ID.make("ses_cpp_changed"))
      const send = decide({
        cause: failure,
        error: toSessionError(failure),
        agent: Agent.defaultID,
        model,
        hook: () => Effect.void,
        retry: failure.isRetryable,
      })
      const decisions = [yield* send, yield* send]
      decide.changed()
      decisions.push(yield* send, yield* send, yield* send)
      expect(retried(decisions)).toEqual([true, true, true, true, false])
    }),
  )
})

describe("CLIProxyPacer's Claude models", () => {
  it.effect("a step costs what CPP counts: each part of its cache writes at its own price", () =>
    Effect.gen(function* () {
      yield* addPlugin(yield* fakeCPP(configKey, catalog))
      const info = required((yield* listed).find((model) => String(model.id) === "claude-test-1"))
      const step = Effect.fnUntraced(function* (five: number, hour: number) {
        const total = { input_tokens: 2, cache_read_input_tokens: 1_000, cache_creation_input_tokens: five + hour }
        const reply = sse(
          [
            "message_start",
            {
              type: "message_start",
              message: {
                id: "msg_1",
                type: "message",
                role: "assistant",
                model: "claude-test-1",
                content: [],
                usage: {
                  ...total,
                  cache_creation: { ephemeral_5m_input_tokens: five, ephemeral_1h_input_tokens: hour },
                },
              },
            },
          ],
          ...messagesStart.slice(1),
          ["content_block_stop", { type: "content_block_stop", index: 0 }],
          [
            "message_delta",
            { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { ...total, output_tokens: 5 } },
          ],
          ["message_stop", { type: "message_stop" }],
        )
        const http = HttpClient.make((request) => Effect.sync(() => HttpClientResponse.fromWeb(request, reply())))
        const response = yield* ai
          .generate(ai.request({ model: yield* ModelResolver.fromCatalogModel(info), prompt: "Hello" }))
          .pipe(Effect.provide(AI.layer.pipe(Layer.fresh)), Effect.provideService(HttpClient.HttpClient, http))
        return SessionUsage.record(response.usage, info.cost).cost
      })
      // 2 in at $3, 1,000 read at $0.30 and 5 out at $15 a million, and the writes at $3.75 and $6.
      const rest = 2 * 3 + 1_000 * 0.3 + 5 * 15
      expect(yield* step(1_000, 2_000)).toBeCloseTo((rest + 1_000 * 3.75 + 2_000 * 6) / 1e6, 12)
      expect(yield* step(0, 3_000)).toBeCloseTo((rest + 3_000 * 6) / 1e6, 12)
      expect(yield* step(3_000, 0)).toBeCloseTo((rest + 3_000 * 3.75) / 1e6, 12)
    }),
  )
})

describe("CLIProxyPacer's unpriced models", () => {
  it.effect("answer a turn, whose step records its tokens at a cost of 0, on Messages and on Responses", () =>
    Effect.gen(function* () {
      yield* addPlugin(yield* fakeCPP(configKey, catalog))
      const models = yield* listed
      for (const [id, reply, tokens] of [
        [
          "provb/claude-test-2",
          sse(
            [
              "message_start",
              {
                type: "message_start",
                message: {
                  id: "msg_1",
                  type: "message",
                  role: "assistant",
                  model: "provb/claude-test-2",
                  content: [],
                  usage: { input_tokens: 12, cache_read_input_tokens: 100, cache_creation_input_tokens: 20 },
                },
              },
            ],
            ...messagesStart.slice(1),
            [
              "content_block_delta",
              { type: "content_block_delta", index: 0, delta: { type: "text_delta", text: "lo" } },
            ],
            ["content_block_stop", { type: "content_block_stop", index: 0 }],
            [
              "message_delta",
              { type: "message_delta", delta: { stop_reason: "end_turn" }, usage: { output_tokens: 5 } },
            ],
            ["message_stop", { type: "message_stop" }],
          ),
          { input: 12, output: 5, reasoning: 0, cache: { read: 100, write: 20 } },
        ],
        [
          "plain-1",
          sse(
            responsesStart[0],
            [
              "response.output_item.added",
              { type: "response.output_item.added", item: { type: "message", id: "msg_1" } },
            ],
            responsesStart[1],
            [
              "response.output_text.delta",
              { type: "response.output_text.delta", item_id: "msg_1", output_index: 0, content_index: 0, delta: "lo" },
            ],
            [
              "response.output_item.done",
              {
                type: "response.output_item.done",
                item: {
                  type: "message",
                  id: "msg_1",
                  role: "assistant",
                  status: "completed",
                  content: [{ type: "output_text", text: "Hello", annotations: [] }],
                },
              },
            ],
            [
              "response.completed",
              {
                type: "response.completed",
                response: {
                  id: "resp_1",
                  object: "response",
                  status: "completed",
                  output: [],
                  usage: {
                    input_tokens: 132,
                    input_tokens_details: { cached_tokens: 100 },
                    output_tokens: 5,
                    output_tokens_details: { reasoning_tokens: 2 },
                  },
                },
              },
            ],
          ),
          { input: 32, output: 3, reasoning: 2, cache: { read: 100, write: 0 } },
        ],
      ] as const) {
        const info = required(models.find((model) => String(model.id) === id))
        expect(info.cost).toEqual([])
        const http = HttpClient.make((request) => Effect.sync(() => HttpClientResponse.fromWeb(request, reply())))
        const response = yield* ai
          .generate(ai.request({ model: yield* ModelResolver.fromCatalogModel(info), prompt: "Hello" }))
          .pipe(Effect.provide(AI.layer.pipe(Layer.fresh)), Effect.provideService(HttpClient.HttpClient, http))
        expect(Message.text(response.message)).toBe("Hello")
        // A step records its answer's usage with the model's cost (step.ts), which the runner takes from the catalog.
        expect(SessionUsage.record(response.usage, info.cost)).toEqual({ tokens, cost: Money.USD.zero })
      }
    }),
  )
})

describe("CLIProxyPacer's Claude models whose name has an ending", () => {
  it.effect("drop thinking bound to a changed start and take system updates in mid-chat, as the plain name does", () =>
    Effect.gen(function* () {
      const listing = [
        "claude-opus-5-6",
        "claude-opus-5-6[1m]",
        "anthropic/claude-opus-5-6-20261101",
        "claude-opus-5[1m]",
      ]
      yield* addPlugin(
        yield* fakeCPP(configKey, { ...catalog, models: listing.map((id) => ({ id, ownedBy: "anthropic" })) }),
      )
      // Config names a model with an effort, which CLIProxyPacer takes off the name.
      yield* addConfig({
        cliproxypacer: { models: { "opus-high": { modelID: "claude-opus-5-6(high)", package: MESSAGES } } },
      })
      const sent: { model?: string; thinking?: unknown; messages?: { role: string }[] }[] = []
      const http = HttpClient.make((request) =>
        Effect.sync(() => {
          if (request.body._tag === "Uint8Array") sent.push(JSON.parse(new TextDecoder().decode(request.body.body)))
          return HttpClientResponse.fromWeb(request, new Response("{}", { status: 400 }))
        }),
      )
      for (const info of yield* listed) {
        const model = yield* ModelResolver.fromCatalogModel(info)
        const messages = [Message.user("Before."), Message.system("Update."), Message.assistant("After.")]
        yield* ai
          .stream(ai.request({ model, messages }))
          .pipe(
            Stream.runDrain,
            Effect.provide(AI.layer.pipe(Layer.fresh)),
            Effect.provideService(HttpClient.HttpClient, http),
            Effect.flip,
          )
      }
      const drop = { type: "adaptive", block_binding: { prefix_mismatch_behavior: "drop_block" } }
      expect(
        sent.map((body) => [body.model, body.thinking, body.messages?.map((message) => message.role).join()]),
      ).toEqual([
        ["claude-opus-5-6", drop, "user,system,assistant"],
        ["claude-opus-5-6[1m]", drop, "user,system,assistant"],
        ["anthropic/claude-opus-5-6-20261101", drop, "user,system,assistant"],
        // Opus 5.0 doesn't bind its thinking.
        ["claude-opus-5[1m]", undefined, "user,system,assistant"],
        ["claude-opus-5-6(high)", drop, "user,system,assistant"],
      ])
    }),
  )
})
