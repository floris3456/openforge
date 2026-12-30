export * as SessionInbox from "./inbox.js"

import { and, asc, eq, inArray, or } from "drizzle-orm"
import { absurd, Array, Context, DateTime, Effect, Layer, Option, Schema } from "effect"
import { makeGlobalNode } from "@opencode/util/effect/app-node"
import {
  Compaction,
  CompactionPayload,
  Delivery,
  Info,
  Item,
  MediaInfo,
  MediaUser,
  MediaUserPayload,
  Move,
  MovePayload,
  Sender,
  Synthetic,
  SyntheticPayload,
  User,
  UserPayload,
} from "@opencode/schema/session-inbox"
import { Database } from "../database/database.js"
import { Bus } from "../bus.js"
import { KeyedMutex } from "../effect/keyed-mutex.js"
import { SessionDoorbell } from "./doorbell.js"
import { NotFoundError } from "./error.js"
import { SessionEvent } from "./event.js"
import { SessionPlace } from "@opencode/schema/session-place"
import { SessionBlob } from "./blob.js"
import { PromptTimes } from "./prompt-times.js"
import { SessionSender } from "./sender.js"
import { SessionMessage } from "./message.js"
import { SessionSchema } from "./schema.js"
import { SessionStoreCommits } from "./store-commits.js"
import { SessionStored } from "./stored.js"
import { SessionInboxTable, SessionMessageTable, SessionTable } from "./sql.js"
import { SessionHistory } from "./history.js"

type DatabaseService = Database.Interface["db"]

export {
  Compaction,
  CompactionPayload,
  Delivery,
  Info,
  Item,
  MediaInfo,
  MediaUser,
  MediaUserPayload,
  Move,
  MovePayload,
  Sender,
  Synthetic,
  SyntheticPayload,
  User,
  UserPayload,
}

/**
 * Which pending input `promote` may consume: "steer" promotes steers only (a step
 * boundary mid-work), while "input" also allows one queued input when no steers are
 * waiting (the idle boundary, where the Session picks up fresh work).
 */
export type Promotable = "input" | "steer"

/**
 * How far past steers a boundary may reach into the queue: "steer" takes steers only, "control"
 * also takes a control at the queue head while queued prompts stay parked, and "input" also takes
 * a queued prompt there.
 */
export type Reach = Promotable | "control"

const decodeItem = Schema.decodeUnknownSync(Item)
const decodeMediaUser = Schema.decodeUnknownSync(MediaUserPayload)
const decodeStoredUser = Schema.decodeUnknownSync(SessionStored.UserPayload)
const encodeStoredUser = Schema.encodeSync(SessionStored.UserPayload)
const decodeSynthetic = Schema.decodeUnknownSync(SyntheticPayload)
const encodeSynthetic = Schema.encodeSync(SyntheticPayload)
const decodeCompaction = Schema.decodeUnknownSync(CompactionPayload)
const encodeCompaction = Schema.encodeSync(CompactionPayload)
const decodeMove = Schema.decodeUnknownSync(MovePayload)
const encodeMove = Schema.encodeSync(MovePayload)
type PendingRef = { readonly id: SessionMessage.ID; readonly sessionID: SessionSchema.ID }

export class LifecycleConflict extends Schema.TaggedError<LifecycleConflict>()("SessionInbox.LifecycleConflict", {
  id: SessionMessage.ID,
}) {}

function matches<Type extends Item["type"]>(
  stored: Info,
  request: PendingRef & { readonly type: Type },
): stored is Extract<Info, { readonly type: Type }> {
  return stored.sessionID === request.sessionID && stored.type === request.type
}

const fromRow = (row: typeof SessionInboxTable.$inferSelect): Info => ({
  id: row.id,
  sessionID: row.session_id,
  time: { created: DateTime.makeUnsafe(row.time_created) },
  ...decodeItem(row),
})

export const find = Effect.fn("SessionInbox.find")(function* (db: DatabaseService, id: SessionMessage.ID) {
  const row = yield* db.select().from(SessionInboxTable).where(eq(SessionInboxTable.id, id)).get().pipe(Effect.orDie)
  if (row === undefined) return undefined
  const [hydrated] = yield* SessionBlob.hydrateInbox(db, [row])
  return hydrated && fromRow(hydrated)
})

