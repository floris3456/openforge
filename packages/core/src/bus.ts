export * as Bus from "./bus.js"

import { Cause, Clock, Context, Deferred, Effect, Exit, Layer, Option, PubSub, Schema, Stream } from "effect"
import { Event } from "@opencode/schema/event"
import type { EventLog } from "@opencode/schema/event-log"
import { and, asc, eq, gt, lte, type Placeholder, sql } from "drizzle-orm"
import { Database } from "./database/database.js"
import { EventSequenceTable, EventTable } from "./event/sql.js"
import { EventCommit } from "./event/commit.js"
import { HeldEvents } from "./event/held-events.js"
import { EventCall } from "./event/store-call.js"
import { StoredCommit } from "./event/stored-commit.js"
import { SessionInboxTable, SessionMessageTable } from "./session/sql.js"
import type { Location } from "@opencode/schema/location"
import { KeyedMutex } from "./effect/keyed-mutex.js"
import { SessionKept } from "./session/kept-history.js"
import { PartRows } from "./session/part-rows.js"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import { isSqlError } from "effect/sql/SqlError"
import { Durable } from "@opencode/schema/durable-event-manifest"
import { SessionEvent } from "@opencode/schema/session-event"
import { SessionLegacy } from "@opencode/schema/session-legacy"
import { SessionID } from "@opencode/schema/session-id"
import { AbsolutePath } from "@opencode/schema/schema"

export type Subscriber<D extends Event.Definition = Event.Definition> = (event: Event.Payload<D>) => Effect.Effect<void>
export type Unsubscribe = Effect.Effect<void>

export const isSession = Schema.is(SessionID)

const cursor = (db: Database.Interface["db"], aggregateID: string) =>
  db
    .select({ seq: EventSequenceTable.seq, ownerID: EventSequenceTable.owner_id })
    .from(EventSequenceTable)
    .where(eq(EventSequenceTable.aggregate_id, aggregateID))
    .get()
    .pipe(Effect.orDie)

/**
 * The highest sequence an aggregate's rows hold, -1 without one: a missing or rewound cursor must not reuse a sequence
 * still occupied by a projection.
 */
export const occupied = (aggregateID: string | Placeholder, session = isSession(aggregateID)) =>
  session
    ? sql<number>`max(
        coalesce((SELECT max(seq) FROM ${EventTable} WHERE aggregate_id = ${aggregateID}), -1),
        coalesce((SELECT max(seq) FROM ${SessionMessageTable} WHERE session_id = ${aggregateID}), -1),
        coalesce((SELECT max(enqueued_seq) FROM ${SessionInboxTable} WHERE session_id = ${aggregateID}), -1)
      )`
    : sql<number>`-1`

export const latestSequence = Effect.fnUntraced(function* (db: Database.Interface["db"], aggregateID: string) {
  if (!isSession(aggregateID)) return (yield* cursor(db, aggregateID))?.seq ?? -1

  // Event retention is optional, so check each indexed tail in the same statement.
  const row = yield* db
    .get<{ seq: number }>(
      sql`
        SELECT max(
          coalesce((SELECT seq FROM ${EventSequenceTable} WHERE aggregate_id = ${aggregateID}), -1),
          ${occupied(aggregateID)}
        ) AS seq
      `,
    )
    .pipe(Effect.orDie)
  return row?.seq ?? -1
})

export const reserveSequence = Effect.fn("Bus.reserveSequence")(function* (
  db: Database.Interface["db"],
  aggregateID: string,
  seq: number,
) {
  yield* db
    .insert(EventSequenceTable)
    .values([{ aggregate_id: aggregateID, seq }])
    .onConflictDoUpdate({
      target: EventSequenceTable.aggregate_id,
      set: { seq: sql`max(${EventSequenceTable.seq}, ${seq})` },
    })
    .run()
    .pipe(Effect.orDie)
})

export type SerializedEvent = {
  readonly id: Event.ID
  readonly type: string
  readonly created?: number
  readonly seq: number
  readonly aggregateID: string
  readonly data: Record<string, unknown>
}

export class InvalidDurableEventError extends Schema.TaggedError<InvalidDurableEventError>()(
  "Bus.InvalidDurableEvent",
  {
    type: Schema.String,
    message: Schema.String,
  },
) {}

const envelope = (aggregateID: string, seq: number, version: number) => ({
  aggregateID,
  seq: Event.Seq.make(seq),
  version: Event.Version.make(version),
})

const requireAggregateID = (type: string, aggregate: string, data: unknown) => {
  const aggregateID = (data as Record<string, unknown>)[aggregate]
  if (typeof aggregateID === "string") return Effect.succeed(aggregateID)
  return Effect.die(new InvalidDurableEventError({ type, message: `Expected string aggregate field ${aggregate}` }))
}

// Every stored event decodes through here, so payloads written in older shapes are upgraded in one place.
const decodeStoredData = (definition: Event.DurableDefinition, data: unknown) =>
  Schema.decodeUnknownSync(definition.data)(SessionLegacy.event(definition.type, data))

const decodeSerializedEvent = (event: SerializedEvent): Event.Payload => {
  const definition = Durable.get(event.type)
  if (!definition?.durable) {
    throw new InvalidDurableEventError({ type: event.type, message: `Unknown durable event type ${event.type}` })
  }
  return {
    id: event.id,
    created: event.created ?? 0,
    type: definition.type,
    durable: envelope(event.aggregateID, event.seq, definition.durable.version),
    data: decodeStoredData(definition, event.data),
  }
}

