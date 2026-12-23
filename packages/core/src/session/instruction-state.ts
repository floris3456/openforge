export * as InstructionState from "./instruction-state.js"

import { and, asc, eq, gt, gte, inArray, lte, sql } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import type { Database } from "../database/database.js"
import type { Bus } from "../bus.js"
import { EventSequenceTable } from "../event/sql.js"
import { Instructions } from "../instructions/index.js"
import { SessionEvent } from "./event.js"
import { SessionSchema } from "./schema.js"
import { InstructionBlobTable, InstructionStateTable, SessionMessageTable } from "./sql.js"

type DatabaseService = Database.Interface["db"]

export interface Observation extends Instructions.Admission {
  readonly sessionID: SessionSchema.ID
  readonly initial: boolean
  readonly previous: Instructions.Values
  readonly current: Instructions.Values
}

export const observe = Effect.fn("InstructionState.observe")(function* (
  db: DatabaseService,
  instructions: Instructions.List,
  sessionID: SessionSchema.ID,
): Effect.fn.Return<Observation, Instructions.InitializationBlocked> {
  const [observed, stored] = yield* Effect.all([Instructions.read(instructions), find(db, sessionID)], {
    concurrency: "unbounded",
  })
  const result = yield* observeAgainst(observed, stored?.current_values)
  return {
    sessionID,
    initial: !stored,
    previous: stored?.current_values ?? {},
    ...result,
  }
})

export const commit = Effect.fn("InstructionState.commit")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  instructions: Instructions.List,
  observation: Observation,
) {
  if (!observation.initial && Object.keys(observation.delta).length === 0) return
  // The rendered text is frozen into the durable event because re-rendering it
  // later would require the original Location-scoped instruction sources.
  const text = observation.initial ? "" : yield* renderUpdateText(db, instructions, observation)
  yield* bus.publish(
    SessionEvent.InstructionsUpdated,
    {
      sessionID: observation.sessionID,
      delta: observation.delta,
      ...(text.length > 0 ? { text } : {}),
    },
    {
      // Initial sync establishes the baseline; unlike later deltas it is not chronological history.
      ...(observation.initial ? { metadata: { instructions: { initial: true } } } : {}),
      commit: () => insertBlobs(db, observation.blobs),
    },
  )
})

const renderUpdateText = Effect.fnUntraced(function* (
  db: DatabaseService,
  instructions: Instructions.List,
  observation: Observation,
) {
  const replaced = Object.entries(observation.previous).filter(([key]) => Object.hasOwn(observation.delta, key))
  const blobs = yield* loadBlobs(
    db,
    replaced.map(([, hash]) => hash),
  )
  const previous = Object.fromEntries(replaced.map(([key, hash]) => [key, requireBlob(blobs, hash)]))
  const admitted = new Map(
    Object.entries(observation.blobs).map(([hash, value]) => [Instructions.Hash.make(hash), value]),
  )
  return Instructions.renderUpdate(instructions, previous, dereferenceDelta(observation.delta, admitted))
})

export const prepare = Effect.fn("InstructionState.prepare")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  instructions: Instructions.List,
  sessionID: SessionSchema.ID,
) {
  yield* commit(db, bus, instructions, yield* observe(db, instructions, sessionID))
})

/**
 * openforge: `prepare` at a cold point, where the chat's start is recorded anew (`SessionPromptStart.Point`). The
 * instructions as they are now become its baseline, as a completed compaction makes them, so this step's system prompt
 * holds them and the steps after it send them unchanged. The new epoch supersedes the updates before it, which the
 * history no longer sends (`SessionHistory`), and a change since the chat's last step renders none; nothing is
 * published when the baseline holds them already.
 */
export const rebase = Effect.fn("InstructionState.rebase")(function* (
  db: DatabaseService,
  bus: Bus.Interface,
  instructions: Instructions.List,
  sessionID: SessionSchema.ID,
) {
  const observation = yield* observe(db, instructions, sessionID)
  if (observation.initial) return yield* commit(db, bus, instructions, observation)
  const baseline = (yield* find(db, sessionID))?.initial_values ?? {}
  const keys = Object.keys(observation.current)
  if (
    Object.keys(observation.delta).length === 0 &&
    keys.length === Object.keys(baseline).length &&
    keys.every((key) => baseline[key] === observation.current[key])
  )
    return
  yield* bus.publish(
    SessionEvent.InstructionsUpdated,
    { sessionID, delta: observation.delta, baseline: true },
    { commit: () => insertBlobs(db, observation.blobs) },
  )
})

export const apply = Effect.fn("InstructionState.apply")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  seq: number,
  delta: Instructions.Delta,
) {
  const stored = yield* find(db, sessionID)
  const current = Instructions.applyHashDelta(stored?.current_values ?? {}, delta)
  if (!stored) return yield* initialize(db, sessionID, seq, current)
  yield* db
    .update(InstructionStateTable)
    .set({ through_seq: seq, current_values: current })
    .where(eq(InstructionStateTable.session_id, sessionID))
    .run()
    .pipe(Effect.orDie)
})

