export * as StoredCommit from "./stored-commit.js"

import { Effect } from "effect"
import type { Database } from "../database/database.js"

// openforge (task evak8bv5tsq2): a durable event's commit hook that only writes the store, by name, so that an event
// sent whole to the store's thread (EventCall) runs it there in the same transaction. The hook still runs as a closure
// where the event runs on the main thread; its steps say what the thread runs instead.

/** One step: a function `define`d under its name, and its arguments as the thread gets them. */
export interface Step {
  readonly name: string
  readonly args: ReadonlyArray<unknown>
}

export type Hook<E = never> = (seq?: number) => Effect.Effect<void, E>

type Body = (db: Database.Interface["db"], ...args: ReadonlyArray<never>) => Effect.Effect<void>

const key = Symbol.for("@openforge/StoredCommit")
const atSending = Symbol.for("@openforge/StoredCommit/sending")
const bodies = new Map<string, Body>()

/** A store-only commit step under its name; its module must be loaded wherever an event may run, the thread too. */
export const define = <A extends ReadonlyArray<unknown>>(
  name: string,
  body: (db: Database.Interface["db"], ...args: A) => Effect.Effect<void>,
) => {
  bodies.set(name, body as unknown as Body)
  return (...args: A): Step => ({ name, args })
}

/**
 * A hook that runs `local` here, and `steps` on the store's thread. A step that fails there rolls the event back, and
 * the event runs here, so `local` gives the caller its error.
 */
export const make = <E = never>(
  steps: ReadonlyArray<Step>,
  local: Hook<E>,
  /**
   * Asked in the moment the event goes to the thread, while no transaction of this process is open and before any later
   * statement of it: false runs the event here instead.
   */
  sending?: () => boolean,
): Hook<E> => Object.assign(local, { [key]: steps }, sending ? { [atSending]: sending } : {})

/** The steps of a hook made by `make`; undefined for any other hook. */
export const stepsOf = (hook: (seq: number) => Effect.Effect<void, unknown>): ReadonlyArray<Step> | undefined =>
  (hook as { [key]?: ReadonlyArray<Step> })[key]

/** What a hook made by `make` is asked as its event goes to the thread. */
export const sendingOf = (hook: (seq: number) => Effect.Effect<void, unknown>): (() => boolean) | undefined =>
  (hook as { [atSending]?: () => boolean })[atSending]

/** Two hooks one after the other: with steps when both have them. */
export const then = (first: Hook, second: Hook): Hook => {
  const both: Hook = (seq) => first(seq).pipe(Effect.andThen(second(seq)))
  const a = stepsOf(first)
  const b = stepsOf(second)
  const asked = [sendingOf(first), sendingOf(second)].filter((ask) => ask !== undefined)
  return a && b ? make([...a, ...b], both, asked.length > 0 ? () => asked.every((ask) => ask()) : undefined) : both
}

/** Runs steps on `db`, as the store's thread does. */
export const run = (db: Database.Interface["db"], steps: ReadonlyArray<Step>) =>
  Effect.forEach(
    steps,
    (step) => {
      const body = bodies.get(step.name)
      if (!body) return Effect.die(new Error(`No stored commit step ${step.name}`))
      return body(db, ...(step.args as ReadonlyArray<never>))
    },
    { discard: true },
  )
