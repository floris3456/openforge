export * as SubagentNote from "./subagent-note.js"

import { and, asc, desc, eq, gt, inArray, like, lt, or, sql, type SQL } from "drizzle-orm"
import { Effect } from "effect"
import type { Database } from "../../database/database.js"
import type { Job } from "../../job.js"
import { SessionHistory } from "../history.js"
import type { SessionMessage } from "../message.js"
import type { SessionSchema } from "../schema.js"
import { SessionInboxTable, SessionMessageTable, SessionPartTable } from "../sql.js"

// openforge (workspace spec `docs/specs/nested-agents.md`, sections 3 and 3.1): a subagent's turn reaches its parent as
// a quiet note, admitted without waking it, when the person started the turn in the subagent's chat, when its parent's
// stop ended it, when its last task call left work in review waiting for the person, as CLIProxyPacer's answer to it
// says, or when it ended while the subagent's own work still runs. The parent takes it in at its next turn. A turn that
// called `ask_parent`, failed or was stopped by the person, and a finish, wake the parent. The first of these that fits
// decides (`decide`).

/** What makes a report a quiet note, kept with it until it is delivered. */
export type Note = NonNullable<Extract<Job.Recovery, { kind: "subagent" }>["note"]>

/** The tool a subagent asks its parent for something with (`AskParentTool`). */
export const ASK = "ask_parent"

/** What CLIProxyPacer's task tool answers when the work it left in review waits for the person. */
export const WAITS = "waits for the person"

/** How many assistant messages one read of a turn takes, newest first, while it looks for the last task call. */
const PAGE = 20

/** What a turn says about its report. */
export interface Read {
  /** The person's words, when the person started the turn. */
  readonly person?: string
  /** The work its last task call left waiting for the person. */
  readonly handed?: Note
  /** What its `ask_parent` calls asked, in order. */
  readonly asks: ReadonlyArray<string>
}

/**
 * What `sessionID`'s turn since `afterSeq` says about its report. `person` says whether a turn the person started
 * counts: only one no job of its parent's bound. A read that fails says nothing, so the parent is woken as before.
 */
export const make = (db: Database.Interface["db"]) =>
  Effect.fnUntraced(
    function* (sessionID: SessionSchema.ID, afterSeq: number | undefined, person: boolean) {
      const after = afterSeq === undefined ? undefined : gt(SessionMessageTable.seq, afterSeq)
      const asks = yield* asked(db, sessionID, after)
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
        if (words !== undefined) return { person: words, asks } satisfies Read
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
        if (call !== undefined) {
          const note = handed(call)
          return (note ? { handed: note, asks } : { asks }) satisfies Read
        }
        if (rows.length < PAGE) return { asks } satisfies Read
        before = rows[rows.length - 1]!.seq
      }
    },
    Effect.orElseSucceed((): Read => ({ asks: [] })),
  )

/**
 * The note a turn's report is, if it is quiet: the first row of the spec's table that fits. `stopped` is a stop its
 * parent made, `running` whether the subagent's own work still runs. A stop by the parent is read before the person's
 * turn: the parent's interrupt tool cancels the subagent's own Job first, so its turn then looks like one the person
 * started, its spawn prompt like the person's words.
 */
export function decide(input: {
  readonly read: Read
  readonly outcome: "succeeded" | "failed" | "interrupted"
  readonly stopped: boolean
  readonly running: boolean
}): Note | undefined {
  if (input.read.asks.length > 0) return undefined
  if (input.stopped) return { kind: "stopped" }
  if (input.read.person !== undefined) return { kind: "person", words: input.read.person }
  if (input.outcome !== "succeeded") return undefined
  if (input.read.handed !== undefined) return input.read.handed
  if (input.running) return { kind: "running" }
  return undefined
}