export const initialize = Effect.fn("InstructionState.initialize")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  seq: number,
  values: Instructions.Values,
) {
  yield* db
    .insert(InstructionStateTable)
    .values({
      session_id: sessionID,
      epoch_start: seq,
      through_seq: seq,
      initial_values: values,
      current_values: values,
    })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
})

export const advanceEpoch = Effect.fn("InstructionState.advanceEpoch")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  epochStart: number,
) {
  yield* db
    .update(InstructionStateTable)
    .set({
      epoch_start: epochStart,
      through_seq: epochStart,
      initial_values: sql`${InstructionStateTable.current_values}`,
    })
    .where(eq(InstructionStateTable.session_id, sessionID))
    .run()
    .pipe(Effect.orDie)
})

/**
 * Clears the fold only when a committed revert removed an update or the epoch start. Otherwise the
 * fold still matches the surviving history, and keeping its baseline keeps the prompt cache.
 */
export const rewind = Effect.fn("InstructionState.rewind")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundary: number,
) {
  yield* db
    .delete(InstructionStateTable)
    .where(and(eq(InstructionStateTable.session_id, sessionID), gte(InstructionStateTable.through_seq, boundary)))
    .run()
    .pipe(Effect.orDie)
})

const decodeDelta = Schema.decodeUnknownOption(
  Schema.Struct({ instructionDelta: Schema.Record(Schema.String, Schema.String) }),
)

/**
 * openforge: the values as the chat's history up to `through` tells them: its baseline with the updates since. One
 * without a text left no message, so its value is told, or taken, again. Undefined when the baseline starts later, or
 * an update is from before its message kept what it changed.
 */
const valuesThrough = Effect.fnUntraced(function* (db: DatabaseService, state: Row, through: number) {
  if (state.epoch_start > through) return undefined
  if (state.through_seq <= through) return state.current_values
  const updates = yield* db
    .select({ metadata: sql<string | null>`json_extract(${SessionMessageTable.data}, '$.metadata')` })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, state.session_id),
        eq(SessionMessageTable.type, "system"),
        gt(SessionMessageTable.seq, state.epoch_start),
        lte(SessionMessageTable.seq, through),
        sql`json_extract(${SessionMessageTable.data}, '$.metadata.notice') = 'instructions'`,
      ),
    )
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  const deltas = updates.flatMap((update) =>
    Option.toArray(decodeDelta(update.metadata === null ? undefined : JSON.parse(update.metadata))),
  )
  if (deltas.length !== updates.length) return undefined
  return deltas.reduce<Instructions.Values>(
    (values, update) => Instructions.applyHashDelta(values, update.instructionDelta as Instructions.Delta),
    state.initial_values,
  )
})

/**
 * openforge: `rewind` for a chat that keeps its start until a compaction (`PromptStartHistory`): the baseline stays, as
 * the start holds it, and so do the updates that survive, which its history goes on sending. What a removed one told is
 * told again.
 */
export const rewindTo = Effect.fn("InstructionState.rewindTo")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  boundary: number,
) {
  const state = yield* find(db, sessionID)
  if (!state || state.through_seq < boundary) return
  const values = yield* valuesThrough(db, state, boundary - 1)
  if (!values) return yield* rewind(db, sessionID, boundary)
  yield* db
    .update(InstructionStateTable)
    .set({ through_seq: boundary - 1, current_values: values })
    .where(eq(InstructionStateTable.session_id, sessionID))
    .run()
    .pipe(Effect.orDie)
})

/**
 * openforge: gives a fork its parent's baseline, with the values the history it took up to `through` tells, so that it
 * sends the start and the updates its parent sent. False when that baseline starts later.
 */
export const inherit = Effect.fn("InstructionState.inherit")(function* (
  db: DatabaseService,
  parentID: SessionSchema.ID,
  sessionID: SessionSchema.ID,
  through: number,
) {
  const state = yield* find(db, parentID)
  const values = state && (yield* valuesThrough(db, state, through))
  if (!state || !values) return false
  yield* db
    .insert(InstructionStateTable)
    .values({
      ...state,
      session_id: sessionID,
      through_seq: Math.min(state.through_seq, through),
      current_values: values,
    })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  return true
})

/** Renders the epoch baseline shown at the start of every model request. */
export const initial = Effect.fn("InstructionState.initial")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  instructions: Instructions.List,
) {
  return yield* initialOf(db, sessionID, yield* find(db, sessionID), instructions)
})

/** The session's instruction state, for a caller that needs more than one of its parts from one read. */
export type Row = typeof InstructionStateTable.$inferSelect
export const row = (db: DatabaseService, sessionID: SessionSchema.ID) => find(db, sessionID)

