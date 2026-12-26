import { expect } from "bun:test"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerHeaders } from "@opencode/core/pacer/headers"
import { PacerModels } from "@opencode/core/pacer/models"
import { PacerProject } from "@opencode/core/pacer/project"
import { Plugin } from "@opencode/core/plugin"
import { PluginHost } from "@opencode/core/plugin/host"
import { Provider } from "@opencode/core/provider"
import { Location } from "@opencode/core/location"
import { Session } from "@opencode/core/session"
import { Tool } from "@opencode/core/tool"
import { OpenCodeTools } from "@opencode/core/tool/plugin/opencode"
import { Model } from "@opencode/schema/model"
import { Effect, Layer, Stream } from "effect"
import { testEffect } from "./lib/effect"
import { executeTool, toolIdentity } from "./lib/tool"
import { closedCatalog } from "./memory/fixture"
import { makePluginTestLayer } from "./plugin/fixture"

const ROUTE = "/pacer/v1/models/usage"
const fixture = {
  asked: 0,
  headers: [] as Headers[],
  answer: (): Response | Promise<Response> => new Response(null, { status: 404 }),
}
const server = Bun.serve({
  port: 0,
  hostname: "127.0.0.1",
  fetch: (request) => {
    if (new URL(request.url).pathname !== ROUTE) return new Response(null, { status: 404 })
    fixture.asked++
    fixture.headers.push(request.headers)
    return fixture.answer()
  },
})
server.unref()
const endpoint = PacerEndpoint.resolve({ baseURL: `http://127.0.0.1:${server.port}/v1`, apiKey: "test-key" }, undefined)

const it = testEffect(
  makePluginTestLayer(undefined, undefined, [
    PacerEndpoint.node.replace(
      Layer.succeed(
        PacerEndpoint.Service,
        PacerEndpoint.Service.of({ get: () => Effect.succeed(endpoint), changes: () => Stream.make(endpoint) }),
      ),
    ),
  ]),
)

/** The tool's list as a program gets it: the models by their ids. */
const setup = Effect.gen(function* () {
  const catalog = yield* Provider.Service
  const plugins = yield* Plugin.Service
  const location = yield* Location.Service
  yield* catalog.transform((editor) => {
    for (const [provider, id] of [
      [PacerEndpoint.id, "used"],
      [PacerEndpoint.id, "empty"],
      ["other", "used"],
    ] as const)
      editor.models.update(Provider.ID.make(provider), Model.ID.make(id), () => {})
  })
  yield* OpenCodeTools.Plugin.effect(yield* PluginHost.make(plugins, "test"))
  const session = yield* (yield* Session.Service).create({
    location: Location.Ref.make({ directory: location.directory }),
  })
  const registry = yield* Tool.Service
  return (input: Record<string, unknown> = {}) =>
    executeTool(registry, {
      sessionID: session.id,
      ...toolIdentity,
      call: {
        type: "tool-call",
        id: `call-${JSON.stringify(input)}`,
        name: "execute",
        input: { code: `return await tools.openforge.models(${JSON.stringify(input)})` },
      },
    }).pipe(
      Effect.map((result) => {
        const part = result.content?.[0]
        const list = JSON.parse(part?.type === "text" ? part.text : "") as {
          providers: { models: { id: string; out?: string; usage?: string[] }[] }[]
        }
        return new Map(list.providers.flatMap((provider) => provider.models).map((model) => [model.id, model]))
      }),
    )
})

const window = { seconds: 18_000, left: 37, pace: 0, pace_seconds: 600, reset: null, out_until: null, runs_out: null }

it.live("each listed model says whether it is out and what is left, asked anew at each call", () =>
  Effect.gen(function* () {
    const models = yield* setup
    fixture.asked = 0
    fixture.answer = () =>
      Response.json({
        at: Date.now(),
        models: { used: { out_until: null, windows: [window] }, empty: { out_until: 0, windows: [] } },
      })
    const list = yield* models()
    expect(list.get("cliproxypacer/used")).toMatchObject({ usage: ["5h: 37% left"] })
    expect(list.get("cliproxypacer/used")).not.toHaveProperty("out")
    expect(list.get("cliproxypacer/empty")).toMatchObject({ out: "OUT" })
    expect(list.get("cliproxypacer/empty")).not.toHaveProperty("usage")
    // Another provider's model of the same name is not the server's.
    expect(list.get("other/used")).not.toHaveProperty("usage")

    fixture.answer = () => Response.json({ at: Date.now(), models: { used: { out_until: 0, windows: [window] } } })
    expect((yield* models()).get("cliproxypacer/used")).toMatchObject({ out: "OUT", usage: ["5h: 37% left"] })
    expect(fixture.asked).toBe(2)
    // A page without a model of the server asks nothing.
    yield* models({ provider: "other" })
    expect(fixture.asked).toBe(2)
  }),
)

it.live("a model whose usage can't be read loses only its own, and fields may be missing", () =>
  Effect.gen(function* () {
    const models = yield* setup
    fixture.answer = () =>
      Response.json({ models: { used: { windows: [{ seconds: 18_000, left: 37 }] }, empty: { windows: "none" } } })
    const list = yield* models()
    expect(list.get("cliproxypacer/used")).toMatchObject({ usage: ["5h: 37% left"] })
    expect(list.get("cliproxypacer/used")).not.toHaveProperty("out")
    expect(list.get("cliproxypacer/empty")).not.toHaveProperty("out")
    expect(list.get("cliproxypacer/empty")).not.toHaveProperty("usage")
  }),
)

