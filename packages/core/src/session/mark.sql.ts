import { index, integer, primaryKey, sqliteTable, text } from "drizzle-orm/sqlite-core"
import type { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import { SessionMessageTable } from "./sql.js"

/**
 * openforge: which of a chat's messages carries what is looked up on the way to an answer (`SessionMark`): a row for each
 * thing a message carries, written with it, so that no look-up reads the messages themselves. It goes with its message,
 * as a revert takes it back.
 */
export const SessionMarkTable = sqliteTable(
  "session_mark",
  {
    message_id: text()
      .$type<SessionMessage.ID>()
      .notNull()
      .references(() => SessionMessageTable.id, { onDelete: "cascade" }),
    session_id: text().$type<SessionSchema.ID>().notNull(),
    mark: text().notNull(),
    seq: integer().notNull(),
  },
  (table) => [
    primaryKey({ columns: [table.message_id, table.mark] }),
    index("session_mark_session_mark_seq_idx").on(table.session_id, table.mark, table.seq),
  ],
)
