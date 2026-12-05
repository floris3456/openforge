export * as AskParentTool from "./ask-parent.js"

import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionHooks } from "@opencode/plugin/effect/session"
import { Effect, Option, Schema } from "effect"
import { Session } from "../../session.js"
import { SubagentNote } from "../../session/execution/subagent-note.js"

// openforge (workspace spec `docs/specs/nested-agents.md`, section 3.1): a subagent asks the agent that started it for
// something only that agent can give. The call only answers; the turn's report finds it (`SubagentNote`), opens with
// the question and wakes the parent, even while the subagent's own work still runs. Offered only in a chat with a
// parent.

export const name = SubagentNote.ASK

export const Input = Schema.Struct({
  question: Schema.String.annotate({
    description: "What you need from your parent, in one or two sentences; it reads this first.",
  }),
})

export const description =
  "Ask the agent that started you for something only it can give: a decision across its subagents, a resource another of its subagents holds, or an answer you can't go on without. Your parent is woken when this turn ends, even while your own subagents or jobs still run; without this call, an update reaches it only as a quiet note it reads later. Don't use it for progress or to say you finished: a finish always wakes it. Ask, then end your turn: the answer comes as your next message."

export const ANSWER = "Your parent is woken with this question when your turn ends. End your turn now."

export const Plugin = {
  id: "opencode.tool.ask-parent",
  effect: Effect.fn("AskParentTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service

    yield* ctx.tool
      .transform((editor) =>
        editor.add({
          name,
          options: { codemode: false },
          description,
          input: Input,
          output: Schema.String,
          execute: () => Effect.succeed({ output: ANSWER }),
        }),
      )
      .pipe(Effect.orDie)

    // A chat's parent is set when it is made and never changes, so each chat's is read once, not at every step. A chat
    // not found isn't kept.
    const parents = new Map<Session.ID, boolean>()
    const offer = (event: SessionHooks["context"], child: boolean) => {
      if (!child) delete event.tools[name]
    }
    const offered = (event: SessionHooks["context"]) => {
      if (event.tools[name] === undefined) return Effect.void
      const known = parents.get(event.sessionID)
      if (known !== undefined) return Effect.sync(() => offer(event, known))
      return sessions.get(event.sessionID).pipe(
        Effect.option,
        Effect.map((session) => {
          if (Option.isSome(session)) parents.set(event.sessionID, session.value.parentID !== undefined)
          offer(event, Option.isSome(session) && session.value.parentID !== undefined)
        }),
      )
    }
    yield* ctx.session.hook("context", offered)
    yield* ctx.session.hook("compaction", offered)
    yield* ctx.session.hook("generate", offered)
  }),
}
