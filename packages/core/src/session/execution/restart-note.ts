export * as RestartNote from "./restart-note.js"

import { Effect } from "effect"
import type { SessionMessage } from "../message.js"
import { toLLMMessages } from "../runner/to-llm-message.js"
import type { SessionSchema } from "../schema.js"
import type { SessionStore } from "../store.js"

// openforge (task apmvv0k2x7qw): a turn a restart cut off gets the note that the server restarted only when the model
// sees something of the step the restart cut: a reply that never ended, or that the stop interrupted, whose text or
// calls that ran its next request keeps, with nothing after it. A step cut before it wrote anything the model sees
// (thinking alone, a call that never ran, no reply yet) goes again as it was sent, so its provider reads that request's
// cache whole; a second restart before the step went again adds no second note.

/** Whether the turn of `sessionID` that a restart resumes owes the model the note. */
export const owed = (store: SessionStore.Interface, sessionID: SessionSchema.ID) =>
  Effect.gen(function* () {
    const [last] = yield* store.messages({ sessionID, type: "assistant", order: "desc", limit: 1 })
    if (last?.type !== "assistant" || !cut(last) || toLLMMessages([last], last.model).length === 0) return false
    const after = yield* store.messages({ sessionID, order: "asc", cursor: { id: last.id, direction: "next" } })
    return toLLMMessages(after, last.model).length === 0
  }).pipe(
    // A history that can't be read keeps the note, as before.
    Effect.orElseSucceed(() => true),
  )

/** A reply that never ended (a crash, or calls a stop left open), or that a stop interrupted. */
const cut = (message: SessionMessage.Assistant) =>
  message.error === undefined ? message.finish === undefined : message.error.type === "aborted"
