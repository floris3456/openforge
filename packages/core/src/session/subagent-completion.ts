export * as SubagentCompletion from "./subagent-completion.js"

import { Effect } from "effect"
import { BackgroundResult } from "./background-result.js"
import type { ConfigRunningWork } from "@opencode/schema/config/running-work"
import type { Job } from "../job.js"
import { SubagentOwed } from "./execution/subagent-owed.js"
import { SubagentReply } from "./execution/subagent-reply.js"
import type { SessionBackground } from "./background.js"
import type { SessionMessage } from "./message.js"
import type { SessionSchema } from "./schema.js"

export const NO_TEXT = "Subagent completed without a text response."

export type RunningBackgroundItem = SessionBackground.OutstandingItem

/** A Session handle narrow enough for both Session.Service and SessionExecution to deliver a report. */
export interface SyntheticSession<E = never> {
  readonly synthetic: (input: {
    readonly id?: SessionMessage.ID
    readonly sessionID: SessionSchema.ID
    readonly text: string
    readonly description?: string
    readonly metadata?: SessionSchema.Metadata
    /** openforge: false for a silent note, which waits for the parent's next request (`SubagentReply.idle`). */
    readonly resume?: boolean
  }) => Effect.Effect<unknown, E>
}

/** The reply a subagent's step gives, without its `[parent: …]` header, which shows only on its parent's line. */
export function text(message: SessionMessage.Info | undefined) {
  return SubagentReply.parse(raw(message)).text || NO_TEXT
}

/** The reply as the subagent wrote it, its header included. */
export function raw(message: SessionMessage.Info | undefined) {
  if (message?.type !== "assistant") return NO_TEXT
  return texts([message])
}

/** Joins the text of one or more assistant messages in order with a blank line, or NO_TEXT when none has text. */
export function texts(messages: ReadonlyArray<SessionMessage.Info>) {
  return words(messages) || NO_TEXT
}

/** As {@link texts}, empty when none has text. */
export function words(messages: ReadonlyArray<SessionMessage.Info>) {
  return messages
    .flatMap((message) =>
      message.type === "assistant"
        ? message.content
            .filter((part) => part.type === "text")
            .map((part) => part.text)
            .filter((text) => text.length > 0)
        : [],
    )
    .join("\n\n")
}

/** `value` on one line, with runs of whitespace collapsed. */
export const clean = (value: string) => value.replace(/\s+/g, " ").trim()

/** `value` cut to at most `max` characters, ending with an ellipsis when cut, never splitting a surrogate pair. */
export const truncate = (value: string, max: number) => {
  const chars = Array.from(value)
  return chars.length <= max ? value : `${chars.slice(0, max - 1).join("")}…`
}

const STILL_RUNNING = "\n\nBackground work still running:"
/** openforge: `running_work` in global config where it sets none: how many items are named, and a command's characters. */
const MAX_ITEMS = 5
const COMMAND_CHARACTERS = 80

export function formatBody(
  body: string,
  childSessionID: SessionSchema.ID,
  background?: ReadonlyArray<RunningBackgroundItem>,
  /** openforge: the subagent's last report listed the same items to the same parent. */
  relisted?: boolean,
  limits?: ConfigRunningWork.Info,
): string {
  if (!background || background.length === 0) return body
  if (limits?.max_items === 0) return `${body}${STILL_RUNNING} ${counted(background)}`
  if (relisted) return `${body}${STILL_RUNNING} the same ${background.length} as before`
  const items = limits?.max_items ?? MAX_ITEMS
  const characters = limits?.command_characters ?? COMMAND_CHARACTERS
  const named = background
    .slice(0, items)
    .map((item) =>
      line(
        item.kind === "shell" ? { ...item, command: truncate(clean(item.command), characters) } : item,
        childSessionID,
      ),
    )
  const more = background.length > items ? [`- and ${background.length - items} more`] : []
  return [`${body}${STILL_RUNNING}`, ...named, ...more].join("\n")
}

/** openforge: how many of each kind run, as in "7 commands, 1 agent". */
function counted(background: ReadonlyArray<RunningBackgroundItem>) {
  const kinds = [
    ["shell", "command"],
    ["subagent", "agent"],
    ["codemode", "script"],
    ["image", "image"],
    ["video", "video"],
  ] as const
  return kinds
    .flatMap(([kind, name]) => {
      const count = background.filter((item) => item.kind === kind).length
      return count === 0 ? [] : [`${count} ${name}${count === 1 ? "" : "s"}`]
    })
    .join(", ")
}