const promotedFromMessage = Effect.fn("SessionInbox.promotedFromMessage")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  id: SessionMessage.ID,
  delivery: Delivery,
) {
  const row = yield* db
    .select()
    .from(SessionMessageTable)
    .where(eq(SessionMessageTable.id, id))
    .get()
    .pipe(Effect.orDie)
  if (row === undefined) return undefined
  if (row.session_id === sessionID && row.type === "compaction")
    return Compaction.make({
      id,
      sessionID,
      time: { created: DateTime.makeUnsafe(row.time_created) },
      type: "compaction",
      payload: {},
      delivery,
    })
  if (row.session_id !== sessionID || (row.type !== "user" && row.type !== "synthetic"))
    return yield* new LifecycleConflict({ id })
  const [message] = yield* SessionHistory.decodeMessageRows(db, [row]).pipe(Effect.orDie)
  if (!message) return undefined
  const base = { id, sessionID, time: { created: message.time.created }, delivery }
  if (message.type === "user")
    return User.make({
      ...base,
      type: "user",
      payload: UserPayload.make({
        text: message.text,
        files: message.files,
        agents: message.agents,
        skills: message.skills,
        pastes: message.pastes,
        metadata: message.metadata,
      }),
    })
  if (message.type === "synthetic")
    return Synthetic.make({
      ...base,
      type: "synthetic",
      payload: SyntheticPayload.make({
        text: message.text,
        description: message.description,
        metadata: message.metadata,
        reminder: message.reminder,
      }),
    })
})

export type Interface = Effect.Success<ReturnType<typeof make>>

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionInbox") {}