it.live("a server without the route, one that fails, answers something else or nothing leaves the list as it is", () =>
  Effect.gen(function* () {
    const models = yield* setup
    fixture.asked = 0
    const answers = [
      () => new Response(null, { status: 404 }),
      () => new Response("down", { status: 500 }),
      () => Response.json({ models: [] }),
      () => new Promise<Response>(() => {}),
    ]
    for (const [index, answer] of answers.entries()) {
      fixture.answer = answer
      const list = yield* models()
      expect(fixture.asked).toBe(index + 1)
      expect([...list.keys()].toSorted()).toEqual(["cliproxypacer/empty", "cliproxypacer/used", "other/used"])
      for (const model of list.values()) {
        expect(model).not.toHaveProperty("out")
        expect(model).not.toHaveProperty("usage")
      }
    }
  }),
)

const closedUsageIt = testEffect(
  makePluginTestLayer(undefined, undefined, [
    PacerEndpoint.node.replace(
      Layer.succeed(
        PacerEndpoint.Service,
        PacerEndpoint.Service.of({ get: () => Effect.succeed(endpoint), changes: () => Stream.make(endpoint) }),
      ),
    ),
    PacerModels.node.replace(closedCatalog("empty").layer),
  ]),
)

closedUsageIt.live("offered models still carry usage while closed ones are omitted and named on search", () =>
  Effect.gen(function* () {
    const models = yield* setup
    fixture.asked = 0
    fixture.answer = () =>
      Response.json({
        at: Date.now(),
        models: { used: { out_until: null, windows: [window] }, empty: { out_until: 0, windows: [] } },
      })
    const list = yield* models()
    expect([...list.keys()].toSorted()).toEqual(["cliproxypacer/used", "other/used"])
    expect(list.get("cliproxypacer/used")).toMatchObject({ usage: ["5h: 37% left"] })
    expect(list.get("cliproxypacer/empty")).toBeUndefined()
    // Searching for the closed model alone leaves no CLIProxyPacer model on the page, so usage is not asked.
    const found = yield* models({ query: "empty" })
    expect([...found.keys()]).toEqual([])
    expect(fixture.asked).toBe(1)
  }),
)

const outIt = testEffect(
  makePluginTestLayer(undefined, undefined, [
    PacerEndpoint.node.replace(
      Layer.succeed(
        PacerEndpoint.Service,
        PacerEndpoint.Service.of({ get: () => Effect.succeed(endpoint), changes: () => Stream.make(endpoint) }),
      ),
    ),
    PacerModels.node.replace(
      Layer.succeed(
        PacerModels.Service,
        PacerModels.Service.of({
          get: () => Effect.succeed({ at: 0, pacer: null, models: [{ id: "used" }, { id: "empty" }] }),
          changes: () => Stream.empty,
          refresh: () => Effect.void,
        }),
      ),
    ),
  ]),
)

outIt.live("a model the server lists no more is named as out with the reason", () =>
  Effect.gen(function* () {
    const models = yield* setup
    fixture.answer = () =>
      Response.json({
        at: Date.now(),
        models: {
          used: { out_until: null, windows: [window] },
          "gone-1": { out_until: 0, why: "blocked", windows: [] },
          "gone-3": { name: "Gone 3 - Flash", out_until: 0, why: "blocked", windows: [] },
          "gone-2": { out_until: null, windows: [window] },
        },
      })
    const out = "OUT, no end known: the provider has blocked its account for its terms of service"
    const list = yield* models()
    expect(list.get("cliproxypacer/gone-1")).toMatchObject({ name: "gone-1", out })
    expect(list.get("cliproxypacer/gone-3")).toMatchObject({ name: "Gone 3 - Flash", out })
    expect(list.has("cliproxypacer/gone-2")).toBe(false)
    expect((yield* models({ query: "gone" })).get("cliproxypacer/gone-1")).toMatchObject({ out })
    expect((yield* models({ offset: 1 })).has("cliproxypacer/gone-1")).toBe(false)
    expect((yield* models({ provider: "other" })).has("cliproxypacer/gone-1")).toBe(false)
    expect((yield* models({ query: "used" })).has("cliproxypacer/gone-1")).toBe(false)
  }),
)

const projectHeaders = PacerHeaders.project("proj-low", { name: "Alpha" })
const projectUsageIt = testEffect(
  makePluginTestLayer(undefined, undefined, [
    PacerEndpoint.node.replace(
      Layer.succeed(
        PacerEndpoint.Service,
        PacerEndpoint.Service.of({ get: () => Effect.succeed(endpoint), changes: () => Stream.make(endpoint) }),
      ),
    ),
    PacerProject.node.replace(
      Layer.succeed(
        PacerProject.Service,
        PacerProject.Service.of({
          chat: () => Effect.succeed({ project: "proj-low", headers: projectHeaders }),
          session: () => Effect.succeed({ project: "proj-low", headers: projectHeaders }),
          headers: () => projectHeaders,
        }),
      ),
    ),
  ]),
)

projectUsageIt.live("sends the chat's project headers on /pacer/v1/models/usage", () =>
  Effect.gen(function* () {
    const models = yield* setup
    fixture.asked = 0
    fixture.headers = []
    fixture.answer = () =>
      Response.json({ at: Date.now(), models: { used: { out_until: null, windows: [window] } } })
    const list = yield* models()
    expect(list.get("cliproxypacer/used")).toMatchObject({ usage: ["5h: 37% left"] })
    expect(fixture.headers).toHaveLength(1)
    expect(fixture.headers[0]?.get("x-pacer-project")).toBe("proj-low")
    expect(fixture.headers[0]?.get("x-pacer-project-vcs")).toBe("git")
  }),
)
