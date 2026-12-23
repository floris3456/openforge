export * as Checkpoints from "./checkpoints.js"

import { Effect, Semaphore } from "effect"
import { sql } from "drizzle-orm"
import type { Database } from "./database.js"

// openforge (task v3jzs9gh7yvw): SQLite folds the write-ahead log into the database file (a checkpoint) in the commit
// that takes the log past a size, on the thread that commits. A worker with a connection of its own to the same file
// does it instead while it runs: a checkpoint syncs the disk, and beside a reader it can't finish, so every following
// commit would try again.

type Held = { workers: number; previous: number; readonly lock: Semaphore.Semaphore }

const connections = new WeakMap<object, Held>()

const heldOf = (db: object) => {
  const known = connections.get(db)
  if (known) return known
  const held = { workers: 0, previous: 0, lock: Semaphore.makeUnsafe(1) }
  connections.set(db, held)
  return held
}

/** Until the scope closes, `db`'s own commits make no checkpoints. Several workers may hold them at once. */
export const handOver = (db: Database.Interface["db"]) => {
  const held = heldOf(db)
  return Effect.acquireRelease(
    Effect.gen(function* () {
      if (held.workers === 0) {
        const row = yield* db.get<{ wal_autocheckpoint: number }>(sql`PRAGMA wal_autocheckpoint`)
        held.previous = row?.wal_autocheckpoint ?? 1000
        yield* db.run(sql`PRAGMA wal_autocheckpoint = 0`)
      }
      held.workers++
    }).pipe(Effect.orDie, held.lock.withPermit),
    () =>
      Effect.suspend(() =>
        --held.workers > 0
          ? Effect.void
          : db.run(sql.raw(`PRAGMA wal_autocheckpoint = ${held.previous}`)).pipe(Effect.ignore),
      ).pipe(held.lock.withPermit),
  )
}