export const make = Effect.fn("SessionInbox.make")(function* () {
  const database = yield* Database.Service
  const db = database.db
  const bus = yield* Bus.Service
  const locks = KeyedMutex.makeUnsafe<SessionSchema.ID>()

  const serialized = <A, E, R>(sessionID: SessionSchema.ID, effect: Effect.Effect<A, E, R>) =>
    locks.withLock(sessionID)(effect)

  const publishMutation = <A, E, R>(input: PendingRef, effect: Effect.Effect<A, E, R>) =>
    serialized(input.sessionID, effect).pipe(
      Effect.asVoid,
      // Bus projectors abort their transaction through the defect channel.
      Effect.catchDefect((defect) => (defect instanceof LifecycleConflict ? Effect.fail(defect) : Effect.die(defect))),
    )

  /** First admission wins for matching Session and type, without preparing a new payload. */
  const reconcile = Effect.fn("SessionInbox.reconcile")(function* <Type extends Item["type"]>(request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly type: Type
    readonly delivery: Delivery
  }) {
    const existing =
      (yield* find(db, request.id)) ?? (yield* promotedFromMessage(db, request.sessionID, request.id, request.delivery))
    if (existing === undefined) return undefined
    if (existing.type === "compaction" || !matches(existing, request))
      return yield* new LifecycleConflict({ id: request.id })
    return existing
  })

  /**
   * Admits pending work. `wake` rings the doorbell atomically with the admission; a reconciled
   * duplicate never rings again, so replaying an outbox cannot revive a stopped Session.
   */
  const admit = Effect.fn("SessionInbox.admit")(function* <Type extends Item["type"]>(request: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly item: Item & { readonly type: Type }
    readonly wake?: boolean
    /**
     * openforge: the chat is at rest, and this starts its turn, and says whether one started. The item is stored in one
     * commit with what the turn stores first (`Bus.hold`); until then only the turn sees it (`pending`).
     */
    readonly begin?: Effect.Effect<boolean>
  }) {
    const existing = yield* reconcile({ ...request, type: request.item.type, delivery: request.item.delivery })
    if (existing !== undefined) return existing
    const enqueued = { inboxID: request.id, sessionID: request.sessionID, item: request.item }
    const rings = request.wake ? { commit: SessionStoreCommits.ringing(db, request.sessionID) } : undefined
    const publish = bus.publish(SessionEvent.InboxEnqueued, enqueued, rings).pipe(
      Effect.ensuring(
        Effect.sync(() => {
          if (request.wake) SessionDoorbell.note(db, request.sessionID, true)
        }),
      ),
    )
    const admitted = yield* (request.begin ? begun(enqueued, request.begin, rings) : publish).pipe(
      Effect.map((event) =>
        Info.make({
          id: request.id,
          sessionID: request.sessionID,
          time: { created: DateTime.makeUnsafe(event.created) },
          ...request.item,
        }),
      ),
      Effect.catchDefect(
        (defect): Effect.Effect<Info, LifecycleConflict | NotFoundError> =>
          defect instanceof NotFoundError
            ? Effect.fail(defect)
            : defect instanceof LifecycleConflict
              ? find(db, request.id).pipe(
                  Effect.flatMap((stored) => (stored === undefined ? Effect.fail(defect) : Effect.succeed(stored))),
                )
              : Effect.die(defect),
      ),
    )
    if (!matches(admitted, { ...request, type: request.item.type }))
      return yield* new LifecycleConflict({ id: request.id })
    return admitted
  })

  /** Holds an item, starts the turn that delivers it and waits until it is stored. */
  const begun = Effect.fnUntraced(function* (
    enqueued: { readonly inboxID: SessionMessage.ID; readonly sessionID: SessionSchema.ID; readonly item: Item },
    begin: Effect.Effect<boolean>,
    rings: { readonly commit: () => Effect.Effect<void> } | undefined,
  ) {
    const { inboxID: id, sessionID, item } = enqueued
    const forget = keep(db, sessionID, promotion({ id, ...item } as Parameters<typeof promotion>[0]))
    return yield* Effect.gen(function* () {
      const held = yield* bus.hold(SessionEvent.InboxEnqueued, enqueued, { ...rings, told: forget })
      SessionDoorbell.note(db, sessionID, true)
      if (!(yield* begin)) yield* bus.flush(sessionID)
      return yield* held!.stored
    }).pipe(
      Effect.onError(() =>
        Effect.sync(() => {
          forget()
          SessionDoorbell.note(db, sessionID, undefined)
        }),
      ),
    )
  })

  /** Admits a compaction request, coalescing with a pending one. Every accepted request rings the doorbell. */
  const admitCompaction = Effect.fn("SessionInbox.admitCompaction")(function* (input: {
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly delivery: Delivery
    /** The models to write the summary (`CompactionPayload.models`). A compaction already waiting keeps its own. */
    readonly models?: CompactionPayload["models"]
    readonly wake?: boolean
  }) {
    const wake = input.wake ?? true
    const coalesced = <A>(item: A) =>
      (wake ? SessionDoorbell.ring(db, input.sessionID) : Effect.void).pipe(Effect.as(item))
    return yield* serialized(
      input.sessionID,
      Effect.gen(function* () {
        const exact = yield* find(db, input.id)
        if (exact) {
          if (exact.type === "compaction" && exact.sessionID === input.sessionID) return yield* coalesced(exact)
          return yield* new LifecycleConflict({ id: input.id })
        }
        const promoted = yield* promotedFromMessage(db, input.sessionID, input.id, input.delivery)
        // Already started: the same id again, as a client resends it after the connection dropped, is that compaction.
        if (promoted?.type === "compaction") return promoted
        if (promoted) return yield* new LifecycleConflict({ id: input.id })
        const pending = yield* db
          .select()
          .from(SessionInboxTable)
          .where(and(eq(SessionInboxTable.session_id, input.sessionID), eq(SessionInboxTable.type, "compaction")))
          .orderBy(asc(SessionInboxTable.enqueued_seq))
          .limit(1)
          .get()
          .pipe(Effect.orDie)
        if (pending) {
          const item = fromRow(pending)
          if (item.type === "compaction") return yield* coalesced(item)
          return yield* Effect.die(new Error(`Expected pending compaction ${pending.id}`))
        }
        return yield* admit({
          id: input.id,
          sessionID: input.sessionID,
          item: {
            type: "compaction",
            payload: input.models ? { models: input.models } : {},
            delivery: input.delivery,
          },
          wake,
        })
      }),
    )
  })

  const cancel = Effect.fn("SessionInbox.cancel")((input: PendingRef) =>
    publishMutation(
      input,
      bus.publish(SessionEvent.InboxCancelled, {
        sessionID: input.sessionID,
        inboxID: input.id,
      }),
    ).pipe(Effect.tap(() => Effect.sync(() => PromptTimes.forget(input.id)))),
  )

  /**
   * openforge: takes the silence off those of `ids` still waiting silently and rings the doorbell for them in the same
   * transaction: from then on each starts a turn as any message does, also after a restart (`plan`). `metadata` goes on them with it. Gives
   * whether there was one. A note keeps its ID and goes behind what waits already.
   */
  const rouse = Effect.fn("SessionInbox.rouse")(function* (
    sessionID: SessionSchema.ID,
    ids: ReadonlyArray<SessionMessage.ID>,
    metadata: Readonly<Record<string, Schema.Json>>,
  ) {
    return yield* serialized(
      sessionID,
      Effect.gen(function* () {
        const events = (yield* list(db, sessionID)).flatMap((item) => {
          if (item.type !== "synthetic" || item.payload.metadata?.silent !== true || !ids.includes(item.id)) return []
          const { silent: _, ...rest } = item.payload.metadata
          return [
            [SessionEvent.InboxCancelled, { sessionID, inboxID: item.id }] as const,
            [
              SessionEvent.InboxEnqueued,
              {
                sessionID,
                inboxID: item.id,
                item: {
                  type: item.type,
                  payload: SyntheticPayload.make({
                    ...item.payload,
                    metadata: { ...rest, ...metadata },
                    reminder: true,
                  }),
                  delivery: item.delivery,
                },
              },
              { commit: () => SessionDoorbell.ring(db, sessionID) },
            ] as const,
          ]
        })
        if (!Array.isReadonlyArrayNonEmpty(events)) return false
        yield* bus.publishAll(events)
        return true
      }),
    )
  })

  const steer = Effect.fn("SessionInbox.steer")((input: PendingRef) =>
    publishMutation(
      input,
      bus
        .publish(
          SessionEvent.InboxDeliveryChanged,
          {
            sessionID: input.sessionID,
            inboxID: input.id,
            delivery: "steer",
          },
          { commit: SessionStoreCommits.ringing(db, input.sessionID) },
        )
        .pipe(Effect.ensuring(Effect.sync(() => SessionDoorbell.note(db, input.sessionID, true)))),
    ),
  )

  const queue = Effect.fn("SessionInbox.queue")((input: PendingRef) =>
    publishMutation(
      input,
      bus.publish(SessionEvent.InboxDeliveryChanged, {
        sessionID: input.sessionID,
        inboxID: input.id,
        delivery: "queue",
      }),
    ),
  )

  /**
   * Promotes pending input into visible messages and returns the promoted count,
   * or undefined when the runner must first handle a pending control.
   * Steered compaction takes priority over pending prompts, without crossing a move.
   * Only the "input" scope may fall through to one queued input.
   */
  const promote = Effect.fn("SessionInbox.promote")((sessionID: SessionSchema.ID, scope: Promotable) =>
    serialized(sessionID, deliverUnlocked(db, bus, sessionID, scope)).pipe(
      Effect.map((delivered) => delivered?.promoted),
    ),
  )
  /** `promote`, also giving the place the person's enter or leave took the chat to, when one was delivered. */
  const deliver = Effect.fn("SessionInbox.deliver")((sessionID: SessionSchema.ID, scope: Promotable) =>
    serialized(sessionID, deliverUnlocked(db, bus, sessionID, scope)),
  )

  return {
    list: (sessionID: SessionSchema.ID) => list(db, sessionID),
    serialized,
    promote,
    deliver,
    reconcile,
    admit,
    admitCompaction,
    cancel,
    rouse,
    steer,
    queue,
  }
})

