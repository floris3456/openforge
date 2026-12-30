import { afterAll, beforeAll } from "bun:test"
import { Effect } from "effect"
import { OwnThread } from "@opencode/core/database/own-thread"

/** Stores opened in this test file use a thread of their own from the start, or don't. */
export const useOwnThread = (on: boolean) => {
  const before = OwnThread.usual.on
  beforeAll(() => void (OwnThread.usual.on = on))
  afterAll(() => void (OwnThread.usual.on = before))
}

/** Runs `effect`, whose stores use a thread of their own from the start, or don't. */
export const withOwnThread = <A, E, R>(on: boolean, effect: () => Effect.Effect<A, E, R>) =>
  Effect.acquireUseRelease(
    Effect.sync(() => {
      const before = OwnThread.usual.on
      OwnThread.usual.on = on
      return before
    }),
    effect,
    (before) => Effect.sync(() => void (OwnThread.usual.on = before)),
  )
