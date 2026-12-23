export * as SubagentOwed from "./subagent-owed.js"

import { and, eq, sql } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../../database/database.js"
import { KVTable } from "../../kv/sql.js"
import type { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"
import { SessionInboxTable } from "../sql.js"

// openforge (workspace task pjr42pjdptww): what a parent still waits to hear of its subagents. A turn its job ran can end
// with nothing for it, as the subagent's own command runs on; whatever starts the subagent's next turn, its parent has
// then had no word yet. The mark lies in the database, so it holds over a restart, from that end to the next report.

type Database = Database.Interface["db"]

const key = (child: SessionSchema.ID) => `subagent.owes:${child}`

/** Whether `child` ended a turn of its parent's job without a word that reached the parent, and none has since. */
export const open = (db: Database, child: SessionSchema.ID) =>
  db
    .select({ key: KVTable.key })
    .from(KVTable)
    .where(eq(KVTable.key, key(child)))
    .get()
    .pipe(
      Effect.orDie,
      Effect.map((row) => row !== undefined),
    )

/** Marks or clears it: a flat write, which a settlement's commit takes with it. */
export const set = (db: Database, child: SessionSchema.ID, owes: boolean) =>
  (owes
    ? db
        .insert(KVTable)
        .values({ key: key(child), value: true })
        .onConflictDoNothing()
        .run()
    : db
        .delete(KVTable)
        .where(eq(KVTable.key, key(child)))
        .run()
  ).pipe(Effect.orDie, Effect.asVoid)

/** The metadata of a silent note that tells an end the parent waits for. */
export const NOTE = "owed"

/** Such notes `parent` hasn't read. */
export const unread = (db: Database, parent: SessionSchema.ID): Effect.Effect<ReadonlyArray<SessionMessage.ID>> =>
  db
    .select({ id: SessionInboxTable.id })
    .from(SessionInboxTable)
    .where(
      and(
        eq(SessionInboxTable.session_id, parent),
        eq(SessionInboxTable.type, "synthetic"),
        sql`json_extract(${SessionInboxTable.payload}, ${`$.metadata.${NOTE}`}) = 1`,
      ),
    )
    .all()
    .pipe(
      Effect.orDie,
      Effect.map((rows) => rows.map((row) => row.id)),
    )