/** The questions of the turn's completed `ask_parent` calls, in order. */
const asked = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  sessionID: SessionSchema.ID,
  after: SQL | undefined,
) {
  const turn = and(
    eq(SessionMessageTable.session_id, sessionID),
    eq(SessionMessageTable.type, "assistant"),
    after,
  )
  // Only the steps that hold a call are decoded: a step's calls are its parts, or inline in its row.
  const holding = db
    .select({ id: SessionPartTable.message_id })
    .from(SessionPartTable)
    .where(
      and(
        eq(SessionPartTable.session_id, sessionID),
        eq(SessionPartTable.type, "tool"),
        inArray(SessionPartTable.message_id, db.select({ id: SessionMessageTable.id }).from(SessionMessageTable).where(turn)),
        sql`json_extract(${SessionPartTable.data}, '$.name') = ${ASK}`,
      ),
    )
  const rows = yield* db
    .select()
    .from(SessionMessageTable)
    .where(and(turn, or(inArray(SessionMessageTable.id, holding), like(SessionMessageTable.data, `%"${ASK}"%`))))
    .orderBy(asc(SessionMessageTable.seq))
    .all()
    .pipe(Effect.orDie)
  if (rows.length === 0) return []
  return (yield* SessionHistory.decodeMessageRows(db, rows))
    .flatMap((message) => (message.type === "assistant" ? message.content : []))
    .flatMap((part) =>
      part.type === "tool" &&
      part.name === ASK &&
      part.state.status === "completed" &&
      typeof part.state.input.question === "string" &&
      part.state.input.question.trim().length > 0
        ? [part.state.input.question.trim()]
        : [],
    )
})

/**
 * The kind of `child`'s latest report to `parent`, waiting in its inbox or taken in: a quiet note's kind, or `"woke"`.
 * Undefined when it has none.
 */
export const lastReport = Effect.fnUntraced(function* (
  db: Database.Interface["db"],
  parent: SessionSchema.ID,
  child: SessionSchema.ID,
) {
  const waiting = yield* db
    .select({ quiet: sql<string | null>`json_extract(${SessionInboxTable.payload}, '$.metadata.quiet')` })
    .from(SessionInboxTable)
    .where(
      and(
        eq(SessionInboxTable.session_id, parent),
        eq(SessionInboxTable.type, "synthetic"),
        sql`json_extract(${SessionInboxTable.payload}, '$.metadata.childID') = ${child}`,
      ),
    )
    .orderBy(desc(SessionInboxTable.enqueued_seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (waiting !== undefined) return waiting.quiet ?? "woke"
  const taken = yield* db
    .select({ quiet: sql<string | null>`json_extract(${SessionMessageTable.data}, '$.metadata.quiet')` })
    .from(SessionMessageTable)
    .where(
      and(
        eq(SessionMessageTable.session_id, parent),
        eq(SessionMessageTable.type, "synthetic"),
        sql`json_extract(${SessionMessageTable.data}, '$.metadata.childID') = ${child}`,
      ),
    )
    .orderBy(desc(SessionMessageTable.seq))
    .limit(1)
    .get()
    .pipe(Effect.orDie)
  if (taken !== undefined) return taken.quiet ?? "woke"
  return undefined
})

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

/** The note's words for the parent: what the person wrote and how the agent answered, what it handed in, or its answer. */
export function text(agent: string, note: Note, status: Exclude<Job.Status, "running">, body: string) {
  if (note.kind === "running") return body
  if (note.kind === "stopped") return `${agent} stopped, as you asked.`
  if (note.kind === "handed") return `${agent} handed in ${note.task} and waits for the person.`
  const words = note.words.trim()
  const answer =
    status === "completed" ? `It answered: ${body}` : status === "error" ? `It failed: ${body}` : "It was stopped."
  return `The person wrote to ${agent}: ${words}${/[.!?]$/.test(words) ? "" : "."} ${answer}`
}

/** The line the parent's chat shows for the note. */
export function description(title: string, note: Note) {
  if (note.kind === "handed") return `${title}: waits for the person`
  if (note.kind === "person") return `${title}: the person wrote to it`
  return title
}