export const layer = Layer.effect(Service, make())

export const node = makeGlobalNode({ service: Service, layer, deps: [Database.node, Bus.node] })

export const projectAdmitted = Effect.fn("SessionInbox.projectAdmitted")(function* (
  db: DatabaseService,
  request: {
    readonly enqueuedSeq: number
    readonly id: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly item: Item
    readonly timeCreated: number
  },
) {
  // Abort the publish transaction with NotFoundError (via defect channel, matching LifecycleConflict)
  // if the Session was removed concurrently, instead of dying on the session_inbox foreign-key constraint.
  // openforge: one read for the session and a message under the item's ID.
  const session = yield* db
    .select({ id: SessionTable.id, message: SessionMessageTable.id })
    .from(SessionTable)
    .leftJoin(SessionMessageTable, eq(SessionMessageTable.id, request.id))
    .where(eq(SessionTable.id, request.sessionID))
    .get()
    .pipe(Effect.orDie)
  if (session === undefined) return yield* Effect.die(new NotFoundError({ sessionID: request.sessionID }))
  if (session.message !== null) return yield* Effect.die(new LifecycleConflict({ id: request.id }))
  const payload =
    request.item.type === "user"
      ? encodeStoredUser(yield* SessionBlob.externalizePayload(db, request.item.payload))
      : request.item.type === "synthetic"
        ? encodeSynthetic(request.item.payload)
        : request.item.type === "compaction"
          ? encodeCompaction(request.item.payload)
          : encodeMove(request.item.payload)
  const stored = yield* db
    .insert(SessionInboxTable)
    .values({
      id: request.id,
      session_id: request.sessionID,
      type: request.item.type,
      payload,
      delivery: request.item.delivery,
      enqueued_seq: request.enqueuedSeq,
      time_created: request.timeCreated,
    })
    .onConflictDoNothing()
    .returning({ id: SessionInboxTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!stored) return yield* Effect.die(new LifecycleConflict({ id: request.id }))
  yield* SessionBlob.recordRefs(
    db,
    { sessionID: request.sessionID, messageID: request.id, seq: request.enqueuedSeq },
    payload,
  )
})

/**
 * Consume one pending row at promotion. The row's content feeds the projected
 * message insert inside the same event transaction; the deleted row is what
 * makes the table pending-only.
 */
export const projectDelivered = Effect.fn("SessionInbox.projectDelivered")(function* (
  db: DatabaseService,
  input: PendingRef,
) {
  const deleted = yield* db
    .delete(SessionInboxTable)
    .where(and(eq(SessionInboxTable.id, input.id), eq(SessionInboxTable.session_id, input.sessionID)))
    .returning()
    .get()
    .pipe(Effect.orDie)
  if (!deleted) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  return delivered(deleted)
})

/** A consumed row with its payload as stored, so user file refs reach the message without their blobs. */
export type Delivered =
  | { readonly id: SessionMessage.ID; readonly type: "user"; readonly payload: SessionStored.UserPayload }
  | { readonly id: SessionMessage.ID; readonly type: "synthetic"; readonly payload: SyntheticPayload }
  | { readonly id: SessionMessage.ID; readonly type: "compaction" | "move" }

const delivered = (row: typeof SessionInboxTable.$inferSelect): Delivered => {
  if (row.type === "user") return { id: row.id, type: "user", payload: decodeStoredUser(row.payload) }
  if (row.type === "synthetic") return { id: row.id, type: "synthetic", payload: decodeSynthetic(row.payload) }
  return { id: row.id, type: row.type }
}

export const projectCancelled = Effect.fn("SessionInbox.projectCancelled")(function* (
  db: DatabaseService,
  input: PendingRef,
) {
  const deleted = yield* db
    .delete(SessionInboxTable)
    .where(
      and(
        eq(SessionInboxTable.id, input.id),
        eq(SessionInboxTable.session_id, input.sessionID),
        or(eq(SessionInboxTable.delivery, "queue"), eq(SessionInboxTable.delivery, "steer")),
      ),
    )
    .returning({ id: SessionInboxTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!deleted) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
  yield* SessionBlob.releaseMessage(db, input.sessionID, input.id)
})

export const projectDeliveryChanged = Effect.fn("SessionInbox.projectDeliveryChanged")(function* (
  db: DatabaseService,
  input: PendingRef & { readonly delivery: Delivery },
) {
  const updated = yield* db
    .update(SessionInboxTable)
    .set({ delivery: input.delivery })
    .where(
      and(
        eq(SessionInboxTable.id, input.id),
        eq(SessionInboxTable.session_id, input.sessionID),
        eq(SessionInboxTable.delivery, input.delivery === "steer" ? "queue" : "steer"),
      ),
    )
    .returning({ id: SessionInboxTable.id })
    .get()
    .pipe(Effect.orDie)
  if (!updated) return yield* Effect.die(new LifecycleConflict({ id: input.id }))
})

const listRows = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  db
    .select()
    .from(SessionInboxTable)
    .where(eq(SessionInboxTable.session_id, sessionID))
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie)

export const list = Effect.fn("SessionInbox.list")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  return (yield* SessionBlob.hydrateInbox(db, yield* listRows(db, sessionID))).map(fromRow)
})

