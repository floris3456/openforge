import { expect } from "bun:test"
import { EventLoop } from "@opencode/ai/openforge"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect } from "effect"
import { testEffect } from "./lib/effect"

// A transaction holds the database's one connection: a turn for the event loop inside it would only let the requests
// that read the database queue up behind it, and make it last longer (task 6aghfbm2zdq2).

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node]), []))

/** The event loop's turns while 40 ms of work, in 1 ms units, passes through `EventLoop.giveWay` after each unit. */
const turnsDuring = <E, R>(wrap: (work: Effect.Effect<void>) => Effect.Effect<void, E, R>) =>
  Effect.gen(function* () {
    const turns = { count: 0 }
    const timer = setInterval(() => turns.count++, 1)
    const unit = Effect.sync(() => {
      const end = performance.now() + 1
      while (performance.now() < end);
    })
    yield* wrap(
      Effect.forEach(Array.from({ length: 40 }), () => unit.pipe(Effect.andThen(EventLoop.giveWay)), { discard: true }),
    ).pipe(Effect.ensuring(Effect.sync(() => clearInterval(timer))))
    return turns.count
  })

it.live("work gives way outside a transaction and not inside one", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    expect(yield* turnsDuring((work) => work)).toBeGreaterThan(0)
    expect(yield* turnsDuring((work) => db.transaction(() => work).pipe(Effect.orDie))).toBe(0)
  }),
)