export const versionedType = Event.versionedType

export const durable = Event.durable
export const ephemeral = Event.ephemeral

export interface PublishOptions<E = never> {
  readonly id?: Event.ID
  readonly metadata?: Record<string, unknown>
  readonly location?: Location.Ref
  readonly global?: boolean
  /**
   * Local operational projection committed atomically with a new durable event. Not replayed or serialized.
   * A failure rolls back the transaction, publishes nothing and surfaces from `publish`.
   */
  readonly commit?: (seq: number) => Effect.Effect<void, E>
  /**
   * openforge: a condition the new durable event is published on, checked in its transaction before its projectors run:
   * a failure rolls back the transaction, publishes nothing and surfaces from `publish`. `publish` only.
   */
  readonly check?: (seq: number) => Effect.Effect<void, E>
  /** openforge: it builds on the aggregate's held events (`hold`): it isn't stored when one of them couldn't be. */
  readonly follows?: true
}

export type PublishInput<D extends Event.DurableDefinition = Event.DurableDefinition, E = never> = readonly [
  definition: D,
  data: Event.Data<D>,
  options?: PublishOptions<E>,
]

type AnyPublishInput = PublishInput<Event.DurableDefinition, unknown>

export type PublishResult<I extends readonly AnyPublishInput[]> = {
  readonly [K in keyof I]: I[K] extends PublishInput<infer D, unknown> ? Event.Payload<D> : never
}

export type PublishError<I extends readonly AnyPublishInput[]> = I[number][2] extends infer O
  ? O extends { readonly commit?: infer C }
    ? C extends (seq: number) => Effect.Effect<void, infer E>
      ? E
      : never
    : never
  : never

/** Marker/event union emitted by `log`. */
export type LogItem = Event.Payload | EventLog.Synced

export const isSynced = (item: LogItem): item is EventLog.Synced => item.type === "log.synced"

export type SubscribePayload<D extends readonly Event.Definition[]> = D[number] extends infer Item
  ? Item extends Event.Definition
    ? Event.Payload<Item>
    : never
  : never

export interface Subscribe {
  /**
   * Volatile live channel: every event published from now on, nothing before or
   * across a disconnect. Consumers that need reliability combine it with `log`.
   * With an ambient Location, delivery is restricted to that Location and global
   * events. Unlocated Session events use the Session's owner at publication time.
   * Session moves reach both the old and new Location, without changing the event.
   */
  (): Stream.Stream<Event.Payload>
  <D extends Event.Definition>(definition: D): Stream.Stream<Event.Payload<D>>
  <const D extends readonly [Event.Definition, ...Event.Definition[]]>(
    definitions: D,
  ): Stream.Stream<SubscribePayload<D>>
}

const isDefinition = (input: Event.Definition | readonly Event.Definition[]): input is Event.Definition =>
  !Array.isArray(input)

