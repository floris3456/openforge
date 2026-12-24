export * as StoreUnit from "./store-unit.js"

import { Effect } from "effect"
import type { Database } from "./database.js"

// openforge (task hwhy5dzpn3xr): a piece of store work that only reads, by name, run whole on a store's own thread: one
// round trip instead of one for each statement. It reads one moment of the store there, as in a transaction. Where the
// store has no thread, or the calling fiber is in a transaction, it runs here, statement by statement; so does one
// that failed there, so that its caller gets its error.

type Db = Database.Interface["db"]
type Body = (db: Db, ...args: ReadonlyArray<never>) => Effect.Effect<unknown, unknown>

export interface Call {
  readonly name: string
  readonly args: ReadonlyArray<unknown>
}

export interface Runner {
  /** Whether the calling fiber may send a unit: not while it holds a transaction of its own. */
  readonly available: Effect.Effect<boolean>
  /** What the unit read; undefined when the thread declined it or it failed there. */
  readonly run: (call: Call) => Effect.Effect<{ readonly value: unknown } | undefined>
}

const bodies = new Map<string, Body>()
const key = Symbol.for("@openforge/StoreUnit")

/** A unit under its name. Its arguments and its result are plain values; its module must be loaded by the thread too. */
export const define = <A extends ReadonlyArray<unknown>, R, E>(
  name: string,
  body: (db: Db, ...args: A) => Effect.Effect<R, E>,
) => {
  bodies.set(name, body as unknown as Body)
  return (db: Db, ...args: A): Effect.Effect<R, E> =>
    Effect.gen(function* () {
      const runner = (db.$client as { [key]?: Runner })[key]
      const sent = runner && (yield* runner.available) ? yield* runner.run({ name, args }) : undefined
      return sent ? (sent.value as R) : yield* body(db, ...args)
    })
}

/** Whether the store runs units on a thread of its own. */
export const offered = (db: Db) => (db.$client as { [key]?: Runner })[key] !== undefined

export const bodyOf = (name: string) => bodies.get(name)

export const offer = <C extends object>(client: C, runner: Runner): C => Object.assign(client, { [key]: runner })
