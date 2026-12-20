export * as StepReads from "./step-reads.js"

import { Context, Effect } from "effect"

// openforge (task hwhy5dzpn3xr): within one step of a chat, a read the store thread already answered is answered again
// without a round trip, keyed by its exact statement and arguments, while nothing it read from has been written since
// and it is younger than MAX_AGE_MS. Any write through the store to a table it read, any event sent whole (save to the
// tables events never write), and any write the client can't name clear it. Nothing carries from one step to the next.

/** The oldest reuse: another process's write, which this process doesn't see, shows within this. */
export const MAX_AGE_MS = 500

/** Tables no event's projection writes: an event sent whole leaves their reads reusable. */
export const NOT_BY_EVENTS: ReadonlySet<string> = new Set(["credential"])

export interface Entry {
  readonly rows: ReadonlyArray<unknown>
  readonly at: number
  readonly tables: ReadonlyArray<string>
  /** The client's write count when the read was sent. */
  readonly sent: number
}

export interface Interface {
  readonly entries: Map<string, Entry>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/StepReads") {}

/** Runs `effect` as one step: its reads may be reused within it, and none after it. */
export const step = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => Effect.provideService(effect, Service, { entries: new Map() }))

/** The tables a read names, or undefined when it isn't a plain read. */
export const readTables = (sql: string) => {
  if (!/^\s*select\b/i.test(sql)) return undefined
  return [...sql.matchAll(/\b(?:from|join)\s+"?([A-Za-z0-9_]+)"?/gi)].map((match) => match[1]!.toLowerCase())
}

/** The table a statement writes, "*" when it writes but can't be named, or undefined for a read or a transaction's
 *  own statements (BEGIN, COMMIT, ROLLBACK, savepoints, pragmas), whose writes are named one by one. */
export const writtenTable = (sql: string) => {
  if (/^\s*(?:select|begin|commit|rollback|savepoint|release|pragma)\b/i.test(sql)) return undefined
  const match = sql.match(
    /^\s*(?:insert(?:\s+or\s+\w+)?\s+into|replace\s+into|update(?:\s+or\s+\w+)?|delete\s+from)\s+"?([A-Za-z0-9_]+)"?/i,
  )
  return match ? match[1]!.toLowerCase() : "*"
}
