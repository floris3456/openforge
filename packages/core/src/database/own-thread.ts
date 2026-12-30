export * as OwnThread from "./own-thread.js"

import type { Effect } from "effect"
import type { SqlError } from "effect/sql/SqlError"

// openforge (spec database-off-main-thread): what a store's SQL client offers when its statements can run on a thread of
// their own (StoreSwitch). A module of its own, as light as it is: a store of another runtime offers nothing.

/** Whether a service's store works on a thread of its own where `database.own_thread` says nothing. */
export const usual = { on: true }

/**
 * Whether a store file opened on the main thread has a thread of its own from its opening on. A service sets it from its
 * config files before it opens the store, so that no statement of its start holds the main thread.
 */
export const start = { on: false }

export interface Switch {
  readonly on: () => boolean
  /**
   * Moves the store's statements to a thread of their own, or back to this one, while the store is in use: what is sent
   * already ends where it began, what comes meanwhile waits and goes on at the new place. Fails when that place can't
   * open the store: its statements then stay where they are.
   */
  readonly use: (on: boolean) => Effect.Effect<void, SqlError>
}

const key = Symbol.for("@openforge/OwnThread")

/** The switch of a store's SQL client, when it has one. */
export const of = (client: object): Switch | undefined => (client as { [key]?: Switch })[key]

export const offer = <C extends object>(client: C, value: Switch): C => Object.assign(client, { [key]: value })
