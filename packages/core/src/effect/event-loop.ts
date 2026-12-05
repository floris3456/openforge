export * as EventLoop from "./event-loop.js"

import { Effect } from "effect"

/** How long work on the main thread runs before {@link giveWay} lets the event loop have a turn. */
export const SLICE_MS = 8

const clock = { since: performance.now() }

/**
 * Long work on the main thread, such as decoding a long chat's history, passes through this between its units. Once
 * `SLICE_MS` went by since the last turn it gave, the event loop gets one: a request, event or timer that arrives
 * meanwhile then waits for a slice, not for the whole job. `Effect.yieldNow` resumes the fiber from `setImmediate`,
 * after pending I/O; a microtask would not let I/O through. Effect's own yield, every 2,048 operations, counts
 * operations, not time, so a few long ones in a row never reach it.
 */
export const giveWay: Effect.Effect<void> = Effect.suspend(() =>
  performance.now() - clock.since < SLICE_MS
    ? Effect.void
    : Effect.yieldNow.pipe(
        Effect.andThen(
          Effect.sync(() => {
            clock.since = performance.now()
          }),
        ),
      ),
)