/** Promotable inbox rows across Sessions, oldest first by admission order. */
export const listPromotable = Effect.fn("SessionInbox.listPromotable")(function* (
  db: DatabaseService,
  sessionIDs: ReadonlyArray<SessionSchema.ID>,
) {
  if (sessionIDs.length === 0) return []
  const rows = yield* db
    .select({
      sessionID: SessionInboxTable.session_id,
      type: SessionInboxTable.type,
      delivery: SessionInboxTable.delivery,
    })
    .from(SessionInboxTable)
    .where(
      and(inArray(SessionInboxTable.session_id, sessionIDs), inArray(SessionInboxTable.type, ["user", "synthetic"])),
    )
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie)
  return rows.flatMap((row) => {
    if (row.type !== "user" && row.type !== "synthetic") return []
    if (row.delivery !== "steer" && row.delivery !== "queue") return []
    return [{ sessionID: row.sessionID, type: row.type, delivery: row.delivery }]
  })
})

/** {@link list} for clients that fetch media themselves: files stored in `blob` stay `media:` refs. */
export const listWithRefs = Effect.fn("SessionInbox.listWithRefs")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  const kept = yield* SessionBlob.keepInboxRefs(db, yield* listRows(db, sessionID))
  return kept.rows.map((row): MediaInfo => {
    if (row.type !== "user") return fromRow(row)
    const payload = decodeMediaUser(row.payload)
    return MediaUser.make({
      id: row.id,
      sessionID: row.session_id,
      time: { created: DateTime.makeUnsafe(row.time_created) },
      type: "user",
      payload: payload.files ? { ...payload, files: SessionBlob.describe(payload.files, kept.meta) } : payload,
      delivery: row.delivery,
    })
  })
})

