export * as SessionInterruptTool from "./session-interrupt.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import { Effect, Schema } from "effect"
import { Flag } from "../../flag.js"
import { Job } from "../../job.js"
import { Session } from "../../session.js"
import { toolFailure } from "../runtime.js"

export const Input = Schema.Struct({
  sessionID: Session.ID.annotate({ description: "The session to interrupt." }),
})

export const Plugin = {
  id: "opencode.tool.session-interrupt",
  effect: Effect.fn("SessionInterruptTool.Plugin")(function* (ctx: Context) {
    const sessions = yield* Session.Service
    const jobs = yield* Job.Service
    const flags = yield* Flag.Service

    // Cancelled jobs send no completion notice, so nothing wakes these sessions again. They're cancelled before the
    // interrupt, so none finishes in between, and after it, for any the last step started. openforge (workspace spec
    // `docs/specs/nested-agents.md`, section 3.1): a stop from the chat's parent or a chat above it reaches the parent
    // as a quiet note, so the chats below report quietly to the chats stopped with them.
    const stop = (sessionID: Session.ID, parent: boolean): Effect.Effect<void> =>
      Effect.gen(function* () {
        yield* jobs.cancelSession(sessionID)
        yield* sessions.interrupt(sessionID, { parent })
        yield* jobs.cancelSession(sessionID)
        const children = yield* sessions.list({ parentID: sessionID, limit: 1000 }).pipe(Effect.orDie)
        yield* Effect.forEach(children.data, (child) => stop(child.id, true), { discard: true })
      })

    yield* ctx.tool
      .transform((editor) => {
        if (!flags.current().full_codemode.enabled) return
        editor.add({
          name: "interrupt",
          description: "Interrupt a session, and stop its background commands and subagents too.",
          input: Input,
          output: Schema.String,
          options: { namespace: "openforge.session", codemode: true },
          execute: (input, context) =>
            Effect.gen(function* () {
              const target = yield* sessions.get(input.sessionID)
              // Interrupting the caller or a session above it would stop this call and the caller's own work.
              let id: Session.ID | undefined = context.sessionID
              while (id) {
                if (id === input.sessionID)
                  return yield* new ToolFailure({ message: "A session can't interrupt itself or a session above it" })
                id = (yield* sessions.get(id)).parentID
              }
              // Whether the caller is above the target: its stop is then its parent's, or a chat's above it.
              let above: Session.ID | undefined = target.parentID
              while (above && above !== context.sessionID) above = (yield* sessions.get(above)).parentID
              yield* stop(input.sessionID, above !== undefined)
              return { output: `Interrupted session ${input.sessionID}.` }
            }).pipe(Effect.mapError(toolFailure(`Unable to interrupt session ${input.sessionID}`))),
        })
      })
      .pipe(Effect.orDie)
  }),
}
