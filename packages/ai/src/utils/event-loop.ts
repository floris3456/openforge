import { Context, Effect } from "effect"

/** How long work on the main thread runs before {@link giveWay} lets the event loop have a turn. */
export const SLICE_MS = 8

/**
 * True while the fiber holds what other fibers wait for, such as the database's one connection in a transaction:
 * {@link giveWay} then lets the work run on, since a turn would only queue them up behind it and make the hold last
 * longer. In TheorySnap's copy, giving way inside the runner's history transaction made requests that read the
 * database wait up to 281 ms instead of 204.
 */
export const Holding = Context.Reference<boolean>("@opencode/ai/EventLoop/Holding", { defaultValue: () => false })

const clock = { since: performance.now(), marking: false }

/** Whether `SLICE_MS` went by since the event loop last had a turn: work that checks often can skip the effect. */
export const due = () => performance.now() - clock.since >= SLICE_MS

/**
 * Long work on the main thread, such as decoding a long chat's history or encoding its request, passes through this
 * between its units. Once `SLICE_MS` went by since the event loop last had a turn, it gets one: a request, event or
 * timer that arrives meanwhile waits for about one slice, not for the whole job. Effect's own yield, every 2,048
 * operations, counts operations, not time, so a few long ones in a row never reach it.
 *
 * The clock is shared and restarts only after the event loop polled I/O, so fibers that resume in the same turn share
 * one slice instead of taking one each. The fiber resumes two hops on: Bun runs the immediates queued before a turn
 * ahead of that turn's I/O, so after a single hop a waiting request still waited for the next slice too.
 */
export const giveWay: Effect.Effect<void> = Effect.suspend(() => {
  if (!due()) return Effect.void
  return Effect.flatMap(Holding, (holding) => {
    if (holding) return Effect.void
    mark()
    return Effect.yieldNow.pipe(Effect.andThen(Effect.yieldNow))
  })
})

/** Restarts the clock two hops on, once the event loop has polled I/O; once per turn, however many fibers give way. */
const mark = () => {
  if (clock.marking) return
  clock.marking = true
  later(() =>
    later(() => {
      clock.since = performance.now()
      clock.marking = false
    }),
  )
}

const later = (task: () => void) => {
  if (typeof setImmediate === "function") setImmediate(task)
  else setTimeout(task, 0)
}
