export * as SessionSender from "./sender.js"

import type { LLMRequest } from "@opencode/ai/effect"
import { sql } from "drizzle-orm"
import { Effect, Option, Schema } from "effect"
import { SessionInbox } from "@opencode/schema/session-inbox"
import { Hash } from "@opencode/util/hash"
import { QuestionAnswer } from "@opencode/util/question-answer"
import type { Database } from "../database/database.js"
import type { SessionMessage } from "./message.js"
import { SENDER_KEY } from "./sender-key.js"
import { systemReminder, withPastes } from "./runner/to-llm-message.js"
import type { SessionSchema } from "./schema.js"
import { SessionMessageTable, SessionPartTable } from "./sql.js"

// Who sent the message that started a chat's turn (the workspace's spec `docs/specs/ping-patterns.md`, "Your chats:
// where you typed"), which every step of the turn tells CPP (`PacerHeaders`, `X-Pacer-Sender`). Only the client that
// took a message knows whether a person typed it, so the client says so when it sends it and the message keeps it in
// its metadata, through the inbox, a restart and a fork. The turn's sender is read from the stored messages at each
// step, so a resumed turn has the one it started with. A turn can hold messages of several senders, so a request also
// lists who sent each of its texts (`list`, `X-Pacer-Senders`). The same messages say which questions the turn answers.

/** The metadata key a message keeps its sender under. */
export const KEY = SENDER_KEY

/** A message's sender; `unknown` marks an injected message a person may have caused, such as a question's answer. */
export type Mark = SessionInbox.Sender | "unknown"

/** The metadata that marks a message; none for a sender nobody named, which leaves a user message's unknown. */
export const mark = (sender: Mark | undefined): Readonly<Record<string, Mark>> =>
  sender === undefined ? {} : { [KEY]: sender }

/**
 * On a message whose text openforge or a plugin made for its sender (a command's, a folder's instructions after
 * `/enter`): its turn is the sender's, its words aren't.
 */
export const MADE = { openforge_made: true } as const

export const made = (metadata: Readonly<Record<string, unknown>> | undefined) => metadata?.openforge_made === true

/** A message a turn may have started with or received, in the chat's order. */
export interface Received {
  readonly type: string
  readonly sender: unknown
  /** The latest step before it since the chat was last idle, by its `seq`; null when none ran yet. */
  readonly after: number | null
  /** Whether that step had ended its turn: it finished with no call left to answer, not cut by a limit, stop or error. */
  readonly ended: boolean
  /** Its metadata's `QuestionAnswer`, as JSON. */
  readonly answers?: unknown
}

/** A chat's turn as its messages tell it. */
export interface Turn {
  /** Who started it; none when it can't be told. */
  readonly sender?: SessionInbox.Sender
  /** The questions its messages answer, by their ids. */
  readonly answers: ReadonlyArray<string>
  /** No step of it has run yet. */
  readonly starts: boolean
}

const known = Schema.decodeUnknownOption(SessionInbox.Sender)

/** Only openforge writes synthetic messages itself, so one without a mark is an agent's. */
const senderOf = (message: Pick<Received, "type" | "sender">): Mark =>
  Option.getOrElse(known(message.sender), () =>
    message.type === "synthetic" && message.sender === null ? "agent" : "unknown",
  )

// Of messages that start a turn together: a person's makes it a person's, and one nobody can place may be a person's.
const RANK = { person: 3, unknown: 2, script: 1, agent: 0 } satisfies Record<Mark, number>

/**
 * The latest turn among the messages since the chat was last idle; its sender is left out when it can't be told. A
 * message after a step that ended its turn starts the next one. During a turn a person's message makes it a person's,
 * and one nobody can place makes it unknown; others leave it as it started. `step` is the latest step since then.
 */
