export * as SessionQuestions from "./questions.js"

import { and, desc, eq, sql } from "drizzle-orm"
import { Context, Effect, Layer, Option, Scope } from "effect"
import type { SessionInbox } from "@opencode/schema/session-inbox"
import { makeLocationNode } from "@opencode/util/effect/app-node"
import { QuestionAnswer } from "@opencode/util/question-answer"
import { Bus } from "../bus.js"
import { Database } from "../database/database.js"
import { MemoryWait } from "../memory/wait.js"
import { PacerProject } from "../pacer/project.js"
import { PacerQuestions } from "../pacer/questions.js"
import { SessionEvent } from "./event.js"
import type { SessionSchema } from "./schema.js"
import { SessionSender } from "./sender.js"
import { SessionMessageTable } from "./sql.js"

// A chat's own open questions (the workspace's `docs/specs/questions.md`). As a turn of a top-level chat starts, its
// agent is told which of its questions the person has neither answered nor dismissed, so that it asks none twice and can
// point back to one; the same list still in view isn't told again.
//
// Two things close one: the person's answer given on the question itself (`QuestionAnswer`), told to CLIProxyPacer as the
// message is taken, so that it is gone everywhere also while the chat is busy; and the agent's word that something else
// he wrote answers it, a line of its reply with the question's number in that list (`AnsweredLine`), which no client ever
// shows.

/** The metadata key the list of a chat's open questions is stored with. */
export const NOTE = "openQuestions"

export interface Interface {
  /** Before a step's request is built: the chat's open questions, when the step starts a turn. Never fails. */
  readonly start: (session: SessionSchema.Info, since?: number) => Effect.Effect<void>
  /** Takes the numbers a reply calls answered; undefined for a chat that was given no list. */
  readonly listed: (
    session: SessionSchema.Info,
  ) => Effect.Effect<((numbers: ReadonlySet<number>) => Effect.Effect<void>) | undefined>
  /** A message was taken. Tells CLIProxyPacer in the background which question it answers. */
  readonly taken: (session: SessionSchema.Info, item: SessionInbox.Item) => Effect.Effect<void>
}

export class Service extends Context.Service<Service, Interface>()("@opencode/SessionQuestions") {}

const layer = Layer.effect(
  Service,
  Effect.gen(function* () {
    const bus = yield* Bus.Service
    const db = (yield* Database.Service).db
    const projects = yield* PacerProject.Service
    const questions = yield* PacerQuestions.Service
    const scope = yield* Scope.Scope

    /** The chats this process gave a list: one stays given when a compaction takes it out of view. */
    const given = new Set<SessionSchema.ID>()

    /**
     * The text of the list told last, while the chat's latest compaction leaves it in view. Nothing before that
     * compaction is read: most chats never had a list, and a long one has thousands of messages to look through.
     */
    const last = Effect.fnUntraced(function* (sessionID: SessionSchema.ID) {
      const row = yield* db
        .select({ text: sql<unknown>`json_extract(${SessionMessageTable.data}, '$.text')` })
        .from(SessionMessageTable)
        .where(
          and(
            eq(SessionMessageTable.session_id, sessionID),
            eq(SessionMessageTable.type, "synthetic"),
            sql`${SessionMessageTable.seq} > coalesce((select ${sql.raw("before.seq")} from ${SessionMessageTable} as before
              where ${sql.raw("before.session_id")} = ${sessionID} and ${sql.raw("before.type")} = 'compaction'
                and json_extract(${sql.raw("before.data")}, '$.status') = 'completed'
              order by ${sql.raw("before.seq")} desc limit 1), -1)`,
            sql`json_extract(${SessionMessageTable.data}, ${`$.metadata.${NOTE}`}) is not null`,
          ),
        )
        .orderBy(desc(SessionMessageTable.seq))
        .limit(1)
        .get()
        .pipe(Effect.orDie)
      return row
    })

    /** Tells CLIProxyPacer in the background. What is lost of a message's the turn's requests make up for. */
    const answered = Effect.fnUntraced(function* (
      session: SessionSchema.Info,
      which: Parameters<PacerQuestions.Interface["answered"]>[1],
    ) {
      const chat = yield* projects.session(session)
      if (chat.project === undefined) return
      yield* questions.answered({ sessionID: session.id, project: chat.project, headers: chat.headers }, which).pipe(
        Effect.catch((error) => Effect.logInfo("CLIProxyPacer was not told of an answer", { reason: error.message })),
        Effect.forkIn(scope),
      )
    })

    const start = Effect.fn("SessionQuestions.start")(function* (session: SessionSchema.Info, since?: number) {
      if (session.parentID || !(yield* questions.offered())) return
      const turn = yield* SessionSender.turn(db, session.id)
      if (!turn.starts) return
      const chat = yield* projects.session(session)
      const project = chat.project
      if (project === undefined) return
      const found = yield* MemoryWait.within(
        Effect.all([
          questions.own({ sessionID: session.id, project, headers: chat.headers, ...turn }),
          last(session.id),
        ]),
        since,
      )
      if (Option.isNone(found)) return
      const [text, before] = found.value
      if (text === "" || (before?.text === text)) return
      yield* bus.publish(SessionEvent.Synthetic, {
        sessionID: session.id,
        text,
        description: "Questions still open",
        metadata: { [NOTE]: true },
      })
      given.add(session.id)
    })

    return Service.of({
      // A help, never a condition of the step.
      start: (session, since) =>
        start(session, since).pipe(
          Effect.catchCause((cause) => Effect.logInfo("the chat's open questions were not read", cause)),
        ),
      listed: Effect.fn("SessionQuestions.listed")(function* (session) {
        if (session.parentID || !(yield* questions.offered())) return undefined
        if (!given.has(session.id) && (yield* last(session.id)) === undefined) return undefined
        return (numbers) => answered(session, { numbers: Array.from(numbers) })
      }),
      taken: Effect.fn("SessionQuestions.taken")(function* (session, item) {
        const answer = item.type === "user" ? QuestionAnswer.read(item.payload.metadata) : undefined
        if (answer !== undefined && (yield* questions.offered())) yield* answered(session, { ids: [answer.question] })
      }),
    })
  }),
)

export const node = makeLocationNode({
  service: Service,
  layer,
  deps: [Bus.node, Database.node, PacerProject.node, PacerQuestions.node],
})
