import { existsSync, statSync } from "node:fs"
import { parentPort, workerData } from "node:worker_threads"
import { sqliteLayer } from "#sqlite"
import { Cause, Deferred, Effect, Exit, Queue } from "effect"
import { EffectDrizzleSqlite } from "../database/drizzle.js"
import { StatsRead } from "./stats-read.js"

// openforge (task v3jzs9gh7yvw): reads one request's statistics on a thread of its own, over a connection of its own to
// the database file that changes no data. The service starts it with `workerData` (StatsThread); it answers once and
// ends. Stop ends the read between two statements and closes the connection: SQLite keeps the locks of one that was
// never closed.
//
// While it runs it makes the database's checkpoints, and the service's commits make none (Checkpoints). It makes one
// between two of its statements and asks for the service's connection first (Lock, until Unlock): with no reader and no
// writer beside it a checkpoint is complete, and the write-ahead log starts over. Any other one leaves a rest, and the
// log only grows: to 205 MB beside 10 chats.

export type Start = { readonly database: string; readonly input: StatsRead.Input }
export type Request = { readonly _tag: "Stop" } | { readonly _tag: "Locked" }
export type Reply =
  | { readonly _tag: "Ready" }
  | { readonly _tag: "Lock" }
  | { readonly _tag: "Unlock" }
  | { readonly _tag: "Read"; readonly stats: StatsRead.Stats }
  | { readonly _tag: "Failed"; readonly message: string }

/** The write-ahead log's size past which it makes a checkpoint, about what the log reaches beside busy chats anyway. */
const LOG_LIMIT = 16 * 1024 * 1024
/** How long it waits between two, as another process that reads the database can keep one from being complete. */
const CHECKPOINT_MILLIS = 250

const size = (file: string) => statSync(file, { throwIfNoEntry: false })?.size ?? 0

const port = parentPort
if (port) {
  const start = workerData as Start
  const post = (reply: Reply) => port.postMessage(reply)
  const stopped = Deferred.makeUnsafe<void>()
  const work = Effect.gen(function* () {
    const db = yield* EffectDrizzleSqlite.makeWithDefaults()
    // As the service's connection has it.
    yield* db.run("PRAGMA cache_size = -64000")
    // A connection opened read-only can't make checkpoints; this one can, and nothing else that writes.
    yield* db.run("PRAGMA query_only = ON")
    const locked = yield* Queue.unbounded<void>()
    port.on("message", (request: Request) => {
      if (request._tag === "Stop") Deferred.doneUnsafe(stopped, Exit.void)
      else Queue.offerUnsafe(locked, undefined)
    })
    const log = `${start.database}-wal`
    let last = -Infinity
    const checkpoint = Effect.gen(function* () {
      post({ _tag: "Lock" })
      yield* Queue.take(locked)
      // It also cuts the file to nothing, so the file's size is the log's. It waits for no other process.
      yield* db
        .run("PRAGMA busy_timeout = 0")
        .pipe(
          Effect.andThen(db.run("PRAGMA wal_checkpoint(TRUNCATE)")),
          Effect.ignore,
          Effect.ensuring(db.run("PRAGMA busy_timeout = 5000").pipe(Effect.ignore)),
        )
      post({ _tag: "Unlock" })
      last = performance.now()
    })
    const due = () => performance.now() - last >= CHECKPOINT_MILLIS && size(log) > LOG_LIMIT
    const between = Effect.suspend(() => (due() ? checkpoint : Effect.yieldNow))
    post({ _tag: "Ready" })
    post({ _tag: "Read", stats: yield* StatsRead.read(db, start.input, between) })
  })
  const reading = Effect.raceFirst(work, Deferred.await(stopped)).pipe(
    Effect.scoped,
    Effect.provide(sqliteLayer({ filename: start.database })),
  )
  void Effect.runPromise(
    // Opening a file that is gone would make an empty one in its place.
    Effect.suspend(() =>
      existsSync(start.database) ? reading : Effect.die(new Error(`no database at ${start.database}`)),
    ).pipe(Effect.catchCause((cause) => Effect.sync(() => post({ _tag: "Failed", message: Cause.pretty(cause) })))),
  ).then(() => port.close())
}