export const fold = (messages: ReadonlyArray<Received>, step?: number | null): Turn => {
  const turn = messages.reduce<
    { readonly after: number | null; readonly sender: Mark; readonly answers: ReadonlyArray<string> } | undefined
  >((turn, message) => {
    const sender = senderOf(message)
    const answer = Option.getOrUndefined(answered(message.answers))
    const answers = answer === undefined ? [] : [answer]
    // A step ran before any message: the turn was resumed without one, by whom nobody said.
    if (turn === undefined && message.after !== null && !message.ended)
      return { after: null, sender: sender === "person" ? sender : "unknown", answers }
    if (turn === undefined || (message.ended && message.after !== turn.after))
      return { after: message.after, sender, answers }
    const joins = message.after === turn.after || sender === "person" || sender === "unknown"
    return {
      after: turn.after,
      sender: joins && RANK[sender] > RANK[turn.sender] ? sender : turn.sender,
      answers: [...turn.answers, ...answers],
    }
  }, undefined)
  if (turn === undefined) return { answers: [], starts: false }
  return {
    ...(turn.sender === "unknown" ? {} : { sender: turn.sender }),
    answers: turn.answers,
    starts: step === turn.after,
  }
}

const answered = (metadata: unknown) =>
  Option.flatMap(decodeAnswer(metadata), (answer) =>
    Option.fromUndefinedOr(QuestionAnswer.read({ [QuestionAnswer.KEY]: answer })?.question),
  )
const decodeAnswer = Schema.decodeUnknownOption(Schema.fromJsonString(Schema.Unknown))

/** The turn the chat's next step belongs to. */
export const turn = Effect.fn("SessionSender.turn")(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
) {
  const idle = sql`(select coalesce(max(${SessionMessageTable.seq}), -1) from ${SessionMessageTable} where ${SessionMessageTable.session_id} = ${sessionID} and ${SessionMessageTable.type} = 'idle')`
  const rows = yield* db
    .all<{
      type: string
      sender: unknown
      answers: unknown
      after: number | null
      ended: number | null
      step: number | null
    }>(
      sql`
        select message.type as type,
          json_extract(message.data, ${`$.metadata.${KEY}`}) as sender,
          json_extract(message.data, ${`$.metadata.${QuestionAnswer.KEY}`}) as answers,
          (
            select max(latest.seq) from ${SessionMessageTable} as latest
            where latest.session_id = ${sessionID} and latest.type = 'assistant' and latest.seq > ${idle}
          ) as step,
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
  return fold(
    rows.map((row) => ({ ...row, ended: row.ended === 1 })),
    rows[0]?.step,
  )
})

/** How many texts a request lists: under 2 KB of header. Each step lists them anew, so what is new in it is there. */
const LISTED = 64

/**
 * Who sent each text of a request's user messages, `<sender>:<print>`, the newest `LISTED`. `print` is the first 16 hex
 * digits of the SHA-256 of the text as the body holds it (UTF-8), by which a reader finds it: a place in the messages
 * would slip where a compaction, a hook or a protocol joins, drops or adds one. So a text that two senders sent is
 * unknown for both, also when one of them is older than the list reaches. `person` is only what a person sent, word for
 * word: a text made for him, a skill or a file that came with his message, and what a hook changed are unknown.
 */
export const list = (
  messages: LLMRequest["messages"],
  stored: ReadonlyArray<SessionMessage.Info>,
): ReadonlyArray<string> => {
  const byID = new Map(stored.map((message) => [String(message.id), message]))
  const senders = new Map<string, Mark>()
  for (const message of messages) {
    if (message.role !== "user") continue
    const own = message.id === undefined ? undefined : sent(byID.get(message.id))
    for (const part of message.content) {
      if (part.type !== "text" || part.text.trim() === "") continue
      const sender = own?.text === part.text ? own.sender : "unknown"
      const before = senders.get(part.text) ?? sender
      // Set anew, so that a repeated text counts as its latest.
      senders.delete(part.text)
      senders.set(part.text, before === sender ? sender : "unknown")
    }
  }
  return Array.from(senders)
    .slice(-LISTED)
    .map(([text, sender]) => `${sender}:${Hash.sha256(text.toWellFormed()).slice(0, 16)}`)
}

/** What a stored message's sender sent, as a request holds it; none for one nobody sent, such as a checkpoint. */
const sent = (
  message: SessionMessage.Info | undefined,
): { readonly text: string; readonly sender: Mark } | undefined => {
  if (message?.type !== "user" && message?.type !== "synthetic") return undefined
  const sender = senderOf({ type: message.type, sender: message.metadata?.[KEY] ?? null })
  if (message.type === "synthetic")
    return {
      text: message.reminder ? systemReminder(message.text) : message.text,
      sender: sender === "person" ? "unknown" : sender,
    }
  return {
    text: withPastes(message),
    sender: sender === "person" && made(message.metadata) ? "unknown" : sender,
  }
}
