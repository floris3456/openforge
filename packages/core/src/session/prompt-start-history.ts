export * as PromptStartHistory from "./prompt-start-history.js"

import { StartBinding } from "@opencode/ai/protocols"
import { and, desc, eq, gte, sql } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import type { Database } from "../database/database.js"
import { InstructionState } from "./instruction-state.js"
import { PromptStartTable } from "./prompt-start.sql.js"
import type { SessionSchema } from "./schema.js"
import { SessionMessageTable } from "./sql.js"

// What a revert and a fork do to a chat's recorded start (`SessionPromptStart`), as the projector applies them. The
// record of a tied model outlives both (the workspace's spec `docs/specs/frozen-prefix.md`): the history that is left
// holds the reasoning that hangs on it.

type Db = Database.Interface["db"]

const find = (db: Db, sessionID: SessionSchema.ID) =>
  db.select().from(PromptStartTable).where(eq(PromptStartTable.session_id, sessionID)).get().pipe(Effect.orDie)

const isReminder = (sessionID: SessionSchema.ID) =>
  and(
    eq(SessionMessageTable.session_id, sessionID),
    eq(SessionMessageTable.type, "synthetic"),
    sql`json_extract(${SessionMessageTable.data}, '$.metadata.promptStart') = 1`,
  )

/** Whether the chat's start was recorded on a tied model, which keeps it until a compaction. */
export const kept = Effect.fnUntraced(function* (db: Db, sessionID: SessionSchema.ID) {
  const row = yield* find(db, sessionID)
  return row !== undefined && StartBinding.maker(row.model_id) !== undefined
})

/** Whether the chat was told of a change of its start by a message from `seq` on. */
export const told = Effect.fnUntraced(function* (db: Db, sessionID: SessionSchema.ID, seq: number) {
  const row = yield* db
    .select({ seq: SessionMessageTable.seq })
    .from(SessionMessageTable)
    .where(and(isReminder(sessionID), gte(SessionMessageTable.seq, seq)))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  return row !== undefined
})

const decodeTold = Schema.decodeUnknownOption(
  Schema.Struct({
    told: Schema.Struct({ parts: Schema.String, tools: Schema.String }),
    changes: Schema.optional(Schema.Struct({ marks: Schema.String })),
  }),
)

/**
 * Takes the start the chat was last told of back to what its newest reminder left tells, or to the recorded one, so
 * that its next step tells what a removed one did.
 */
export const retell = Effect.fnUntraced(function* (db: Db, sessionID: SessionSchema.ID) {
  const row = yield* find(db, sessionID)
  if (!row) return
  const newest = yield* db
    .select({
      metadata: sql<string>`json_extract(${SessionMessageTable.data}, '$.metadata')`,
      at: SessionMessageTable.time_created,
    })
    .from(SessionMessageTable)
    .where(isReminder(sessionID))
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  // One of an earlier record says nothing of this one.
  const left =
    newest === undefined || newest.at < row.time_created
      ? undefined
      : Option.getOrUndefined(decodeTold(JSON.parse(newest.metadata)))
  yield* db
    .update(PromptStartTable)
    .set({ told_parts: left?.told.parts ?? row.parts, told_tools: left?.told.tools ?? row.tools })
    .where(eq(PromptStartTable.session_id, sessionID))
    .run()
    .pipe(Effect.orDie)
})

/**
 * Gives a fork the start its parent recorded on a tied model, with the baseline of its instructions: true when it took
 * them. Not one recorded after the history the fork took (`through`), whose messages were sent with an earlier one.
 */
export const fork = Effect.fnUntraced(function* (
  db: Db,
  parentID: SessionSchema.ID,
  sessionID: SessionSchema.ID,
  through: number,
) {
  const row = yield* find(db, parentID)
  if (!row || row.parts === null || StartBinding.maker(row.model_id) === undefined) return false
  if (row.compaction !== null && row.compaction > through) return false
  if (!(yield* InstructionState.inherit(db, parentID, sessionID, through))) return false
  yield* db
    .insert(PromptStartTable)
    .values({ ...row, session_id: sessionID })
    .onConflictDoNothing()
    .run()
    .pipe(Effect.orDie)
  yield* retell(db, sessionID)
  return true
})
