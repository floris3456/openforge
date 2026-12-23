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
  const came = (opening: number, text: number, ended: number) => ({ opened: 4_000, opening, text, ended })
  test.each([
    ["a summary, whole", 1_800, came(300, 4_000, 4_002), true],
    ["summaries in pieces", 1_800, came(240, 4_000, 15_000), true],
    ["nothing but its count", 900, undefined, true],
    ["thinking as it is written", 600, came(0, 5_200, 9_000), false],
    ["thinking that opens with its first word", 600, came(4, 4_000, 9_000), false],
    // Either a summary that waited after the opening, or a short thought.
    ["one piece some time after the opening", 300, came(0, 4_534, 4_536), undefined],
    ["too little thinking to tell", 40, came(300, 4_000, 4_002), undefined],
  ])("%s", (_name, tokens, how, late) => {
    expect(SessionThinkingRoute.judge(tokens, how)).toBe(late)
  })
})

it.effect("a route is learned from its last step, kept in the store, and each variant for itself", () =>
  Effect.gen(function* () {
    const routes = yield* SessionThinkingRoute.make
    expect(yield* routes.late(model("neon", "high"))).toBe(false)
    yield* routes.learn(model("neon", "high"), true)
    // Another process reads it too; a variant not used yet goes by the others.
    const next = yield* SessionThinkingRoute.make
    expect(yield* next.late(model("neon", "high"))).toBe(true)
    expect(yield* next.late(model("neon", "low"))).toBe(true)
    expect(yield* next.late(model("opus", "high"))).toBe(false)
    yield* next.learn(model("neon", "low"), false)
    expect(yield* next.late(model("neon", "low"))).toBe(false)
    expect(yield* next.late(model("neon", "high"))).toBe(true)
  }),
)
