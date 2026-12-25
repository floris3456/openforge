export * as MemoryWait from "./wait.js"

import { Clock, Effect, Fiber, Option } from "effect"
import type { SessionSchema } from "../session/schema.js"

// What memory adds to a prompt's wait (the workspace's task bzaf7pm7cp29): one limit for all of it, its look-ups in the
// store, its calls and the board's news, counted from when the prompt came in. A service that was held up leaves less
// of it, or none, and the step goes on without what is missing. A step no new prompt waits for has no such limit: there
// each call has its own.

/** How long a prompt waits for memory at most, in milliseconds. */
export const LIMIT = 2_000
/** From here on a step's log says how long memory held it up, in milliseconds. */
const SAID = 1_000

/** How much of the limit is left for a prompt that waits `since` then; undefined when none waits. */
export const left = (since: number | undefined) =>
  since === undefined
    ? Effect.succeed(undefined)
    : Clock.currentTimeMillis.pipe(Effect.map((now) => Math.max(0, since + LIMIT - now)))

/**
 * What `read` gives within the limit, else none, and at once: it is left to end by itself, since a read in the store
 * ends for nobody. So it may only read: what it finds is written by the caller, who is told when it came in time.
 */
export const within = <A, E, R>(read: Effect.Effect<A, E, R>, since: number | undefined) =>
  Effect.gen(function* () {
    const rest = yield* left(since)
    if (rest === undefined) return Option.some(yield* read)
    if (rest === 0) return Option.none<A>()
    const reading = yield* Effect.forkDetach(read, { startImmediately: true })
    const exit = yield* Fiber.await(reading).pipe(
      Effect.timeoutOption(rest),
      Effect.onExit(() => Effect.sync(() => reading.interruptUnsafe())),
    )
    if (Option.isNone(exit)) return Option.none<A>()
    return Option.some(yield* exit.value)
  })

/** Runs what memory does before a step, and says in the log how long it took when that is over a second. */
export const said = <A, E, R>(sessionID: SessionSchema.ID, since: number | undefined, effect: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const began = yield* Clock.currentTimeMillis
    const value = yield* effect
    const ms = (yield* Clock.currentTimeMillis) - began
    if (ms > SAID) yield* Effect.logInfo("memory held up a step", { sessionID, ms, cut: (yield* left(since)) === 0 })
    return value
  })
