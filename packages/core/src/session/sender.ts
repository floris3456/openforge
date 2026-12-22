export * as SessionSender from "./sender.js"

import { sql } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import { SessionInbox } from "@opencode/schema/session-inbox"
import type { Database } from "../database/database.js"
import type { SessionSchema } from "./schema.js"
import { SessionMessageTable, SessionPartTable } from "./sql.js"

// Who sent the message that started a chat's turn (the workspace's spec `docs/specs/ping-patterns.md`, "Your chats:
// where you typed"), which every step of the turn tells CPP (`PacerHeaders`, `X-Pacer-Sender`). Only the client that
// took a message knows whether a person typed it, so the client says so when it sends it and the message keeps it in
// its metadata, through the inbox, a restart and a fork. The turn's sender is read from the stored messages at each
// step, so a resumed turn has the one it started with.

/** The metadata key a message keeps its sender under. */
export const KEY = "openforge_sender"

/** A message's sender; `unknown` marks an injected message a person may have caused, such as a question's answer. */
export type Mark = SessionInbox.Sender | "unknown"

/** The metadata that marks a message; none for a sender nobody named, which leaves a user message's unknown. */
export const mark = (sender: Mark | undefined): Readonly<Record<string, Mark>> =>
  sender === undefined ? {} : { [KEY]: sender }

/** A message a turn may have started with or received, in the chat's order. */
export interface Received {
  readonly type: string
  readonly sender: unknown
  /** The latest step before it since the chat was last idle, by its `seq`; null when none ran yet. */
  readonly after: number | null
  /** Whether that step had ended its turn: it finished with no call left to answer, not cut by a limit, stop or error. */
  readonly ended: boolean
}

const known = Schema.decodeUnknownOption(SessionInbox.Sender)

/** Only openforge writes synthetic messages itself, so one without a mark is an agent's. */
const senderOf = (message: Received): Mark =>
  Option.getOrElse(known(message.sender), () =>
    message.type === "synthetic" && message.sender === null ? "agent" : "unknown",
  )

// Of messages that start a turn together: a person's makes it a person's, and one nobody can place may be a person's.
const RANK = { person: 3, unknown: 2, script: 1, agent: 0 } satisfies Record<Mark, number>

/**
 * The sender of the latest turn among the messages since the chat was last idle; undefined when it can't be told. A
 * message after a step that ended its turn starts the next one. During a turn a person's message makes it a person's,
 * and one nobody can place makes it unknown; others leave it as it started.
 */
export const fold = (messages: ReadonlyArray<Received>): SessionInbox.Sender | undefined => {
  const turn = messages.reduce<{ readonly after: number | null; readonly sender: Mark } | undefined>(
    (turn, message) => {
      const sender = senderOf(message)
      // A step ran before any message: the turn was resumed without one, by whom nobody said.
      if (turn === undefined && message.after !== null && !message.ended)
        return { after: null, sender: sender === "person" ? sender : "unknown" }
      if (turn === undefined || (message.ended && message.after !== turn.after)) return { after: message.after, sender }
      const joins = message.after === turn.after || sender === "person" || sender === "unknown"
      return joins && RANK[sender] > RANK[turn.sender] ? { ...turn, sender } : turn
    },
    undefined,
  )
  return turn === undefined || turn.sender === "unknown" ? undefined : turn.sender
}

/** The sender of the turn the chat's next step belongs to. */
export const current = Effect.fn("SessionSender.current")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
) {
  const idle = sql`(select coalesce(max(${SessionMessageTable.seq}), -1) from ${SessionMessageTable} where ${SessionMessageTable.session_id} = ${sessionID} and ${SessionMessageTable.type} = 'idle')`
  const rows = yield* db
    .all<{ type: string; sender: unknown; after: number | null; ended: number | null }>(
      sql`
        select message.type as type,
          json_extract(message.data, ${`$.metadata.${KEY}`}) as sender,
          step.seq as after,
          json_extract(step.data, '$.finish') is not null
            and json_extract(step.data, '$.finish') not in ('length', 'error')
            and json_extract(step.data, '$.error') is null
            and not exists (
              select 1 from ${SessionPartTable} as part
              where part.message_id = step.id and part.type = 'tool'
                and coalesce(json_extract(part.data, '$.executed'), 0) = 0
            ) as ended
        from ${SessionMessageTable} as message
        left join ${SessionMessageTable} as step on step.session_id = message.session_id and step.seq = (
          select max(earlier.seq) from ${SessionMessageTable} as earlier
          where earlier.session_id = message.session_id and earlier.type = 'assistant'
            and earlier.seq < message.seq and earlier.seq > ${idle}
        )
        where message.session_id = ${sessionID}
          and message.type in ('user', 'synthetic', 'skill')
          and message.seq > ${idle}
        order by message.seq`,
    )
    .pipe(Effect.orDie)
  return fold(rows.map((row) => ({ ...row, ended: row.ended === 1 })))
})