/** `row` and the chat's latest number (`Bus.latestSequence`) in one read, for a step, which needs both every time. */
export const rowAt = Effect.fn("InstructionState.rowAt")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  const stored = yield* db
    .select({ seq: EventSequenceTable.seq, state: InstructionStateTable })
    .from(EventSequenceTable)
    .leftJoin(InstructionStateTable, eq(InstructionStateTable.session_id, sessionID))
    .where(eq(EventSequenceTable.aggregate_id, sessionID))
    .get()
    .pipe(Effect.orDie)
  // A chat without events has no number to join the state to.
  if (!stored) return { seq: -1, state: yield* find(db, sessionID) }
  return { seq: stored.seq, state: stored.state ?? undefined }
})

/** `initial` from a state the caller read in the same transaction. */
export const initialOf = Effect.fn("InstructionState.initial")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  state: Row | undefined,
  instructions: Instructions.List,
) {
  if (!state) return yield* Effect.die(new Error(`Instruction state not found during assembly: ${sessionID}`))
  const blobs = yield* loadBlobs(db, Object.values(state.initial_values))
  return Instructions.renderInitial(instructions, dereference(state.initial_values, blobs))
})

/** The current instruction values, used to seed a fork's baseline. */
export const current = Effect.fn("InstructionState.current")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  return (yield* find(db, sessionID))?.current_values
})

/** Where the current baseline starts; updates before it are already folded into the baseline. */
export const epochStart = Effect.fn("InstructionState.epochStart")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
) {
  return (yield* find(db, sessionID))?.epoch_start
})

export const preview = Effect.fn("InstructionState.preview")(function* (
  db: DatabaseService,
  sessionID: SessionSchema.ID,
  instructions: Instructions.List,
  observed: Instructions.ReadResult,
) {
  const state = yield* find(db, sessionID)
  const result = yield* observeAgainst(observed, state?.current_values)
  const observedBlobs = new Map<Instructions.Hash, Schema.Json>(
    Object.entries(result.blobs).map(([hash, value]) => [Instructions.Hash.make(hash), value]),
  )
  if (!state) {
    const values = dereference(result.current, observedBlobs)
    return { initial: Instructions.renderInitial(instructions, values), update: "" }
  }
  const stored = yield* loadBlobs(db, [...Object.values(state.initial_values), ...Object.values(state.current_values)])
  return {
    initial: Instructions.renderInitial(instructions, dereference(state.initial_values, stored)),
    update: Instructions.renderUpdate(
      instructions,
      dereference(state.current_values, stored),
      dereferenceDelta(result.delta, observedBlobs),
    ),
  }
})

const observeAgainst = Effect.fnUntraced(function* (observed: Instructions.ReadResult, previous?: Instructions.Values) {
  const admission = yield* Instructions.diff(observed, previous)
  return {
    current: Instructions.applyHashDelta(previous ?? {}, admission.delta),
    ...admission,
  }
})

const find = Effect.fnUntraced(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  return yield* db
    .select()
    .from(InstructionStateTable)
    .where(eq(InstructionStateTable.session_id, sessionID))
    .get()
    .pipe(Effect.orDie)
})

const insertBlobs = Effect.fnUntraced(function* (db: DatabaseService, blobs: Readonly<Record<string, Schema.Json>>) {
  const rows = Object.entries(blobs).map(([hash, value]) => ({ hash: Instructions.Hash.make(hash), value }))
  if (rows.length === 0) return
  yield* db.insert(InstructionBlobTable).values(rows).onConflictDoNothing().run().pipe(Effect.orDie)
})

const loadBlobs = Effect.fnUntraced(function* (db: DatabaseService, values: ReadonlyArray<Instructions.Hash>) {
  const hashes = [...new Set(values)]
  const batches = Array.from({ length: Math.ceil(hashes.length / 500) }, (_, index) =>
    hashes.slice(index * 500, (index + 1) * 500),
  )
  const rows = (yield* Effect.forEach(
    batches,
    (batch) =>
      db.select().from(InstructionBlobTable).where(inArray(InstructionBlobTable.hash, batch)).all().pipe(Effect.orDie),
    { concurrency: 4 },
  )).flat()
  const blobs = new Map(rows.map((row) => [row.hash, row.value]))
  for (const hash of hashes) {
    if (!blobs.has(hash)) return yield* Effect.die(new Error(`Instruction blob not found: ${hash}`))
  }
  return blobs
})

function dereference(
  values: Instructions.Values,
  blobs: ReadonlyMap<Instructions.Hash, Schema.Json>,
): Readonly<Record<string, Schema.Json>> {
  return Object.fromEntries(Object.entries(values).map(([key, hash]) => [key, requireBlob(blobs, hash)]))
}

function dereferenceDelta(
  delta: Instructions.Delta,
  blobs: ReadonlyMap<Instructions.Hash, Schema.Json>,
): Readonly<Record<string, Option.Option<Schema.Json>>> {
  return Object.fromEntries(
    Object.entries(delta).map(([key, hash]) => [
      key,
      hash === "removed" ? Option.none() : Option.some(requireBlob(blobs, hash)),
    ]),
  )
}

function requireBlob(blobs: ReadonlyMap<Instructions.Hash, Schema.Json>, hash: Instructions.Hash) {
  const value = blobs.get(hash)
  if (value === undefined) throw new Error(`Instruction blob not found: ${hash}`)
  return value
}
