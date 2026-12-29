export * as PersonReplies from "./person-replies.js"

import { and, desc, eq, inArray, isNull, lt } from "drizzle-orm"
import { Effect, Option } from "effect"
import { PersonReply } from "@opencode/schema/person-reply"
import { ReplyHeader } from "@opencode/util/reply-header"
import { App } from "../../app.js"
import { ConfigGlobal } from "../../config/global.js"
import type { Database } from "../../database/database.js"
import { FlagResolve } from "../../flag/resolve.js"
import { SessionHistory } from "../history.js"
import type { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"
import { SessionMessageTable, SessionTable } from "../sql.js"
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
    /** As for a subagent's header (`SubagentProject`); without it, every chat is taken as in a project. */
    readonly inProject?: (sessionID: SessionSchema.ID) => boolean
  },
) {
  const on = yield* enabled

  /**
   * How the turn that ends stands, in one read, as every turn makes it: its last message with words, none where a prompt
   * of the person's came after the last; and whether the turn before told that the chat is done, which its marker says
   * (`toldDone`), unless the person wrote since. A subagent's chat has none.
   */
  const ending = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
    const seen: { before?: number; last?: { readonly messageID: SessionMessage.ID; readonly text: string } } = {}
    const topLevel = isNull(
      db.select({ parent: SessionTable.parent_id }).from(SessionTable).where(eq(SessionTable.id, sessionID)),
    )
    while (true) {
      const rows = yield* db
        .select()
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            inArray(SessionMessageTable.type, ["assistant", "idle", "user"]),
            seen.before === undefined ? topLevel : lt(SessionMessageTable.seq, seen.before),
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .limit(PAGE)
        .all()
      for (const message of yield* SessionHistory.decodeMessageRows(db, rows)) {
        if (message.type === "user") return { last: seen.last, toldDone: false }
        if (message.type === "idle") return { last: seen.last, toldDone: message.metadata?.toldDone === true }
        if (seen.last || message.type !== "assistant" || message.time.completed === undefined || message.error) continue
        const text = SubagentCompletion.words([message])
        if (text.trim()) seen.last = { messageID: message.id, text }
      }
      if (rows.length < PAGE) return { last: seen.last, toldDone: false }
      seen.before = rows.at(-1)!.seq
    }
  })

  return {
    /** What the chat's turn that just succeeded tells, read before its last event is published. */
    ended: Effect.fn("PersonReplies.ended")(
      function* (sessionID: SessionSchema.ID): Effect.fn.Return<Ended | undefined, unknown> {
        if (chats.inProject?.(sessionID) === false || !(yield* on)) return undefined
        const { last, toldDone } = yield* ending(sessionID)
        const said = last && ReplyHeader.person(last.text)
        // A command's end after a done is no news of the chat's, whatever it says of it without a label.
        if (!last || !said?.kind) return toldDone ? { told: true } : undefined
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
