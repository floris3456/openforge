export * as StepReads from "./step-reads.js"

import { Context, Effect, Option } from "effect"
import type { ReadAhead } from "./read-ahead.js"

// openforge (task hwhy5dzpn3xr): within one step of a chat, a read the store thread already answered is answered again
// without a round trip, keyed by its exact statement and arguments, while nothing it read from has been written since
// and it is younger than MAX_AGE_MS. A write clears what it may have changed: a table's rows of one chat when both the
// write and the read name the chat they belong to, else all of the table's; a write the client can't name clears
// everything. What a step read itself never carries to the next one. The reads the thread ran ahead with an event
// (ReadAhead) serve whatever comes after that event in the turn, by the same rules.

/** The oldest reuse: another process's write, which this process doesn't see, shows within this. */
export const MAX_AGE_MS = 500

/** MAX_AGE_MS, or OPENFORGE_STEP_READS_MAX_AGE_MS: a count of a turn's round trips sets it high, so that a busy
 *  machine's slower turn doesn't read again what a quick one reuses. */
export const maxAgeMs = () => Number(process.env.OPENFORGE_STEP_READS_MAX_AGE_MS) || MAX_AGE_MS

export interface Entry {
  readonly rows: ReadonlyArray<unknown>
  readonly at: number
  readonly tables: ReadonlyArray<string>
  /** The chats all its rows belong to; undefined when they may be any's. */
  readonly owners: ReadonlyArray<string> | undefined
  /** The client's write count when the read was sent, and how often the store was written past it (`unseen`). */
  readonly sent: number
  readonly epoch: number
  /** The event it was read ahead with. */
  readonly ahead?: Asked
}

const written = { unseen: 0 }
export const epoch = () => written.unseen

/** Says that a connection the client doesn't see, such as the media keeper's, writes: nothing read before is reused. */
export const unseen = () => void written.unseen++

/** What was asked for at one place, such as after one of a turn's events: its reads by key. */
export interface Asked {
  readonly place: string
  readonly reads: Map<string, ReadAhead.Read>
  /** Set once the place was learned: takes in what is asked for later. */
  late?: (read: ReadAhead.Read) => void
}

/** Notes that a read was asked for. */
export const ask = (asked: Asked | undefined, key: string, read: ReadAhead.Read) => {
  if (!asked || asked.reads.has(key)) return
  asked.reads.set(key, read)
  asked.late?.(read)
}

export interface Turn {
  readonly sessionID: string
  /** The turn's newest event, by its type, and what came after it. */
  last?: string
  asked?: Asked
  /** What came after each of its events until the same one comes again or the turn ends: only then is it learned. */
  readonly places: Map<string, Asked>
  learn?: (asked: Asked) => void
  /** What its next read takes along, after an event that is stored later (`EventCall.Runner.opened`). */
  along?: ReadonlyArray<ReadAhead.Read>
  /** The turn ended: work it left behind, such as a background job, reads for itself. */
  over?: true
}

/** A request whose first read takes along those that such requests made before. */
export interface Request {
  readonly names: ReadonlyArray<string>
  readonly asked: Asked
  /** What came after each of its events. */
  readonly after: Asked[]
  begun?: true
  learn?: (asked: Asked) => void
  over?: true
}

export interface Interface {
  readonly entries: Map<string, Entry>
  readonly turn?: Turn
  readonly request?: Request
  /** For what reacts to an event: what was asked for after it. */
  readonly reaction?: Asked
}

export class Service extends Context.Service<Service, Interface>()("@opencode/StepReads") {}

const turns = new Map<string, Interface>()

/** Runs `effect` as part of a chat's turn, from its start to `ended`: what is read ahead with its events serves it. */
export const during = <A, E, R>(sessionID: string, effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const turn = turns.get(sessionID) ?? { entries: new Map(), turn: { sessionID, places: new Map() } }
    turns.set(sessionID, turn)
    return Effect.provideService(effect, Service, turn)
  })

/** Forgets a turn that ended, once what it asked for is learned. */
export const ended = (sessionID: string) =>
  Effect.sync(() => {
    const found = turns.get(sessionID)
    if (!found?.turn) return
    turns.delete(sessionID)
    for (const asked of found.turn.places.values()) found.turn.learn?.(asked)
    found.turn.over = true
    found.turn.places.clear()
    found.entries.clear()
  })

/** What was read ahead with the newest events of turns and requests, by the event's id: for what reacts to them. */
const reactions = new Map<string, Interface>()
const MOST_REACTIONS = 256

export const reacting = (eventID: string, reaction: Asked, entries: Interface["entries"]) => {
  reactions.set(eventID, { entries, reaction })
  if (reactions.size > MOST_REACTIONS) reactions.delete(reactions.keys().next().value!)
}

/** Runs `effect`, which reacts to an event, with what was read ahead with it: with nothing, for one of no turn. */
export const beside = <A, E, R>(eventID: string, effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const reaction = reactions.get(eventID)
    return reaction ? Effect.provideService(effect, Service, reaction) : effect
  })

/**
 * Runs `effect` as one request about `names`, such as its chat and its message: a read is reused within it, by the same
 * rules as a step's, and its first one takes along the others that requests of this `place` made before.
 */
export const request = <A, E, R>(place: string, names: ReadonlyArray<string>, effect: Effect.Effect<A, E, R>) =>
  Effect.suspend(() => {
    const request: Request = { names, asked: { place, reads: new Map() }, after: [] }
    const within: Interface = { entries: new Map(), request }
    return Effect.provideService(effect, Service, within).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (request.begun) request.learn?.(request.asked)
          for (const asked of request.after) request.learn?.(asked)
          request.over = true
          within.entries.clear()
        }),
      ),
    )
  })

/** Runs `effect` as one step: its reads may be reused within it, and none of its own after it. */
export const step = <A, E, R>(effect: Effect.Effect<A, E, R>) =>
  Effect.flatMap(Effect.serviceOption(Service), (outer) => {
    const within = Option.getOrUndefined(outer)
    if (!within?.turn) return Effect.provideService(effect, Service, { entries: new Map() })
    for (const [key, entry] of within.entries) if (!entry.ahead) within.entries.delete(key)
    return effect
  })

/** The reads kept for a fiber's work; undefined outside a step and once its turn or request ended. */
export const of = (context: Context.Context<never>) => {
  const found = Option.getOrUndefined(Context.getOption(context, Service))
  return found?.turn?.over || found?.request?.over ? undefined : found
}

export { readsOf, readTables, writtenBy, writtenTable } from "./statement-tables.js"
