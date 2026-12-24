export * as EventCommit from "./commit.js"

import { Effect, Schema } from "effect"
import { Event } from "@opencode/schema/event"
import { SessionLegacy } from "@opencode/schema/session-legacy"
import { and, eq, sql } from "drizzle-orm"
import { isDeepStrictEqual } from "node:util"
import type { Database } from "../database/database.js"
import { InvalidDurableEventError, isSession, occupied, type Subscriber } from "../bus.js"
import { EventSequenceTable, EventTable } from "./sql.js"

// openforge (task evak8bv5tsq2): the body of a durable event's transaction, Bus.publish's and replay's, moved here from
// bus.ts unchanged so that the store thread (store-events.ts) runs the same code for an event sent to it whole.

export interface Input {
  readonly seq: number
  readonly aggregateID: string
  readonly ownerID?: string
  readonly strictOwner?: boolean
}

/** What the transaction committed, or undefined when it committed nothing new (a replay already applied). */
export interface Committed<R> {
  readonly aggregateID: string
  readonly seq: number
  readonly event: Event.Payload
  readonly route: R
}

// The statements every event of this process runs, built once for each store.
const built = new WeakMap<Database.Interface["db"], ReturnType<typeof build>>()

const statements = (db: Database.Interface["db"]) => {
  const known = built.get(db)
  if (known) return known
  const made = build(db)
  built.set(db, made)
  return made
}

const build = (db: Database.Interface["db"]) => {
  const aggregateID = sql.placeholder("aggregateID")
  const next = (session: boolean) =>
    db
      .insert(EventSequenceTable)
      .values([{ aggregate_id: aggregateID, seq: sql`${occupied(aggregateID, session)} + 1` }])
      .onConflictDoUpdate({
        target: EventSequenceTable.aggregate_id,
        set: { seq: sql`max(${EventSequenceTable.seq}, ${occupied(aggregateID, session)}) + 1` },
      })
      .returning({
        seq: sql<number>`${EventSequenceTable.seq} - 1`,
        ownerID: EventSequenceTable.owner_id,
      })
      .prepare()
  return {
    ofSession: next(true),
    ofOther: next(false),
    /** Stores an event; without a row back its id is there already. */
    store: db
      .insert(EventTable)
      .values([
        {
          id: sql.placeholder("id"),
          aggregate_id: aggregateID,
          seq: sql.placeholder("seq"),
          created: sql.placeholder("created"),
          type: sql.placeholder("type"),
          data: sql.placeholder("data"),
        },
      ])
      .onConflictDoNothing({ target: EventTable.id })
      .returning({ seq: EventTable.seq })
      .prepare(),
  }
}

