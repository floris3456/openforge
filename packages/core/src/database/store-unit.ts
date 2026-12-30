export * as StoreUnit from "./store-unit.js"

import { Context, Effect } from "effect"
import { isSqlError } from "effect/sql/SqlError"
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

/** Which rows a unit reads: its tables, and the chat they all belong to. */
export interface Rows {
  readonly tables: ReadonlyArray<string>
  readonly sessionID: string
}

const bodies = new Map<string, Body>()
const readBy = new Map<string, (...args: ReadonlyArray<never>) => Rows>()
const wholeBy = new Map<string, (...args: ReadonlyArray<never>) => string | undefined>()
const key = Symbol.for("@openforge/StoreUnit")

/** A unit as a read among others (ReadAhead): this before its name, and its arguments as JSON for its one parameter. */
const READ = "unit:"
export const asRead = (call: Call): readonly [string, ReadonlyArray<unknown>, number] => [
  READ + call.name,
  [JSON.stringify(call.args)],
  0,
]
export const isRead = (sql: string) => sql.startsWith(READ)
export const fromRead = (sql: string, params: ReadonlyArray<unknown>): Call | undefined =>
  isRead(sql) ? { name: sql.slice(READ.length), args: JSON.parse(params[0] as string) } : undefined

/** What a unit reads, when it said so: only such a one can be read ahead. */
export const rowsOf = (call: Call): Rows | undefined => readBy.get(call.name)?.(...(call.args as ReadonlyArray<never>))

/** The chat whose whole history a unit reads, when it does. */
export const wholeOf = (call: Call) => wholeBy.get(call.name)?.(...(call.args as ReadonlyArray<never>))

/** A unit under its name. Its arguments and its result are plain values; its module must be loaded by the thread too. */
export const define = <A extends ReadonlyArray<unknown>, R, E>(
  name: string,
  body: (db: Db, ...args: A) => Effect.Effect<R, E>,
  /** What it reads: with it a turn's event can take the unit along. */
  rows?: (...args: A) => Rows,
  /** The chat whose whole history it reads, when it does: from the disk, no other chat's statement may wait for it. */
  whole?: (...args: A) => string | undefined,
) => {
  bodies.set(name, body as unknown as Body)
  if (whole) wholeBy.set(name, whole as unknown as (...args: ReadonlyArray<never>) => string | undefined)
  if (rows) readBy.set(name, rows as unknown as (...args: ReadonlyArray<never>) => Rows)
  return (db: Db, ...args: A): Effect.Effect<R, E> =>
    Effect.gen(function* () {
      const runner = (db.$client as { [key]?: Runner })[key]
      const sent = runner && (yield* runner.available) ? yield* runner.run({ name, args }) : undefined
      if (sent) return sent.value as R
      if (!(yield* AtOneMoment)) return yield* body(db, ...args)
      return yield* db.transaction(() => body(db, ...args)).pipe(Effect.catchIf(isSqlError, Effect.die))
    })
}

/** Whether a unit that runs here is to read one moment of the store too. */
const AtOneMoment = Context.Reference<boolean>("@opencode/StoreUnit/AtOneMoment", { defaultValue: () => false })

/**
 * Runs `read`, whose units must each read one moment of the store, and which else reads only what never changes: with a
 * thread to run units, as it is, a unit the thread doesn't run in a transaction of its own; without, in one transaction.
 */
export const atOneMoment = <A, E, R>(db: Db, read: Effect.Effect<A, E, R>) =>
  Effect.gen(function* () {
    const runner = (db.$client as { [key]?: Runner })[key]
    return runner && (yield* runner.available)
      ? yield* Effect.provideService(read, AtOneMoment, true)
      : yield* db.transaction(() => read)
  })

export const bodyOf = (name: string) => bodies.get(name)

export const offer = <C extends object>(client: C, runner: Runner): C => Object.assign(client, { [key]: runner })
