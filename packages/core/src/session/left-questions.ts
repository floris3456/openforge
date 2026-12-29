export * as LeftQuestions from "./left-questions.js"

import { Effect, Option, Schema } from "effect"
import { Form } from "@opencode/schema/form"
import { SessionContinuity } from "../continuity.js"
import type { Tool } from "../tool.js"
import type { SessionInbox } from "./inbox.js"
import { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"
import { SessionSender } from "./sender.js"
import type { SessionStore } from "./store.js"
import { SessionSynthetic } from "./synthetic.js"

// openforge: what is left of the question tool older releases had (the workspace's task wtv7d4xxn6t3): a chat asks the
// person in its reply. A chat whose recorded start still offers the tool may call it until its next compaction, and
// reads at once how to ask instead; and a question an older release left open, or that waited in its call during the
// update, goes back to its chat with its options, or with the answer it already got.

const NAME = "question"

/** How a chat asks: by the header its replies take, or without one. */
export type Header = "person" | "parent" | undefined

const how = (header: Header) =>
  `ask in your reply${header ? `, its first line opening with \`[${header}: question]\`` : ""}, the options numbered`

const decodeForm = Schema.decodeUnknownOption(Form.Info)
const decodeAnswer = Schema.decodeUnknownOption(Form.Answer)

/** The chat's tools, with an answer for a call of the question tool unless a plugin has one of that name. */
export function tools(
  snapshot: Tool.Snapshot,
  header: Header,
  requests: SessionContinuity.Interface["requests"],
): Tool.Snapshot {
  if (snapshot.definitions.some((tool) => tool.name === NAME)) return snapshot
  return {
    ...snapshot,
    execute: (input) => {
      if (input.call.name !== NAME) return snapshot.execute(input)
      return Effect.gen(function* () {
        const asked = yield* requests.find("form", {
          sessionID: input.sessionID,
          messageID: input.messageID,
          callID: input.call.id,
        })
        if (asked) yield* requests.remove(asked.id)
        const text =
          (asked && said(asked, "result")) ??
          `There is no question tool any more, and this question has no answer. Now ${how(header)}.`
        return { content: [{ type: "text" as const, text }] }
      })
    },
  }
}

/** The chats an older release left a question open in. */
export const asked = (requests: SessionContinuity.Interface["requests"]) =>
  Effect.map(requests.opened, (rows) => [...new Set(rows.map((row) => row.sessionID))])

/** Gives each question left open back to its chat, once: with its answer if it got one, else to ask it in a reply. */
export const giveBack = Effect.fn("LeftQuestions.giveBack")(function* (
  deps: {
    readonly requests: SessionContinuity.Interface["requests"]
    readonly store: SessionStore.Interface
    readonly inbox: SessionInbox.Interface
    readonly wake: (sessionID: SessionSchema.ID) => Effect.Effect<void>
  },
  of: (sessionID: SessionSchema.ID) => Effect.Effect<boolean>,
) {
  const synthetic = SessionSynthetic.make(deps.store, deps.inbox, deps.wake)
  yield* Effect.forEach(
    yield* Effect.filter(yield* deps.requests.opened, (row) => of(row.sessionID)),
    (row) =>
      synthetic({
        id: SessionMessage.ID.make(row.messageID),
        sessionID: row.sessionID,
        text: said(row, "message") ?? left(row),
        description: "A question from before the update",
        // An answer or a dismissal is the person's doing.
        metadata: { source: NAME, ...(row.reply ? SessionSender.mark("unknown") : { state: "withdrawn" }) },
      }).pipe(
        // Its chat is gone, or was told before a stop.
        Effect.catchTag(["Session.NotFoundError", "Session.SyntheticConflictError"], () => Effect.void),
        Effect.andThen(deps.requests.remove(row.id)),
      ),
    { discard: true },
  )
})

/**
 * What the person had said to it, undefined while it waited: as the tool's result or as a message of its own, in the
 * words the question tool had for each, by which CLIProxyPacer knows the person's answers.
 */
function said(row: SessionContinuity.PendingRequest, as: "result" | "message") {
  if (row.reply === undefined || row.reply === null) return undefined
  const fields = fieldsOf(row)
  const reply = Option.getOrUndefined(decodeAnswer(row.reply))
  const several = fields.length === 1 ? "" : "s"
  if (!reply)
    return `The person dismissed your question${several} ${fields.map((field) => `"${textOf(field)}"`).join(", ")}.`
  const answers = fields.map((field) => {
    const value = reply[field.key]
    return [textOf(field), (Array.isArray(value) ? value.join(", ") : String(value ?? "")) || "Unanswered"] as const
  })
  if (as === "result")
    return `User has answered your questions: ${answers.map(([question, answer]) => `"${question}"="${answer}"`).join(", ")}. You can now continue with the user's answers in mind.`
  return `The person answered your question${several ? "s:" : ""} ${answers.map(([question, answer]) => `"${question}": ${answer}`).join("; ")}`
}

function left(row: SessionContinuity.PendingRequest) {
  const questions = fieldsOf(row).map((field) =>
    [
      textOf(field),
      ...("options" in field ? (field.options ?? []) : []).map(
        (option, index) => `${index + 1}. ${option.label}${option.description ? `: ${option.description}` : ""}`,
      ),
    ].join("\n"),
  )
  return `openforge has no question window any more, and this question of yours was still open in it. If you still need the answer, ask it again in your reply, under its header for a question if it takes one, the options numbered:\n\n${questions.join("\n\n")}`
}

const fieldsOf = (row: SessionContinuity.PendingRequest) => Option.getOrUndefined(decodeForm(row.request))?.fields ?? []
const textOf = (field: Form.Field) => field.description ?? field.title ?? field.key