/** The transaction's body: run it inside the store's transaction. */
export const run = <E, R>(
  db: Database.Interface["db"],
  args: {
    readonly definition: Event.Definition
    readonly event: Event.Payload
    /** The event's data as its schema encodes it, where that is known already. */
    readonly encoded?: Record<string, unknown>
    readonly aggregateID: string
    readonly input?: Input
    readonly persist: boolean
    readonly projectors: ReadonlyArray<Subscriber>
    readonly prepareRoutes: (events: readonly Event.Payload[]) => Effect.Effect<R>
    readonly commit?: (seq: number) => Effect.Effect<void, E>
    /** The condition the event is published on: checked before its projectors run. */
    readonly check?: (seq: number) => Effect.Effect<void, E>
  },
) =>
  Effect.gen(function* () {
    const { definition, event, aggregateID, input, persist, commit } = args
    const durable = definition.durable!
    // openforge (task 30sr9bzsn6xm): an event of this process takes the next sequence in one
    // statement, read and raised together, past what its rows already hold; a replayed one reads it to check it first.
    const row = input
      ? yield* db
          .select({ seq: EventSequenceTable.seq, ownerID: EventSequenceTable.owner_id })
          .from(EventSequenceTable)
          .where(eq(EventSequenceTable.aggregate_id, aggregateID))
          .get()
          .pipe(Effect.orDie)
      : yield* statements(db)[isSession(aggregateID) ? "ofSession" : "ofOther"].get({ aggregateID }).pipe(Effect.orDie)
    const latest = row?.seq ?? -1
    const encode = () =>
      args.encoded ?? (Schema.encodeUnknownSync(definition.data)(event.data) as Record<string, unknown>)
    if (input?.strictOwner && row?.ownerID && row.ownerID !== input.ownerID) {
      yield* Effect.die(
        new InvalidDurableEventError({
          type: event.type,
          message: `Replay owner mismatch for aggregate ${aggregateID}: expected ${row.ownerID}, got ${input.ownerID ?? "none"}`,
        }),
      )
    }
    if (input && input.seq <= latest) {
      if (!persist) return
      const stored = yield* db
        .select()
        .from(EventTable)
        .where(and(eq(EventTable.aggregate_id, aggregateID), eq(EventTable.seq, input.seq)))
        .get()
        .pipe(Effect.orDie)
      if (
        stored?.id === event.id &&
        stored.type === Event.versionedType(definition.type, durable.version) &&
        stored.created === (event.created ?? 0) &&
        // Rows written before a payload rename compare in their upgraded shape.
        isDeepStrictEqual(SessionLegacy.event(definition.type, stored.data), encode())
      ) {
        if (input.ownerID && row?.ownerID == null) {
          yield* db
            .update(EventSequenceTable)
            .set({ owner_id: input.ownerID })
            .where(eq(EventSequenceTable.aggregate_id, aggregateID))
            .run()
            .pipe(Effect.orDie)
        }
        return
      }
      yield* Effect.die(
        new InvalidDurableEventError({
          type: event.type,
          message: `Replay diverged at aggregate ${aggregateID} sequence ${input.seq}`,
        }),
      )
    }
    if (input && row?.ownerID && row.ownerID !== input.ownerID) {
      return
    }
    const seq = input?.seq ?? latest + 1
    if (input && seq !== latest + 1) {
      yield* Effect.die(
        new InvalidDurableEventError({
          type: event.type,
          message: `Sequence mismatch for aggregate ${aggregateID}: expected ${latest + 1}, got ${seq}`,
        }),
      )
    }
    const refuseStored = Effect.gen(function* () {
      const stored = yield* db
        .select({ aggregateID: EventTable.aggregate_id, seq: EventTable.seq })
        .from(EventTable)
        .where(eq(EventTable.id, event.id))
        .get()
        .pipe(Effect.orDie)
      if (stored)
        yield* Effect.die(
          new InvalidDurableEventError({
            type: event.type,
            message: `Event ${event.id} already exists at aggregate ${stored.aggregateID} sequence ${stored.seq}`,
          }),
        )
    })
    // A replayed event may be here already, so its projectors must not run first; one of this process has a new id.
    if (persist && input) yield* refuseStored
    const committed = {
      ...event,
      durable: { aggregateID, seq, version: durable.version },
    } as Event.Payload
    if (args.check) yield* args.check(seq)
    const route = yield* args.prepareRoutes([committed])
    for (const projector of args.projectors) {
      yield* projector(committed)
    }
    if (commit) yield* commit(seq)
    if (input)
      yield* db
        .insert(EventSequenceTable)
        .values([{ aggregate_id: aggregateID, seq, owner_id: input?.ownerID }])
        .onConflictDoUpdate({
          target: EventSequenceTable.aggregate_id,
          set: {
            seq: sql`max(${EventSequenceTable.seq}, ${seq})`,
            ...(input?.ownerID && row?.ownerID == null ? { owner_id: input.ownerID } : {}),
          },
        })
        .run()
        .pipe(Effect.orDie)
    if (persist) {
      const stored = yield* statements(db)
        .store.get({
          id: event.id,
          aggregateID,
          seq,
          created: event.created ?? 0,
          type: Event.versionedType(definition.type, durable.version),
          data: encode(),
        })
        .pipe(Effect.orDie)
      if (!stored) yield* refuseStored
    }
    return { aggregateID, seq, event: committed, route } satisfies Committed<R>
  })
