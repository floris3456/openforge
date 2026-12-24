export * as SessionTaskInput from "./task-input.js"

import { and, eq, inArray, or, sql } from "drizzle-orm"
import type { SessionMessage } from "./message.js"
import { SessionMessageTable } from "./sql.js"

// What gives a chat something to do: a user message, or an automation's prompt, which is stored as a synthetic one.

export const is = (message: SessionMessage.Info) =>
  message.type === "user" || (message.type === "synthetic" && message.metadata?.source === "automation")

/** The rows {@link is} holds for; the types stand first, for the index on them. */
export const row = and(
  inArray(SessionMessageTable.type, ["user", "synthetic"]),
  or(
    eq(SessionMessageTable.type, "user"),
    sql`json_extract(${SessionMessageTable.data}, '$.metadata.source') = 'automation'`,
  ),
)
