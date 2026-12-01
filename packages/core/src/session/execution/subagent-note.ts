export * as SubagentNote from "./subagent-note.js"

import { and, asc, desc, eq, gt, inArray, lt } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../../database/database.js"
import type { Job } from "../../job.js"
import { SessionHistory } from "../history.js"
import type { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"
import { SessionMessageTable } from "../sql.js"

// openforge (workspace spec `docs/specs/nested-agents.md`, section 3): a subagent's finished turn reaches its parent as
// a quiet note, admitted without waking it, when the person started the turn in the subagent's chat, or when the turn's
// last task call left work in review waiting for the person, as CLIProxyPacer's answer to it says. The parent takes it
// in at its next turn. Every other turn's answer wakes the parent, as before.

/** What makes a report a quiet note, kept with it until it is delivered. */
export type Note = NonNullable<Extract<Job.Recovery, { kind: "subagent" }>["note"]>

/** What CLIProxyPacer's task tool answers when the work it left in review waits for the person. */
export const WAITS = "waits for the person"

/** How many assistant messages one read of a turn takes, newest first, while it looks for the last task call. */
const PAGE = 20

/**
 * The note for `sessionID`'s turn since `afterSeq`, if it is quiet. `person` says whether a turn the person started
 * counts: only one no job of its parent's bound. A read that fails gives none, so the parent is woken as before.
 */
export const make = (db: Database.Interface["db"]) =>
  Effect.fnUntraced(
    function* (sessionID: SessionSchema.ID, afterSeq: number | undefined, person: boolean) {
      const after = afterSeq === undefined ? undefined : gt(SessionMessageTable.seq, afterSeq)
      if (person) {
        const inputs = yield* SessionHistory.decodeMessageRows(
          db,
          yield* db
            .select()
            .from(SessionMessageTable)
            .where(
              and(
                eq(SessionMessageTable.session_id, sessionID),
                inArray(SessionMessageTable.type, ["user", "synthetic"]),
                after,
              ),
            )
            .orderBy(asc(SessionMessageTable.seq))
            .all()
            .pipe(Effect.orDie),
        )
        const words = started(inputs)
        if (words !== undefined) return { kind: "person", words } satisfies Note
      }
      for (let before: number | undefined; ; ) {
        const rows = yield* db
          .select()
          .from(SessionMessageTable)
          .where(
            and(
              eq(SessionMessageTable.session_id, sessionID),
              eq(SessionMessageTable.type, "assistant"),
              after,
              before === undefined ? undefined : lt(SessionMessageTable.seq, before),
            ),
          )
          .orderBy(desc(SessionMessageTable.seq))
          .limit(PAGE)
          .all()
          .pipe(Effect.orDie)
        const call = lastTaskCall((yield* SessionHistory.decodeMessageRows(db, rows)).toReversed())
        if (call !== undefined) return handed(call)
        if (rows.length < PAGE) return undefined
        before = rows[rows.length - 1]!.seq
      }
    },
    Effect.orElseSucceed(() => undefined),
  )

/** The person's words, when the turn's first input is a message the person wrote; all they wrote in it. */
export function started(inputs: ReadonlyArray<SessionMessage.Info>) {
  if (inputs[0]?.type !== "user") return undefined
  return inputs
    .flatMap((message) => (message.type === "user" ? [message.text.trim()] : []))
    .filter((text) => text.length > 0)
    .join("\n\n")
}

/** The last call of the task tool among `messages`, oldest first. */
export function lastTaskCall(messages: ReadonlyArray<SessionMessage.Info>) {
  return messages
    .flatMap((message) => (message.type === "assistant" ? message.content : []))
    .findLast((part): part is SessionMessage.AssistantTool => part.type === "tool" && part.name === "task")
}

/** The note a turn whose last task call is `call` gives: one when that call left work waiting for the person. */
export function handed(call: SessionMessage.AssistantTool): Note | undefined {
  if (call.state.status !== "completed") return undefined
  const answer = call.state.content.flatMap((part) => (part.type === "text" ? [part.text] : [])).join("\n")
  if (!answer.includes(WAITS)) return undefined
  const input = call.state.input
  const task =
    typeof input.id === "string"
      ? `task ${input.id}`
      : typeof input.title === "string"
        ? `"${input.title}"`
        : "its work"
  return { kind: "handed", task }
}

/** The note's words for the parent: what the person wrote and how the agent answered, or what it handed in. */
export function text(agent: string, note: Note, status: Exclude<Job.Status, "running">, body: string) {
  if (note.kind === "handed") return `${agent} handed in ${note.task} and waits for the person.`
  const words = note.words.trim()
  const answer =
    status === "completed" ? `It answered: ${body}` : status === "error" ? `It failed: ${body}` : "It was stopped."
  return `The person wrote to ${agent}: ${words}${/[.!?]$/.test(words) ? "" : "."} ${answer}`
}

/** The line the parent's chat shows for the note. */
export function description(title: string, note: Note) {
  return note.kind === "handed" ? `${title}: waits for the person` : `${title}: the person wrote to it`
}
