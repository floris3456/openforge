export * as EventCall from "./store-call.js"

import type { Effect } from "effect"
import type { StoredCommit } from "./stored-commit.js"

// openforge (task evak8bv5tsq2): a durable event sent whole to a store that runs its statements on a thread of its own
// (store-thread.ts): the thread runs the event's transaction (EventCommit.run) with its projectors, in one round trip
// instead of one for each statement. Bus.publish sends an event this way when its store offers it, and Bus.publishAll
// its events, all in one transaction.

/** A new event of this process, as the store's thread gets it: its versioned type, its data encoded by its schema. */
export interface Call {
  readonly type: string
  readonly id: string
  readonly created: number
  readonly location?: unknown
  readonly metadata?: Record<string, unknown>
  readonly data: unknown
  readonly aggregateID: string
  readonly persist: boolean
  /** How many projectors it has here: the thread declines it when it has another number. */
  readonly projectors: number
  /** Its commit hook's store-only steps (StoredCommit). */
  readonly commit?: ReadonlyArray<StoredCommit.Step>
  /** Its check's store-only steps (StoredCommit): one that fails rolls the event back, and the caller runs it. */
  readonly check?: ReadonlyArray<StoredCommit.Step>
}

export interface Runner {
  /** Whether the calling fiber may send an event: not while it holds a transaction of its own. */
  readonly available: Effect.Effect<boolean>
  /**
   * The sequences of an aggregate's events, once their transaction committed; undefined when the thread declined one or
   * the transaction failed and was rolled back: nothing of them was written, and the caller runs them itself, as before.
   * `sending` is asked as they are sent (`StoredCommit.make`): false sends nothing. `apart` answers as soon as they are
   * committed: what is read ahead with them comes after it, for whom that is needed.
   */
  readonly run: (
    calls: readonly [Call, ...Call[]],
    sending?: () => boolean,
    apart?: boolean,
  ) => Effect.Effect<ReadonlyArray<number> | undefined>
  /** Says that an event of this type comes later than what is read after it: the turn's next read takes the others along. */
  readonly opened: (aggregateID: string, type: string) => Effect.Effect<void>
}

const key = Symbol.for("@openforge/EventCall")

/** The runner of a store's SQL client, when the store offers one. */
export const of = (client: object): Runner | undefined => (client as { [key]?: Runner })[key]

export const offer = <C extends object>(client: C, runner: Runner): C => Object.assign(client, { [key]: runner })
