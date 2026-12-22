export * as StatsThread from "./stats-thread.js"

import type { Worker } from "node:worker_threads"
import { Effect, Queue, Schema, type Scope } from "effect"
import type { Reply, Request, Start } from "./stats-worker.js"

// openforge (task v3jzs9gh7yvw): the service's side of stats-worker.ts.

export class UnavailableError extends Schema.TaggedError<UnavailableError>()("StatsThread.UnavailableError", {
  cause: Schema.Defect(),
}) {}

/** How long a stopped thread gets to finish its statement and close its connection. */
const STOP_MILLIS = 5_000

/**
 * Reads the statistics on a thread of their own; interrupted, it stops the thread. Fails when the thread can't start.
 * `hold`, in a scope, holds the service's connection to the database: none of its statements runs until the scope
 * closes.
 */
export const read = (
  start: Start,
  hold: Effect.Effect<unknown, unknown, Scope.Scope>,
  url = new URL("./stats-worker.js", import.meta.url),
) => Effect.acquireUseRelease(spawn(start, url), (thread) => answer(thread, hold), stop)

type Thread = {
  readonly worker: Worker
  /** What it sent since Ready, and how it ended. */
  readonly replies: Queue.Queue<Reply>
  readonly ended: Promise<void>
}

const answer = Effect.fnUntraced(function* (thread: Thread, hold: Effect.Effect<unknown, unknown, Scope.Scope>) {
  let reply = yield* Queue.take(thread.replies)
  while (reply._tag !== "Read") {
    if (reply._tag === "Failed") return yield* Effect.die(new Error(reply.message))
    // Its next reply, Unlock, comes once it is done with the database.
    if (reply._tag === "Lock")
      reply = yield* hold.pipe(
        Effect.orDie,
        Effect.andThen(Effect.sync(() => thread.worker.postMessage({ _tag: "Locked" } satisfies Request))),
        Effect.andThen(Queue.take(thread.replies)),
        Effect.scoped,
      )
    else reply = yield* Queue.take(thread.replies)
  }
  return reply.stats
})

const spawn = Effect.fnUntraced(function* (start: Start, url: URL) {
  const replies = yield* Queue.unbounded<Reply>()
  return yield* Effect.tryPromise({
    try: async (): Promise<Thread> => {
      const { Worker } = await import("node:worker_threads")
      const worker = new Worker(url, { workerData: start })
      const ready = Promise.withResolvers<void>()
      const ended = Promise.withResolvers<void>()
      const fail = (message: string) => {
        ready.reject(new Error(message))
        Queue.offerUnsafe(replies, { _tag: "Failed", message })
      }
      worker.on("message", (reply: Reply) => {
        if (reply._tag === "Ready") return ready.resolve()
        if (reply._tag === "Failed") return fail(reply.message)
        Queue.offerUnsafe(replies, reply)
      })
      worker.on("error", (error: Error) => {
        fail(String(error))
        ended.resolve()
      })
      worker.on("exit", (code) => {
        fail(`the statistics' thread exited with code ${code}`)
        ended.resolve()
      })
      await ready.promise
      return { worker, replies, ended: ended.promise }
    },
    catch: (cause) => new UnavailableError({ cause }),
  })
})

// Never terminated: SQLite keeps the locks of a connection that was never closed. A thread that doesn't stop in time is
// left to end with the process.
const stop = ({ worker, ended }: Thread) =>
  Effect.sync(() => worker.postMessage({ _tag: "Stop" } satisfies Request)).pipe(
    Effect.andThen(Effect.promise(() => ended)),
    Effect.timeoutOption(STOP_MILLIS),
    Effect.andThen(Effect.sync(() => worker.unref())),
  )
