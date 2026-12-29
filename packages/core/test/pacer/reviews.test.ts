import { describe, expect } from "bun:test"
import { Context, Effect, Layer } from "effect"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { KV } from "@opencode/core/kv"
import { PacerEndpoint } from "@opencode/core/pacer/endpoint"
import { PacerReviews } from "@opencode/core/pacer/reviews"
import { testEffect } from "../lib/effect"

const it = testEffect(Layer.empty)

const review = (task: string, round: number, extra: Partial<PacerReviews.Item> = {}): PacerReviews.Item => ({
  project: { id: "proj_1", name: "QuettaForge" },
  task: { id: task, title: `Task ${task}` },
  round,
  items: 2,
  waiting: 2,
  first_item: 1,
  since: 1_798_200_000_000,
  ...extra,
})

const setup = Effect.fnUntraced(function* () {
  const context = yield* Layer.build(AppNodeBuilder.build(LayerNode.group([Database.node, KV.node])))
  const kv = Context.get(context, KV.Service)
  const start = () => PacerReviews.make.pipe(Effect.provideService(KV.Service, kv))
  const endpoint = PacerEndpoint.resolve({ baseURL: "https://cpp.example/v1", apiKey: "key-one" }, undefined)!
  return { start, endpoint }
})

describe("PacerReviews", () => {
  it.effect(
    "notifies once per newly waiting round, ignores extra items in the same round, and settles departed rounds",
    () =>
      Effect.gen(function* () {
        const h = yield* setup()
        const service = yield* h.start()
        const waiting: PacerReviews.WaitingRound[] = []
        const settled: ReadonlyArray<string>[] = []
        yield* service.onWaiting((round) => Effect.sync(() => void waiting.push(round)))
        yield* service.onSettled((keys) => Effect.sync(() => void settled.push(keys)))

        // First read records existing waiting reviews without notifying.
        yield* service.read(h.endpoint, [review("aaaaaaaaaaaa", 1)])
        expect(waiting).toEqual([])

        // New round notifies once with its target ref and first waiting item.
        yield* service.read(h.endpoint, [
          review("aaaaaaaaaaaa", 1),
          review("np9qsz1eh6j2", 2, { waiting: 1, first_item: 3 }),
        ])
        expect(waiting).toHaveLength(1)
        expect(waiting[0]).toMatchObject({
          key: "review/np9qsz1eh6j2/round-2",
          ref: "review:QuettaForge/np9qsz1eh6j2/round-2/item-3",
          task: "np9qsz1eh6j2",
          title: "Review waiting",
          taskTitle: "Task np9qsz1eh6j2",
          body: "Task np9qsz1eh6j2 · 1 item",
          round: 2,
          item: 3,
        })

        // More items handed into the same round do not notify again.
        yield* service.read(h.endpoint, [
          review("aaaaaaaaaaaa", 1),
          review("np9qsz1eh6j2", 2, { waiting: 4, first_item: 2 }),
        ])
        expect(waiting).toHaveLength(1)

        // Next round on the same task notifies once; settled round triggers clear.
        yield* service.read(h.endpoint, [review("np9qsz1eh6j2", 3, { waiting: 2, first_item: 1 })])
        expect(waiting.map((w) => w.key)).toEqual(["review/np9qsz1eh6j2/round-2", "review/np9qsz1eh6j2/round-3"])
        expect(settled).toEqual([["review/aaaaaaaaaaaa/round-1", "review/np9qsz1eh6j2/round-2"]])
      }),
  )

  it.effect("remembers notified rounds across restarts and computes identical keys across servers", () =>
    Effect.gen(function* () {
      const h = yield* setup()
      const before = yield* h.start()
      yield* before.read(h.endpoint, [])
      yield* before.read(h.endpoint, [review("np9qsz1eh6j2", 2)])

      const after = yield* h.start()
      const waiting: PacerReviews.WaitingRound[] = []
      yield* after.onWaiting((round) => Effect.sync(() => void waiting.push(round)))
      yield* after.read(h.endpoint, [review("np9qsz1eh6j2", 2), review("bbbbbbbbbbbb", 1)])
      expect(waiting.map((w) => w.key)).toEqual(["review/bbbbbbbbbbbb/round-1"])

      // Two servers produce the exact same key for the same round.
      expect(PacerReviews.keyOf(review("np9qsz1eh6j2", 2))).toBe("review/np9qsz1eh6j2/round-2")
    }),
  )
})