/** The pending moves, oldest first, in either delivery mode. */
export const moves = Effect.fn("SessionInbox.moves")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  return yield* db
    .select({
      id: SessionInboxTable.id,
      type: SessionInboxTable.type,
      delivery: SessionInboxTable.delivery,
      payload: SessionInboxTable.payload,
    })
    .from(SessionInboxTable)
    .where(and(eq(SessionInboxTable.session_id, sessionID), eq(SessionInboxTable.type, "move")))
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(
      Effect.orDie,
      Effect.map(
        Array.map((row) => ({
          id: row.id,
          type: "move" as const,
          delivery: row.delivery,
          payload: decodeMove(row.payload),
        })),
      ),
    )
})

/** A pending prompt, promoted by id. */
export type Prompt = {
  readonly id: SessionMessage.ID
  readonly type: "user" | "synthetic"
  readonly delivery: Delivery
  /** openforge: an idle subagent's silent note (`SubagentReply.idle`), which never makes a turn take one more step. */
  readonly silent?: true
  /**
   * openforge: the person's enter or leave (`Session.enter`, `Session.leave`): the place his message takes the chat to,
   * home when `inside` is absent. It changes as the message is delivered, so what the new place brings comes after it.
   */
  readonly place?: { readonly inside?: SessionPlace.Inside }
  /** openforge: when it came in. */
  readonly created?: number
  /** openforge: a person sent it. */
  readonly person?: true
}

/** The metadata key of a user message that takes the chat to a place as it is delivered (`Prompt.place`). */
export const PLACE = "openforge_place"
const decodePlace = Schema.decodeUnknownOption(Schema.Struct({ inside: SessionPlace.Inside.pipe(Schema.optional) }))

/** A pending control the runner handles itself; a move's payload and a compaction's are read. */
export type Control =
  | {
      readonly id: SessionMessage.ID
      readonly type: "compaction"
      readonly delivery: Delivery
      readonly payload: CompactionPayload
    }
  | {
      readonly id: SessionMessage.ID
      readonly type: "move"
      readonly delivery: Delivery
      readonly payload: MovePayload
    }

/** What a boundary decides on. */
export type Promotion = Prompt | Control

/**
 * What one boundary does with the pending inbox: handle a control first, promote prompts, or
 * nothing, either because every pending item is parked in the queue or because none is pending.
 */
export type Boundary =
  | { readonly _tag: "Control"; readonly item: Control }
  | { readonly _tag: "Promote"; readonly items: Array.NonEmptyReadonlyArray<Prompt> }
  | { readonly _tag: "Parked" }
  | { readonly _tag: "Empty" }

/**
 * Plans one boundary over the pending items in admission order. Steers go first: a steered
 * compaction ahead of every steered prompt before the first steered move, otherwise the steered
 * prompts up to the first steered control. With no steers, the queue head goes alone, if the
 * reach allows its kind.
 *
 * openforge (workspace spec `docs/specs/replies-to-parent.md`): `held`, where no turn is under way or asked for, keeps silent notes waiting
 * when nothing else would take a step; they go with whatever does, at the chat's next request.
 */