export interface Interface {
  readonly publish: <D extends Event.Definition, E = never>(
    definition: D,
    data: Event.Data<D>,
    options?: PublishOptions<E>,
  ) => Effect.Effect<Event.Payload<D>, E>
  readonly publishAll: <const I extends readonly [AnyPublishInput, ...AnyPublishInput[]]>(
    events: I,
  ) => Effect.Effect<PublishResult<I>, PublishError<I>>
  /**
   * openforge: an event that is stored with its aggregate's next one, in one commit and before it, or by itself after a
   * short while (`HeldEvents`). `joining` holds it only beside one already held, and gives undefined otherwise.
   */
  readonly hold: <D extends Event.DurableDefinition>(
    definition: D,
    data: Event.Data<D>,
    options?: {
      readonly commit?: (seq: number) => Effect.Effect<void, unknown>
      readonly told?: (event: Event.Payload<D>) => void
      readonly joining?: boolean
    },
  ) => Effect.Effect<{ readonly stored: Effect.Effect<Event.Payload<D>> } | undefined>
  /** openforge: stores an aggregate's held events now, and forgets which couldn't be. */
  readonly flush: (aggregateID: string) => Effect.Effect<void>
  readonly subscribe: Subscribe
  /**
   * Durable, ordered per-aggregate log read. Forked aggregates may reserve an
   * inherited prefix before their first child-authored event. `follow: false`
   * completes at the end of the log; `follow: true` replays then transitions
   * to live. Both modes emit one `Synced` marker at the captured replay
   * watermark.
   */
  readonly log: (input: {
    readonly aggregateID: string
    readonly after?: number
    readonly follow?: boolean
  }) => Stream.Stream<LogItem>
  /** @deprecated Use `subscribe()` and consume the returned stream. */
  readonly listen: (listener: Subscriber) => Effect.Effect<Unsubscribe>
  /** Registers a projector run inside each event's commit; the returned effect unregisters it. */
  readonly project: <D extends Event.Definition>(definition: D, projector: Subscriber<D>) => Effect.Effect<Unsubscribe>
  readonly replay: (
    event: SerializedEvent,
    options?: { readonly publish?: boolean; readonly ownerID?: string; readonly strictOwner?: boolean },
  ) => Effect.Effect<void>
  readonly remove: (aggregateID: string) => Effect.Effect<void>
  readonly claim: (aggregateID: string, ownerID: string) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/Bus") {}

interface Options {
  readonly beforeAggregateRead?: (aggregateID: string) => Effect.Effect<void>
  /** Maximum durable rows read per page while replaying or tailing an aggregate log. */
  readonly logReadPageSize?: number
  /** Retain durable event payloads for historical log reads and replay. */
  readonly persist?: boolean
}

export function configured(options?: Options) {
  return makeGlobalNode({
    service: Service,
    deps: [Database.node],
    layer: Layer.effect(
      Service,
      Effect.gen(function* () {
        // Deferred import: a static one would close the module cycle
        // bus → location → project → bus and hit the node bindings in TDZ.
        const { Location } = yield* Effect.promise(() => import("./location.js"))
        const { SessionTable } = yield* Effect.promise(() => import("./session/sql.js"))
        const pubsub = {
          live: yield* PubSub.unbounded<Event.Payload>(),
          durable: new Map<string, Set<PubSub.PubSub<void>>>(),
          typed: new Map<string, Set<PubSub.PubSub<Event.Payload>>>(),
        }
        const projectors = new Map<string, Subscriber[]>()
        const listeners = new Array<Subscriber>()
        const durableLocks = KeyedMutex.makeUnsafe<string>()
        const { db } = yield* Database.Service
        const logReadPageSize = options?.logReadPageSize ?? 512
        const persist = options?.persist ?? false
        const sessions = new Map<SessionID, Location.Ref>()
        // Keep routing separate from the public event, and retain its snapshot
        // while a slow subscriber drains events queued before a move or deletion.
        const routes = new WeakMap<Event.Payload, readonly Location.Ref[]>()
        const scope = yield* Effect.scope
        const heldEvents = HeldEvents.make()

        const isSessionEvent = (event: Event.Payload): event is SessionEvent.Event =>
          Object.hasOwn(SessionEvent.All.cases, event.type)

        const prepareRoutes = Effect.fnUntraced(function* (events: readonly Event.Payload[]) {
          const updates = new Map<SessionID, Location.Ref | undefined>()
          const resolved = new Map<Event.Payload, readonly Location.Ref[]>()
          for (const event of events) {
            if (!isSessionEvent(event)) continue
            const id = event.data.sessionID
            if (event.type === "session.created") {
              updates.set(id, event.data.location)
              resolved.set(event, [event.location ?? event.data.location])
              continue
            }
            if (event.location && event.type !== "session.forked" && event.type !== "session.moved") {
              if (event.type === "session.deleted") updates.set(id, undefined)
              continue
            }
            const owner = event.type === "session.forked" ? event.data.parentID : id
            let ref = updates.has(owner) ? updates.get(owner) : sessions.get(owner)
            if (!ref && !updates.has(owner)) {
              const row = yield* db
                .select({ directory: SessionTable.directory, workspaceID: SessionTable.workspace_id })
                .from(SessionTable)
                .where(eq(SessionTable.id, owner))
                .get()
                .pipe(Effect.orDie)
              ref = row
                ? { directory: AbsolutePath.make(row.directory), workspaceID: row.workspaceID ?? undefined }
                : undefined
              updates.set(owner, ref)
            }
            if (event.type === "session.moved") {
              // Both owners need the transition, even if the producer supplied
              // an envelope location. Later events use only the destination.
              updates.set(id, event.data.location)
              resolved.set(event, ref ? [ref, event.data.location] : [event.data.location])
              continue
            }
            if (event.type === "session.forked") updates.set(id, ref)
            resolved.set(event, event.location ? [event.location] : ref ? [ref] : [])
            if (event.type === "session.deleted") updates.set(id, undefined)
          }
          // Apply only after the projection transaction commits. A failed move
          // must not redirect events away from the Session's actual location.
          return () => {
            for (const [id, ref] of updates) {
              if (ref) sessions.set(id, ref)
              else sessions.delete(id)
            }
            for (const [event, ref] of resolved) routes.set(event, ref)
          }
        })

        yield* Effect.addFinalizer(() =>
          Effect.gen(function* () {
            yield* PubSub.shutdown(pubsub.live)
            yield* Effect.forEach(
              pubsub.durable.values(),
              (pubsubs) => Effect.forEach(pubsubs, PubSub.shutdown, { discard: true }),
              { discard: true },
            )
            yield* Effect.forEach(
              pubsub.typed.values(),
              (subscribers) => Effect.forEach(subscribers, PubSub.shutdown, { discard: true }),
              { discard: true },
            )
          }),
        )

        // openforge (task evak8bv5tsq2): new events whose commit hooks and checks, if any, only write the store go to a
        // store thread whole; when it declines one (its projectors aren't all there) or they fail, nothing of them was
        // written, and they run here, as before.
        const sendWhole = Effect.fnUntraced(function* (
          aggregateID: string,
          items: ReadonlyArray<{
            readonly definition: Event.DurableDefinition
            readonly event: Event.Payload
            readonly commit?: (seq: number) => Effect.Effect<void, unknown>
            readonly check?: (seq: number) => Effect.Effect<void, unknown>
          }>,
          apart = false,
        ) {
          const remote = EventCall.of(db.$client)
          if (!remote) return undefined
          if (
            items.some(
              ({ commit, check }) =>
                (commit && !StoredCommit.stepsOf(commit)) || (check && !StoredCommit.stepsOf(check)),
            )
          )
            return undefined
          if (!(yield* remote.available) || (yield* PartRows.off)) return undefined
          // Where an event goes is kept by its payload: the very one that subscribers get.
          const events = items.map((item) => ({ ...item.event }))
          const route = yield* prepareRoutes(events)
          const [first, ...rest] = items.map(({ definition, event, commit, check }): EventCall.Call => {
            const type = versionedType(definition.type, definition.durable.version)
            const steps = commit && StoredCommit.stepsOf(commit)
            const checks = check && StoredCommit.stepsOf(check)
            return {
              type,
              id: event.id,
              created: event.created ?? 0,
              ...(event.location ? { location: event.location } : {}),
              ...(event.metadata ? { metadata: event.metadata } : {}),
              data: Schema.encodeUnknownSync(definition.data)(event.data),
              aggregateID,
              persist,
              projectors: projectors.get(type)?.length ?? 0,
              ...(steps ? { commit: steps } : {}),
              ...(checks ? { check: checks } : {}),
            }
          })
          const asks = items.flatMap(({ commit }) => (commit && StoredCommit.sendingOf(commit)) ?? [])
          const seqs = yield* remote.run([first!, ...rest], () => asks.every((ask) => ask()), apart)
          if (!seqs) return undefined
          return {
            events: events.map((event, index) =>
              Object.assign(event, {
                durable: envelope(aggregateID, seqs[index]!, items[index]!.definition.durable.version),
              }),
            ),
            route,
          }
        })

        function commitDurableEvent<E = never>(
          definition: Event.DurableDefinition,
          event: Event.Payload,
          input?: {
            readonly seq: number
            readonly aggregateID: string
            readonly ownerID?: string
            readonly strictOwner?: boolean
          },
          commit?: (seq: number) => Effect.Effect<void, E>,
          check?: (seq: number) => Effect.Effect<void, E>,
        ) {
          return Effect.gen(function* () {
            const durable = definition.durable
            const aggregateID = yield* requireAggregateID(event.type, durable.aggregate, event.data)
            if (input && input.aggregateID !== aggregateID) {
              yield* Effect.die(
                new InvalidDurableEventError({
                  type: event.type,
                  message: `Aggregate mismatch: expected ${input.aggregateID}, got ${aggregateID}`,
                }),
              )
            }
            const list = projectors.get(versionedType(definition.type, durable.version)) ?? []
            return yield* Effect.uninterruptible(
              Effect.gen(function* () {
                const sent = input
                  ? undefined
                  : yield* sendWhole(aggregateID, [
                      { definition, event, ...(commit ? { commit } : {}), ...(check ? { check } : {}) },
                    ])
                const committed =
                  (sent && {
                    aggregateID,
                    seq: sent.events[0]!.durable.seq,
                    event: sent.events[0] as Event.Payload,
                    route: sent.route,
                  }) ??
                  (yield* db
                    .transaction(
                      () =>
                        EventCommit.run(db, {
                          definition,
                          event,
                          aggregateID,
                          ...(input ? { input } : {}),
                          persist,
                          projectors: list,
                          prepareRoutes,
                          ...(commit ? { commit } : {}),
                          ...(check ? { check } : {}),
                        }),
                      { behavior: "immediate" },
                    )
                    .pipe(Effect.catchIf(isSqlError, Effect.die)))
                if (committed) {
                  yield* SessionKept.note(db, committed.aggregateID, committed.seq, committed.event)
                  committed.route()
                  yield* Effect.forEach(
                    pubsub.durable.get(committed.aggregateID) ?? [],
                    (wake) => PubSub.publish(wake, undefined),
                    { discard: true },
                  )
                }
                return committed
              }),
            )
          })
        }

        /** openforge: stores an aggregate's new events in one transaction, all of them or none, for `withHeld`. */
        const commitTogether = Effect.fnUntraced(function* (
          aggregateID: string,
          items: ReadonlyArray<HeldEvents.Item>,
        ) {
          const sent = yield* sendWhole(aggregateID, items, true)
          const here = db
            .transaction(
              () =>
                Effect.forEach(items, ({ definition, event, commit }) =>
                  EventCommit.run(db, {
                    definition,
                    event,
                    aggregateID,
                    persist,
                    projectors: projectors.get(versionedType(definition.type, definition.durable.version)) ?? [],
                    prepareRoutes,
                    ...(commit ? { commit } : {}),
                  }),
                ),
              { behavior: "immediate" },
            )
            .pipe(Effect.catchIf(isSqlError, Effect.die))
          const events: ReadonlyArray<Event.Payload> = sent
            ? sent.events
            : (yield* here).map((committed) => {
                committed!.route()
                return committed!.event
              })
          sent?.route()
          for (const event of events) yield* SessionKept.note(db, aggregateID, event.durable!.seq, event)
          yield* Effect.forEach(pubsub.durable.get(aggregateID) ?? [], (wake) => PubSub.publish(wake, undefined), {
            discard: true,
          })
          return events
        })

        /** openforge: says that held events are stored: who holds them hears it first, who waits for one last. */
        const tellHeld = Effect.fnUntraced(function* (
          held: ReadonlyArray<HeldEvents.Held>,
          events: ReadonlyArray<Event.Payload>,
        ) {
          for (const [index, item] of held.entries()) item.told?.(events[index]!)
          for (const [index, item] of held.entries()) {
            yield* notify(events[index]!, true)
            yield* Deferred.succeed(item.stored, events[index]!)
          }
        })

        /**
         * openforge (task e6satmz6yr7f): stores the aggregate's held events with these, in one commit, and gives these;
         * undefined when none was held, or when that failed: then nothing of these is stored, each held one is, by itself,
         * as if it hadn't been held, and the caller publishes these as ever. Its caller holds the aggregate's lock.
         */
        const withHeld = Effect.fnUntraced(function* (aggregateID: string, items: ReadonlyArray<HeldEvents.Item>) {
          if (!heldEvents.held.has(aggregateID)) return undefined
          // Whoever waits for a held one is told that it is stored: not from inside a transaction that may roll back.
          const within = yield* Effect.withFiber((fiber) =>
            Effect.succeed(Option.isSome(Context.getOption(fiber.context, db.$client.transactionService))),
          )
          if (within) return undefined
          return yield* Effect.uninterruptible(
            Effect.gen(function* () {
              const held = HeldEvents.take(heldEvents, aggregateID)
              const together = yield* commitTogether(aggregateID, [...held, ...items]).pipe(Effect.exit)
              if (Exit.isSuccess(together)) {
                const events = together.value.slice(0, held.length)
                yield* tellHeld(held, events)
                // Who waited goes on before what follows here, such as reading the turn's history on this thread.
                yield* Effect.yieldNow
                return together.value.slice(held.length)
              }
              for (const item of held) {
                const alone = yield* commitTogether(aggregateID, [item]).pipe(Effect.exit)
                if (Exit.isFailure(alone)) {
                  heldEvents.lost.add(aggregateID)
                  yield* Deferred.failCause(item.stored, alone.cause)
                  continue
                }
                yield* tellHeld([item], alone.value)
              }
              return undefined
            }),
          )
        })

        const storeHeld = (aggregateID: string) =>
          durableLocks.withLock(aggregateID)(withHeld(aggregateID, [])).pipe(Effect.asVoid)

        const flush = (aggregateID: string) =>
          Effect.suspend(() => {
            heldEvents.lost.delete(aggregateID)
            return heldEvents.held.has(aggregateID)
              ? Effect.ensuring(
                  storeHeld(aggregateID),
                  Effect.sync(() => heldEvents.lost.delete(aggregateID)),
                )
              : Effect.void
          })
        yield* Effect.addFinalizer(() =>
          Effect.forEach([...heldEvents.held.keys()], flush, { discard: true }).pipe(Effect.ignoreCause),
        )

        function hold<D extends Event.DurableDefinition>(
          definition: D,
          data: Event.Data<D>,
          options?: {
            readonly commit?: (seq: number) => Effect.Effect<void, unknown>
            readonly told?: (event: Event.Payload<D>) => void
            readonly joining?: boolean
          },
        ) {
          return Effect.gen(function* () {
            const aggregateID = yield* requireAggregateID(definition.type, definition.durable.aggregate, data)
            const event = yield* makePayload(definition, data, undefined)
            if (!heldEvents.held.has(aggregateID)) {
              heldEvents.lost.delete(aggregateID)
              if (options?.joining) return undefined
            }
            const item: HeldEvents.Held = {
              definition,
              event,
              ...(options?.commit ? { commit: options.commit } : {}),
              ...(options?.told ? { told: options.told as HeldEvents.Held["told"] } : {}),
              stored: Deferred.makeUnsafe(),
            }
            const list = HeldEvents.add(heldEvents, aggregateID, item)
            // What was read after such an event before is read at once, though the event itself comes later.
            if (options?.joining)
              yield* EventCall.of(db.$client)?.opened(
                aggregateID,
                versionedType(definition.type, definition.durable.version),
              ) ?? Effect.void
            // Real time, whatever clock its caller has: somebody waits for the answer.
            if (list.length === 1)
              yield* Effect.promise(
                () => new Promise<void>((resolve) => setTimeout(resolve, HeldEvents.LIMIT_MS)),
              ).pipe(
                Effect.interruptible,
                Effect.andThen(
                  Effect.suspend(() =>
                    heldEvents.held.get(aggregateID) === list ? storeHeld(aggregateID) : Effect.void,
                  ),
                ),
                Effect.forkIn(scope),
              )
            return { stored: Deferred.await(item.stored).pipe(Effect.orDie) as Effect.Effect<Event.Payload<D>> }
          })
        }

        function publishEvent<D extends Event.Definition, E>(
          definition: D,
          event: Event.Payload<D>,
          commit?: PublishOptions<E>["commit"],
          check?: PublishOptions<E>["check"],
          follows?: true,
        ) {
          return Effect.gen(function* () {
            if (!definition.durable && (commit || check))
              return yield* Effect.die(
                new InvalidDurableEventError({
                  type: event.type,
                  message: "Local commit hooks require a durable event",
                }),
              )
            if (definition.durable) {
              const aggregateID = yield* requireAggregateID(event.type, definition.durable.aggregate, event.data)
              return yield* durableLocks.withLock(aggregateID)(
                Effect.gen(function* () {
                  const item: HeldEvents.Item = {
                    definition,
                    event: event as Event.Payload,
                    ...(commit ? { commit } : {}),
                  }
                  // One published on a condition is published by itself.
                  const joined = yield* withHeld(aggregateID, check ? [] : [item])
                  if (follows && heldEvents.lost.has(aggregateID))
                    return yield* Effect.die(new HeldEvents.Lost(`What ${event.type} follows couldn't be stored`))
                  if (joined?.[0]) {
                    event = joined[0] as Event.Payload<D>
                    yield* notify(event as Event.Payload, true)
                    return event
                  }
                  const committed = yield* commitDurableEvent(
                    definition,
                    event as Event.Payload,
                    undefined,
                    commit,
                    check,
                  )
                  if (!committed) return event
                  event = committed.event as Event.Payload<D>
                  yield* notify(event as Event.Payload, true)
                  return event
                }),
              )
            }
            const route = yield* prepareRoutes([event as Event.Payload])
            route()
            yield* notify(event as Event.Payload, false)
            return event
          })
        }

        const observe = (event: Event.Payload, observer: (event: Event.Payload) => Effect.Effect<void>) =>
          Effect.suspend(() => observer(event)).pipe(
            Effect.catchCauseIf(
              (cause) => !Cause.hasInterrupts(cause),
              (cause) => Effect.logError("Event listener failed", { eventID: event.id, eventType: event.type, cause }),
            ),
          )

        function notify(event: Event.Payload, isolateListeners: boolean) {
          return Effect.gen(function* () {
            yield* Effect.forEach(
              listeners,
              (listener) => (isolateListeners ? observe(event, listener) : listener(event)),
              { discard: true },
            )
            // Type subscribers resume inline and may publish follow-up events, so live subscribers get this one first.
            yield* PubSub.publish(pubsub.live, event)
            const typed = pubsub.typed.get(event.type)
            if (typed)
              yield* Effect.forEach(typed, (subscriber) => PubSub.publish(subscriber, event), { discard: true })
          })
        }

        const makePayload = (
          definition: Event.Definition,
          data: unknown,
          options: PublishOptions<unknown> | undefined,
        ) =>
          Effect.gen(function* () {
            const serviceLocation = Option.getOrUndefined(yield* Effect.serviceOption(Location.Service))
            const location = options?.global
              ? undefined
              : (options?.location ?? (serviceLocation ? Location.ref(serviceLocation) : undefined))
            return {
              id: options?.id ?? Event.ID.create(),
              created: yield* Clock.currentTimeMillis,
              ...(options?.metadata ? { metadata: options.metadata } : {}),
              type: definition.type,
              ...(location ? { location } : {}),
              // A durable event is stamped as it is published (see `Event.define`).
              data: definition.durable && definition.stamp ? definition.stamp(data) : data,
            } as Event.Payload
          })

        function publish<D extends Event.Definition, E = never>(
          definition: D,
          data: Event.Data<D>,
          options?: PublishOptions<E>,
        ) {
          return Effect.gen(function* () {
            const event = (yield* makePayload(definition, data, options)) as Event.Payload<D>
            return yield* publishEvent(definition, event, options?.commit, options?.check, options?.follows)
          })
        }

        function publishAll<const I extends readonly [AnyPublishInput, ...AnyPublishInput[]]>(events: I) {
          return Effect.gen(function* () {
            const payloads = yield* Effect.forEach(events, ([definition, data, options]) =>
              Effect.gen(function* () {
                if (options?.check)
                  return yield* Effect.die(
                    new InvalidDurableEventError({ type: definition.type, message: "A check is for publish only" }),
                  )
                const aggregateID = yield* requireAggregateID(definition.type, definition.durable.aggregate, data)
                return {
                  definition,
                  aggregateID,
                  // The tuple's own commit types are what PublishError<I> reads; the loop erases them to unknown.
                  commit: options?.commit as PublishOptions<PublishError<I>>["commit"],
                  event: yield* makePayload(definition, data, options),
                }
              }),
            )
            const aggregateID = payloads[0].aggregateID
            if (payloads.some((item) => item.aggregateID !== aggregateID)) {
              return yield* Effect.die(
                new InvalidDurableEventError({
                  type: payloads[0].definition.type,
                  message: "Published events must belong to the same aggregate",
                }),
              )
            }
            return yield* durableLocks.withLock(aggregateID)(
              Effect.uninterruptible(
                Effect.gen(function* () {
                  const joined = yield* withHeld(aggregateID, payloads)
                  if (joined) {
                    yield* Effect.forEach(joined, (event) => notify(event, true), { discard: true })
                    return joined as unknown as PublishResult<I>
                  }
                  const sent = yield* sendWhole(
                    aggregateID,
                    payloads.map(({ definition, event, commit }) => ({
                      definition,
                      event,
                      ...(commit ? { commit } : {}),
                    })),
                  )
                  const here = db
                    .transaction(
                      () =>
                        Effect.gen(function* () {
                          const firstSeq = (yield* latestSequence(db, aggregateID)) + 1
                          const finalSeq = firstSeq + payloads.length - 1
                          const queued = payloads.map((item, index) => ({
                            ...item.event,
                            durable: envelope(aggregateID, firstSeq + index, item.definition.durable.version),
                          }))
                          const route = yield* prepareRoutes(queued)
                          const rows = new Array<typeof EventTable.$inferInsert>()
                          const ids = new Set<Event.ID>()
                          for (const [index, item] of payloads.entries()) {
                            const seq = firstSeq + index
                            if (persist) {
                              if (ids.has(item.event.id))
                                yield* Effect.die(
                                  new InvalidDurableEventError({
                                    type: item.event.type,
                                    message: `Event ${item.event.id} appears more than once in the batch`,
                                  }),
                                )
                              ids.add(item.event.id)
                              const stored = yield* db
                                .select({ aggregateID: EventTable.aggregate_id, seq: EventTable.seq })
                                .from(EventTable)
                                .where(eq(EventTable.id, item.event.id))
                                .get()
                                .pipe(Effect.orDie)
                              if (stored)
                                yield* Effect.die(
                                  new InvalidDurableEventError({
                                    type: item.event.type,
                                    message: `Event ${item.event.id} already exists at aggregate ${stored.aggregateID} sequence ${stored.seq}`,
                                  }),
                                )
                            }
                            const event = queued[index]
                            for (const projector of projectors.get(
                              versionedType(item.definition.type, item.definition.durable.version),
                            ) ?? []) {
                              yield* projector(event)
                            }
                            if (item.commit) yield* item.commit(seq)
                            if (persist)
                              rows.push({
                                id: event.id,
                                aggregate_id: aggregateID,
                                seq,
                                created: event.created,
                                type: versionedType(item.definition.type, item.definition.durable.version),
                                data: Schema.encodeUnknownSync(item.definition.data)(item.event.data) as Record<
                                  string,
                                  unknown
                                >,
                              })
                          }
                          yield* db
                            .insert(EventSequenceTable)
                            .values([{ aggregate_id: aggregateID, seq: finalSeq }])
                            .onConflictDoUpdate({ target: EventSequenceTable.aggregate_id, set: { seq: finalSeq } })
                            .run()
                            .pipe(Effect.orDie)
                          if (persist) yield* db.insert(EventTable).values(rows).run().pipe(Effect.orDie)
                          return { events: queued, route }
                        }),
                      { behavior: "immediate" },
                    )
                    .pipe(Effect.catchIf(isSqlError, Effect.die))
                  const committed = sent ?? (yield* here)
                  for (const event of committed.events)
                    yield* SessionKept.note(db, aggregateID, event.durable.seq, event as Event.Payload)
                  committed.route()
                  yield* Effect.forEach(
                    pubsub.durable.get(aggregateID) ?? [],
                    (wake) => PubSub.publish(wake, undefined),
                    {
                      discard: true,
                    },
                  )
                  yield* Effect.forEach(committed.events, (event) => notify(event, true), { discard: true })
                  return committed.events as PublishResult<I>
                }),
              ),
            )
          })
        }

        function replay(
          event: SerializedEvent,
          options?: { readonly publish?: boolean; readonly ownerID?: string; readonly strictOwner?: boolean },
        ) {
          return Effect.gen(function* () {
            const definition = Durable.get(event.type)
            if (!definition?.durable)
              return yield* Effect.die(
                new InvalidDurableEventError({ type: event.type, message: `Unknown durable event type ${event.type}` }),
              )
            yield* durableLocks.withLock(event.aggregateID)(
              Effect.gen(function* () {
                const payload = {
                  id: event.id,
                  created: event.created ?? 0,
                  type: definition.type,
                  data: decodeStoredData(definition, event.data),
                } as Event.Payload
                const committed = yield* commitDurableEvent(definition, payload, {
                  seq: event.seq,
                  aggregateID: event.aggregateID,
                  ownerID: options?.ownerID,
                  strictOwner: options?.strictOwner,
                })
                if (committed && options?.publish) {
                  yield* notify(committed.event, true)
                }
              }),
            )
          })
        }

        function remove(aggregateID: string) {
          return db
            .transaction(() =>
              Effect.gen(function* () {
                yield* db.delete(EventSequenceTable).where(eq(EventSequenceTable.aggregate_id, aggregateID)).run()
                yield* db.delete(EventTable).where(eq(EventTable.aggregate_id, aggregateID)).run()
              }),
            )
            .pipe(
              Effect.tap(() => Effect.sync(() => sessions.delete(aggregateID as SessionID))),
              Effect.orDie,
            )
        }

        function claim(aggregateID: string, ownerID: string) {
          return db
            .update(EventSequenceTable)
            .set({ owner_id: ownerID })
            .where(eq(EventSequenceTable.aggregate_id, aggregateID))
            .run()
            .pipe(Effect.orDie)
        }

        const local = <A extends Event.Payload>(stream: Stream.Stream<A>) =>
          Stream.unwrap(
            Effect.serviceOption(Location.Service).pipe(
              Effect.map((location) =>
                Option.match(location, {
                  onNone: () => stream,
                  onSome: (service) => {
                    const location = Location.ref(service)
                    const matches = (ref: Location.Ref) =>
                      ref.directory === location.directory && ref.workspaceID === location.workspaceID
                    return stream.pipe(
                      Stream.filter((event) => {
                        const refs = routes.get(event)
                        if (refs) return refs.some(matches)
                        return !event.location || matches(event.location)
                      }),
                    )
                  },
                }),
              ),
            ),
          )

        function subscribe(): Stream.Stream<Event.Payload>
        function subscribe<D extends Event.Definition>(definition: D): Stream.Stream<Event.Payload<D>>
        function subscribe<const D extends readonly [Event.Definition, ...Event.Definition[]]>(
          definitions: D,
        ): Stream.Stream<SubscribePayload<D>>
        function subscribe(input?: Event.Definition | readonly Event.Definition[]): Stream.Stream<Event.Payload> {
          if (input === undefined) return streamLive()
          const types = new Set((isDefinition(input) ? [input] : input).map((definition) => definition.type))
          // One PubSub per subscription, registered under each type, keeps publish order across types.
          return local(
            Stream.unwrap(
              Effect.acquireRelease(
                PubSub.unbounded<Event.Payload>().pipe(
                  Effect.tap((subscriber) =>
                    Effect.sync(() => {
                      for (const type of types)
                        pubsub.typed.set(type, (pubsub.typed.get(type) ?? new Set()).add(subscriber))
                    }),
                  ),
                ),
                (subscriber) =>
                  Effect.sync(() => {
                    for (const type of types) {
                      const subscribers = pubsub.typed.get(type)
                      subscribers?.delete(subscriber)
                      if (subscribers?.size === 0) pubsub.typed.delete(type)
                    }
                  }).pipe(Effect.andThen(PubSub.shutdown(subscriber))),
              ).pipe(Effect.flatMap(PubSub.subscribe), Effect.map(Stream.fromSubscription)),
            ),
          )
        }

        const streamLive = (): Stream.Stream<Event.Payload> => local(Stream.fromPubSub(pubsub.live))

        const readAfter = (
          aggregateID: string,
          after: number,
          input: { readonly through: number; readonly limit: number },
        ) =>
          (options?.beforeAggregateRead?.(aggregateID) ?? Effect.void).pipe(
            Effect.andThen(
              Effect.suspend(() => {
                const query = db
                  .select()
                  .from(EventTable)
                  .where(
                    and(
                      eq(EventTable.aggregate_id, aggregateID),
                      gt(EventTable.seq, after),
                      lte(EventTable.seq, input.through),
                    ),
                  )
                  .orderBy(asc(EventTable.seq))
                return query.limit(input.limit).all()
              }),
            ),
            Effect.orDie,
            // Skip types missing from the durable manifest instead of failing the
            // read: the aggregate may hold events this process cannot decode. The
            // raw tail seq keeps cursors advancing across the resulting gaps.
            Effect.map((rows) => ({
              seq: rows.at(-1)?.seq,
              events: rows.flatMap((event) => {
                if (!Durable.get(event.type)?.durable) return []
                return [
                  decodeSerializedEvent({
                    id: event.id,
                    created: event.created,
                    aggregateID: event.aggregate_id,
                    seq: event.seq,
                    type: event.type,
                    data: event.data,
                  }),
                ]
              }),
            })),
          )

        const subscribeDurable = (aggregateID: string) =>
          Effect.gen(function* () {
            const wake = yield* PubSub.sliding<void>(1)
            const subscription = yield* PubSub.subscribe(wake)
            yield* Effect.acquireRelease(
              Effect.sync(() => {
                const wakes = pubsub.durable.get(aggregateID) ?? new Set()
                wakes.add(wake)
                pubsub.durable.set(aggregateID, wakes)
              }),
              () =>
                Effect.sync(() => {
                  const wakes = pubsub.durable.get(aggregateID)
                  wakes?.delete(wake)
                  if (wakes?.size === 0) pubsub.durable.delete(aggregateID)
                }).pipe(Effect.andThen(PubSub.shutdown(wake))),
            )
            return subscription
          })

        const log = (input: {
          readonly aggregateID: string
          readonly after?: number
          readonly follow?: boolean
        }): Stream.Stream<LogItem> =>
          Stream.unwrap(
            Effect.gen(function* () {
              let sequence = input.after ?? -1
              const readThrough = (through: number): Stream.Stream<Event.Payload> =>
                Stream.paginate(sequence, (cursor) =>
                  readAfter(input.aggregateID, cursor, { through, limit: logReadPageSize }).pipe(
                    Effect.tap((page) =>
                      Effect.sync(() => {
                        sequence = page.seq ?? sequence
                      }),
                    ),
                    Effect.map(
                      (page) =>
                        [
                          page.events,
                          page.seq !== undefined && page.seq < through ? Option.some(page.seq) : Option.none<number>(),
                        ] as const,
                    ),
                  ),
                )
              // Subscribing before the historical read means events committed during
              // replay either appear in the read or arrive through a post-marker wake.
              const wakes = input.follow ? yield* subscribeDurable(input.aggregateID) : undefined
              const target = yield* latestSequence(db, input.aggregateID)
              const marker: EventLog.Synced = {
                type: "log.synced",
                aggregateID: input.aggregateID,
                ...(target >= 0 ? { seq: Event.Seq.make(target) } : {}),
              }
              const replay: Stream.Stream<LogItem> = readThrough(target).pipe(Stream.concat(Stream.make(marker)))
              if (!wakes) return replay
              const live: Stream.Stream<LogItem> = Stream.fromSubscription(wakes).pipe(
                Stream.mapEffect(() => latestSequence(db, input.aggregateID)),
                Stream.filter((target) => target > sequence),
                Stream.flatMap((target) => readThrough(target)),
              )
              return Stream.concat(replay, live)
            }),
          )

        const listen = (listener: Subscriber): Effect.Effect<Unsubscribe> =>
          Effect.sync(() => {
            listeners.push(listener)
            return Effect.sync(() => {
              const index = listeners.indexOf(listener)
              if (index >= 0) listeners.splice(index, 1)
            })
          })

        const project = <D extends Event.Definition>(
          definition: D,
          projector: Subscriber<D>,
        ): Effect.Effect<Unsubscribe> =>
          Effect.sync(() => {
            const key = definition.durable
              ? versionedType(definition.type, definition.durable.version)
              : definition.type
            const list = projectors.get(key) ?? []
            const registered: Subscriber = (event) => projector(event as Event.Payload<D>)
            list.push(registered)
            projectors.set(key, list)
            return Effect.sync(() => {
              const current = projectors.get(key)
              const index = current?.indexOf(registered) ?? -1
              if (index >= 0) current?.splice(index, 1)
            })
          })

        return Service.of({
          publish,
          publishAll,
          hold,
          flush,
          subscribe,
          log,
          listen,
          project,
          replay,
          remove,
          claim,
        })
      }),
    ),
  })
}

export const node = configured()
