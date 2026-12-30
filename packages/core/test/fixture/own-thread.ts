import { afterAll, beforeAll } from "bun:test"
import { Effect } from "effect"
import { OwnThread } from "@opencode/core/database/own-thread"

/** Both where a store opens and where a service without the setting moves it. Gives what puts back how it was. */
const set = (on: boolean) => {
  const before = { start: OwnThread.start.on, usual: OwnThread.usual.on }
  OwnThread.start.on = on
  OwnThread.usual.on = on
  return () => {
    OwnThread.start.on = before.start
    OwnThread.usual.on = before.usual
  }
}

/** Stores opened in this test file use a thread of their own from the start, or don't. */
export const useOwnThread = (on: boolean) => {
  let restore = () => {}
  beforeAll(() => void (restore = set(on)))
  afterAll(() => restore())
}

/** Runs `effect`, whose stores use a thread of their own from the start, or don't. */
export const withOwnThread = <A, E, R>(on: boolean, effect: () => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => set(on)),
    effect,
    (restore) => Effect.sync(restore),
  )
