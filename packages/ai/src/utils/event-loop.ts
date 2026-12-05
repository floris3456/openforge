import { Context, Effect } from "effect"

/** How long work on the main thread runs before {@link giveWay} lets the event loop have a turn. */
export const SLICE_MS = 8

/**
 * Work over more units than this, such as a history window's rows or a request's messages, gives the event loop turns
 * between them ({@link turnsFor}); shorter work runs through, as before. A long chat's rows took 20-30 µs each to
 * decode (the Planner's 572 in 10-20 ms), so this many take about 5 ms, within a slice.
 */
export const LONG_UNITS = 200

/**
 * A request this long or longer, in characters, is encoded and sent in slices; a shorter one in one call each, as
 * before. The sliced encoder costs about twice the CPU of one `JSON.stringify` up to 5 MB, while one call stays under a
 * slice there: a long chat's 4.4 MB body took 5.4 ms, its 20 MB body 26 ms (task 6aghfbm2zdq2).
 */
export const SLICE_CHARS = 8 * 1024 * 1024

/**
 * True while the fiber holds what other fibers wait for, such as the database's one connection in a transaction:
 * {@link giveWay} then lets the work run on, since a turn would only queue them up behind it and make the hold last
 * longer. In TheorySnap's copy, giving way inside the runner's history transaction made requests that read the
 * database wait up to 281 ms instead of 204.
 */
export const Holding = Context.Reference<boolean>("@opencode/ai/EventLoop/Holding", { defaultValue: () => false })

/** How many times work called {@link giveWay}: for tests, which show that short work never does. */
export const counts = { calls: 0 }

const clock = { since: performance.now(), marking: false }

/** Whether `SLICE_MS` went by since the event loop last had a turn: work that checks often can skip the effect. */
export const due = () => performance.now() - clock.since >= SLICE_MS

/**
 * Long work on the main thread, such as decoding a long chat's history or encoding its request, passes through this
 * between its units. Once `SLICE_MS` went by since the event loop last had a turn, it gets one: a request, event or
 * timer that arrives meanwhile waits for about one slice, not for the whole job. Effect's own yield, every 2,048
 * operations, counts operations, not time, so a few long ones in a row never reach it. Only long work calls it
 * ({@link turnsFor}): each turn costs the fiber its place behind every other ready one, which a busy service's many
 * short steps must not pay.
 *
 * The clock is shared and restarts only after the event loop polled I/O, so fibers that resume in the same turn share
 * one slice instead of taking one each. The fiber resumes two hops on: Bun runs the immediates queued before a turn
 * ahead of that turn's I/O, so after a single hop a waiting request still waited for the next slice too.
 */
export const giveWay: Effect.Effect<void> = Effect.suspend(() => {
  counts.calls++
  if (!due()) return Effect.void
  return Effect.flatMap(Holding, (holding) => {
    if (holding) return Effect.void
    mark()
    return Effect.yieldNow.pipe(Effect.andThen(Effect.yieldNow))
  })
})

/**
 * What work over `units` units passes through between them: {@link giveWay} when there are more than `limit`, nothing
 * otherwise, so short work, such as every step of a small chat, never calls it.
 */
export const turnsFor = (units: number, limit = LONG_UNITS): Effect.Effect<void> =>
  units > limit ? giveWay : Effect.void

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
