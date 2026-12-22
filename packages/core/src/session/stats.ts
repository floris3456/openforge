export * as SessionStats from "./stats.js"

import { DateTime, Effect, Schema, Semaphore } from "effect"
import { Checkpoints } from "../database/checkpoints.js"
import { Database } from "../database/database.js"
import { MediaFiles } from "../media/files.js"
import { StatsRead } from "./stats-read.js"
import { StatsThread } from "./stats-thread.js"

// openforge (task v3jzs9gh7yvw): the statistics of a database file are read on a thread of their own, over a
// connection of their own, so neither the service nor its chats' statements wait for them. That connection changes no
// data; while it reads, it makes the database's checkpoints in place of the service's commits (stats-worker.ts). A
// caller that is interrupted, such as a request whose client has gone, stops the read.

type Input = Omit<StatsRead.Input, "to"> & { readonly to?: number }

/** One is read at a time: beside a second reader no checkpoint would be complete (stats-worker.ts). */
const reading = Semaphore.makeUnsafe(1)

export class InvalidRangeError extends Schema.TaggedError<InvalidRangeError>()("SessionStats.InvalidRangeError", {
  from: Schema.Finite,
  to: Schema.Finite,
}) {}

export const get = Effect.fn("SessionStats.get")(function* (input: Input = {}) {
  const db = (yield* Database.Service).db
  const to = input.to ?? Date.now()
  if (input.from !== undefined && input.from >= to) return yield* new InvalidRangeError({ from: input.from, to })
  const asked: StatsRead.Input = { ...input, to }
  const here = StatsRead.read(db, asked, Effect.yieldNow)
  // Only a file can be opened a second time.
  const database = MediaFiles.database(db)
  const stats = yield* database === undefined
    ? here
    : Checkpoints.handOver(db).pipe(
        Effect.andThen(StatsThread.read({ database, input: asked }, db.$client.reserve)),
        Effect.scoped,
        reading.withPermit,
        Effect.catch((error) =>
          Effect.logWarning("the statistics are read on the service's thread: their own didn't start", {
            cause: String(error.cause),
          }).pipe(Effect.andThen(here)),
        ),
      )
  return {
    ...stats,
    range: { from: DateTime.makeUnsafe(stats.range.from), to: DateTime.makeUnsafe(stats.range.to) },
  }
})
