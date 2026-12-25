export * as LastAnswer from "./last-answer.js"

import { Effect } from "effect"
import type { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"
import type { SessionStore } from "../store.js"
import { toLLMMessages } from "./to-llm-message.js"

// openforge (task wxwqxz7xy7k9): a turn a restart takes up knows only what is stored. The service may have ended after
// the chat's last answer and before the turn's end, while a hook or CLIProxyPacer was still asked. A step then sent a
// request that ends in the chat's own answer, which Claude refuses, and an answer that a nudge was to follow lost it.

/** Whether an answer shows the person anything; one of thinking alone doesn't. */
export const visible = (message: SessionMessage.Assistant) =>
  message.content.some((part) => part.type === "tool" || (part.type === "text" && part.text.trim() !== ""))

/**
 * What the stored history leaves the model to do: `next` a step, as after a prompt, a call's result or a cut answer;
 * `length` or `empty` a step after the nudge such an answer gets; `nothing` when its last answer ended the turn, or the
 * turn had delivered nothing yet.
 */
export const read = Effect.fn("LastAnswer.read")(function* (
  store: SessionStore.Interface,
  sessionID: SessionSchema.ID,
) {
  const [last] = yield* store.messages({ sessionID, type: "assistant", order: "desc", limit: 1 })
  if (last?.type !== "assistant") return "next" as const
  const after = yield* store.messages({ sessionID, order: "asc", cursor: { id: last.id, direction: "next" } })
  // A compaction at the turn's end leaves nothing to answer either; before a step it stands after the step's prompt.
  if (
    toLLMMessages(
      after.filter((message) => message.type !== "compaction"),
      last.model,
    ).length > 0
  )
    return "next" as const
  // That answer's turn had ended: this one had only begun.
  if (after.some((message) => message.type === "idle")) return "nothing" as const
  if (last.error !== undefined || last.finish === undefined) return "next" as const
  if (last.content.some((part) => part.type === "tool" && part.executed !== true)) return "next" as const
  if (last.finish === "length") return "length" as const
  return last.finish === "stop" && !visible(last) ? ("empty" as const) : ("nothing" as const)
})
