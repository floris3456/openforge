export * as HeldEvents from "./held-events.js"

import type { Deferred, Effect } from "effect"
import type { Event } from "@opencode/schema/event"

// openforge (task e6satmz6yr7f): durable events that wait for their aggregate's next one, to be stored in one commit with
// it (`Bus.hold`). A prompt to a chat at rest is three events before the model is asked: the prompt, its turn's start and
// its delivery into the history. Each is a commit, and on a slow disk each commit can wait by itself. Held, the first two
// go with the third, in the same order. Nobody hears of a held event before it is stored, and what it stands for exists
// only in this process until then: who holds one lets those see it who need to (`SessionInbox.pending`).

/** How long an event waits for the next one before it is stored without it. */
export const LIMIT_MS = 100

/** A new event as it is about to be stored. */
export interface Item {
  readonly definition: Event.DurableDefinition
  readonly event: Event.Payload
  readonly commit?: (seq: number) => Effect.Effect<void, unknown>
}

export interface Held extends Item {
  /** Told in the moment it is stored, before anyone else hears of it. */
  readonly told?: (event: Event.Payload) => void
  readonly stored: Deferred.Deferred<Event.Payload, unknown>
}

export interface Registry {
  readonly held: Map<string, Held[]>
  /** The aggregates of which a held event couldn't be stored: what builds on it mustn't be either (`PublishOptions.follows`). */
  readonly lost: Set<string>
}

export const make = (): Registry => ({ held: new Map(), lost: new Set() })

/** Adds one, and gives the aggregate's list: a new one when it is the first. */
export const add = (registry: Registry, aggregateID: string, item: Held) => {
  const list = registry.held.get(aggregateID) ?? []
  registry.held.set(aggregateID, list)
  list.push(item)
  return list
}

/** Takes an aggregate's held events out, to store them now. */
export const take = (registry: Registry, aggregateID: string): ReadonlyArray<Held> => {
  const list = registry.held.get(aggregateID) ?? []
  registry.held.delete(aggregateID)
  return list
}

/** Stands for a held event that couldn't be stored, to what follows it. */
export class Lost extends Error {
  override readonly name = "HeldEvents.Lost"
}
