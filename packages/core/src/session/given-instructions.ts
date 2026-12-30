export * as GivenInstructions from "./given-instructions.js"

import { and, eq, inArray, sql } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import type { Database } from "../database/database.js"
import type { SessionMessage } from "./message.js"
import { SessionRecentText } from "./recent-text.js"
import type { SessionSchema } from "./schema.js"
import { SessionMessageTable } from "./sql.js"

type DatabaseService = Database.Interface["db"]

/** A message that brought a chat instruction files (`SessionInstructions`), and their paths. */
export interface Given {
  readonly id: SessionMessage.ID
  readonly paths: ReadonlyArray<string>
}

const decodePaths = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Array(Schema.String)))

/**
 * The number the chat's history starts from: its latest completed compaction's, or that of the first message before it
 * that it sends after it (`SessionHistory.unsentFrom`); null for a chat never compacted.
 */
export const viewStart = (sessionID: SessionSchema.ID) => sql`(
  select coalesce(
    (select min(first.seq, last.seq) from session_message first where first.id = last.unsent and first.session_id = ${sessionID}),
    last.seq
  )
  from (
    select seq, json_extract(data, ${`$.metadata.${SessionRecentText.UNSENT}`}) as unsent
    from session_message
    where session_id = ${sessionID} and type = 'compaction' and json_extract(data, '$.status') = 'completed'
    order by seq desc limit 1
  ) last
)`

/**
 * The instruction files the chat's history still holds, as `SessionHistory.load(db, sessionID, "latest")` returns it:
 * those from the latest completed compaction on, and those before it that it sends after it (`SessionHistory.unsentFrom`).
 * One statement that reads no message's text, since every read and every edit below a folder with instructions asks. It
 * asks the history each time: kept beside it, the answer would be wrong after a compaction or a revert it missed.
 */
export const given = Effect.fn("GivenInstructions.given")(function* (db: DatabaseService, sessionID: SessionSchema.ID) {
  const table = SessionMessageTable
  const paths = sql<string>`json_extract(${table.data}, '$.metadata.instruction.paths')`
  const rows = yield* db
    .select({ id: table.id, paths })
    .from(table)
    .where(
      and(
        eq(table.session_id, sessionID),
        eq(table.type, "synthetic"),
        sql`${table.seq} >= coalesce(${viewStart(sessionID)}, 0)`,
        sql`${paths} is not null`,
      ),
    )
    .orderBy(table.seq)
    .all()
    .pipe(Effect.orDie)
  return rows.flatMap((row): Given[] => {
    const decoded = Option.getOrUndefined(decodePaths(row.paths))
    return decoded ? [{ id: row.id, paths: decoded }] : []
  })
})

/** The texts of the messages `given` names, by id. */
export const texts = Effect.fn("GivenInstructions.texts")(function* (
  db: DatabaseService,
  messages: ReadonlyArray<Given>,
) {
  if (messages.length === 0) return new Map<SessionMessage.ID, string>()
  const rows = yield* db
    .select({ id: SessionMessageTable.id, text: sql<string>`json_extract(${SessionMessageTable.data}, '$.text')` })
    .from(SessionMessageTable)
    .where(
      inArray(
        SessionMessageTable.id,
        messages.map((message) => message.id),
      ),
    )
    .all()
    .pipe(Effect.orDie)
  return new Map(rows.map((row) => [row.id, row.text]))
})
