export * as SubagentCompletion from "./subagent-completion.js"

import { Effect } from "effect"
import { BackgroundResult } from "./background-result.js"
import type { Job } from "../job.js"
import { SubagentNote } from "./execution/subagent-note.js"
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
    /** openforge: false for a quiet note, admitted without waking its chat (`SubagentNote`). */
    readonly resume?: boolean
  }) => Effect.Effect<unknown, E>
}

export function text(message: SessionMessage.Info | undefined) {
  if (message?.type !== "assistant") return NO_TEXT
  return (
    message.content
      .filter((part) => part.type === "text")
      .map((part) => part.text)
      .filter((text) => text.length > 0)
      .join("\n\n") || NO_TEXT
  )
}

/** `value` on one line, with runs of whitespace collapsed. */
export const clean = (value: string) => value.replace(/\s+/g, " ").trim()

/** `value` cut to at most `max` characters, ending with an ellipsis when cut, never splitting a surrogate pair. */
export const truncate = (value: string, max: number) => {
  const chars = Array.from(value)
  return chars.length <= max ? value : `${chars.slice(0, max - 1).join("")}…`
}

const STILL_RUNNING = "\n\nBackground work still running:\n"

export function formatBody(
  body: string,
  childSessionID: SessionSchema.ID,
  background?: ReadonlyArray<RunningBackgroundItem>,
): string {
  if (!background || background.length === 0) return body
  return `${body}${STILL_RUNNING}${background.map((item) => line(item, childSessionID)).join("\n")}`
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
  },
) {
  if (input.status === "running") return
  const recovery = input.recovery
  const body =
    input.status === "completed"
      ? (input.output ?? NO_TEXT)
      : input.status === "error"
        ? (input.error ?? "Subagent failed")
        : (input.output ?? input.error ?? "Subagent cancelled")
  // Older rows lack the snapshot. Replay their recorded job status and preserve the full report body.
  const state = input.status === "completed" && recovery.outstanding?.length ? "running" : input.status
  // openforge (workspace spec `docs/specs/nested-agents.md`, section 3.1): a turn that asked for its parent opens with
  // the questions and wakes it.
  const asks = recovery.asks ?? []
  const answer = recovery.note ? SubagentNote.text(recovery.agent, recovery.note, input.status, body) : body
  const formatted = formatBody(
    asks.length > 0 ? `${asks.map((question) => `${recovery.agent} asks: ${question}`).join("\n")}\n\n${answer}` : answer,
    recovery.childSessionID,
    recovery.outstanding,
  )
  yield* sessions.synthetic({
    ...(input.notificationID ? { id: input.notificationID } : {}),
    sessionID: recovery.parentSessionID,
    description: recovery.note
      ? SubagentNote.description(recovery.description, recovery.note)
      : asks.length > 0
        ? `${recovery.description}: asks for you`
        : recovery.description,
    text: BackgroundResult.render(
      `kind="subagent" sessionID="${recovery.childSessionID}" state="${state}" description="${recovery.description}"`,
      formatted,
    ),
    metadata: {
      source: "subagent",
      childID: recovery.childSessionID,
      agent: recovery.agent,
      state: input.status,
      // `quietLine`: read under the quiet updates' line (`quietOpenings`), which notes stored before it never were.
      ...(recovery.note ? { quiet: recovery.note.kind, quietLine: true } : {}),
      ...(asks.length > 0 ? { asks: asks.join("\n") } : {}),
    },
    ...(recovery.note ? { resume: false } : {}),
  })
  if (input.notificationID) yield* jobs.completeBackground(input.notificationID)
})