export function plan(pending: ReadonlyArray<Promotion>, reach: Reach, held = false): Boundary {
  if (held && pending.some(isSilent)) {
    const next = plan(
      pending.filter((item) => !isSilent(item)),
      reach,
    )
    if (next._tag === "Empty" || next._tag === "Parked") return next
  }
  const steers = pending.filter((item) => item.delivery === "steer")
  const prompts = Array.takeWhile(steers, isPrompt)
  const control = steers.find(isControl)
  // A move changes the context's Location: never pull compaction across it. Within that boundary,
  // compact before promoting even earlier steers so their text stays verbatim after the checkpoint,
  // not inside its summary.
  if (control && (prompts.length === 0 || control.type === "compaction")) return { _tag: "Control", item: control }
  if (Array.isReadonlyArrayNonEmpty(prompts)) return { _tag: "Promote", items: prompts }
  const queued = pending.find((item) => item.delivery === "queue")
  if (!queued) return { _tag: "Empty" }
  if (isPrompt(queued)) return reach === "input" ? { _tag: "Promote", items: [queued] } : { _tag: "Parked" }
  return reach === "steer" ? { _tag: "Parked" } : { _tag: "Control", item: queued }
}

/** Whether a drain has work at this boundary. */
export const drainable = (boundary: Boundary) => boundary._tag === "Control" || boundary._tag === "Promote"

/** The item this boundary handles first, if any. */
export const head = (boundary: Boundary): Promotion | undefined =>
  boundary._tag === "Control" ? boundary.item : boundary._tag === "Promote" ? boundary.items[0] : undefined

const kind = (type: Item["type"]): "prompt" | "control" => {
  switch (type) {
    case "user":
    case "synthetic":
      return "prompt"
    case "compaction":
    case "move":
      return "control"
    default:
      return absurd(type)
  }
}

const isPrompt = (item: Promotion): item is Prompt => kind(item.type) === "prompt"

const isSilent = (item: Promotion) => isPrompt(item) && item.silent === true

const isControl = (item: Promotion): item is Control => kind(item.type) === "control"

/** Reads the pending inbox and plans its next boundary; `held` keeps silent notes waiting (`plan`). */
export const boundary = Effect.fn("SessionInbox.boundary")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  reach: Reach,
  held = false,
) {
  return plan(yield* pending(db, sessionID), reach, held)
})

/** Which pending rows count: "input" means any item in either delivery mode. */
export type Scope = "input" | Delivery

export const has = Effect.fn("SessionInbox.has")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  scope: Scope,
) {
  const row = yield* db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .where(
      and(
        eq(SessionInboxTable.session_id, sessionID),
        scope === "input"
          ? or(eq(SessionInboxTable.delivery, "steer"), eq(SessionInboxTable.delivery, "queue"))
          : eq(SessionInboxTable.delivery, scope),
      ),
    )
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row !== undefined
})

const publish = Effect.fn("SessionInbox.publish")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  items: ReadonlyArray<Prompt>,
) {
  yield* Effect.forEach(
    items,
    (item) =>
      bus
        .publish(
          SessionEvent.InboxDelivered,
          {
            sessionID,
            inboxID: item.id,
          },
          { follows: true },
        )
        .pipe(
          Effect.catchDefect((defect) =>
            defect instanceof LifecycleConflict
              ? promotedFromMessage(db, sessionID, item.id, item.delivery).pipe(
                  Effect.flatMap((stored) => (stored !== undefined ? Effect.void : Effect.die(defect))),
                  Effect.orDie,
                )
              : Effect.die(defect),
          ),
          Effect.andThen(
            Effect.sync(() => {
              if (item.person) PromptTimes.recorded(sessionID, item.id, item.created)
            }),
          ),
          Effect.andThen(
            item.place
              ? bus.publish(SessionEvent.PlaceUpdated, {
                  sessionID,
                  ...(item.place.inside ? { inside: item.place.inside } : {}),
                })
              : Effect.void,
          ),
        ),
    { discard: true },
  )
  return items.length
})

/**
 * What a boundary delivered: how many prompts, and the place the last of them that carries one (the person's enter or
 * leave, `Prompt.place`) took the chat to, so the runner knows the chat moved without reading the session again.
 * `arrived`: when the first of the person's prompts among them came in.
 */
export interface Promoted {
  readonly promoted: number
  readonly arrived?: number
  readonly place?: { readonly inside?: SessionPlace.Inside }
}

const promotedBy = (items: ReadonlyArray<Prompt>, before?: Promoted): Promoted => {
  const place = items.findLast((item) => item.place !== undefined)?.place ?? before?.place
  const arrivals = [before?.arrived, ...items.map((item) => (item.type === "user" ? item.created : undefined))].filter(
    (at) => at !== undefined,
  )
  return {
    promoted: (before?.promoted ?? 0) + items.length,
    ...(place ? { place } : {}),
    ...(arrivals.length ? { arrived: Math.min(...arrivals) } : {}),
  }
}

