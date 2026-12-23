import { expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Database } from "@opencode/core/database/database"
import { slowStatements } from "@opencode/core/database/drizzle/effect-sqlite/session"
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

/** Whether another fiber's statement finds the database free: one runs on the main thread, so it is over at once then. The
 * pause after a slow statement (`afterSlow`) can fall to this one too, which then says nothing: it asks again. */
const free = (db: Database.Interface["db"]): boolean => {
  const slow = slowStatements.yields
  if (Effect.runFork(db.all(one)).pollUnsafe() !== undefined) return true
  return slowStatements.yields !== slow && free(db)
}

/** Runs `work` once for each place in it, or shortly before it, where the 2,048th operation can fall: how often it was
 * put aside, and how often another fiber's statement then found the database taken. A statement the machine made slow
 * gives way before the next one on purpose, in a transaction too (`afterSlow`): that pause isn't one of these. */
const everywhere = <E, R>(db: Database.Interface["db"], work: Effect.Effect<unknown, E, R>) =>
  Effect.gen(function* () {
    const seen = { aside: 0, holding: 0 }
    const run = (place: number) =>
      Effect.withFiber((fiber) => {
        const dispatcher = fiber.currentDispatcher
        const schedule = dispatcher.scheduleTask
        const watch = { on: true, slow: slowStatements.yields }
        // A fiber puts itself aside with a task that goes on with it.
        dispatcher.scheduleTask = function (task, priority) {
          if (watch.on && slowStatements.yields === watch.slow) {
            watch.on = false
            seen.aside++
            if (!free(db)) seen.holding++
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

/** What a step does between two of its statements, about: 9,000 operations a turn over 111 statements. */
const BETWEEN = 80

// Without a pause of its own a chat went on for some 2,000 operations, 20 statements and more: the same work then missed
// the processor's cache more often, and 200 chats took 4.5 % more of the main thread (0.0.162's load check).
it.live("chats at work at once take turns at the database", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const order: number[] = []
    yield* Effect.forEach(
      Array.from({ length: 10 }, (_, chat) => chat),
      (chat) =>
        Effect.forEach(
          Array.from({ length: 60 }),
          () => busy(BETWEEN).pipe(Effect.andThen(db.all(one)), Effect.andThen(Effect.sync(() => order.push(chat)))),
          { discard: true },
        ),
      { concurrency: "unbounded", discard: true },
    )
    const runs = order.reduce<number[]>((all, chat, at) => {
      if (at > 0 && order[at - 1] === chat) all[all.length - 1]!++
      else all.push(1)
      return all
    }, [])
    expect(order.length).toBe(600)
    expect(Math.max(...runs)).toBeLessThanOrEqual(4)
  }),
)

it.live("a chat alone at the database doesn't pause for others", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const statements = Effect.forEach(
      Array.from({ length: 12 }),
      () => busy(BETWEEN).pipe(Effect.andThen(db.all(one))),
      { discard: true },
    )
    // The first may still find another's last use of it, and pauses once.
    yield* statements
    yield* Effect.yieldNow
    const slow = slowStatements.yields
    const pauses = yield* Effect.withFiber((fiber) => {
      const dispatcher = fiber.currentDispatcher
      const schedule = dispatcher.scheduleTask
      const seen = { count: 0 }
      dispatcher.scheduleTask = function (task, priority) {
        seen.count++
        return schedule.call(this, task, priority)
      }
      return statements.pipe(
        Effect.ensuring(Effect.sync(() => (dispatcher.scheduleTask = schedule))),
        Effect.map(() => seen.count),
      )
    })
    expect(pauses).toBeLessThanOrEqual(slowStatements.yields - slow)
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
