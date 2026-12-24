import { describe, expect } from "bun:test"
import { Effect, Layer, Stream } from "effect"
import { Agent } from "@opencode/core/agent"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { Location } from "@opencode/core/location"
import { LocationServiceMap } from "@opencode/core/location-services"
import { Model } from "@opencode/core/model"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerModels } from "@opencode/core/pacer/models"
import { Plugin } from "@opencode/core/plugin"
import { AbsolutePath } from "@opencode/core/schema"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Global } from "@opencode/util/global"
import { Bus } from "../../src/bus"
import { Database } from "../../src/database/database"
import { Tool } from "../../src/tool"
import { tempGlobalLayer } from "../fixture/global"
import { offlineModels } from "../fixture/models"
import { tmpdirScoped } from "../fixture/tmpdir"
import { testEffect } from "../lib/effect"
import { toolDefinitions } from "../lib/tool"
import { catalogOf, endpointAt } from "../memory/fixture"

// What a model may carry, and when its chat is summarized, is CLIProxyPacer's to say, per model and client (the
// workspace's docs/specs/compaction-threshold-per-client.md); and how deep subagents go is the agent's, else one level
// (docs/specs/nested-agents.md). Upstream sets limits of its own by a plugin that sees every provider's models: Claude's
// window at 432,000, and a GPT model's at its first price step. So the whole list of built-in plugins runs here, as in
// the service, and one that comes with an update runs too.

const limits: Readonly<Record<string, { context: number; output: number; compact?: number }>> = {
  "claude-opus-5-6": { context: 1_000_000, output: 128_000, compact: 850_000 },
  "claude-sonnet-5-5": { context: 1_000_000, output: 64_000 },
  "gpt-6.3-sol": { context: 1_050_000, output: 128_000, compact: 900_000 },
  "gpt-6.2-astra": { context: 400_000, output: 128_000 },
}
const catalog: PacerModels.Catalog = {
  ...catalogOf(true),
  models: Object.entries(limits).map(([id, limit]) => ({
    id,
    ownedBy: id.startsWith("claude") ? "anthropic" : "openai",
    context: limit.context,
    maxOutput: limit.output,
    ...(limit.compact === undefined ? {} : { compact: limit.compact }),
    input: ["text", "image"],
    output: ["text"],
    reasoning: { levels: ["low", "medium", "high"], zeroAllowed: false },
    price: {
      rates: { input: 5, output: 30, cacheRead: 0.5, cacheWrite: 6.25 },
      context: [{ above: 272_000, rates: { input: 10, output: 45, cacheRead: 1, cacheWrite: 12.5 } }],
    },
  })),
}
const endpoint = endpointAt("http://127.0.0.1:1")

const it = testEffect(
  AppNodeBuilder.build(LayerNode.group([Database.node, Bus.node, LocationServiceMap.node]), [
    Global.node.replace(tempGlobalLayer),
    offlineModels,
    PacerEndpoint.node.replace(
      makeGlobalNode({
        service: PacerEndpoint.Service,
        layer: Layer.succeed(
          PacerEndpoint.Service,
          PacerEndpoint.Service.of({ get: () => Effect.succeed(endpoint), changes: () => Stream.make(endpoint) }),
        ),
        deps: [],
      }),
    ),
    PacerModels.node.replace(
      makeGlobalNode({
        service: PacerModels.Service,
        layer: Layer.succeed(
          PacerModels.Service,
          PacerModels.Service.of({
            get: () => Effect.succeed(catalog),
            changes: () => Stream.make(catalog),
            refresh: () => Effect.void,
          }),
        ),
        deps: [],
      }),
    ),
  ]),
)

/** `read` in a location where every built-in plugin is active. */
const located = <A, E>(read: Effect.Effect<A, E, Agent.Service | Model.Service | Tool.Service | Plugin.Service>) =>
  Effect.gen(function* () {
    const directory = yield* tmpdirScoped("opencode-own-limits-")
    return yield* Effect.gen(function* () {
      const plugins = yield* Plugin.Service
      yield* plugins.awaitActivation
      return yield* read
    }).pipe(
      Effect.scoped,
      Effect.provide(
        LocationServiceMap.Service.get(Location.Ref.make({ directory: AbsolutePath.make(directory.path) })),
      ),
    )
  })

describe("with every built-in plugin active", () => {
  it.live("a model CLIProxyPacer sells keeps the limits it gives it, whatever its price steps", () =>
    Effect.gen(function* () {
      const found = yield* located(Effect.flatMap(Model.Service, (models) => models.available()))
      const own = found.filter((model) => String(model.providerID) === "cliproxypacer")
      expect(Object.fromEntries(own.map((model) => [String(model.id), model.limit]))).toEqual(limits)
      // The price steps came with them, so a plugin that reads them had them to read.
      expect(own.map((model) => model.cost.flatMap((cost) => (cost.tier ? [cost.tier.size] : [])))).toEqual(
        own.map(() => [272_000]),
      )
    }),
  )

  it.live("the general agent starts no subagents of its own", () =>
    Effect.gen(function* () {
      const tools = yield* located(
        Effect.gen(function* () {
          const agents = yield* Agent.Service
          const registry = yield* Tool.Service
          return yield* Effect.forEach(["build", "general"], (id) =>
            Effect.gen(function* () {
              const agent = yield* agents.get(Agent.ID.make(id))
              return (yield* toolDefinitions(registry, agent?.permissions)).map((tool) => tool.name)
            }),
          )
        }),
      )
      expect(tools.map((names) => names.includes("subagent"))).toEqual([true, false])
    }),
  )
})
