import { describe, expect, test } from "bun:test"
import { Effect } from "effect"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { KV } from "@opencode/core/kv"
import { Model } from "@opencode/core/model"
import { Provider } from "@opencode/core/provider"
import { SessionThinkingRoute } from "@opencode/core/session/thinking-route"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { testEffect } from "./lib/effect"

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node, KV.node])))
const model = (id: string, variant?: string) => ({
  providerID: Provider.ID.make("proxy"),
  id: Model.ID.make(id),
  ...(variant === undefined ? {} : { variant: Model.VariantID.make(variant) }),
})

describe("SessionThinkingRoute.judge", () => {
  const came = (opening: number, ended: number) => ({ opened: 4_000, opening, ended })
  test.each([
    ["a summary, whole", 1_800, came(300, 4_002), true],
    ["summaries in pieces", 1_800, came(240, 15_000), true],
    ["nothing but its count", 900, undefined, true],
    ["thinking as it is written", 600, came(0, 10_500), false],
    ["thinking that opens with its first word", 600, came(4, 10_500), false],
    // Too many tokens for the time since the opening, too few to say that all came before it.
    ["thinking that opened in its middle", 308, came(0, 4_536), undefined],
    ["too little thinking to tell", 40, came(300, 4_002), undefined],
  ])("%s", (_name, tokens, how, late) => {
    expect(SessionThinkingRoute.judge(tokens, how)).toBe(late)
  })
})

it.effect("a route is learned from its last step, kept in the store, and each variant for itself", () =>
  Effect.gen(function* () {
    const whole = { opened: 4_000, opening: 300, ended: 4_002 }
    const shown = { opened: 1_000, opening: 0, ended: 20_000 }
    const routes = yield* SessionThinkingRoute.make
    expect(yield* routes.late(model("neon", "high"))).toBeUndefined()
    yield* routes.learn(model("neon", "high"), 1_800, whole)
    // Another process reads it too; a variant not used yet goes by the others.
    const next = yield* SessionThinkingRoute.make
    expect(yield* next.late(model("neon", "high"))).toBe(true)
    expect(yield* next.late(model("neon", "low"))).toBe(true)
    expect(yield* next.late(model("opus", "high"))).toBeUndefined()
    yield* next.learn(model("neon", "low"), 1_800, shown)
    expect(yield* next.late(model("neon", "low"))).toBe(false)
    expect(yield* next.late(model("neon", "high"))).toBe(true)
  }),
)

it.effect("a step that doesn't think settles a route nothing is known of, and changes no other", () =>
  Effect.gen(function* () {
    const routes = yield* SessionThinkingRoute.make
    yield* routes.learn(model("plain", "high"), 40, { opened: 4_000, opening: 300, ended: 4_002 })
    expect(yield* routes.late(model("plain", "high"))).toBeUndefined()
    yield* routes.learn(model("plain", "high"), 0, undefined)
    expect(yield* routes.late(model("plain", "high"))).toBe(false)
    yield* routes.learn(model("plain", "low"), 900, undefined)
    yield* routes.learn(model("plain", "low"), 0, undefined)
    expect(yield* routes.late(model("plain", "low"))).toBe(true)
  }),
)
