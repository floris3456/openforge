export * as TaskPlansPlugin from "./task-plans.js"

import { ToolFailure } from "@opencode/ai/effect"
import type { Context } from "@opencode/plugin/effect/plugin"
import type { SessionIdleBackground } from "@opencode/plugin/effect/session"
import type { Session } from "@opencode/schema/session"
import { SessionSnooze } from "@opencode/schema/session-snooze"
import { Cause, Clock, Effect, Option, Schema } from "effect"
import { CodeModeTool } from "../codemode/tool.js"
import { MemoryPlans } from "../memory/plans.js"
import { MemoryTask } from "../memory/task.js"
import type { SessionMessage } from "../session/message.js"
import { SessionTaskInput } from "../session/task-input.js"
import { EditTool } from "../tool/plugin/edit.js"
import { PatchTool } from "../tool/plugin/patch.js"
import { ShellTool } from "../tool/plugin/shell.js"
import { WriteTool } from "../tool/plugin/write.js"
import { ToolRefusal } from "../tool/refusal.js"

// Where task plans are enforced (the workspace's spec `docs/specs/task-plans.md`, sections 6 and 8), in a chat that
// works under them (`MemoryPlans.planned`): an edit, write or patch in no task is refused before it runs, and a turn
// inside a task that changed something without a task call ends with one check, both in CPP's words. A shell command cannot be told apart
// as reading or changing, so it is never refused; it counts for the check.

/** The tools that change files, refused in a chat in no task. */
const changing: ReadonlySet<string> = new Set([EditTool.name, WriteTool.name, PatchTool.name])
/** The calls that make a turn one that changed something. */
const worked: ReadonlySet<string> = new Set([...changing, ShellTool.name])
/** The check's mark in its message's metadata: one per turn. */
export const SOURCE = "task-check"

/** The calls a Code Mode script made, as its `execute` part's settled metadata keeps them (`CodeModeTool`'s rows). */
const InnerCall = Schema.Struct({ tool: Schema.String, input: Schema.optionalKey(Schema.Unknown) })
const decodeInnerCalls = Schema.decodeUnknownOption(Schema.Array(InnerCall))
function innerCalls(part: { readonly name: string; readonly state: SessionMessage.ToolState }) {
  const state = part.state
  if (part.name !== CodeModeTool.name || (state.status !== "completed" && state.status !== "error")) return []
  return Option.getOrElse(decodeInnerCalls(state.metadata?.toolCalls), () => [])
}

export const Plugin = {
  id: "opencode.task-plans",
  effect: Effect.fn("TaskPlansPlugin")(function* (ctx: Context) {
    const plans = yield* MemoryPlans.Service
    // Whether a chat called a tool that changes something since its last check, as this process saw its calls. The
    // check reads the chat only then: a read at the end of every turn waits behind every other chat's writes on the
    // one database connection (the load check of 0.0.40: with 50 chats at once, the 95th percentile turn +24 %). A
    // chat this process has not seen call a tool, one a restart resumed for instance, is checked as before.
    const changed = new Map<Session.ID, boolean>()

    /** Why the call is refused, or undefined when it runs. */
    const refusal = Effect.fnUntraced(function* (tool: string, sessionID: Session.ID) {
      if (!changing.has(tool)) return undefined
      const session = yield* ctx.session.get({ sessionID })
      if (MemoryTask.inside(session.metadata)) return undefined
      if (!(yield* plans.planned(session))) return undefined
      // A chat that cannot make a task now is not kept from editing.
      return yield* plans.refusal(session)
    })

    yield* ctx.tool.hook("execute.before", (event) =>
      Effect.gen(function* () {
        changed.set(event.sessionID, changed.get(event.sessionID) === true || worked.has(event.tool))
        // The guard is never a condition of the call: a failure here lets it run.
        const refused = yield* refusal(event.tool, event.sessionID).pipe(
          Effect.catchCause((cause) =>
            Cause.hasInterruptsOnly(cause)
              ? Effect.interrupt
              : Effect.logWarning("task plans could not tell whether a call is in a task", {
                  sessionID: event.sessionID,
                  cause,
                }).pipe(Effect.as(undefined)),
          ),
        )
        if (refused) return yield* new ToolFailure({ message: refused, metadata: ToolRefusal.metadata("no task") })
      }),
    )

    // Claude Code's `Stop` hook with exit code 2, built in: the runner fires this once the chat would go idle with
    // nothing pending, and the message admitted here gives the model one more step instead. It goes at the end of the
    // chat, where the prompt cache is not touched.
    const check = Effect.fn("TaskPlansPlugin.check")(function* (
      sessionID: Session.ID,
      background: ReadonlyArray<SessionIdleBackground>,
    ) {
      // The chat's own subagent, shell or image job wakes it with its notice, and the hook runs again then.
      if (background.some((work) => work.sessionID === sessionID)) return
      if (changed.get(sessionID) === false) return
      changed.set(sessionID, false)
      const session = yield* ctx.session.get({ sessionID })
      // A snoozed chat asks CPP nothing; edits outside a task are still refused above.
      if (SessionSnooze.until(session.metadata, SOURCE, yield* Clock.currentTimeMillis) !== undefined) return
      if (!MemoryTask.inside(session.metadata)) return
      if (!(yield* plans.planned(session))) return
      // The turn: everything since the chat's newest prompt, or all it has in view when a compaction took that out.
      const messages = yield* ctx.session.context({ sessionID })
      const turn = messages.slice(messages.findLastIndex(SessionTaskInput.is) + 1)
      if (turn.some((message) => message.type === "synthetic" && message.metadata?.source === SOURCE)) return
      const calls = turn.flatMap((message) =>
        message.type === "assistant" ? message.content.flatMap((part) => (part.type === "tool" ? [part] : [])) : [],
      )
      // Making a goal is no work on the chat's task; a task call in a Code Mode script is a row of its `execute` part.
      const tasked = (name: string, input: unknown) => name === "task" && !MemoryTask.goalCall(name, input)
      if (calls.some((call) => tasked(call.name, call.state.input))) return
      if (calls.some((call) => innerCalls(call).some((row) => tasked(row.tool, row.input)))) return
      if (!calls.some((call) => worked.has(call.name))) return
      // Which task it names, and whether one, is CPP's to say.
      const text = yield* plans.check(session)
      if (text === null) return
      yield* ctx.session.synthetic({
        sessionID,
        text,
        description: "Task check",
        metadata: { source: SOURCE, [SessionSnooze.MARK]: true },
      })
    })

    yield* ctx.session.hook("experimental.idle", (event) =>
      check(event.sessionID, event.background).pipe(
        Effect.catchCause((cause) =>
          Cause.hasInterruptsOnly(cause)
            ? Effect.interrupt
            : Effect.logWarning("the task check failed", { sessionID: event.sessionID, cause }),
        ),
      ),
    )
  }),
}
