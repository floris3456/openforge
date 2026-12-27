export * as PersonReplies from "./person-replies.js"

import { and, desc, eq, inArray, lt, sql } from "drizzle-orm"
import { Effect, Option } from "effect"
import { PersonReply } from "@opencode/schema/person-reply"
import { ReplyHeader } from "@opencode/util/reply-header"
import { App } from "../../app.js"
import { ConfigGlobal } from "../../config/global.js"
import type { Database } from "../../database/database.js"
import { FlagResolve } from "../../flag/resolve.js"
import { SessionHistory } from "../history.js"
import type { SessionSchema } from "../schema.js"
import { SessionMessageTable } from "../sql.js"
import { SubagentCompletion } from "../subagent-completion.js"

// openforge (the workspace's spec `docs/specs/replies-to-person.md`): what the turn of a top-level chat that just ended
// tells the person. The service reads it once and puts it on the turn's last event, so every TUI, the desktop's player
// and the phone go by the same reading. Behind the flag `replies_to_person`; without it the event is as it was.

/** What the event that ends a turn carries beside its session. */
export type Ended = { readonly reply?: PersonReply.Info; readonly told?: true }

const PAGE = 20

/** Whether `replies_to_person` is on in global config, at each call; off in a host without that config. */
export const enabled: Effect.Effect<Effect.Effect<boolean>> = Effect.gen(function* () {
  const config = Option.getOrUndefined(yield* Effect.serviceOption(ConfigGlobal.Service))
  const app = Option.getOrUndefined(yield* Effect.serviceOption(App.Service))
  const overrides = yield* FlagResolve.Overrides
  if (!config || !app) return Effect.succeed(false)
  return Effect.map(
    config.entries(),
    (entries) => FlagResolve.resolve({ entries, channel: app.channel, overrides }).replies_to_person.enabled,
  )
})

export const make = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  chats: {
    readonly session: (sessionID: SessionSchema.ID) => Effect.Effect<SessionSchema.Info | undefined>
    /** As for a subagent's header (`SubagentProject`); without it, every chat is taken as in a project. */
    readonly inProject?: (sessionID: SessionSchema.ID) => boolean
  },
) {
  const on = yield* enabled

  /** The last message with words in the turn that ends; none where a prompt of the person's came after the last. */
  const lastWords = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const seen: { before?: number } = {}
    while (true) {
      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            inArray(SessionMessageTable.type, ["assistant", "idle", "user"]),
            seen.before === undefined ? undefined : lt(SessionMessageTable.seq, seen.before),
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .limit(PAGE)
        .all()
      for (const message of yield* SessionHistory.decodeMessageRows(db, rows)) {
        if (message.type === "user" || message.type === "idle") return undefined
        if (message.type !== "assistant" || message.time.completed === undefined || message.error) continue
        const text = SubagentCompletion.words([message])
        if (text.trim()) return { messageID: message.id, text }
      }
      if (rows.length < PAGE) return undefined
      seen.before = rows.at(-1)!.seq
    }
  })

  // The marker of the turn before says it (`toldDone`), unless the person wrote since.
  const knowsDone = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const latest = (type: "idle" | "user") =>
      db
        .select({
          seq: SessionMessageTable.seq,
          done: sql<number | null>`json_extract(${SessionMessageTable.data}, '$.metadata.toldDone')`,
        })
        .from(SessionMessageTable)
        .where(and(eq(SessionMessageTable.session_id, sessionID), eq(SessionMessageTable.type, type)))
        .orderBy(desc(SessionMessageTable.seq))
        .limit(1)
        .get()
    const before = yield* latest("idle")
    if (!before?.done) return false
    return ((yield* latest("user"))?.seq ?? -1) < before.seq
  })

  return {
    /** What the chat's turn that just succeeded tells, read before its last event is published. */
    ended: Effect.fn("PersonReplies.ended")(
      function* (sessionID: SessionSchema.ID): Effect.fn.Return<Ended | undefined, unknown> {
        if (!(yield* on)) return undefined
        const session = yield* chats.session(sessionID)
        if (!session || session.parentID !== undefined || chats.inProject?.(sessionID) === false) return undefined
        const last = yield* lastWords(sessionID)
        const said = last && ReplyHeader.person(last.text)
        // A command's end after a done is no news of the chat's, whatever it says of it without a label.
        if (!last || !said?.kind) return (yield* knowsDone(sessionID)) ? { told: true } : undefined
        return {
          reply: {
            kind: said.kind,
            messageID: last.messageID,
            line: ReplyHeader.line(said.text, PersonReply.LINE_LIMIT),
          },
        }
      },
      Effect.catchCause((cause) =>
        Effect.logWarning("Failed to read a reply for the person", cause).pipe(Effect.as(undefined)),
      ),
    ),
  }
})