const deliverUnlocked = (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  scope: Promotable,
): Effect.Effect<Promoted | undefined> =>
  Effect.gen(function* () {
    const next = plan(yield* pending(db, sessionID), scope)
    if (next._tag === "Control") return undefined
    if (next._tag !== "Promote") return { promoted: 0 }
    yield* publish(db, bus, sessionID, next.items)
    const first = promotedBy(next.items)
    if (next.items[0].delivery === "steer") return first
    // Admission does not take the inbox lock: steers admitted while the queued prompt was
    // published join it at this boundary.
    const joined = plan(yield* pending(db, sessionID), "steer")
    if (joined._tag !== "Promote") return first
    yield* publish(db, bus, sessionID, joined.items)
    return promotedBy(joined.items, first)
  })

/** The service's `promote`, for callers holding the database and bus. */
export const promote = Effect.fn("SessionInbox.promote")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  sessionID: SessionSchema.ID,
  scope: Promotable,
) {
  const inbox = yield* Service
  return (yield* inbox.serialized(sessionID, deliverUnlocked(db, bus, sessionID, scope)))?.promoted
})

// openforge (task e6satmz6yr7f): the items that are held until the turn they start stores them (`admit`'s `begin`), by
// store and chat.
const kept = new WeakMap<DatabaseService, Map<SessionSchema.ID, ReadonlyArray<Promotion>>>()

/** Keeps an item for its chat's turn, until what it gives back is called. */
const keep = (db: DatabaseService, sessionID: SessionSchema.ID, item: Promotion) => {
  const chats = kept.get(db) ?? new Map<SessionSchema.ID, ReadonlyArray<Promotion>>()
  kept.set(db, chats)
  chats.set(sessionID, [...(chats.get(sessionID) ?? []), item])
  return () => {
    const left = (chats.get(sessionID) ?? []).filter((other) => other !== item)
    if (left.length === 0) chats.delete(sessionID)
    else chats.set(sessionID, left)
  }
}

/** A chat's pending items in their order, with those held for its turn, which come last. */
export const pending = (db: DatabaseService, sessionID: SessionSchema.ID): Effect.Effect<ReadonlyArray<Promotion>> =>
  Effect.suspend(() => {
    const before = kept.get(db)?.get(sessionID) ?? []
    return stored(db, sessionID).pipe(
      Effect.flatMap((items) => {
        const held = before.filter((item) => !items.some((other) => other.id === item.id))
        // One stored while the inbox was read is in neither: it is read again.
        const now = kept.get(db)?.get(sessionID) ?? []
        return held.every((item) => now.includes(item)) ? Effect.succeed([...items, ...held]) : pending(db, sessionID)
      }),
    )
  })

const stored = (db: DatabaseService, sessionID: SessionSchema.ID) =>
  db
    .select({
      id: SessionInboxTable.id,
      type: SessionInboxTable.type,
      delivery: SessionInboxTable.delivery,
      payload: SessionInboxTable.payload,
      time_created: SessionInboxTable.time_created,
    })
    .from(SessionInboxTable)
    .where(eq(SessionInboxTable.session_id, sessionID))
    .orderBy(asc(SessionInboxTable.enqueued_seq))
    .all()
    .pipe(Effect.orDie, Effect.map(Array.map(promotion)))

const promotion = (
  row: Pick<typeof SessionInboxTable.$inferSelect, "id" | "type" | "delivery" | "payload" | "time_created">,
): Promotion => {
  if (row.type === "move") return { id: row.id, type: "move", delivery: row.delivery, payload: decodeMove(row.payload) }
  if (row.type === "compaction")
    return { id: row.id, type: "compaction", delivery: row.delivery, payload: decodeCompaction(row.payload) }
  if (row.type === "synthetic" && "metadata" in row.payload && row.payload.metadata?.silent === true)
    return { id: row.id, type: row.type, delivery: row.delivery, silent: true }
  const place =
    row.type === "user" && "metadata" in row.payload && row.payload.metadata?.[PLACE] !== undefined
      ? Option.getOrUndefined(decodePlace(row.payload.metadata[PLACE]))
      : undefined
  return {
    id: row.id,
    type: row.type,
    delivery: row.delivery,
    created: row.time_created,
    ...(place ? { place } : {}),
    ...(row.type === "user" && "metadata" in row.payload && row.payload.metadata?.[SessionSender.KEY] === "person"
      ? { person: true as const }
      : {}),
  }
}
