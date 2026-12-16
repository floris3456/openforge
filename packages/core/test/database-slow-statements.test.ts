import { expect } from "bun:test"
import { sql } from "drizzle-orm"
import { Database } from "@opencode/core/database/database"
import { AppNodeBuilder } from "@opencode/core/effect/app-node-builder"
import { LayerNode } from "@opencode/util/effect/layer-node"
import { Effect } from "effect"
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
    expect(yield* turnsDuring(statements(fast))).toBe(0)
    // As a disk that slow does: then also inside a transaction.
    expect(yield* turnsDuring(db.transaction(() => statements(slower)).pipe(Effect.orDie))).toBeGreaterThanOrEqual(4)
  }),
)
