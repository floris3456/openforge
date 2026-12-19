import { expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Database } from "@opencode/core/database/database"
import { afterSlow, slowStatements } from "@opencode/core/database/drizzle"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect, Fiber } from "effect"
import { testEffect } from "./lib/effect"

// A statement runs synchronously on the main thread. On a busy disk the reads a start runs in a row took 2-3 s each,
// and the service answered nothing for 42-60 s (task b0vtwejpw7w2 in the QuettaForge workspace). Here a statement that
// counts to a million stands in for one that waits on the disk, and one that counts to three million for one that waits
// long.

const it = testEffect(AppNodeBuilder.build(LayerNode.group([Database.node]), []))

const slow = sql`with recursive c(x) as (select 1 union all select x + 1 from c where x < 1000000) select count(*) from c`
const slower = sql`with recursive c(x) as (select 1 union all select x + 1 from c where x < 3000000) select count(*) from c`
const fast = sql`select 1`

/** The event loop's turns while `work` runs. */
const turnsDuring = <E, R>(work: Effect.Effect<unknown, E, R>) =>
  Effect.gen(function* () {
    const turns = { count: 0 }
    const timer = setInterval(() => turns.count++, 1)
    yield* work.pipe(Effect.ensuring(Effect.sync(() => clearInterval(timer))))
    return turns.count
  })

it.live("slow statements in a row let the event loop turn between them, fast ones do not", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const statements = (query: typeof slow) =>
      Effect.forEach(Array.from({ length: 5 }), () => db.all(query).pipe(Effect.orDie), { discard: true })
    expect(yield* turnsDuring(statements(slow))).toBeGreaterThanOrEqual(4)
    // The last slow one's turn comes before the next statement.
    yield* db.all(fast).pipe(Effect.orDie)
    expect(yield* turnsDuring(statements(fast))).toBe(0)
    // As a disk that slow does: then also inside a transaction.
    expect(yield* turnsDuring(db.transaction(() => statements(slower)).pipe(Effect.orDie))).toBeGreaterThanOrEqual(4)
  }),
)

// 0.0.137's load check (QuettaForge task jfgmtzk9prrs): a fast statement that waited for the connection behind another
// fiber's transaction counted that wait as its own, and gave way as a slow one does; under 20 to 200 chats at once
// nearly every statement did, and each turn's steps started 60 to 230 ms later. A wait in which the event loop turned
// is no statement's: only the time the main thread was held since its last turn counts.
it.live("a fast statement that waited behind a transaction gives way nowhere", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    const holder = yield* db
      .transaction(() => db.all(fast).pipe(Effect.andThen(Effect.sleep("120 millis"))))
      .pipe(Effect.orDie, Effect.forkChild({ startImmediately: true }))
    yield* Effect.sleep("10 millis")
    const before = slowStatements.yields
    yield* db.all(fast).pipe(Effect.orDie)
    expect(slowStatements.yields - before).toBe(0)
    yield* Fiber.join(holder)
    // A slow statement's turn comes before the next one.
    const slowBefore = slowStatements.yields
    yield* db.all(slow).pipe(Effect.orDie)
    yield* db.all(fast).pipe(Effect.orDie)
    expect(slowStatements.yields - slowBefore).toBe(1)
  }),
)

// The same load check: wrapping every statement in a timing effect, even one that gave way nowhere, cost each step
// 60-230 ms under many chats at once, from the extra steps alone. A statement after a fast one is the statement itself.
it.live("a statement after a fast one runs as it is, with nothing around it", () =>
  Effect.gen(function* () {
    const db = (yield* Database.Service).db
    yield* db.all(fast).pipe(Effect.orDie)
    const statement = Effect.succeed(1)
    expect(afterSlow(statement)).toBe(statement)
  }),
)
