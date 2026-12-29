export * as PersonReply from "./person-reply.js"

import { Effect, Option, Schema } from "effect"
import { SessionMessage } from "./session-message.js"

// openforge (the workspace's spec `docs/specs/replies-to-person.md`): a reply of a top-level chat is for the person when
// its first line opens with a header, `[person: done]` and so on. `@opencode/util/reply-header` reads it.

/** Done: finished. Look: to see or do now. Question: waits for an answer. Blocked: stands still until the person acts. */
export const KINDS = ["done", "look", "question", "blocked"] as const
export const Kind = Schema.Literals(KINDS).annotate({ identifier: "PersonReply.Kind" })
export type Kind = typeof Kind.Type

/** How long the line an event and a notification carry may be, in characters. */
export const LINE_LIMIT = 240

export interface Info extends Schema.Schema.Type<typeof Info> {}
export const Info = Schema.Struct({
  /** The end of a turn stored before the label Decision went still says so: it asked, as a question does. */
  kind: Kind.pipe(Schema.catchDecoding(() => Effect.succeed(Option.some("question" as const)))),
  /** The message that carries it: a notification's key, and where its click leads. */
  messageID: SessionMessage.ID,
  /** Its first line with words, without the header. */
  line: Schema.String,
}).annotate({ identifier: "PersonReply.Info" })
