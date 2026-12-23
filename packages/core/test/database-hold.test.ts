import { expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Fiber } from "effect"
import { testEffect } from "./lib/effect"

// Effect puts a fiber aside after 2,048 operations in one go. When that falls while the fiber holds the database's one
// connection, every other chat queues up for it, and the queue moves by one chat a turn of the event loop: on a busy
// service each step then waits for all the others. Where the 2,048th operation falls depends on all that ran before it,
// so one more statement in a step was enough (0.0.161's load check: tool turns 23 % slower; QuettaForge task
// 7vj4w2mryg37). So these try every place it can fall.

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node]), []))

const one = sql`select 1`

/** Runs `work` once for each place in it, or shortly before it, where the 2,048th operation can fall: how often it was
 * put aside, and how often another fiber's statement then found the database taken. */
const everywhere = <E, R>(db: Database.Interface["db"], work: Effect.Effect<unknown, E, R>) =>
  Effect.gen(function* () {
    const seen = { aside: 0, holding: 0 }
    const run = (place: number) =>
      Effect.withFiber((fiber) => {
        const dispatcher = fiber.currentDispatcher
        const schedule = dispatcher.scheduleTask
        const watch = { on: true }
        // A fiber puts itself aside with a task that goes on with it.
        dispatcher.scheduleTask = function (task, priority) {
          if (watch.on) {
            watch.on = false
            seen.aside++
            // A statement runs on the main thread, so on a free database it is over at once.
            if (Effect.runFork(db.all(one)).pollUnsafe() === undefined) seen.holding++
          }
          return schedule.call(this, task, priority)
        }
        Object.assign(fiber, { currentOpCount: place })
        return Effect.ensuring(
          work,
          Effect.sync(() => (dispatcher.scheduleTask = schedule)),
        )
      })
    for (let place = 1800; place < 2048; place++)
      yield* run(place).pipe(Effect.forkChild({ startImmediately: true }), Effect.flatMap(Fiber.join))
    return seen
  })

it.live("a statement isn't put aside while it holds the database", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const seen = yield* everywhere(
      db,
      Effect.forEach([1, 2, 3], () => db.all(one), { discard: true }),
    )
    expect(seen.aside).toBeGreaterThan(0)
    expect(seen.holding).toBe(0)
  }),
)

/** Work of about `operations` operations, also when it is put aside on the way, which starts the fiber's count anew. */
const busy = (operations: number) =>
  Effect.withFiber((fiber) => {
    const count = { last: fiber.currentOpCount, all: 0 }
    return Effect.whileLoop({
      while: () => {
        const now = fiber.currentOpCount
        count.all += now < count.last ? now : now - count.last
        count.last = now
        return count.all < operations
      },
      body: () => Effect.sync(() => {}),
      step: () => {},
    })
  })

it.live("a transaction isn't put aside while it holds the database", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const statements = Effect.forEach([1, 2, 3], () => db.all(one), { discard: true })
    const seen = yield* everywhere(
      db,
      db.transaction(() => statements),
    )
    expect(seen.aside).toBeGreaterThan(0)
    expect(seen.holding).toBe(0)
  }),
)

it.live("a transaction of nearly 2,048 operations isn't put aside either", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const seen = yield* everywhere(
      db,
      db.transaction(() => busy(1_900)),
    )
    expect(seen.aside).toBeGreaterThan(0)
    expect(seen.holding).toBe(0)
  }),
)

// Forking a chat of 5,000 messages takes some 88,000 operations in one transaction.
it.live("an extreme transaction still lets the event loop turn", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const turns = { count: 0, on: true }
    const turn = () => {
      turns.count++
      if (turns.on) setImmediate(turn)
    }
    setImmediate(turn)
    yield* db.transaction(() =>
      Effect.forEach(Array.from({ length: 20_000 }), () => Effect.sync(() => {}), { discard: true }),
    )
    turns.on = false
    expect(turns.count).toBeGreaterThanOrEqual(4)
  }),
)
