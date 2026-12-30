import type { MessagePort } from "node:worker_threads"
import type { EventCall } from "../event/store-call.js"
import type { ReadAhead } from "./read-ahead.js"
import type { StoreUnit } from "./store-unit.js"
import type { Written } from "./statement-tables.js"

// openforge (spec database-off-main-thread): what the service and its store thread (store-worker.ts) send each other.
// A module of its own, since importing the thread's module runs it.

export type Start = {
  readonly filename: string
  readonly readonly: boolean
  readonly readwrite: boolean
  readonly create: boolean
  readonly disableWAL: boolean
  readonly busyTimeout: number
  /** Where the answers go: a port of their own, which the service can also read synchronously. */
  readonly answers: MessagePort
  /** How many answers the thread has sent, raised after each: the service can wait on it without its event loop. */
  readonly answered: Int32Array
}

/**
 * A statement, as an array since Bun copies one between threads faster than an object: its SQL, its parameters, and
 * VALUES (rows as arrays) and SAFE_INTEGERS or'ed; and the BEGIN of a transaction that starts with it, run first. A
 * BEGIN that fails is the statement's failure, and the statement doesn't run. `null` closes the store. An aggregate's
 * events sent whole (EventCall) run in a transaction of their own; the answer's rows are their sequences, or none when
 * nothing was committed.
 * A unit (StoreUnit) runs whole in a transaction that only reads; its answer's one row is its result, none when it was
 * declined or failed.
 * With `ahead` the thread runs those reads after the event or the statement, before its next message, and answers them
 * too; `apart` answers them by themselves, after the events' own answer.
 */
export type Request =
  | { readonly unit: StoreUnit.Call }
  | {
      readonly events: readonly [EventCall.Call, ...EventCall.Call[]]
      readonly ahead?: ReadonlyArray<ReadAhead.Read>
      readonly apart?: true
    }
  | readonly [
      sql: string,
      params: ReadonlyArray<unknown>,
      flags: number,
      begin?: string,
      ahead?: ReadonlyArray<ReadAhead.Read>,
    ]
  | null

export const VALUES = 1
export const SAFE_INTEGERS = 2

/** What a failure carried, so that the service's side can give the same error as a statement of its own. */
export type Failure = {
  readonly name: string
  readonly message: string
  readonly code?: string
  readonly errno?: number
  readonly byteOffset?: number
}

/**
 * A statement's answer: its rows or its failure, and whether the connection is in a transaction after it. An event's
 * also names what it wrote; `ahead` are the rows of each read that went with it, null for one that failed. `ran`: how long
 * the thread was at it, unless that was too short to tell of (`StatementWaits.COUNTED_MS`).
 */
export type Answer =
  | readonly [
      rows: ReadonlyArray<unknown>,
      inTransaction: boolean,
      failure?: undefined,
      written?: ReadonlyArray<Written>,
      ahead?: ReadonlyArray<ReadonlyArray<unknown> | null>,
      ran?: Ran,
    ]
  | readonly [rows: null, inTransaction: boolean, failure: Failure, written?: undefined, ahead?: undefined, ran?: Ran]

/** How many milliseconds, and the longest statement of it when that one was slow. */
export type Ran = readonly [took: number, sql?: string]

export type Reply =
  | { readonly _tag: "Ready" }
  | { readonly _tag: "Unopened"; readonly failure: Failure; readonly stage: "open" | "configure" }
