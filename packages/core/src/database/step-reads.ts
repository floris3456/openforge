export * as StepReads from "./step-reads.js"

import { Context, Effect } from "effect"

// openforge (task hwhy5dzpn3xr): within one step of a chat, a read the store thread already answered is answered again
// without a round trip, keyed by its exact statement and arguments, while nothing it read from has been written since
// and it is younger than MAX_AGE_MS. Any write through the store to a table it read, an event sent whole that wrote one
// (the thread names the tables it wrote; while its answer is out, every table), and any write the client can't name
// clear it. Nothing carries from one step to the next.

/** The oldest reuse: another process's write, which this process doesn't see, shows within this. */
export const MAX_AGE_MS = 500

/** MAX_AGE_MS, or OPENFORGE_STEP_READS_MAX_AGE_MS: a count of a turn's round trips sets it high, so that a busy
 *  machine's slower turn doesn't read again what a quick one reuses. */
export const maxAgeMs = () => Number(process.env.OPENFORGE_STEP_READS_MAX_AGE_MS) || MAX_AGE_MS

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

export { readTables, writtenTable } from "./statement-tables.js"