/** One running background item as a list line, naming the session it runs in when that is not `owner`. */
export function line(item: RunningBackgroundItem, owner: SessionSchema.ID) {
  const location = item.sessionID !== owner ? `, in ${item.sessionID}` : ""
  if (item.kind === "codemode") return `- Code Mode script (${item.jobID}${location})`
  if (item.kind === "shell") return `- shell (${item.shellID}${location}): ${clean(item.command)}`
  if (item.kind === "image") return `- image (${item.model}${location}): ${item.path}`
  if (item.kind === "video") return `- video (${item.path}${location})`
  return `- subagent (${item.agent}, sessionID: ${item.childSessionID}): ${clean(item.description)}`
}

export const deliver = Effect.fnUntraced(function* <E>(
  sessions: SyntheticSession<E>,
  jobs: Pick<Job.Interface, "completeBackground">,
  input: Pick<Job.Info, "status" | "output" | "error" | "notificationID"> & {
    recovery: Extract<Job.Recovery, { kind: "subagent" }>
    /** openforge: a silent note whose parent has nothing else running wakes it, with the reply (`SubagentReply.unheaded`). */
    lone?: boolean
    /** openforge: the parent waits for word of this end (`SubagentOwed`), so its silent note mustn't stay unread. */
    owed?: boolean
    /** openforge: the parent has the `recall` tool, by which a silent note names the reply (`SubagentReply.idle`). */
    recalls?: boolean
  },
  options?: {
    readonly join?: boolean
    /** openforge: `running_work` as global config says now. */
    readonly limits?: ConfigRunningWork.Info
  },
) {
  if (input.status === "running") return
  const recovery = input.recovery
  if (recovery.silent && input.lone) {
    yield* sessions.synthetic({
      ...(input.notificationID ? { id: input.notificationID } : {}),
      sessionID: recovery.parentSessionID,
      description: SubagentReply.description(recovery.description, "no header"),
      text: BackgroundResult.render(
        `kind="subagent" sessionID="${recovery.childSessionID}" state="${input.status}" description="${recovery.description}"`,
        `${SubagentReply.unheaded(recovery.description)}\n\n${input.output ?? NO_TEXT}`,
      ),
      metadata: {
        source: "subagent",
        childID: recovery.childSessionID,
        agent: recovery.agent,
        state: input.status,
        reply: "none",
      },
    })
    if (input.notificationID) yield* jobs.completeBackground(input.notificationID)
    return
  }
  if (recovery.silent) {
    yield* sessions.synthetic({
      ...(input.notificationID ? { id: input.notificationID } : {}),
      sessionID: recovery.parentSessionID,
      description: SubagentReply.description(recovery.description, "idle"),
      text: SubagentReply.idle(recovery.description, input.recalls ? recovery.childSessionID : undefined),
      metadata: {
        source: "subagent",
        childID: recovery.childSessionID,
        agent: recovery.agent,
        silent: true,
        ...(input.owed ? { [SubagentOwed.NOTE]: true } : {}),
      },
      resume: false,
    })
    if (input.notificationID) yield* jobs.completeBackground(input.notificationID)
    return
  }
  const reported =
    input.status === "completed"
      ? (input.output ?? NO_TEXT)
      : input.status === "error"
        ? (input.error ?? "Subagent failed")
        : (input.output ?? input.error ?? "Subagent cancelled")
  const body = recovery.reply === "decision" ? SubagentReply.suggested(reported) : reported
  // Under subagent_join reports list nothing, ever: no still-running list and no state="running".
  const outstanding = options?.join ? [] : recovery.outstanding
  // Older rows lack the snapshot. Replay their recorded job status and preserve the full report body.
  const state = input.status === "completed" && outstanding?.length ? "running" : input.status
  const formatted = formatBody(body, recovery.childSessionID, outstanding, recovery.relisted, options?.limits)
  yield* sessions.synthetic({
    ...(input.notificationID ? { id: input.notificationID } : {}),
    sessionID: recovery.parentSessionID,
    // openforge (workspace spec `docs/specs/replies-to-parent.md`): a headed reply's line names its header.
    description: SubagentReply.description(recovery.description, recovery.reply),
    text: BackgroundResult.render(
      `kind="subagent" sessionID="${recovery.childSessionID}" state="${state}" description="${recovery.description}"`,
      formatted,
    ),
    metadata: {
      source: "subagent",
      childID: recovery.childSessionID,
      agent: recovery.agent,
      state: input.status,
      ...(recovery.reply ? { reply: recovery.reply } : {}),
    },
  })
  if (input.notificationID) yield* jobs.completeBackground(input.notificationID)
})
