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

/** Which rows a unit reads: its tables, and the chat they all belong to. */
export interface Rows {
  readonly tables: ReadonlyArray<string>
  readonly sessionID: string
}

const bodies = new Map<string, Body>()
const readBy = new Map<string, (...args: ReadonlyArray<never>) => Rows>()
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

/** A unit under its name. Its arguments and its result are plain values; its module must be loaded by the thread too. */
export const define = <A extends ReadonlyArray<unknown>, R, E>(
  name: string,
  body: (db: Db, ...args: A) => Effect.Effect<R, E>,
  /** What it reads: with it a turn's event can take the unit along. */
  rows?: (...args: A) => Rows,
) => {
  bodies.set(name, body as unknown as Body)
  if (rows) readBy.set(name, rows as unknown as (...args: ReadonlyArray<never>) => Rows)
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
